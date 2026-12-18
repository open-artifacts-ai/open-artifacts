// #4453 Slice 2: Apple Push (APNs) delivery to a member's iPhones, next to Web
// Push. Workers-native, no dependency: the provider token is an ES256 JWT
// signed with WebCrypto from the team's .p8 key (PKCS#8 PEM), sent as a bearer
// token to api.push.apple.com (api.sandbox.push.apple.com for a sandbox build).
// Everything here is inert unless `mobile.apns_push` is on AND all four APNS_*
// secrets are set; a missing secret is a logged no-op, never an error in the
// Web Push path.
import {
  MOBILE_APNS_PUSH_FLAG,
  type PushPayload,
  type RuntimeFlags,
} from "@oa/shared";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { runtimeFlags } from "../flags/index.js";
import { appOrigin } from "../http/errors.js";
import { logInfo, logWarn } from "../log.js";
import { getUsers } from "./users.js";
import { b64u } from "./web-push.js";

/**
 * #4579: a device counts only while the token it registered with is active.
 * Null token_id (pre-migration, or a browser) always counts. Revoked or deleted
 * token rows drop out here, so no revoke path needs a hook.
 */
export const APNS_DEVICE_ACTIVE =
  "(d.token_id is null or exists (select 1 from tokens t where t.id = d.token_id and t.revoked_at is null))";

const enc = new TextEncoder();

/** Apple rejects a provider token older than 60 minutes; refresh before 50. */
export const APNS_JWT_REFRESH_MS = 50 * 60_000;
/** A notification Apple holds for an offline phone, as long as Web Push does. */
const TTL_SECONDS = 4 * 3600;
const SEND_TIMEOUT_MS = 8000;

export type ApnsConfig = {
  keyP8: string;
  keyId: string;
  teamId: string;
  bundleId: string;
};

/** The four secrets together, or null: APNs is off unless every one is set. */
export function apnsConfig(
  env: Pick<
    Env,
    "APNS_KEY_P8" | "APNS_KEY_ID" | "APNS_TEAM_ID" | "APNS_BUNDLE_ID"
  >,
): ApnsConfig | null {
  const keyP8 = env.APNS_KEY_P8?.trim();
  const keyId = env.APNS_KEY_ID?.trim();
  const teamId = env.APNS_TEAM_ID?.trim();
  const bundleId = env.APNS_BUNDLE_ID?.trim();
  if (!keyP8 || !keyId || !teamId || !bundleId) return null;
  return { keyP8, keyId, teamId, bundleId };
}

// ------------------------------------------------------------------- JWT

/** One slot per isolate, keyed by the secrets it came from (a rotation misses it). */
let jwtSlot:
  | { id: string; key: CryptoKey; jwt: string; issuedAt: number }
  | undefined;

/** Forgets the cached provider token (a 403 from Apple, or a test). */
export const dropApnsJwt = (): void => {
  jwtSlot = undefined;
};

/** The PKCS#8 DER bytes inside a .p8 PEM. */
function pemBytes(pem: string): Uint8Array<ArrayBuffer> {
  // A secret kept on one line may spell its newlines as a backslash and an n.
  const body = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN [A-Z ]+-----/g, "")
    .replace(/-----END [A-Z ]+-----/g, "")
    .replace(/\s+/g, "");
  return Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
}

/**
 * The provider token: header {alg ES256, kid}, claims {iss: team, iat}. The
 * WebCrypto ECDSA signature is already the raw r||s (JOSE) form, so there is no
 * DER conversion. Cached per isolate and rebuilt once it is 50 minutes old.
 */
export async function apnsJwt(
  cfg: ApnsConfig,
  now = Date.now(),
): Promise<string> {
  const id = `${cfg.keyId}|${cfg.teamId}|${cfg.keyP8}`;
  if (jwtSlot?.id === id && now - jwtSlot.issuedAt < APNS_JWT_REFRESH_MS)
    return jwtSlot.jwt;
  const key =
    jwtSlot?.id === id
      ? jwtSlot.key
      : await crypto.subtle.importKey(
          "pkcs8",
          pemBytes(cfg.keyP8),
          { name: "ECDSA", namedCurve: "P-256" },
          false,
          ["sign"],
        );
  const head = b64u(
    enc.encode(JSON.stringify({ alg: "ES256", kid: cfg.keyId })),
  );
  const claims = b64u(
    enc.encode(
      JSON.stringify({ iss: cfg.teamId, iat: Math.floor(now / 1000) }),
    ),
  );
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      enc.encode(`${head}.${claims}`),
    ),
  );
  const jwt = `${head}.${claims}.${b64u(sig)}`;
  jwtSlot = { id, key, jwt, issuedAt: now };
  return jwt;
}

// ----------------------------------------------------------------- sending

export type ApnsTarget = {
  id: string;
  device_token: string;
  environment: string;
};

/**
 * What came back: `status` and Apple's `reason` code (null on 200), or
 * "failed" (no answer: a network error or timeout) or "off" (APNs is not
 * configured, nothing was sent).
 */
export type ApnsResult =
  | { status: number; reason: string | null }
  | "failed"
  | "off";

export const apnsHost = (environment: string): string =>
  environment === "sandbox"
    ? "api.sandbox.push.apple.com"
    : "api.push.apple.com";

export type ApnsPayload = PushPayload & {
  approval?: { commentId: string; optionId: string; question: string };
};

/** Only the server origin and public enrollment id bind a relative link.
 * No APNs device token, PAT, or cookie travels in the notification. */
export function apnsBody(
  payload: ApnsPayload,
  workspace: string,
  deviceId: string,
): string {
  return JSON.stringify({
    aps: {
      alert: { title: payload.title, body: payload.body },
      sound: "default",
      "thread-id": `${deviceId}:${payload.tag}`,
      ...(payload.approval ? { category: "OA_ASK_APPROVAL" } : {}),
      "mutable-content": 0,
    },
    workspace,
    deviceId,
    url: payload.href,
    ...(payload.approval ? { approval: payload.approval } : {}),
  });
}

/** Apple's reason code from an error body, e.g. {"reason":"BadDeviceToken"}. */
async function reasonOf(r: Response): Promise<string | null> {
  try {
    const j = (await r.json()) as { reason?: unknown };
    return typeof j.reason === "string" ? j.reason.slice(0, 200) : null;
  } catch {
    return null;
  }
}

/**
 * Whether Apple's answer means the token can never work: 410 Unregistered, or a
 * 400 saying the token is bad or belongs to another app. Those rows are
 * deleted; every other answer keeps the row.
 */
export function apnsTokenGone(status: number, reason: string | null): boolean {
  if (status === 410) return true;
  return (
    status === 400 &&
    (reason === "BadDeviceToken" || reason === "DeviceTokenNotForTopic")
  );
}

/**
 * One notification to one device. Never throws. A 403 for the provider token
 * (ExpiredProviderToken, InvalidProviderToken) drops the cached token so the
 * next send signs a fresh one.
 */
export async function sendApns(
  env: Env,
  device: ApnsTarget,
  payload: ApnsPayload,
  now = Date.now(),
): Promise<ApnsResult> {
  const cfg = apnsConfig(env);
  if (!cfg) {
    logInfo("apns_not_configured");
    return "off";
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), SEND_TIMEOUT_MS);
  try {
    const jwt = await apnsJwt(cfg, now);
    const r = await fetch(
      `https://${apnsHost(device.environment)}/3/device/${device.device_token}`,
      {
        method: "POST",
        redirect: "manual",
        signal: ctl.signal,
        headers: {
          authorization: `bearer ${jwt}`,
          "apns-topic": cfg.bundleId,
          "apns-push-type": "alert",
          "apns-priority": "10",
          "apns-expiration": String(Math.floor(now / 1000) + TTL_SECONDS),
          "apns-collapse-id": `${device.id}:${payload.tag}`.slice(0, 64),
          "content-type": "application/json",
        },
        body: apnsBody(payload, appOrigin(env), device.id),
      },
    );
    if (r.ok) return { status: r.status, reason: null };
    const reason = await reasonOf(r);
    if (
      r.status === 403 &&
      (reason === "ExpiredProviderToken" || reason === "InvalidProviderToken")
    ) {
      dropApnsJwt();
      logWarn("apns_provider_token_rejected", undefined, { reason });
    }
    return { status: r.status, reason };
  } catch (e) {
    logWarn("apns_send_failed", e, { device: device.id });
    return "failed";
  } finally {
    clearTimeout(timer);
  }
}

// --------------------------------------------------------- who is eligible

/** `mobile.apns_push` for one member (Quonfig, FLAG_OVERRIDES, compiled false). */
export const apnsFlagOn = (flags: RuntimeFlags): boolean =>
  flags[MOBILE_APNS_PUSH_FLAG] === true;

/**
 * Of `userIds`, the members with an iPhone enrolled for whom APNs is on: the
 * secrets are set and `mobile.apns_push` is on for them. Empty (and no query)
 * when the secrets are missing, so the flag-off and unconfigured paths do
 * exactly what they did before. Never throws.
 */
export async function apnsDeviceUsers(
  env: Env,
  userIds: string[],
): Promise<Set<string>> {
  const out = new Set<string>();
  if (!apnsConfig(env) || userIds.length === 0) return out;
  try {
    // #4579: rows whose token was revoked or deleted are dead; remove them.
    await stmt(
      env.DB,
      `delete from apns_devices as d
       where d.user_id in (select value from json_each(?1))
       and not ${APNS_DEVICE_ACTIVE}`,
    )
      .bind(JSON.stringify([...new Set(userIds)]))
      .run();
    const { results } = await stmt(
      env.DB,
      `select distinct d.user_id as user_id from apns_devices d
       join users u on u.id = d.user_id and u.status = 'active'
       where d.user_id in (select value from json_each(?1))
       and ${APNS_DEVICE_ACTIVE}`,
    )
      .bind(JSON.stringify([...new Set(userIds)]))
      .all<{ user_id: string }>();
    if (results.length === 0) return out;
    const members = await getUsers(
      env,
      results.map((r) => r.user_id),
    );
    for (const r of results) {
      const member = members.get(r.user_id);
      if (member && apnsFlagOn(await runtimeFlags(env, member)))
        out.add(r.user_id);
    }
  } catch (e) {
    logWarn("apns_eligibility_failed", e);
  }
  return out;
}

/**
 * Sends one notification and records what Apple said on the device row (the
 * same last_* columns push_subscriptions keeps). `sent`: Apple took it.
 * `removed`: the token can never work and its row is deleted. Never throws.
 */
export async function sendApnsRecorded(
  env: Env,
  device: ApnsTarget,
  payload: ApnsPayload,
  now = Date.now(),
  purpose: "notification" | "test" = "notification",
): Promise<{ sent: boolean; removed: boolean }> {
  const r = await sendApns(env, device, payload, now);
  if (r === "off" || r === "failed") return { sent: false, removed: false };
  if (r.reason === null && r.status >= 200 && r.status < 300) {
    // #4941: this clock also throttles the member's browsers. A test must
    // neither start a bundle nor overwrite an existing real send.
    await stmt(
      env.DB,
      "update apns_devices set last_sent_at = coalesce(?1, last_sent_at), last_provider_status = ?2, last_provider_reason = null where id = ?3",
    )
      .bind(purpose === "test" ? null : now, r.status, device.id)
      .run();
    return { sent: true, removed: false };
  }
  logWarn("apns_send_refused", undefined, {
    device: device.id,
    status: r.status,
    reason: r.reason,
  });
  if (apnsTokenGone(r.status, r.reason)) {
    await stmt(env.DB, "delete from apns_devices where id = ?1")
      .bind(device.id)
      .run();
    return { sent: false, removed: true };
  }
  // 429, 5xx, a refused provider token and the rest: keep the row, show why.
  await stmt(
    env.DB,
    "update apns_devices set last_provider_status = ?1, last_provider_reason = ?2 where id = ?3",
  )
    .bind(r.status, r.reason, device.id)
    .run();
  return { sent: false, removed: false };
}

/** A member's iPhones for a send: empty unless APNs is on for them. */
export async function apnsTargets(
  env: Env,
  userId: string,
): Promise<ApnsTarget[]> {
  if (!(await apnsDeviceUsers(env, [userId])).has(userId)) return [];
  const { results } = await stmt(
    env.DB,
    `select id, device_token, environment from apns_devices d where d.user_id = ?1 and ${APNS_DEVICE_ACTIVE} order by created_at, id`,
  )
    .bind(userId)
    .all<ApnsTarget>();
  return results;
}
