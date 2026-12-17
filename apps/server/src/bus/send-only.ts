import {
  BusNameSchema,
  utf8Bytes,
  WireNamespaceSchema,
} from "@oa/bus-protocol";
import type { BusAgent } from "@oa/shared";
import { z } from "zod";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logInfo } from "../log.js";
import { SUSPENDED_KEY } from "../services/suspend.js";
import { b64urlEncode, sha256Hex } from "../util/crypto.js";

// #3808. This bearer is never a session, PAT, stream key or machine. It
// cannot open a socket. Even an old Worker knows no such credential.
export const BUS_SEND_PATH = "/bus/send";
export const SEND_BEARER = /^\s*Bearer\s+oa_send_/i;
const TOKEN = /^oa_send_[A-Za-z0-9_-]{43}$/;
export const MAX_SEND_KEYS = 16;
export const SEND_LIMIT = 6;
const WINDOW_MS = 60_000;

// The credential name is an identifier in bus logs. No free text, URLs,
// token-shaped strings or agent names are logged.
export const SendKeyName = z.string().regex(/^[a-z][a-z0-9-]{0,22}$/);
export const SendTarget = z.strictObject({
  namespace: WireNamespaceSchema,
  agent: BusNameSchema,
});
export const SendAlert = z.strictObject({
  message: z
    .string()
    .min(1)
    .max(1024)
    .refine((s) => s.trim().length > 0 && utf8Bytes(s) <= 1024)
    .refine((s) => !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s)),
});

// These checks run in the same statement as both writes, including when
// an install is paused while an alert or an issue request is in flight.
const ELIGIBLE = `from users u join bus_machines m on m.user_id = u.id
  where u.id = ?1 and u.status = 'active' and u.role in ('owner', 'admin', 'member')
    and u.restricted_manual = 0 and u.restricted_sync = 0
    and m.revoked_at is null and m.last_used_at is not null
    and not exists (select 1 from settings where key = '${SUSPENDED_KEY}')`;

// The insert is conditional even after checking the browser session and
// looking up the exact agent. Rotation cannot retarget an existing key or
// reset its quota. Changing recipients requires an explicit revocation.
const PUT = `insert into bus_send_keys
  (user_id, name, token_hash, epoch, machine_id, agent_id, namespace, agent_name, created_at)
  select ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9
  ${ELIGIBLE} and u.session_epoch = ?4 and m.id = ?5
    and (select count(*) from bus_send_keys where user_id = ?1 and name <> ?2) < ?10
  on conflict(user_id, name) do update set
    token_hash = excluded.token_hash, epoch = excluded.epoch, created_at = excluded.created_at
  where machine_id = excluded.machine_id and agent_id = excluded.agent_id
    and namespace = excluded.namespace and agent_name = excluded.agent_name`;

export async function putSendKey(
  env: Env,
  userId: string,
  epoch: number,
  name: string,
  agent: Pick<BusAgent, "id" | "machineId" | "namespace" | "name">,
): Promise<string> {
  const token = `oa_send_${b64urlEncode(crypto.getRandomValues(new Uint8Array(32)))}`;
  const r = await stmt(env.DB, PUT)
    .bind(
      userId,
      name,
      await sha256Hex(token),
      epoch,
      agent.machineId,
      agent.id,
      agent.namespace,
      agent.name,
      Date.now(),
      MAX_SEND_KEYS,
    )
    .run();
  if (r.meta.changes !== 1)
    throw new ApiError(
      "conflict",
      "Cannot issue this key. Check the recipient, key name and key limit.",
    );
  logInfo("bus_send_key_issued", { userId, credential: name });
  return token;
}

export async function revokeSendKey(env: Env, userId: string, name: string) {
  const r = await stmt(
    env.DB,
    "delete from bus_send_keys where user_id = ?1 and name = ?2",
  )
    .bind(userId, name)
    .run();
  if (r.meta.changes === 1)
    logInfo("bus_send_key_revoked", { userId, credential: name });
}

/** Routing only. Never wake a hub on an arbitrary caller-supplied id. */
export async function sendKeyOwner(env: Env, token: string) {
  if (!TOKEN.test(token)) return null;
  const hash = await sha256Hex(token);
  const key = await stmt(
    env.DB,
    "select user_id as userId, epoch from bus_send_keys where token_hash = ?1",
  )
    .bind(hash)
    .first<{ userId: string; epoch: number }>();
  return key && { ...key, hash };
}

// At the point of use the recipient comes solely from D1. Recheck the
// digest, hub owner, epoch and machine in the very write that consumes the
// quota. This also covers rotation/revocation during the Worker -> hub hop.
// One counter shared across all IPs and locations, saturating at limit + 1.
const CLAIM = `update bus_send_keys set
    window_count = case when window_start <= ?3 then 1 else min(window_count + 1, ?5) end,
    window_start = case when window_start <= ?3 then ?4 else window_start end
  where user_id = ?1 and token_hash = ?2
    and exists (select 1 ${ELIGIBLE}
      and u.session_epoch = bus_send_keys.epoch and m.id = bus_send_keys.machine_id)
  returning name, machine_id as machineId, agent_id as agentId,
    namespace, agent_name as agentName, window_count as count`;

export async function claimSendKey(
  env: Env,
  userId: string,
  hash: string,
  now: number,
) {
  return stmt(env.DB, CLAIM)
    .bind(userId, hash, now - WINDOW_MS, now, SEND_LIMIT + 1)
    .first<{
      name: string;
      machineId: string;
      agentId: string;
      namespace: string;
      agentName: string;
      count: number;
    }>();
}

export type AlertResult = "accepted" | "unauthorized" | "rate_limited";
