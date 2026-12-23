import type { ByokProvider } from "@oa/shared";
import { authConfig } from "../auth/config.js";
import { byokKey, MIN_BYOK_KEY_LENGTH } from "../auth/keys.js";
import type { Env } from "../env.js";
import { BoundedMemo } from "../util/bounded-memo.js";
import { b64urlDecode, b64urlEncode, hmacSign } from "../util/crypto.js";

// A workspace's own model key at rest (#5711), sealed the way
// directory/crypto.ts seals the directory token: AES-256-GCM under a key
// derived from BYOK_ENCRYPTION_KEY, a random 96-bit IV per seal, format
// `<version>.<base64url(iv || ciphertext)>`. The additional data names the
// install, the scope, the provider, the endpoint and the key version, so a
// sealed key moved to another install or row, or pointed at another endpoint,
// never opens. Nothing here is ever logged, and no error carries a value.

const enc = new TextEncoder();
const dec = new TextDecoder();
const IV_BYTES = 12;
const VERSION_RE = /^[A-Za-z0-9_-]{1,16}$/;

/** What a sealed key belongs to. It opens for exactly this and nothing else. */
export type ByokContext = {
  scopeOwner: string;
  provider: ByokProvider;
  endpoint: string;
};
type VersionedKey = { version: string; secret: string };

const versioned = (
  secret: string | undefined,
  version: string | undefined,
): VersionedKey | null => {
  const v = version?.trim() || "1";
  return secret && secret.length >= MIN_BYOK_KEY_LENGTH && VERSION_RE.test(v)
    ? { version: v, secret }
    : null;
};
const currentKey = (env: Env) =>
  versioned(env.BYOK_ENCRYPTION_KEY, env.BYOK_ENCRYPTION_KEY_VERSION);

/** Whether this server can seal a key at all. */
export const byokStorageReady = (env: Env): boolean => currentKey(env) !== null;

const previousKey = (env: Env) =>
  versioned(
    env.BYOK_ENCRYPTION_KEY_PREVIOUS,
    env.BYOK_ENCRYPTION_KEY_PREVIOUS_VERSION,
  );

/** The versions a rotation under way moves between, or null when none is. */
export function byokRotation(env: Env): { from: string; to: string } | null {
  const [from, to] = [previousKey(env)?.version, currentKey(env)?.version];
  return from && to && from !== to ? { from, to } : null;
}

function required(env: Env): VersionedKey {
  const k = currentKey(env);
  if (!k) throw new Error("byok: no encryption key");
  return k;
}

/** JSON, so no field can run into the next one. */
const additionalData = (env: Env, ctx: ByokContext, version: string) =>
  enc.encode(
    JSON.stringify([
      "oa:byok",
      authConfig(env).installKey,
      ctx.scopeOwner,
      ctx.provider,
      ctx.endpoint,
      version,
    ]),
  );

const aesKeys = new BoundedMemo<CryptoKey>();
async function aesKey(secret: string): Promise<CryptoKey> {
  const raw = await byokKey(secret, "oa:byok");
  const hit = aesKeys.get(raw);
  if (hit) return hit;
  const k = await crypto.subtle.importKey(
    "raw",
    b64urlDecode(raw) ?? new Uint8Array(),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );
  aesKeys.set(raw, k);
  return k;
}

export type SealedByokKey = { ciphertext: string; version: string };

export async function sealByokKey(
  env: Env,
  ctx: ByokContext,
  apiKey: string,
): Promise<SealedByokKey> {
  const { version, secret } = required(env);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: additionalData(env, ctx, version) },
    await aesKey(secret),
    enc.encode(apiKey),
  );
  const out = new Uint8Array(IV_BYTES + ct.byteLength);
  out.set(iv);
  out.set(new Uint8Array(ct), IV_BYTES);
  return { ciphertext: `${version}.${b64urlEncode(out)}`, version };
}

/**
 * Opens a sealed key under the current version or the one before it. Throws
 * one plain error on any mismatch: another install, scope, provider, endpoint
 * or version, a changed value, or no key.
 */
export async function openByokKey(
  env: Env,
  ctx: ByokContext,
  ciphertext: string,
): Promise<string> {
  const unreadable = () => new Error("byok: unreadable");
  const dot = ciphertext.indexOf(".");
  const version = ciphertext.slice(0, Math.max(dot, 0));
  const key = [currentKey(env), previousKey(env)].find(
    (k) => k?.version === version,
  );
  const raw = b64urlDecode(ciphertext.slice(dot + 1));
  if (!key || !raw || raw.length <= IV_BYTES) throw unreadable();
  try {
    return dec.decode(
      await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: raw.slice(0, IV_BYTES),
          additionalData: additionalData(env, ctx, version),
        },
        await aesKey(key.secret),
        raw.slice(IV_BYTES),
      ),
    );
  } catch {
    throw unreadable();
  }
}

/** A keyed digest of a change, the submitted key included, for its passkey prompt. */
export async function byokDigest(env: Env, change: unknown): Promise<string> {
  const { secret } = required(env);
  return hmacSign(
    await byokKey(secret, "oa:byok-confirm"),
    JSON.stringify(change),
  );
}
