import { inDomains, normalizeEmail } from "@oa/auth-core";
import {
  AUTH,
  CODE_POLICY,
  CodeRequestSchema,
  type CodeVerifyFailureDetails,
  CodeVerifySchema,
  type Member,
  newId,
  type RateKey,
} from "@oa/shared";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { logAuth } from "../auth/audit.js";
import { callerOf, capOfCaller } from "../auth/authz.js";
import {
  type CodeIntent,
  matchesLink,
  sameCodeIntent,
} from "../auth/code-intent.js";
import {
  codesKey,
  deliverCode,
  emailKey,
  errorClass,
  logCodeRefused,
  logCodeSend,
  takeRequestSlot,
  verifyCode,
} from "../auth/codes.js";
import { authConfig, type IdentityProvider } from "../auth/config.js";
import { safeNext } from "../auth/oidc.js";
import { isGuestRole, isMemberRole, isOwnerRole } from "../auth/policy.js";
import {
  isLinkOnlyProvider,
  providerGeneration,
  providerGenerationKey,
} from "../auth/provider-sessions.js";
import type { VerifiedIdentity } from "../auth/providers/types.js";
import {
  GUEST_MAX_AGE_S,
  sessionCookie,
  signSession,
} from "../auth/session.js";
import { requireTurnstile } from "../auth/turnstile.js";
import { stmt } from "../db/stmt.js";
import { ApiError, appOrigin, errorJson } from "../http/errors.js";
import { type AppEnv, CSRF_HEADER, execCtx } from "../http/middleware.js";
import { seedWelcomeAfter } from "../http/seed-welcome.js";
import { inviteAcceptAudit, signInAudit } from "../services/audit.js";
import { directoryAllowsLinkedSignIn } from "../services/directory.js";
import { codeEligibility, linkEligibility } from "../services/identity.js";
import { pendingInvite, v10Screens } from "../services/invite-page.js";
import { HOSTED_FIELDS, hostedFields } from "../services/members.js";
import {
  readSeatLimit,
  SEAT_OK_SQL,
  seatLimitAllows,
  seatLimitRefused,
} from "../services/seat-limit.js";
import {
  getUserWithEpoch,
  insertBootstrapOwner,
  insertJoiningMember,
  insertSharedGuest,
  insertUser,
  inviteLoginName,
} from "../services/users.js";
import { forgetTestOtp, noteTestOtp } from "../test-hooks/index.js";
import {
  b64urlDecode,
  b64urlEncode,
  hmacSign,
  hmacVerify,
} from "../util/crypto.js";
import { utf8Decoder, utf8Encoder } from "../util/text.js";
import type { AppType } from "./index.js";

// Emailed-code sign-in (#359 AUTH.codeRequest / AUTH.codeVerify). JSON only;
// the SPA at SIGN_IN_PAGE owns the forms.

// `false` in release builds (build-flags.d.ts): no reference to test-hooks/.
const forgetOtp =
  typeof __OA_TEST_HOOKS_ALLOWED__ !== "undefined" &&
  __OA_TEST_HOOKS_ALLOWED__ === true &&
  forgetTestOtp;
const noteOtp =
  typeof __OA_TEST_HOOKS_ALLOWED__ !== "undefined" &&
  __OA_TEST_HOOKS_ALLOWED__ === true &&
  noteTestOtp;

const MAX_COOKIE_LEN = 1024;
/** A longer `next` becomes "/" (and a shorter one too when the cookie would pass MAX_COOKIE_LEN). */
const MAX_PENDING_NEXT = 512;

/**
 * The pending code, in this browser only: { ek, ee, rid, next, exp, f }.
 * `ee` is the address sealed (AES-GCM, oa:code-email key, `ek` as AAD), never
 * plaintext; the UI shows the 202's maskedEmail. `f` counts failed tries for
 * the 401 wording (the server-side limit is the row's attempts). Signed with
 * the code-cookie key (codesKey).
 */
type Pending = CodeIntent & {
  ek: string;
  ee: string;
  rid: string;
  next: string;
  exp: number;
  f: number;
};

/** Binds a pending link code to one link: a keyed hash of provider and subject. */
const LINK_BINDING = (l: { p: string; s: string }) =>
  `oa:link-binding\0${l.p}\0${l.s}`;
const linkBinding = async (c: Context<AppEnv>, l: { p: string; s: string }) =>
  hmacSign(await codesKey(c.env, "oa:glink-cookie"), LINK_BINDING(l));
/**
 * The Google link, in this browser only (#2590 G2): a first Google login that
 * admit() refused with needs_code (weak evidence for its address). { ek, ee,
 * exp, k }: `ee` seals { s: sub, e: email, h: hd, n: name, p: provider }
 * (AES-GCM, `ek` as AAD). A code requested for exactly this address, and
 * verified, links `s` to the row (or makes the guest row) and signs in with
 * that provider. Same signing key and lifetime as the pending code; a
 * cookie, so another browser can't use it.
 */
type Link = { ek: string; ee: string; exp: number; k: "gl" };
type LinkValue = {
  generation?: string;
  s: string;
  e: string;
  h: string | null;
  n: string | null;
  /** The provider of `s` (#3087). Absent (a cookie sealed before it): google. */
  p: LinkProvider;
  /** Apple "Hide my email" relay: user may supply their real address to confirm (#3087). */
  relay?: true;
};
/**
 * Providers a link cookie may carry: every identity provider but Access
 * (which has no identities rows). Each is a session provider too.
 */
type LinkProvider = Exclude<IdentityProvider, "access">;
const LINK_PROVIDERS: readonly string[] = [
  "google",
  "microsoft",
  "github",
  "apple",
] satisfies LinkProvider[];

const aesKey = async (c: Context<AppEnv>) =>
  crypto.subtle.importKey(
    "raw",
    b64urlDecode(await codesKey(c.env, "oa:code-email")) ?? new Uint8Array(),
    "AES-GCM",
    false,
    ["encrypt", "decrypt"],
  );

async function sealEmail(c: Context<AppEnv>, email: string, ek: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: utf8Encoder.encode(ek) },
    await aesKey(c),
    utf8Encoder.encode(email),
  );
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv);
  out.set(new Uint8Array(ct), 12);
  return b64urlEncode(out);
}

async function openEmail(c: Context<AppEnv>, p: Pending) {
  const raw = b64urlDecode(p.ee);
  if (!raw || raw.length <= 12) return null;
  try {
    const pt = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: raw.slice(0, 12),
        additionalData: utf8Encoder.encode(p.ek),
      },
      await aesKey(c),
      raw.slice(12),
    );
    return utf8Decoder.decode(pt);
  } catch {
    return null;
  }
}

const cookieName = (c: Context<AppEnv>) =>
  c.env.ENVIRONMENT === "dev" ? "oa_code" : "__Host-oa_code";
const linkCookieName = (c: Context<AppEnv>) =>
  c.env.ENVIRONMENT === "dev" ? "oa_glink" : "__Host-oa_glink";
const cookieAttrs = (c: Context<AppEnv>) =>
  c.env.ENVIRONMENT === "dev"
    ? "HttpOnly; SameSite=Lax; Path=/"
    : "HttpOnly; Secure; SameSite=Lax; Path=/";

/**
 * The Set-Cookie line. A value past MAX_COOKIE_LEN (readPending refuses it)
 * drops `next` to "/" instead (review item 36b: a 512-byte next plus a long
 * address).
 */
async function pendingCookie(c: Context<AppEnv>, p: Pending): Promise<string> {
  const v = b64urlEncode(utf8Encoder.encode(JSON.stringify(p)));
  const sig = await hmacSign(await codesKey(c.env, "oa:code-cookie"), v);
  if (v.length + 1 + sig.length > MAX_COOKIE_LEN && p.next !== "/")
    return pendingCookie(c, { ...p, next: "/" });
  const maxAge = Math.max(0, Math.ceil((p.exp - Date.now()) / 1000));
  return `${cookieName(c)}=${v}.${sig}; ${cookieAttrs(c)}; Max-Age=${maxAge}`;
}
const clearPending = (c: Context<AppEnv>) =>
  `${cookieName(c)}=; ${cookieAttrs(c)}; Max-Age=0`;

async function readPending(c: Context<AppEnv>): Promise<Pending | null> {
  const raw = getCookie(c, cookieName(c));
  if (!raw || raw.length > MAX_COOKIE_LEN) return null;
  const [v, sig, extra] = raw.split(".");
  if (!v || !sig || extra !== undefined) return null;
  if (!(await hmacVerify(await codesKey(c.env, "oa:code-cookie"), v, sig)))
    return null;
  try {
    const bytes = b64urlDecode(v);
    if (!bytes) return null;
    const p = JSON.parse(utf8Decoder.decode(bytes)) as Partial<Pending>;
    if (
      typeof p.ek !== "string" ||
      typeof p.ee !== "string" ||
      typeof p.rid !== "string" ||
      typeof p.next !== "string" ||
      typeof p.exp !== "number" ||
      typeof p.f !== "number" ||
      (p.lk !== undefined && p.lk !== 1) ||
      (p.lk === undefined && p.lb !== undefined) ||
      (p.lb !== undefined && typeof p.lb !== "string")
    )
      return null;
    return p as Pending;
  } catch {
    return null;
  }
}

/**
 * The Set-Cookie line for a Google link (the Google callback sets it before
 * sending the person to ask for a code), or null where codes can't run.
 */
export async function linkSetCookie(
  c: Context<AppEnv>,
  v: VerifiedIdentity,
): Promise<string | null> {
  const cfg = authConfig(c.env);
  if (!cfg.emailCodes || v.provider === "access" || v.emailVerified !== true)
    return null;
  if (!cfg[v.provider]) return null;
  const email = normalizeEmail(v.email);
  if (!email) return null;
  try {
    const generation =
      v.provider === "google"
        ? null
        : await providerGeneration(c.env, v.provider);
    if (v.provider !== "google" && !generation) return null;
    const ek = await emailKey(c.env, email);
    const body: LinkValue = {
      s: v.subject,
      ...(generation ? { generation } : {}),
      e: email,
      h: v.provider === "google" ? (v.hd ?? v.tenant) : null,
      n: v.name,
      p: v.provider,
      ...(v.provider === "apple" && v.privateEmail
        ? { relay: true as const }
        : {}),
    };
    const p: Link = {
      ek,
      ee: await sealEmail(c, JSON.stringify(body), ek),
      exp: Date.now() + CODE_POLICY.ttlSec * 1000,
      k: "gl",
    };
    const val = b64urlEncode(utf8Encoder.encode(JSON.stringify(p)));
    const sig = await hmacSign(await codesKey(c.env, "oa:glink-cookie"), val);
    if (val.length + 1 + sig.length > MAX_COOKIE_LEN) return null;
    const maxAge = CODE_POLICY.ttlSec;
    return `${linkCookieName(c)}=${val}.${sig}; ${cookieAttrs(c)}; Max-Age=${maxAge}`;
  } catch {
    return null;
  }
}
export const clearLink = (c: Context<AppEnv>) =>
  `${linkCookieName(c)}=; ${cookieAttrs(c)}; Max-Age=0`;

async function readLink(c: Context<AppEnv>): Promise<LinkValue | null> {
  const raw = getCookie(c, linkCookieName(c));
  if (!raw || raw.length > MAX_COOKIE_LEN) return null;
  const [v, sig, extra] = raw.split(".");
  if (!v || !sig || extra !== undefined) return null;
  try {
    if (!(await hmacVerify(await codesKey(c.env, "oa:glink-cookie"), v, sig)))
      return null;
    const bytes = b64urlDecode(v);
    if (!bytes) return null;
    const p = JSON.parse(utf8Decoder.decode(bytes)) as Partial<Link>;
    if (
      p.k !== "gl" ||
      typeof p.ek !== "string" ||
      typeof p.ee !== "string" ||
      typeof p.exp !== "number" ||
      Date.now() > p.exp
    )
      return null;
    const json = await openEmail(c, {
      ek: p.ek,
      ee: p.ee,
    } as Pending);
    if (!json) return null;
    const out = JSON.parse(json) as Partial<LinkValue>;
    if (typeof out.s !== "string" || typeof out.e !== "string") return null;
    // Only a missing p (a cookie from before #3087) reads as Google; null or
    // an unknown provider is refused, never read as Google.
    const provider = "p" in out ? out.p : "google";
    if (
      typeof provider !== "string" ||
      !LINK_PROVIDERS.includes(provider as LinkProvider)
    )
      return null;
    const linkProvider = provider as LinkProvider;
    if (!authConfig(c.env)[linkProvider]) return null;
    if (
      isLinkOnlyProvider(linkProvider) &&
      (typeof out.generation !== "string" ||
        out.generation !== (await providerGeneration(c.env, linkProvider)))
    )
      return null;
    // The sealed address must be the one this key was made for.
    if (p.ek !== (await emailKey(c.env, out.e))) return null;
    return {
      s: out.s,
      generation: out.generation,
      e: out.e,
      h: typeof out.h === "string" ? out.h : null,
      n: typeof out.n === "string" ? out.n : null,
      p: provider as LinkProvider,
      ...(out.relay === true && provider === "apple"
        ? { relay: true as const }
        : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Login POSTs carry no session, so the usual CSRF rule (cookie-authenticated
 * mutations) doesn't cover them: require X-OA-Request: 1, a JSON body, and
 * Sec-Fetch-Site: same-origin (or, without it, an exact Origin).
 */
function guard(c: Context<AppEnv>): void {
  const site = c.req.header("sec-fetch-site");
  const origin = c.req.header("origin");
  const sameOrigin = site
    ? site === "same-origin"
    : origin === appOrigin(c.env);
  const json = (c.req.header("content-type") ?? "")
    .toLowerCase()
    .startsWith("application/json");
  if (!sameOrigin || c.req.header(CSRF_HEADER) !== "1" || !json)
    throw new ApiError("csrf", "Cross-site or malformed login request");
}

/** Codes are a sign-in method only where `email` is enabled. */
function requireCodes(c: Context<AppEnv>) {
  const cfg = authConfig(c.env);
  // Not offered when the install can't send email (AuthConfig.emailCodes).
  if (!cfg.emailCodes) throw new ApiError("not_found", "Not found");
  return cfg;
}

const clientIp = (c: Context<AppEnv>) =>
  c.req.header("cf-connecting-ip") ?? "0.0.0.0";

const rateLimited = (retryAfter: number, scope: "ip" | "email") =>
  errorJson(
    429,
    "rate_limited",
    "Too many attempts; try again later",
    { retryAfter, scope },
    { "retry-after": String(retryAfter) },
  );

const unauthorized = (details: CodeVerifyFailureDetails, cookies: string[]) => {
  logAuth({ provider: "code", outcome: "refused", stage: details.reason });
  const res = errorJson(401, "unauthorized", "Login failed", details);
  for (const k of cookies) res.headers.append("set-cookie", k);
  return res;
};

/** "b***@acme.com": the first character of the local part, then the domain. */
const mask = (email: string) => {
  const at = email.lastIndexOf("@");
  return `${email.slice(0, 1)}***${email.slice(at)}`;
};

/** RL_AUTH per install and IP; outside dev, unbound is 503 code_unavailable. */
async function authLimit(c: Context<AppEnv>, installKey: string, ip: string) {
  const rl = c.env.RL_AUTH;
  if (!rl) {
    if (c.env.ENVIRONMENT === "dev") return true;
    logCodeRefused("limiter_unbound");
    throw new ApiError(
      "code_unavailable",
      "Code login is unavailable on this install",
    );
  }
  return (
    await rl.limit({ key: `${installKey}:${ip}` satisfies RateKey<"code"> })
  ).success;
}

/** Creates the user a verified code admits, when there's no row yet. */
async function ensureUser(
  c: Context<AppEnv>,
  email: string,
  role: "owner" | "member" | "guest",
  /** #2580: a new member by the domain join, made only while a seat is left. */
  seatGuard = false,
): Promise<string | null> {
  const now = Date.now();
  const name = email.slice(0, email.lastIndexOf("@")) || email;
  if (isOwnerRole(role))
    await insertBootstrapOwner(c.env, { email, name, now }).run();
  else if (seatGuard && isMemberRole(role))
    await insertJoiningMember(c.env, {
      email,
      name,
      now,
      seatGuard: SEAT_OK_SQL,
    }).run();
  else
    await insertUser(c.env, {
      email,
      name,
      role,
      createdAt: now,
      lastSeenAt: now,
    }).onConflictDoNothing();
  const row = await stmt(
    c.env.DB,
    "select id from users where email = ?1 and status = 'active'",
  )
    .bind(email)
    .first<{ id: string }>();
  return row?.id ?? null;
}

/**
 * The verified code of a provider link: makes the guest row
 * for a share recipient with none, links the provider's sub to the row
 * and signs in with that provider as the row's own
 * role. Null when it can't be linked (no eligibility now, or the sub is
 * another person's): the caller refuses.
 * Later logins go straight in by subject.
 */
async function verifyLink(
  c: Context<AppEnv>,
  p: Pending,
  email: string,
  link: LinkValue,
): Promise<Response | null> {
  if (!authConfig(c.env)[link.p]) return null;
  const elig = await linkEligibility(c.env, email, link.p);
  if (elig.kind === "none") return null;
  const candidate = elig.userId
    ? await getUserWithEpoch(c.env, elig.userId)
    : null;
  if (elig.userId && !candidate) return null;
  if (
    link.p !== "google" &&
    (!candidate ||
      !link.generation ||
      !(await directoryAllowsLinkedSignIn(c.env, candidate.user)))
  )
    return null;

  const now = Date.now();
  const userId = elig.userId ?? newId();
  const epoch = candidate?.sessionEpoch ?? 0;
  const writes: D1PreparedStatement[] = [];
  if (!candidate) {
    // Only a Google share recipient can be eligible without an existing row.
    writes.push(insertSharedGuest(c.env, userId, email, now));
  }
  // The target FK is required and both identity keys are unique. Losing the
  // checked row, its epoch, the provider generation, or either identity key
  // rolls back the entire batch, including any guest, profile and audit writes.
  writes.push(
    stmt(
      c.env.DB,
      `insert into identities(provider, subject, tenant, created_at, user_id)
       values (?1, ?2, '', ?3, (select id from users
         where id=?4 and email=?5 and status='active' and email_recycled=0 and session_epoch=?6
           and (?1='google' or (?8='env' and not exists(select 1 from settings where key=?7))
                or exists(select 1 from settings where key=?7 and value=?8))))`,
    ).bind(
      link.p,
      link.s,
      now,
      userId,
      email,
      epoch,
      link.p === "google" ? null : providerGenerationKey(link.p),
      link.generation ?? null,
    ),
    inviteAcceptAudit(c.env, userId),
    stmt(
      c.env.DB,
      `update users set last_seen_at=?1,
       name=case when invited_at is not null and last_seen_at is null and ?3 is not null then ?4 else name end,
       display_name=case when invited_at is not null and last_seen_at is null and ?3 is not null then null else display_name end,
       google_relink=case when ?5='google' then 0 else google_relink end
       where id=?2`,
    ).bind(
      now,
      userId,
      link.p === "google" ? inviteLoginName(link.n, email) : null,
      link.n,
      link.p,
    ),
    signInAudit(c.env, userId, link.p, undefined),
    stmt(c.env.DB, HOSTED_FIELDS).bind(userId),
  );
  let out: D1Result[];
  try {
    out = await c.env.DB.batch(writes);
  } catch (error) {
    if (
      /UNIQUE constraint failed: identities\.|NOT NULL constraint failed: identities\.user_id/.test(
        String(error),
      )
    )
      return null;
    throw error;
  }
  const row = await getUserWithEpoch(c.env, userId);
  if (
    !row ||
    row.sessionEpoch !== epoch ||
    row.user.email.toLowerCase() !== email
  )
    return null;
  const user: Member = row.user;
  const maxAgeS = isGuestRole(user.role) ? GUEST_MAX_AGE_S : undefined;
  const sess = await signSession(c.env, userId, now, {
    provider: link.p,
    linkGeneration: link.generation,
    maxAgeS,
    epoch,
    ...(link.p === "google" && link.h ? { hd: link.h } : {}),
    authAt: now,
  });
  // #2632: a member's own Welcome, once; never throws.
  await seedWelcomeAfter(c, user);
  logAuth({ provider: link.p, outcome: "ok", uid: user.id });
  const cap = capOfCaller(callerOf(user));
  const res = c.json({
    next: p.next,
    user: hostedFields(
      user,
      out.at(-1)?.results[0] as Parameters<typeof hostedFields>[1],
    ),
    readOnly: cap !== null,
  });
  res.headers.append("set-cookie", clearPending(c));
  res.headers.append("set-cookie", clearLink(c));
  if (forgetOtp) await forgetOtp(c.env, email, p.ek);
  res.headers.append("set-cookie", sessionCookie(sess, c.env, maxAgeS));
  res.headers.set("cache-control", "no-store");
  return res;
}

export function mountCodes(app: AppType): void {
  // The masked address for the sign-in page (#2590 G2), from this browser's
  // own link cookie only.
  app.get(AUTH.codeLink, async (c) => {
    requireCodes(c);
    const link = await readLink(c);
    if (!link) throw new ApiError("not_found", "Not found");
    const res = c.json({
      maskedEmail: mask(link.e),
      ...(link.relay ? { relay: true } : {}),
    });
    res.headers.set("cache-control", "no-store");
    return res;
  });

  app.post(AUTH.codeRequest, async (c) => {
    guard(c);
    const cfg = requireCodes(c);
    const parsed = CodeRequestSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    // { link: true }: the address is the one in this browser's own link cookie,
    // except for an Apple "Hide my email" relay link where the user supplies
    // their real invited address to confirm (#3087).
    const link =
      parsed.success && "link" in parsed.data ? await readLink(c) : null;
    // { invite }: the address is the pending invite's, never the page's (#5958).
    const invite =
      parsed.success &&
      "invite" in parsed.data &&
      (await v10Screens(c.env, execCtx(c)))
        ? await pendingInvite(c.env, parsed.data.invite)
        : null;
    const email = !parsed.success
      ? null
      : "invite" in parsed.data
        ? invite && !invite.lapsed
          ? invite.email
          : null
        : "link" in parsed.data
          ? parsed.data.email !== undefined
            ? link?.relay === true
              ? normalizeEmail(parsed.data.email)
              : null
            : (link?.e ?? null)
          : normalizeEmail(parsed.data.email);
    if (!parsed.success || !email)
      throw new ApiError("bad_request", "Invalid email", { field: "email" });
    const ip = clientIp(c);
    // Turnstile is the bound on distributed attackers (the per-network caps
    // can't stop many networks), so hosted installs never run codes without it.
    // Self-hosted installs without Turnstile are weaker (docs/self-hosting).
    if (c.env.HOSTED === "1" && !cfg.turnstile) {
      logCodeRefused("turnstile_off_hosted");
      throw new ApiError("code_unavailable", "Login by code is unavailable");
    }
    try {
      await requireTurnstile(
        cfg,
        parsed.data.turnstileToken,
        ip,
        c.env.APP_HOST ?? new URL(c.req.url).hostname,
        c.env,
      );
    } catch (e) {
      if (e instanceof ApiError && e.code === "turnstile_required")
        logCodeRefused("turnstile_required");
      else if (e instanceof ApiError && e.code === "turnstile_failed")
        logCodeRefused("turnstile_failed");
      throw e;
    }
    if (!(await authLimit(c, cfg.installKey, ip))) {
      logCodeRefused("ip_limit");
      return rateLimited(60, "ip");
    }
    const ek = await emailKey(c.env, email);
    const slot = await takeRequestSlot(c.env, cfg, ek, ip);
    if (!slot.ok) {
      logCodeRefused(
        slot.scope === "ip" ? "request_slot_ip" : "request_slot_email",
      );
      return rateLimited(slot.retryAfter, slot.scope);
    }

    // Review item 13: a pending request for the same address and intent keeps its id,
    // so a re-request that sends nothing (resend_wait, capped, pool_full,
    // send_failed) leaves the code already in the inbox usable; a resend
    // replaces that code under the same id (createCode). Decided from this
    // browser's own cookie only, never from delivery, so the 202 says nothing.
    const intent: CodeIntent = link
      ? { lk: 1, lb: await linkBinding(c, link) }
      : {};
    const prior = await readPending(c);
    const rid =
      prior &&
      prior.ek === ek &&
      Date.now() <= prior.exp &&
      sameCodeIntent(prior, intent)
        ? prior.rid
        : b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
    const next = safeNext(c.env, parsed.data.next);
    const pending: Pending = {
      ek,
      ee: await sealEmail(c, email, ek),
      rid,
      next: next.length > MAX_PENDING_NEXT ? "/" : next,
      exp: Date.now() + CODE_POLICY.ttlSec * 1000,
      f: 0,
      ...intent,
    };
    // Test builds, TEST_DOMAIN only: "pending" before the 202, so the
    // otp/latest hook never reads an older request's outcome for this one.
    if (noteOtp) await noteOtp(c.env, email, ek, "pending");
    // Eligibility, the row and the email happen after the response, so its
    // timing says nothing about the address. A throw is the "error" outcome:
    // its class only, never the message (it may carry the address).
    const work = deliverCode(
      c.env,
      cfg,
      email,
      ek,
      rid,
      ip,
      Date.now(),
      link?.p,
    ).catch(async (e: unknown) => {
      logCodeSend("error", errorClass(e));
      if (noteOtp) await noteOtp(c.env, email, ek, "error");
      return null;
    });
    const ctx = execCtx(c);
    if (ctx) ctx.waitUntil(work);
    else await work;
    const res = c.json(
      {
        maskedEmail: mask(email),
        expiresIn: CODE_POLICY.ttlSec,
        resendAfter: CODE_POLICY.resendAfterSec,
        codeLength: CODE_POLICY.length,
      },
      202,
    );
    res.headers.append("set-cookie", await pendingCookie(c, pending));
    res.headers.set("cache-control", "no-store");
    return res;
  });

  app.post(AUTH.codeVerify, async (c) => {
    guard(c);
    const cfg = requireCodes(c);
    // Before any D1 work (the pending check reads the code-cookie key).
    if (!(await authLimit(c, cfg.installKey, clientIp(c))))
      return rateLimited(60, "ip");
    const parsed = CodeVerifySchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success)
      throw new ApiError("bad_request", "Invalid request body");
    const p = await readPending(c);
    const email = p ? await openEmail(c, p) : null;
    if (!p || !email || p.ek !== (await emailKey(c.env, email)))
      return unauthorized({ reason: "no_pending" }, [clearPending(c)]);
    if (Date.now() > p.exp)
      return unauthorized({ reason: "expired" }, [clearPending(c)]);

    const r = await verifyCode(c.env, cfg, {
      email,
      requestId: p.rid,
      input: parsed.data.code,
      ip: clientIp(c),
    });
    if ("ipLocked" in r) {
      logAuth({ provider: "code", outcome: "refused", stage: "ip_locked" });
      return rateLimited(r.ipLocked, "ip");
    }
    // A code requested to link a provider account (#2590 G2), verified in the
    // same browser that holds the link: link it, or refuse like a bad code.
    if (p.lk === 1) {
      const link = r.ok ? await readLink(c) : null;
      // Only the link this code was requested for (#3087): a link cookie
      // swapped in since (another subject or provider) is refused, never
      // linked and never signed in.
      const done =
        link &&
        (await matchesLink(
          p,
          email,
          link.relay ? { ...link, e: email } : link,
          (value) => linkBinding(c, value),
        ))
          ? await verifyLink(c, p, email, link)
          : null;
      if (done) return done;
      const f = p.f + 1;
      const left = Math.max(0, CODE_POLICY.maxAttempts - f);
      if (left === 0)
        return unauthorized({ reason: "expired" }, [
          clearPending(c),
          clearLink(c),
        ]);
      return unauthorized({ reason: "invalid_code", attemptsLeft: left }, [
        await pendingCookie(c, { ...p, f }),
      ]);
    }
    const first = r.ok ? await codeEligibility(c.env, cfg, email) : null;
    // #2580: a new member by the domain join stops at the seat limit: read
    // first, then enforced again in the insert (ensureUser's seat guard), so
    // two joins can't both take the last seat. The mailbox is proven, so the
    // refusal can say why. First-owner bootstrap (#6172) is never a domain join.
    const joining =
      first?.kind === "member" &&
      first.userId === null &&
      isMemberRole(first.role);
    const seatRefusal = async (limit: number | null) => {
      if (limit !== null) await seatLimitRefused(c.env, email, limit);
      logAuth({ provider: "code", outcome: "refused", stage: "seat_limit" });
      if (forgetOtp) await forgetOtp(c.env, email, p.ek);
      return unauthorized({ reason: "seat_limit" }, [clearPending(c)]);
    };
    if (joining) {
      const seats = await seatLimitAllows(c.env);
      if (!seats.ok) return seatRefusal(seats.limit);
    }
    // A new address gets its row now; role and link are then read again, so
    // a row that a concurrent sign-in or invite created is what's checked.
    const made =
      first && first.kind !== "none" && first.userId === null
        ? await ensureUser(
            c,
            email,
            first.kind === "guest"
              ? "guest"
              : isOwnerRole(first.role)
                ? "owner"
                : "member",
            joining,
          )
        : null;
    if (joining && made === null) {
      const limit = await readSeatLimit(c.env);
      if (limit !== null) return seatRefusal(limit);
    }
    const elig =
      first && first.kind !== "none" && first.userId === null
        ? made && (await codeEligibility(c.env, cfg, email))
        : first;
    if (!r.ok || !elig || elig.kind === "none") {
      const f = p.f + 1;
      const left = Math.max(0, CODE_POLICY.maxAttempts - f);
      if (r.ok || left === 0)
        return unauthorized({ reason: "expired" }, [clearPending(c)]);
      return unauthorized({ reason: "invalid_code", attemptsLeft: left }, [
        await pendingCookie(c, { ...p, f }),
      ]);
    }

    const row = elig.userId ? await getUserWithEpoch(c.env, elig.userId) : null;
    // #3184 exact address: the row the session is signed for must still be
    // at the mailbox just verified (its address may change between reads).
    if (!row || row.emailRecycled || row.user.email.toLowerCase() !== email)
      return unauthorized({ reason: "expired" }, [clearPending(c)]);
    const user: Member = row.user;
    const guest = elig.kind === "guest";
    const domain = email.slice(email.lastIndexOf("@") + 1);
    // A domain-code sign-in (domain codes on: trial, Google off) keeps its
    // tenant, as before. Any other owner, admin or member row (#3184: outside
    // the domains, or on an install without domain codes): no tenant, the m
    // marker instead; the middleware rechecks the row on every request.
    const domainCode =
      !guest && cfg.domainCodes && inDomains(cfg.domains, domain);
    const rowCode = !guest && !domainCode;
    const tenant = domainCode ? domain : undefined;
    const maxAgeS = guest ? GUEST_MAX_AGE_S : undefined;
    const signedAt = Date.now();
    const sess = await signSession(c.env, user.id, signedAt, {
      provider: "code",
      tenant,
      epoch: row.sessionEpoch,
      maxAgeS,
      // The forced re-auth marker (#1372): a code sign-in is itself one, since
      // every code is new, emailed and typed by the person; no silent path.
      authAt: signedAt,
      rowCode,
    });
    // The sign-in and its auth.signin audit row commit together; the last
    // statement reads the member's hosted fields (restriction included).
    const out = await c.env.DB.batch([
      // Before the last-seen update (invite.accept reads it still null).
      inviteAcceptAudit(c.env, user.id),
      stmt(c.env.DB, "update users set last_seen_at = ?1 where id = ?2").bind(
        Date.now(),
        user.id,
      ),
      signInAudit(c.env, user.id, "code", tenant),
      stmt(c.env.DB, HOSTED_FIELDS).bind(user.id),
    ]);
    // #2632: a member's own Welcome, once (the email code path too); never throws.
    await seedWelcomeAfter(c, user);
    logAuth({
      provider: "code",
      outcome: "ok",
      uid: user.id,
      tenant,
    });
    // As the session's next request will see it (middleware; GET /me's
    // auth.cap): the member's own cap (guest when guestsReadOnly, or restricted
    // by the manual flag or a restricted group); a guest code session is only
    // forced read-only when guestsReadOnly is on or the row is not a guest.
    const cap =
      capOfCaller(callerOf(user)) ??
      (guest && (cfg.guestsReadOnly || !isGuestRole(user.role))
        ? "guest"
        : null);
    const res = c.json({
      next: p.next,
      user: hostedFields(
        user,
        out[3]?.results[0] as Parameters<typeof hostedFields>[1],
      ),
      readOnly: cap !== null,
    });
    res.headers.append("set-cookie", clearPending(c));
    if (forgetOtp) await forgetOtp(c.env, email, p.ek);
    res.headers.append("set-cookie", sessionCookie(sess, c.env, maxAgeS));
    res.headers.set("cache-control", "no-store");
    return res;
  });
}
