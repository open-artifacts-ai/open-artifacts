import { isMachineToken } from "@oa/bus-protocol";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { noteMemberFirst } from "../services/analytics.js";
import { sha256Hex } from "../util/crypto.js";

const LAST_USED_MS = 60_000;

const MACHINE_BY_HASH = `select id, user_id as userId, label, revoked_at as revokedAt,
    last_used_at as lastUsedAt from bus_machines where token_hash = ?1`;

const FIRST_TOUCH = `update bus_machines set last_used_at = ?2
  where id = ?1 and revoked_at is null and last_used_at is null
    and exists (select 1 from users u where u.id = bus_machines.user_id
      and u.status = 'active' and u.role in ('owner', 'admin', 'member')
      and u.restricted_manual = 0 and u.restricted_sync = 0)`;

const FIRST_TOUCH_RECHECK = `select 1 as ok from bus_machines
  where id = ?1 and revoked_at is null and last_used_at is not null
    and exists (select 1 from users u where u.id = bus_machines.user_id
      and u.status = 'active' and u.role in ('owner', 'admin', 'member')
      and u.restricted_manual = 0 and u.restricted_sync = 0)`;

const TOUCH_MACHINE = `update bus_machines set last_used_at = ?2
  where id = ?1 and revoked_at is null and (last_used_at is null or last_used_at <= ?3)`;

export type VerifiedMachine = {
  id: string;
  userId: string;
  label: string;
  lastUsedAt: number | null;
};

/**
 * Verifies a bus machine token (`oa_machine_...`) against D1 `bus_machines`.
 * Returns null if the token format is invalid, unknown, or revoked.
 * Does NOT update `last_used_at` — callers must call `touchMachine` only after
 * confirming the user is active and passes `canConnect(user)`.
 */
export async function verifyMachineToken(
  env: Env,
  token: string,
): Promise<VerifiedMachine | null> {
  if (!isMachineToken(token)) return null;
  const m = await stmt(env.DB, MACHINE_BY_HASH)
    .bind(await sha256Hex(token))
    .first<{
      id: string;
      userId: string;
      label: string;
      revokedAt: number | null;
      lastUsedAt: number | null;
    }>();
  if (!m || m.revokedAt !== null) return null;
  return {
    id: m.id,
    userId: m.userId,
    label: m.label,
    lastUsedAt: m.lastUsedAt,
  };
}

/**
 * Records machine use (`last_used_at`) after `getUserWithEpoch` and `canConnect`
 * have both passed. On first use (`lastUsedAt === null`), updates synchronously
 * and records `noteMemberFirst(..., "agent_connected")`; returns false if the
 * machine was revoked or the user lost access concurrently.
 */
export async function touchMachine(
  env: Env,
  machine: VerifiedMachine,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> {
  const now = Date.now();
  if (machine.lastUsedAt === null) {
    const first = await stmt(env.DB, FIRST_TOUCH).bind(machine.id, now).run();
    if (first.meta.changes !== 1) {
      const stillValid = await stmt(env.DB, FIRST_TOUCH_RECHECK)
        .bind(machine.id)
        .first<{ ok: number }>();
      return stillValid !== null;
    }
    await noteMemberFirst(env, machine.userId, "agent_connected", ctx);
    return true;
  }
  if (machine.lastUsedAt <= now - LAST_USED_MS) {
    const touch = stmt(env.DB, TOUCH_MACHINE)
      .bind(machine.id, now, now - LAST_USED_MS)
      .run()
      .then(() => undefined);
    if (ctx) ctx.waitUntil(touch);
    else await touch;
  }
  return true;
}
