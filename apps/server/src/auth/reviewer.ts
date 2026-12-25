import { normalizeEmail } from "@oa/auth-core";
import { z } from "zod";
import type { Env } from "../env.js";
import { b64urlDecode, b64urlEncode, sameKey } from "../util/crypto.js";
import { utf8Encoder } from "../util/text.js";

/**
 * Dedicated store-reviewer sandbox sign-in (#5661 Deliverable 3).
 *
 * Strictly opt-in and fail-closed: active ONLY when both REVIEWER_LOGIN_EMAIL
 * and a valid PBKDF2-SHA256 REVIEWER_LOGIN_PASSWORD_HASH are configured on a
 * dedicated review sandbox workspace, and NEVER for OWNER_EMAIL or any
 * non-member role. Ordinary installs leave both unset and answer 404.
 */

export const REVIEWER_PBKDF2_ITERATIONS = 100_000;
export const REVIEWER_SALT_MIN_BYTES = 16;
export const REVIEWER_SALT_MAX_BYTES = 48;
export const REVIEWER_KEY_BYTES = 32;
/** Fixed 8-hour browser session for sandbox reviewers (no rolling renewal). */
export const REVIEWER_SESSION_MAX_AGE_S = 8 * 3600;
export const REVIEWER_PASSWORD_MAX_LEN = 256;

const EmailSchema = z.string().email();

export type ParsedReviewerPasswordHash = {
  iterations: number;
  salt: Uint8Array<ArrayBuffer>;
  key: Uint8Array<ArrayBuffer>;
};

export type ReviewerLoginConfig = {
  email: string;
  hash: ParsedReviewerPasswordHash;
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

async function derivePbkdf2(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    utf8Encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt,
      iterations,
    },
    baseKey,
    REVIEWER_KEY_BYTES * 8,
  );
  return new Uint8Array(bits);
}

/**
 * Generates a PBKDF2-SHA256 hash string suitable for REVIEWER_LOGIN_PASSWORD_HASH.
 */
export async function hashReviewerPassword(
  password: string,
  salt?: Uint8Array,
): Promise<string> {
  if (
    typeof password !== "string" ||
    password.length === 0 ||
    password.length > REVIEWER_PASSWORD_MAX_LEN
  ) {
    throw new Error("Invalid reviewer password length");
  }
  const saltBytes = salt
    ? new Uint8Array(salt)
    : crypto.getRandomValues(new Uint8Array(16));
  if (
    saltBytes.length < REVIEWER_SALT_MIN_BYTES ||
    saltBytes.length > REVIEWER_SALT_MAX_BYTES
  ) {
    throw new Error("Invalid salt length");
  }
  const derived = await derivePbkdf2(
    password,
    saltBytes as Uint8Array<ArrayBuffer>,
    REVIEWER_PBKDF2_ITERATIONS,
  );
  return `pbkdf2_sha256$${REVIEWER_PBKDF2_ITERATIONS}$${b64urlEncode(saltBytes)}$${b64urlEncode(derived)}`;
}

/**
 * Constant-time comparison of equal-length byte arrays. Uses Cloudflare Workers'
 * `crypto.subtle.timingSafeEqual` when available and falls back to a fixed-length
 * XOR accumulator for standard Web Crypto runtimes.
 */
function constantTimeBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (x: ArrayBufferView, y: ArrayBufferView) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(a, b);
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] as number) ^ (b[i] as number);
  }
  return diff === 0;
}

/**
 * Returns the validated single-account reviewer login config, or null (fail closed)
 * whenever the feature is unset, partial, malformed, or targets OWNER_EMAIL.
 */
export function reviewerLoginConfig(
  env: Pick<
    Env,
    "REVIEWER_LOGIN_EMAIL" | "REVIEWER_LOGIN_PASSWORD_HASH" | "OWNER_EMAIL"
  >,
): ReviewerLoginConfig | null {
  const rawEmail = env.REVIEWER_LOGIN_EMAIL?.trim();
  const rawHash = env.REVIEWER_LOGIN_PASSWORD_HASH?.trim();
  if (!rawEmail || !rawHash) return null;
  if (!EmailSchema.safeParse(rawEmail).success) return null;
  const email = normalizeEmail(rawEmail);
  if (!email) return null;
  const ownerEmail = env.OWNER_EMAIL
    ? normalizeEmail(env.OWNER_EMAIL.trim())
    : null;
  if (ownerEmail && email === ownerEmail) return null;
  const hash = parseReviewerPasswordHash(rawHash);
  if (!hash) return null;
  return { email, hash };
}

/**
 * Verifies reviewer email and password in constant time. Always executes PBKDF2
 * even when the email does not match so timing never distinguishes unknown
 * emails from wrong passwords.
 */
export async function verifyReviewerCredentials(
  cfg: ReviewerLoginConfig,
  rawEmail: string,
  password: string,
): Promise<boolean> {
  const normalized = normalizeEmail(rawEmail) ?? "";
  const boundedPassword =
    password.length <= REVIEWER_PASSWORD_MAX_LEN ? password : "";
  const passwordLenOk =
    password.length > 0 && password.length <= REVIEWER_PASSWORD_MAX_LEN;
  const [emailOk, derived] = await Promise.all([
    sameKey(normalized, cfg.email),
    derivePbkdf2(boundedPassword, cfg.hash.salt, cfg.hash.iterations),
  ]);
  const keyOk = constantTimeBytesEqual(derived, cfg.hash.key);
  return Boolean((emailOk ? 1 : 0) & (keyOk ? 1 : 0) & (passwordLenOk ? 1 : 0));
}

/**
 * Authoritative eligibility check for the single pre-provisioned reviewer
 * account: active, non-recycled, strictly role === "member" (never owner,
 * admin, or guest), and exact email match against the configured address.
 */
export function isReviewerAccountEligible(
  cfg: ReviewerLoginConfig,
  row: { emailRecycled: boolean; user: { email: string; role: string } },
): boolean {
  return (
    !row.emailRecycled &&
    row.user.role === "member" &&
    normalizeEmail(row.user.email) === cfg.email
  );
}
