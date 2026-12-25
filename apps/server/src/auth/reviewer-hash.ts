import { b64urlDecode, b64urlEncode } from "../util/crypto.js";

export const REVIEWER_PBKDF2_ITERATIONS = 100_000;
export const REVIEWER_SALT_MIN_BYTES = 16;
export const REVIEWER_SALT_MAX_BYTES = 48;
export const REVIEWER_KEY_BYTES = 32;

export type ParsedReviewerPasswordHash = {
  iterations: number;
  salt: Uint8Array<ArrayBuffer>;
  key: Uint8Array<ArrayBuffer>;
};

/**
 * Parses `pbkdf2_sha256$100000$<salt_b64url>$<key_b64url>`.
 * Enforces canonical base64url, 100,000 iterations (Cloudflare Workers Web Crypto
 * ceiling), 16..48-byte salt, and 32-byte derived key. Returns null on any defect.
 */
export function parseReviewerPasswordHash(
  raw: string | undefined,
): ParsedReviewerPasswordHash | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const parts = trimmed.split("$");
  if (parts.length !== 4) return null;
  const [alg, iterRaw, saltB64, keyB64] = parts as [
    string,
    string,
    string,
    string,
  ];
  if (alg !== "pbkdf2_sha256") return null;
  if (!/^[1-9]\d*$/.test(iterRaw)) return null;
  const iterations = Number(iterRaw);
  if (iterations !== REVIEWER_PBKDF2_ITERATIONS) return null;
  const salt = b64urlDecode(saltB64);
  const key = b64urlDecode(keyB64);
  if (
    !salt ||
    !key ||
    salt.length < REVIEWER_SALT_MIN_BYTES ||
    salt.length > REVIEWER_SALT_MAX_BYTES ||
    key.length !== REVIEWER_KEY_BYTES
  ) {
    return null;
  }
  if (b64urlEncode(salt) !== saltB64 || b64urlEncode(key) !== keyB64) {
    return null;
  }
  return { iterations, salt, key };
}
