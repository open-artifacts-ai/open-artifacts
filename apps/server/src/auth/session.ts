import { isId, type SessionPayload } from "@oa/shared";
import type { Env } from "../env.js";
import {
  b64urlDecode,
  b64urlEncode,
  hmacSign,
  hmacVerify,
} from "../util/crypto.js";
import { utf8Decoder, utf8Encoder } from "../util/text.js";
import { authConfig } from "./config.js";
import { cookieKeys } from "./keys.js";
import { isLinkOnlyProvider, providerGeneration } from "./provider-sessions.js";

/**
 * The __Host-oa_session payload (#359 SessionPayload): uid, exp, iat (ms),
 * p (how they signed in), t (verified tenant: Google hd, or the email domain
 * of a domain-code session), e (users.session_epoch at issue). Signed with
 * deriveKey("oa:session"). Cookies from before P2 ({ uid, exp }, raw
 * SESSION_SECRET) read as p "access", e 0 until LEGACY_KEY_UNTIL.
 */
export type Session = SessionPayload;
export type SessionProvider = Session["p"];

export const GUEST_MAX_AGE_S = 86_400;
export const MAX_AGE_S = 7 * 86400;
const MAX_COOKIE_LEN = 1024;
const PROVIDERS: readonly SessionProvider[] = [
  "access",
  "google",
  "microsoft",
  "github",
  "apple",
  "code",
  "dev",
  "test",
];

export async function signSession(
  env: Env,
  uid: string,
  now = Date.now(),
  opts: {
    /** Required: a session that does not name its provider can't be audited. */
    provider: SessionProvider;
    /**
     * Required: the user's session_epoch at sign-in (users.session_epoch).
     * A default of 0 silently produced dead cookies after any epoch bump
     * (deactivation, role change, sync) and looped Access users on 401.
     */
    epoch: number;
    /** Generation already checked by the atomic link insert. A concurrent toggle invalidates it. */
    linkGeneration?: string;
    tenant?: string;
    /** The verified token hd (SessionPayload.h); proof only, never access. */
    hd?: string;
    maxAgeS?: number;
    /**
     * When a forced re-authentication happened (ms): Google's auth_time after
     * max_age=0 (P3 T18 break-glass), an Access sign-in asked for with
     * prompt=login, or an email code sign-in (#1372). Absent otherwise.
     */
    authAt?: number;
    /** SessionPayload.m: a code session of an owner, admin or member row (#3184). */
    rowCode?: boolean;
  },
): Promise<string> {
  if (!isId(uid)) throw new Error("invalid uid");
  const { key } = await cookieKeys(env, "oa:session", now);
  if (isLinkOnlyProvider(opts.provider) && !authConfig(env)[opts.provider])
    throw new Error("Sign-in method is disabled");
  const generation = isLinkOnlyProvider(opts.provider)
    ? (opts.linkGeneration ?? (await providerGeneration(env, opts.provider)))
    : null;
  if (isLinkOnlyProvider(opts.provider) && !generation)
    throw new Error("Sign-in method is disabled");
  const payload: Session = {
    ...(generation ? { g: generation } : {}),
    uid,
    exp: now + (opts.maxAgeS ?? MAX_AGE_S) * 1000,
    iat: now,
    p: opts.provider,
    ...(opts.tenant ? { t: opts.tenant } : {}),
    ...(opts.provider === "google" && opts.hd
      ? { h: opts.hd.toLowerCase() }
      : {}),
    e: opts.epoch,
    ...(opts.authAt !== undefined ? { a: opts.authAt } : {}),
    ...(opts.rowCode ? { m: 1 as const } : {}),
  };
  const p = b64urlEncode(utf8Encoder.encode(JSON.stringify(payload)));
  return `${p}.${await hmacSign(key, p)}`;
}

async function verified(
  env: Env,
  p: string,
  sig: string,
  now: number,
): Promise<boolean> {
  const { key, legacy } = await cookieKeys(env, "oa:session", now);
  if (await hmacVerify(key, p, sig)) return true;
  return legacy !== null && hmacVerify(legacy, p, sig);
}

/** Standalone consumers also need current provider revocation state. */
export async function readSession(
  env: Env,
  cookieValue: string | undefined,
  now = Date.now(),
): Promise<Session | null> {
  const session = await readSignedSession(env, cookieValue, now);
  return session && (await sessionGenerationValid(env, session))
    ? session
    : null;
}

export async function sessionGenerationValid(
  env: Env,
  session: Session,
): Promise<boolean> {
  if (!isLinkOnlyProvider(session.p)) return true;
  if (!authConfig(env)[session.p]) return false;
  try {
    return (
      typeof session.g === "string" &&
      session.g === (await providerGeneration(env, session.p))
    );
  } catch {
    return false;
  }
}

/** Signature, expiry and claims only. Middleware checks live policy in sessionStillValid. */
export async function readSignedSession(
  env: Env,
  cookieValue: string | undefined,
  now = Date.now(),
): Promise<Session | null> {
  if (!cookieValue || cookieValue.length > MAX_COOKIE_LEN) return null;
  try {
    const parts = cookieValue.split(".");
    if (parts.length !== 2) return null;
    const [p, sig] = parts as [string, string];
    if (!(await verified(env, p, sig, now))) return null;
    const raw = b64urlDecode(p);
    if (!raw) return null;
    const s = JSON.parse(utf8Decoder.decode(raw)) as Partial<Session> | null;
    if (!s || typeof s.uid !== "string" || !isId(s.uid)) return null;
    if (typeof s.exp !== "number" || !Number.isFinite(s.exp) || s.exp <= now)
      return null;
    const prov = s.p ?? "access";
    if (!PROVIDERS.includes(prov)) return null;
    if (s.t !== undefined && typeof s.t !== "string") return null;
    if (s.h !== undefined && typeof s.h !== "string") return null;
    if (isLinkOnlyProvider(prov) && typeof s.g !== "string") return null;
    const e = s.e ?? 0;
    if (!Number.isSafeInteger(e) || e < 0) return null;
    const iat =
      typeof s.iat === "number" && Number.isFinite(s.iat)
        ? s.iat
        : s.exp - MAX_AGE_S * 1000;
    const a = typeof s.a === "number" && Number.isFinite(s.a) ? s.a : undefined;
    if (s.m !== undefined && s.m !== 1) return null;
    return {
      uid: s.uid,
      exp: s.exp,
      iat,
      p: prov,
      ...(isLinkOnlyProvider(prov) ? { g: s.g } : {}),
      ...(s.t !== undefined ? { t: s.t } : {}),
      ...(prov === "google" && s.h !== undefined ? { h: s.h } : {}),
      e,
      ...(a !== undefined ? { a } : {}),
      ...(s.m === 1 ? { m: 1 as const } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * The session cookie name. Outside dev it is `__Host-` prefixed: browsers only
 * store such a cookie when this exact host sets it with Secure, Path=/ and no
 * Domain, so a sibling or parent-domain host cannot plant or overwrite a
 * session (cookie tossing / session fixation). Dev over http uses the plain
 * name. Every read, write and clear goes through this.
 */
export function sessionCookieName(env: Pick<Env, "ENVIRONMENT">): string {
  return env.ENVIRONMENT === "dev" ? "oa_session" : "__Host-oa_session";
}

const attrs = (env: Pick<Env, "ENVIRONMENT">) =>
  env.ENVIRONMENT === "dev"
    ? "HttpOnly; SameSite=Lax; Path=/"
    : "HttpOnly; Secure; SameSite=Lax; Path=/";

export function sessionCookie(
  value: string,
  env: Pick<Env, "ENVIRONMENT">,
  maxAgeS = MAX_AGE_S,
): string {
  return `${sessionCookieName(env)}=${value}; ${attrs(env)}; Max-Age=${maxAgeS}`;
}

export function clearSessionCookie(env: Pick<Env, "ENVIRONMENT">): string {
  return `${sessionCookieName(env)}=; ${attrs(env)}; Max-Age=0`;
}
