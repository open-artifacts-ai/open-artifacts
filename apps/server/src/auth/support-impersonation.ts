import {
  AUTH,
  isId,
  R,
  SUPPORT_ACCESS_IMPERSONATION_MAX_MINUTES,
} from "@oa/shared";
import type { Env } from "../env.js";
import {
  b64urlDecode,
  b64urlEncode,
  hmacSign,
  hmacVerify,
} from "../util/crypto.js";
import { utf8Decoder, utf8Encoder } from "../util/text.js";
import { deriveKey } from "./keys.js";

/**
 * Signed payload carried by the dedicated read-only support impersonation
 * cookie (`__Host-oa_support_session` / `oa_support_session`).
 *
 * Security invariants (open-artifacts-cloud#1132):
 * - Signed exclusively with HKDF label `oa:support-impersonation` (NEVER `oa:session`).
 * - Short-lived (15-30 min TTL), strictly non-rolling and non-extendable.
 * - Cross-checked against D1 `support_access_grants` (`status = 'live'`,
 *   unrevoked, unended, unexpired) and `users.session_epoch` on EVERY request.
 */
export interface SupportImpersonationTokenPayload {
  /** Version marker. */
  v: 1;
  /** Unique impersonation session ID (matches support_access_grants.impersonation_sid). */
  sid: string;
  /** Grant row ID (matches support_access_grants.id). */
  gid: string;
  /** Impersonated user ID. */
  uid: string;
  /** Operator identifier (audited; shown in Me.auth.impersonatedBy). */
  op: string;
  /** Issued-at timestamp (ms). */
  iat: number;
  /** Hard expiry timestamp (ms, never extended). */
  exp: number;
  /** Impersonated user's session_epoch at mint time. */
  e: number;
  /** Read-only sentinel. */
  ro: 1;
}

export interface ImpersonationContext {
  grantId: string;
  sid: string;
  userId: string;
  operator: string;
  expiresAt: number;
}

const MAX_COOKIE_LEN = 1024;
const MAX_TTL_MS = SUPPORT_ACCESS_IMPERSONATION_MAX_MINUTES * 60_000;

export function supportSessionCookieName(
  env: Pick<Env, "ENVIRONMENT">,
): string {
  return env.ENVIRONMENT === "dev"
    ? "oa_support_session"
    : "__Host-oa_support_session";
}

const cookieAttrs = (env: Pick<Env, "ENVIRONMENT">) =>
  env.ENVIRONMENT === "dev"
    ? "HttpOnly; SameSite=Lax; Path=/"
    : "HttpOnly; Secure; SameSite=Lax; Path=/";

export function supportSessionCookie(
  value: string,
  env: Pick<Env, "ENVIRONMENT">,
  maxAgeS: number,
): string {
  const clamped = Math.max(
    1,
    Math.min(
      Math.floor(maxAgeS),
      SUPPORT_ACCESS_IMPERSONATION_MAX_MINUTES * 60,
    ),
  );
  return `${supportSessionCookieName(env)}=${value}; ${cookieAttrs(env)}; Max-Age=${clamped}`;
}

export function clearSupportSessionCookie(
  env: Pick<Env, "ENVIRONMENT">,
): string {
  return `${supportSessionCookieName(env)}=; ${cookieAttrs(env)}; Max-Age=0`;
}

export async function signSupportImpersonationToken(
  env: Pick<Env, "SESSION_SECRET">,
  payload: SupportImpersonationTokenPayload,
): Promise<string> {
  if (!isId(payload.uid) || !payload.sid || !payload.gid) {
    throw new Error("invalid support impersonation token payload");
  }
  const key = await deriveKey(env, "oa:support-impersonation");
  const encoded = b64urlEncode(utf8Encoder.encode(JSON.stringify(payload)));
  return `${encoded}.${await hmacSign(key, encoded)}`;
}

export async function verifySupportImpersonationToken(
  env: Pick<Env, "SESSION_SECRET">,
  cookieValue: string | undefined,
  now = Date.now(),
): Promise<SupportImpersonationTokenPayload | null> {
  if (!cookieValue || cookieValue.length > MAX_COOKIE_LEN) return null;
  try {
    const parts = cookieValue.split(".");
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts as [string, string];
    const key = await deriveKey(env, "oa:support-impersonation");
    if (!(await hmacVerify(key, encoded, sig))) return null;
    const raw = b64urlDecode(encoded);
    if (!raw) return null;
    const p = JSON.parse(
      utf8Decoder.decode(raw),
    ) as Partial<SupportImpersonationTokenPayload> | null;
    if (
      !p ||
      p.v !== 1 ||
      p.ro !== 1 ||
      typeof p.sid !== "string" ||
      p.sid.length === 0 ||
      typeof p.gid !== "string" ||
      p.gid.length === 0 ||
      typeof p.uid !== "string" ||
      !isId(p.uid) ||
      typeof p.op !== "string" ||
      p.op.length === 0 ||
      typeof p.iat !== "number" ||
      !Number.isFinite(p.iat) ||
      typeof p.exp !== "number" ||
      !Number.isFinite(p.exp) ||
      p.exp <= now ||
      p.exp - p.iat <= 0 ||
      p.exp - p.iat > MAX_TTL_MS + 1_000 ||
      typeof p.e !== "number" ||
      !Number.isSafeInteger(p.e) ||
      p.e < 0
    ) {
      return null;
    }
    return p as SupportImpersonationTokenPayload;
  } catch {
    return null;
  }
}

/**
 * The ONLY mutating routes permitted while viewing in read-only support
 * impersonation: exiting the impersonation session or signing out.
 */
const ALLOWED_IMPERSONATION_MUTATIONS: ReadonlySet<string> = new Set([
  `POST ${R.supportAccessExit}`,
  `POST ${AUTH.logout}`,
]);

/**
 * Sensitive GET/HEAD route patterns explicitly blocked during read-only support
 * impersonation (403 read_only_impersonation): auth/sign-in, MFA/passkeys,
 * PATs/tokens, OAuth clients, billing/referrals/credits, BYOK/connectors,
 * shares/xshare/transfers, audit exports, PDF/doc/storage downloads, bus/streams,
 * capture/push/directory/github integrations, and support-access controls.
 */
const BLOCKED_IMPERSONATION_READ_PATTERNS: readonly RegExp[] = [
  /^\/auth\//,
  /^\/oauth(\/|$)/,
  /^\/bus(\/|$)/,
  /^\/mcp(\/|$)/,
  /^\/memory\/mcp(\/|$)/,
  /^\/api\/v1\/me\/sign-in-methods(\/|$)/,
  /^\/api\/v1\/me\/support-access(\/|$)/,
  /^\/api\/v1\/me\/push(\/|$)/,
  /^\/api\/v1\/me\/ai-credits(\/|$)/,
  /^\/api\/v1\/me\/system-asks(\/|$)/,
  /^\/api\/v1\/me\/agent-asks(\/|$)/,
  /^\/api\/v1\/me\/agent-requests(\/|$)/,
  /^\/api\/v1\/me\/agent-listens(\/|$)/,
  /^\/api\/v1\/passkeys(\/|$)/,
  /^\/api\/v1\/tokens(\/|$)/,
  /^\/api\/v1\/oauth-clients(\/|$)/,
  /^\/api\/v1\/billing(\/|$)/,
  /^\/api\/v1\/referrals(\/|$)/,
  /^\/api\/v1\/ai\/byok(\/|$)/,
  /^\/api\/v1\/ai\/connectors(\/|$)/,
  /^\/api\/v1\/ai\/github-reads(\/|$)/,
  /^\/api\/v1\/ai\/pdf(\/|$)/,
  /^\/api\/v1\/capture(\/|$)/,
  /^\/api\/v1\/directory(\/|$)/,
  /^\/api\/v1\/integrations\/github(\/|$)/,
  /^\/api\/v1\/settings\/login(\/|$)/,
  /^\/api\/v1\/settings\/early-access(\/|$)/,
  /^\/api\/v1\/audit(\/|$)/,
  /^\/api\/v1\/bus(\/|$)/,
  /^\/api\/v1\/streams(\/|$)/,
  /^\/api\/v1\/desktop(\/|$)/,
  /^\/api\/v1\/xshare(\/|$)/,
  /^\/api\/v1\/sites(\/|$)/,
  /^\/api\/v1\/memory\/proposals(\/|$)/,
  /^\/api\/v1\/members\/[^/]+\/transfer$/,
  /^\/api\/v1\/artifacts\/[^/]+\/shares(\/|$)/,
  /^\/api\/v1\/folders\/[^/]+\/shares(\/|$)/,
  /^\/api\/v1\/artifacts\/[^/]+\/pdf\/download$/,
  /^\/api\/v1\/artifacts\/[^/]+\/doc\/state$/,
  /^\/api\/v1\/artifacts\/[^/]+\/inline-edit\/ws$/,
  /^\/api\/v1\/artifacts\/[^/]+\/storage(\/|$)/,
  /^\/api\/v1\/artifacts\/[^/]+\/signatures(\/|$)/,
  /^\/api\/v1\/artifacts\/[^/]+\/streams(\/|$)/,
  /^\/api\/v1\/artifacts\/[^/]+\/agent-actions(\/|$)/,
];

/**
 * Central route-policy predicate for read-only support impersonation.
 * Returns `true` when the request MUST be hard-blocked with
 * `403 read_only_impersonation`.
 */
export function isImpersonationRouteBlocked(
  method: string,
  routePath: string,
): boolean {
  const m = method.toUpperCase();
  const routeKey = `${m} ${routePath}`;
  if (m !== "GET" && m !== "HEAD" && m !== "OPTIONS") {
    return !ALLOWED_IMPERSONATION_MUTATIONS.has(routeKey);
  }
  return BLOCKED_IMPERSONATION_READ_PATTERNS.some((re) => re.test(routePath));
}
