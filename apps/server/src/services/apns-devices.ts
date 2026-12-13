// #4453 Slice 2: the iPhones a member signed the iOS app in on (apns_devices).
// A device token belongs to one member at a time, like a Web Push endpoint:
// registering it again for another member moves it. Past MAX_APNS_DEVICES the
// oldest go. The routes answer 404 while the flag is off (route policy) or the
// APNS_* secrets are missing (the handler); this file only stores.
import {
  type ApnsDevices,
  type ApnsRegisterBody,
  newId,
  stripNameControls,
} from "@oa/shared";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { APNS_DEVICE_ACTIVE, apnsConfig } from "./apns.js";

/** iPhones one member may have; the oldest is dropped past it. */
export const MAX_APNS_DEVICES = 10;

type Row = {
  id: string;
  label: string | null;
  environment: string;
  created_at: number;
  last_sent_at: number | null;
  last_provider_status: number | null;
  last_provider_reason: string | null;
};

const iso = (ms: number) => new Date(ms).toISOString();

export async function listApnsDevices(
  env: Env,
  userId: string,
): Promise<ApnsDevices> {
  const { results } = await stmt(
    env.DB,
    `select id, label, environment, created_at, last_sent_at, last_provider_status, last_provider_reason
     from apns_devices d where d.user_id = ?1 and ${APNS_DEVICE_ACTIVE} order by created_at, id`,
  )
    .bind(userId)
    .all<Row>();
  return {
    items: results.map((r) => ({
      id: r.id,
      label: r.label,
      environment: r.environment === "sandbox" ? "sandbox" : "production",
      createdAt: iso(r.created_at),
      lastSentAt: r.last_sent_at === null ? null : iso(r.last_sent_at),
      lastProviderStatus: r.last_provider_status,
      lastProviderReason: r.last_provider_reason,
    })),
  };
}

/**
 * Registers (or refreshes) one iPhone for the member and resolves to its id.
 * The bundle id must be the server's own (APNS_BUNDLE_ID): a token for another
 * app can never be sent to under our topic. The same token again updates its
 * row; from another member it moves here; a reinstall (same installationId,
 * new token) replaces the member's old row.
 */
export async function addApnsDevice(
  env: Env,
  userId: string,
  body: ApnsRegisterBody,
  now = Date.now(),
  tokenId: string | null = null,
): Promise<string> {
  const cfg = apnsConfig(env);
  if (!cfg) throw new ApiError("not_found", "Not found");
  if (body.bundleId !== cfg.bundleId)
    throw new ApiError("bad_request", "That app isn't supported", {
      path: "bundleId",
      reason: "unsupported",
    });
  const label = body.label
    ? stripNameControls(body.label).trim() || null
    : null;
  const id = newId();
  const [, , , row] = await env.DB.batch([
    // Gone from anyone else.
    stmt(
      env.DB,
      "delete from apns_devices where device_token = ?1 and user_id <> ?2",
    ).bind(body.deviceToken, userId),
    // A reinstall: this member's earlier row for the same installation.
    stmt(
      env.DB,
      `delete from apns_devices where user_id = ?1 and device_token <> ?2
       and ?3 is not null and installation_id = ?3`,
    ).bind(userId, body.deviceToken, body.installationId ?? null),
    stmt(
      env.DB,
      `insert into apns_devices (id, user_id, device_token, environment, bundle_id, label, installation_id, created_at, token_id)
       values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       on conflict (device_token) do update set
         environment = excluded.environment, bundle_id = excluded.bundle_id,
         installation_id = coalesce(excluded.installation_id, installation_id),
         label = coalesce(excluded.label, label),
         token_id = excluded.token_id,
         last_provider_status = null, last_provider_reason = null`,
    ).bind(
      id,
      userId,
      body.deviceToken,
      body.environment,
      body.bundleId,
      label,
      body.installationId ?? null,
      now,
      tokenId,
    ),
    stmt(env.DB, "select id from apns_devices where device_token = ?1").bind(
      body.deviceToken,
    ),
  ]);
  // Past the cap the oldest go.
  await stmt(
    env.DB,
    `delete from apns_devices where user_id = ?1 and id not in (
       select id from apns_devices where user_id = ?1 order by created_at desc, id limit ?2)`,
  )
    .bind(userId, MAX_APNS_DEVICES)
    .run();
  return (row?.results[0] as { id: string } | undefined)?.id ?? id;
}

/** Removes the member's own device; false when it isn't theirs or isn't there. */
export async function removeApnsDevice(
  env: Env,
  userId: string,
  id: string,
  tokenId: string | null = null,
): Promise<boolean> {
  // A PAT caller removes only a row it enrolled (or an unattributed one), so a
  // late sign-out from an old token can't delete a newer token's enrollment.
  const r = await stmt(
    env.DB,
    "delete from apns_devices where id = ?1 and user_id = ?2 and (?3 is null or token_id is null or token_id = ?3)",
  )
    .bind(id, userId, tokenId)
    .run();
  return (r.meta.changes ?? 0) > 0;
}
