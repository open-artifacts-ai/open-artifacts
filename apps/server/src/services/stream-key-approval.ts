import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logInfo } from "../log.js";
import { b64urlDecode, b64urlEncode, hmacSign } from "../util/crypto.js";
import { mintStreamKey } from "./stream-keys.js";

/** Request window, then a separate window for the machine's one-time claim. */
export const REQUEST_TTL_MS = 10 * 60_000;
const enc = new TextEncoder();

// ----------------------------------------------------------------- sealing

async function sealKey(env: Env, requestId: string): Promise<CryptoKey> {
  // hmacSign returns base64url of the 32-byte HMAC: decoded, an AES-256 key
  // only the instance secret derives.
  const mac = await hmacSign(
    env.SESSION_SECRET,
    `stream-key-seal:v1:${requestId}`,
  );
  const raw = b64urlDecode(mac);
  if (raw?.length !== 32) throw new Error("seal key derivation");
  return crypto.subtle.importKey("raw", raw.slice(0, 32), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
}

export async function sealToken(
  env: Env,
  requestId: string,
  keyId: string,
  token: string,
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: enc.encode(`${requestId}:${keyId}`),
    },
    await sealKey(env, requestId),
    enc.encode(token),
  );
  return `${b64urlEncode(iv)}.${b64urlEncode(new Uint8Array(ct))}`;
}

export async function openToken(
  env: Env,
  requestId: string,
  keyId: string,
  sealed: string,
): Promise<string | null> {
  const [ivB, ctB] = sealed.split(".");
  const iv = ivB ? b64urlDecode(ivB) : null;
  const ct = ctB ? b64urlDecode(ctB) : null;
  if (!iv || !ct) return null;
  try {
    const pt = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: enc.encode(`${requestId}:${keyId}`),
      },
      await sealKey(env, requestId),
      ct,
    );
    return new TextDecoder().decode(pt);
  } catch {
    return null;
  }
}

export type StreamRequest = {
  id: string;
  userId: string;
  machineId: string;
  streamName: string;
  label: string;
  approvedLabel: string | null;
  createdAt: number;
  expiresAt: number;
  outcome: "pending" | "approved" | "denied" | "failed";
};

/** No credential material leaves the device-code flow. */
export async function streamRequests(
  env: Env,
  userId: string,
  id?: string,
  now = Date.now(),
) {
  return (
    await env.DB.prepare(`select r.id,r.user_id as userId,r.machine_id as machineId,
    r.stream_name as streamName,r.label,r.outcome,r.created_at as createdAt,r.expires_at as expiresAt,
    (select k.label from stream_keys k where k.id=r.key_id and k.user_id=r.user_id) as approvedLabel
    from stream_key_requests r join bus_machines m on m.id=r.machine_id and m.user_id=r.user_id and m.revoked_at is null
    where r.user_id=?1 and ((?2 is null and r.outcome='pending' and r.expires_at>?3) or r.id=?2)`)
      .bind(userId, id ?? null, now)
      .all<StreamRequest>()
  ).results;
}

/** The browser form and the registered effect use the same guarded mutation.
 * Neither returns a token or a key id, even on a retry. */
export async function decideStreamKeyRequest(
  env: Env,
  row: Pick<StreamRequest, "id" | "userId" | "streamName" | "label">,
  approve: boolean,
  label = row.label,
) {
  const now = Date.now();
  if (!approve) {
    const changed =
      await env.DB.prepare(`update stream_key_requests set outcome='denied',decided_at=?3
      where id=?1 and user_id=?2 and outcome='pending' and expires_at>?3`)
        .bind(row.id, row.userId, now)
        .run();
    if (!changed.meta.changes)
      throw new ApiError("conflict", "This request is no longer pending");
    return { outcome: "denied" as const };
  }
  try {
    await mintStreamKey(env, {
      userId: row.userId,
      label,
      streamName: row.streamName,
      approval: {
        requestId: row.id,
        claimMs: REQUEST_TTL_MS,
        seal: (token, keyId) => sealToken(env, row.id, keyId, token),
      },
    });
    logInfo("stream_key_approved");
    return { outcome: "approved" as const };
  } catch (e) {
    if (!(e instanceof ApiError && e.code === "bad_request")) throw e;
    // The token cap ends the device flow without minting anything.
    await env.DB.prepare(`update stream_key_requests set outcome='failed',decided_at=?3
       where id=?1 and user_id=?2 and outcome='pending'`)
      .bind(row.id, row.userId, now)
      .run();
    throw e;
  }
}
