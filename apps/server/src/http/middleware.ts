import { inDomains } from "@oa/auth-core";
import {
  ARTIFACT_SANDBOX_ATTR,
  AUTH,
  type AuthMethod,
  type BreakGlassRequiredDetails,
  type Member,
  type PatScope,
  R,
  SIGN_IN_PAGE,
  type TokenScope,
} from "@oa/shared";
import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import {
  callerOf,
  capOfCaller,
  planOfMember,
  suspendedMember,
  withCap,
} from "../auth/authz.js";
import { authConfig } from "../auth/config.js";
import { sessionCredId, setCred } from "../auth/cred.js";
import { verifyPat } from "../auth/pat.js";
import { isGuestRole, orgCan } from "../auth/policy.js";
import { isLinkOnlyProvider } from "../auth/provider-sessions.js";
import {
  isReviewerAccountEligible,
  reviewerLoginConfig,
} from "../auth/reviewer.js";
import {
  isSessionRevoked,
  MAX_AGE_S,
  readSignedSession,
  renewalDue,
  renewSession,
  type Session,
  sessionCookie,
  sessionCookieName,
  sessionGenerationValid,
} from "../auth/session.js";
import {
  clearSupportSessionCookie,
  type ImpersonationContext,
  supportSessionCookieName,
  verifySupportImpersonationToken,
} from "../auth/support-impersonation.js";
import { planError } from "../billing/plan.js";
import { BANNER_AFTER_MS } from "../directory/health.js";
import { type Cap, refundAll, sendEmail, takeAll } from "../email/send.js";
import { directoryAlertEmail } from "../email/templates.js";
import type { Env } from "../env.js";
import { logError } from "../log.js";
import { mintRequestCaller, type RequestCaller } from "../page-reads/caller.js";
import type { SearchCredential } from "../page-reads/index.js";
import { audit, userActor } from "../services/audit.js";
import { directoryTenantAllowsSession } from "../services/directory.js";
import { getSettings } from "../services/members.js";
import {
  isSupportAccessEnabled,
  verifyLiveImpersonationGrant,
} from "../services/support-access.js";
import {
  getMismatchOwner,
  getUserWithEpoch,
  type UserWithEpoch,
} from "../services/users.js";
import { frameOpts, isEmbedRequest } from "./embed.js";
import {
  ApiError,
  appOrigin,
  contentOrigin,
  toErrorResponse,
} from "./errors.js";

/** Hono Variables set by `session()`; use as `Hono<{ Bindings: Env; Variables: AppVariables }>`. */
export type AppVariables = {
  user: Member | null;
  /** Reuse /me's rollout decision for its build header (#4951). */
  staleTabReload?: boolean;
  /**
   * The same person as `user`, as the page-reads module's caller: minted only
   * here, by setUser (docs/design/page-reads.md). Read it with requestCaller.
   */
  caller?: RequestCaller;
  /** PAT label when authenticated by Bearer token (agent attribution), else null. */
  tokenLabel: string | null;
  tokenId: string | null;
  /** PAT scope ("full" or "read") when authenticated by Bearer PAT, else null (#3997). */
  tokenScope: TokenScope | null;
  /** #5782: fine-grained scopes when authenticated by a scoped PAT, else null. */
  tokenScopes: PatScope[] | null;
  /** #5782: pinned recipient for `bus:send` scoped PATs, else null. */
  tokenBusRecipient: string | null;
  /** The one stream a "stream" PAT may produce (#3998), else null. */
  tokenStream: string | null;
  /** True when authenticated via active customer_mismatch break-glass recovery (T18). */
  breakGlass?: boolean;
  /** Set once the session has been read (the policy gate may read it first). */
  sessionResolved?: boolean;
  renewal?: { session: Session; at: number };
  /** How this request authenticated (Me.auth.method); null when anonymous. */
  authMethod: AuthMethod | null;
  /** Session expiry (ms) for a cookie session; null otherwise. */
  sessionExp: number | null;
  /** When the cookie session was signed in (ms); null otherwise (#1372 freshness). */
  sessionIat?: number | null;
  /** A Google session's forced re-authentication time (ms, P3 T18); null otherwise. */
  sessionAuthAt?: number | null;
  /** A link-only cookie session's provider generation (SessionPayload.g); null otherwise. */
  sessionGeneration?: string | null;
  /** A cookie session's verified Google token hd (SessionPayload.h): the proof of a domain, never access; null otherwise (#2520). */
  sessionHd?: string | null;
  /** The user's session_epoch, read with the user row (content-url binds it, P3 T11); null when anonymous. */
  sessionEpoch: number | null;
  /** Cookie session ID (SessionPayload.sid) for mid-flight revocation rechecks (#5705); null otherwise. */
  sessionSid?: string | null;
  /** Active read-only support impersonation session (open-artifacts-cloud#1132); null otherwise. */
  impersonation: ImpersonationContext | null;
  /** True when a stale/ended support impersonation cookie should be cleared on the response. */
  clearSupportCookie?: boolean;
  /**
   * When this request's authorization began (ms): stamped by the policy gate
   * before the session read, so a revocation written after any access read
   * has revokedAt >= authzAt (UserPresence.touch on socket accept).
   */
  authzAt?: number;
};
export type AppEnv = { Bindings: Env; Variables: AppVariables };

export const CONTENT_CSP = `sandbox ${ARTIFACT_SANDBOX_ATTR}`;

/**
 * Sign-in pages a client may open in a popup (web MCP connectors run OAuth in
 * one and read the result through window.opener): no COOP there, or the
 * popup loses its opener. Exact pathnames only, never prefixes.
 */
export const COOP_EXEMPT: ReadonlySet<string> = new Set([
  "/oauth/authorize", // GET consent page, POST consent decision
  "/auth/login",
  "/auth/callback",
  "/auth/dev-login",
  SIGN_IN_PAGE,
  AUTH.loginGoogle,
  AUTH.callbackGoogle,
  AUTH.loginMicrosoft,
  AUTH.callbackMicrosoft,
  AUTH.loginGithub,
  AUTH.callbackGithub,
  AUTH.loginApple,
  AUTH.callbackApple,
  AUTH.reviewerLogin,
]);

/**
 * OAuth/OIDC callbacks: their URL carries a code and state, so the page they
 * land on (or an error page) must not send it on as a Referer.
 * Exact pathnames only.
 */
export const NO_REFERRER: ReadonlySet<string> = new Set([
  AUTH.callback,
  AUTH.callbackGoogle,
  AUTH.callbackMicrosoft,
  AUTH.callbackGithub,
  AUTH.callbackApple,
  AUTH.reviewerLogin,
  AUTH.supportAccessRedeem,
  "/auth/desktop/authorize", // #4270: carries code_challenge, state, redirect_uri
  // The silent sign-in ticket (#2026) can ride this URL: never a Referer.
  AUTH.loginGoogle,
  R.directoryCallback,
  R.githubAppCallback,
  // The confirm pages (#1372, #1567) hold their link's secret in the URL
  // fragment (#1426), which a Referer never carries; no referrer anyway.
  "/bus/roles/confirm",
  "/bus/links/confirm",
  "/bus/reach/confirm",
]);
/**
 * Path prefixes that also send no referrer: the old confirm links carried the
 * secret in the path (before #1426); their notice page sends none either.
 */
export const NO_REFERRER_PREFIXES: readonly string[] = [
  "/bus/roles/confirm/",
  "/bus/links/confirm/",
  "/bus/reach/confirm/",
];
/**
 * Dynamic path patterns that carry a capability token in the query string and
 * must never leak it via Referer (#3996).
 */
export const NO_REFERRER_PATTERNS: readonly RegExp[] = [
  /^\/api\/v1\/artifacts\/[^/]+\/pdf\/download$/,
];

/**
 * `frameAncestors` (a pre-validated source list from frameOpts) replaces
 * X-Frame-Options with `Content-Security-Policy: frame-ancestors …` (merged
 * into `csp`, when given, as one header); it wins over `frameDeny`.
 */
type SecurityOpts = {
  frameDeny?: boolean;
  frameAncestors?: string;
  csp?: string;
  appEnv?: Env;
  /** Cross-Origin-Opener-Policy: same-origin (app host only; see appHostOpts). */
  coop?: boolean;
  /** Referrer-Policy: no-referrer instead of strict-origin-when-cross-origin. */
  noReferrer?: boolean;
};

/**
 * App-host security options for a request: framing per frameOpts, plus
 * `Cross-Origin-Opener-Policy: same-origin` (a popup opened from an artifact
 * can't reach back into our pages) except on COOP_EXEMPT. Never on the
 * content host.
 */
export const appHostOpts = (
  env: Env,
  method: string,
  pathname: string,
): SecurityOpts => ({
  appEnv: env,
  ...frameOpts(env, method, pathname),
  coop: !COOP_EXEMPT.has(pathname),
  noReferrer:
    NO_REFERRER.has(pathname) ||
    NO_REFERRER_PREFIXES.some((p) => pathname.startsWith(p)) ||
    NO_REFERRER_PATTERNS.some((re) => re.test(pathname)),
});

/** `res` with the standard security headers; a copy when its headers are immutable. */
export function withSecurityHeaders(
  res: Response,
  opts: SecurityOpts = {},
): Response {
  if (res.status === 101) return res;
  // Most responses (c.json, new Response) have mutable headers: set them in
  // place. Immutable ones (fetch(), Response.redirect()) throw on the first
  // set, before any change, and are re-wrapped.
  try {
    setSecurityHeaders(res.headers, opts);
    return res;
  } catch {
    const out = new Response(res.body, res);
    setSecurityHeaders(out.headers, opts);
    return out;
  }
}

// Host bindings may include a port (or an IPv6 literal in development). Only
// a single concrete host may become a CSP source, even on a misconfigured install.
function cspOrigin(origin: string): URL | undefined {
  if (!/^https?:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?$/i.test(origin))
    return;
  return URL.canParse(origin) ? new URL(origin) : undefined;
}

/** Resources loaded by the SPA. Thumbnails and PDF download URLs use the app
 * origin. The viewer preconnects to the content host and frames its document. */
function shellCsp(env: Env, ancestors: string): string {
  const app = cspOrigin(appOrigin(env));
  const content = env.CONTENT_HOST && cspOrigin(contentOrigin(env))?.origin;
  const frame = content && content !== app?.origin ? ` ${content}` : "";
  const socket = app
    ? ` ${app.protocol === "https:" ? "wss:" : "ws:"}//${app.host}`
    : "";
  const widget = authConfig(env).turnstile
    ? " https://challenges.cloudflare.com"
    : "";
  return [
    "default-src 'self'",
    // Only the pre-paint theme script in dashboard/index.html (#4657).
    `script-src 'self' 'sha256-N5rJxW9xbLcq843LZruRRHVSDG/j/0J0eGtbnbTKAFo='${widget}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https:",
    "font-src 'self'",
    `connect-src 'self'${socket}${frame}`,
    `frame-src 'self'${frame}${widget}`,
    "worker-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    `frame-ancestors ${ancestors}`,
    // The GitHub App manifest form posts to github.com and may redirect to login.
    "form-action 'self' https://github.com",
    ...(app?.protocol === "https:" ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
}

function setSecurityHeaders(h: Headers, opts: SecurityOpts): void {
  h.set("X-Robots-Tag", "noindex, nofollow");
  h.set("X-Content-Type-Options", "nosniff");
  h.set(
    "Referrer-Policy",
    opts.noReferrer ? "no-referrer" : "strict-origin-when-cross-origin",
  );
  if (opts.coop) h.set("Cross-Origin-Opener-Policy", "same-origin");
  else h.delete("Cross-Origin-Opener-Policy");
  if (opts.frameAncestors) h.delete("X-Frame-Options");
  else if (opts.frameDeny) h.set("X-Frame-Options", "DENY");

  if (
    opts.appEnv &&
    /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/i.test(
      (h.get("content-type") ?? "").trim(),
    )
  ) {
    h.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    // Preserve stricter page policies, including the nonce on bus confirmation
    // pages. This also makes the outer OAuth dispatch pass idempotent.
    if (!h.has("content-security-policy"))
      h.set(
        "Content-Security-Policy",
        shellCsp(opts.appEnv, opts.frameAncestors ?? "'none'"),
      );
  } else if (opts.frameAncestors) {
    const fa = `frame-ancestors ${opts.frameAncestors}`;
    h.set("Content-Security-Policy", opts.csp ? `${opts.csp}; ${fa}` : fa);
  } else if (opts.csp) h.set("Content-Security-Policy", opts.csp);
}

/** App-host security headers; framing per frameOpts (DENY except /a/:id/full with EMBED_ORIGINS). */
export const securityHeaders =
  (): MiddlewareHandler<AppEnv> => async (c, next) => {
    await next();
    // Responses from fetch()/Response.redirect() have immutable headers: re-wrap.
    c.res = withSecurityHeaders(
      c.res,
      appHostOpts(c.env, c.req.method, new URL(c.req.url).pathname),
    );
  };

const BEARER = /^\s*Bearer(?:\s+(.*?))?\s*$/i;

/**
 * A row's code session (SessionPayload.m, #3184; #3082's invited member
 * cookies carry the same m: 1) still qualifies, as codeRule would admit it
 * now: a code session with no tenant, the row still an owner, admin or member
 * (not a guest), and the install still offering codes. The row is already
 * loaded (active only, epoch checked). No D1.
 */
export function rowCodeStillOk(
  env: Env,
  s: Session,
  user: Pick<Member, "role">,
): boolean {
  if (s.p !== "code" || s.t !== undefined || isGuestRole(user.role))
    return false;
  return authConfig(env).emailCodes;
}

/**
 * A signed session is still good for this user and install: its epoch is the
 * user's current one (a bump ends every session), its tenant, if any, is
 * still a verified domain, and a domain-code session ends once Google is on.
 * A row's code session (m) also needs rowCodeStillOk. A reassigned
 * mailbox no longer authenticates an Access or code session, even on /me.
 */
export async function sessionStillValid(
  env: Env,
  s: Session,
  row: UserWithEpoch,
): Promise<boolean> {
  if ((s.e ?? 0) !== row.sessionEpoch) return false;
  if (row.emailRecycled && (s.p === "access" || s.p === "code")) return false;
  if (await isSessionRevoked(env, s.sid)) return false;
  if (isLinkOnlyProvider(s.p)) {
    if (!authConfig(env)[s.p] || !(await sessionGenerationValid(env, s)))
      return false;
    if (!(await directoryTenantAllowsSession(env, s.uid))) return false;
  }
  if (s.p === "reviewer") {
    const rev = reviewerLoginConfig(env);
    return rev !== null && isReviewerAccountEligible(rev, row);
  }
  if (s.m === 1) return rowCodeStillOk(env, s, row.user);
  if (s.t === undefined) return true;
  const cfg = authConfig(env);
  if (!inDomains(cfg.domains, s.t)) return false;
  return !(s.p === "code" && cfg.providers.has("google"));
}

/**
 * Sets c.var.user (Member | null), tokenLabel, tokenId, authMethod, sessionExp.
 * An `Authorization: Bearer …` header is authoritative: a valid PAT sets the
 * user, anything else yields null with no cookie fallback. Any other (or no)
 * Authorization header falls through to the session cookie (sessionCookieName). The user row is
 * loaded on every request, so deleted users resolve to null, and a cookie
 * session must pass sessionStillValid.
 * `X-OA-Embed: 1` or `?embed=1` (isEmbedRequest) forces anonymous.
 */
/** A guest while the guest cap is on, however they authenticated (session or PAT). */
/** The request's user, and the page-reads caller minted for it (the only place one is minted for REST). */
export function setUser(c: Context<AppEnv>, user: Member | null): void {
  c.set("user", user);
  c.set("caller", mintRequestCaller(callerOf(user)));
}

const ANONYMOUS = mintRequestCaller({ kind: "anonymous" });

/** This request's caller for the page-reads module; signed out before the session is read. */
export const requestCaller = (c: Context<AppEnv>): RequestCaller =>
  c.var.caller ?? ANONYMOUS;

/** Live PAT or cookie session proof for mid-flight search rechecks (#5705). */
export function restSearchCredential(
  c: Context<AppEnv>,
): SearchCredential | undefined {
  if (c.var.authMethod === "pat" && c.var.tokenId) {
    return { kind: "rest_pat", tokenId: c.var.tokenId };
  }
  if (
    c.var.authMethod &&
    c.var.authMethod !== "pat" &&
    c.var.sessionSid &&
    c.var.sessionEpoch !== null
  ) {
    return {
      kind: "rest_session",
      sid: c.var.sessionSid,
      sessionEpoch: c.var.sessionEpoch,
    };
  }
  return undefined;
}

export const session = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  await resolveSession(c);
  await next();
  if (c.var.clearSupportCookie) {
    c.header("set-cookie", clearSupportSessionCookie(c.env), { append: true });
    c.header("cache-control", "private, no-store");
  }
  const renewal = c.var.renewal;
  if (
    renewal &&
    c.res.ok &&
    !c.res.headers
      .getSetCookie()
      .some((cookie) => cookie.startsWith(`${sessionCookieName(c.env)}=`))
  ) {
    c.header(
      "set-cookie",
      sessionCookie(
        await renewSession(c.env, renewal.session, renewal.at),
        c.env,
      ),
      { append: true },
    );
    c.header("cache-control", "private, no-store");
  }
};

const STREAM_PRODUCER_PATH = /^\/api\/v1\/streams\/([^/]+)\/producer$/;

/** True for GET /api/v1/streams/<name>/producer with `name` the key's own stream. */
function isOwnStreamProducer(
  c: Context<AppEnv>,
  streamName: string | null,
): boolean {
  if (!streamName || c.req.method !== "GET") return false;
  const m = STREAM_PRODUCER_PATH.exec(c.req.path);
  return m?.[1] === streamName;
}

/** Reads the session once per request (idempotent); see `session()`. */
export async function resolveSession(c: Context<AppEnv>): Promise<void> {
  if (c.get("sessionResolved")) return;
  c.set("sessionResolved", true);
  setUser(c, null);
  c.set("tokenLabel", null);
  c.set("tokenId", null);
  c.set("tokenScope", null);
  c.set("tokenScopes", null);
  c.set("tokenBusRecipient", null);
  c.set("tokenStream", null);
  c.set("authMethod", null);
  c.set("sessionExp", null);
  c.set("sessionIat", null);
  c.set("sessionAuthAt", null);
  c.set("sessionGeneration", null);
  c.set("sessionHd", null);
  c.set("sessionEpoch", null);
  c.set("sessionSid", null);
  c.set("impersonation", null);
  c.set("clearSupportCookie", false);
  c.set("breakGlass", false);
  // Embed mode: anonymous regardless of cookie or Bearer (a downgrade only).
  if (isEmbedRequest(c.req.raw)) return;
  const bearer = BEARER.exec(c.req.header("authorization") ?? "");
  if (bearer) {
    let ctx: Pick<ExecutionContext, "waitUntil"> | undefined;
    try {
      ctx = c.executionCtx;
    } catch {
      ctx = undefined;
    }
    const pat = await verifyPat(
      c.env,
      bearer[1] ?? "",
      ctx,
      c.req.path === R.onboardingEvents ? "telemetry" : "rest",
    );
    // #3998: a stream key is write-only and bound to one stream. Refused here,
    // before any user is set, on every route (public ones too) except the
    // producer socket of its own stream.
    if (pat?.scope === "stream" && !isOwnStreamProducer(c, pat.streamName))
      throw new ApiError(
        "insufficient_scope",
        "This API key can only produce its own stream and does not allow this operation",
      );
    const row = pat ? await getUserWithEpoch(c.env, pat.userId) : null;
    // Review item 34: a restricted member's PAT is refused on REST, as at
    // /mcp. Only restricted: a guest's PAT keeps today's capped, read-only
    // REST access (#609 is a post-M1 product call).
    if (pat && row && capOfCaller(callerOf(row.user)) !== "restricted") {
      setUser(c, row.user);
      c.set("tokenLabel", pat.label);
      c.set("tokenId", pat.tokenId);
      c.set("tokenScope", pat.scope);
      c.set("tokenScopes", pat.scopes);
      c.set("tokenBusRecipient", pat.busRecipient);
      c.set("tokenStream", pat.streamName);
      c.set("authMethod", "pat");
      setCred({ kind: "pat", id: pat.tokenId });
      c.set("sessionEpoch", row.sessionEpoch);
    }
  } else {
    const now = Date.now();
    const supportRaw =
      c.env.HOSTED === "1"
        ? getCookie(c, supportSessionCookieName(c.env))
        : undefined;
    if (supportRaw !== undefined) {
      const impToken = await verifySupportImpersonationToken(
        c.env,
        supportRaw,
        now,
      );
      const impRow = impToken
        ? await getUserWithEpoch(c.env, impToken.uid, { cookie: true })
        : null;
      const impEnabled =
        impToken && impRow
          ? await isSupportAccessEnabled(c.env, impRow.user, execCtx(c))
          : false;
      const liveGrant =
        impToken && impRow && impEnabled && impToken.e === impRow.sessionEpoch
          ? await verifyLiveImpersonationGrant(
              c.env,
              impToken.sid,
              impToken.gid,
              impToken.uid,
              now,
            )
          : null;
      if (impToken && impRow && liveGrant) {
        const expiresAt = Math.min(
          impToken.exp,
          liveGrant.impersonationExpiresAt,
        );
        setUser(c, impRow.user);
        c.set("authMethod", "support_impersonation");
        c.set("impersonation", {
          grantId: liveGrant.grantId,
          sid: impToken.sid,
          userId: impRow.user.id,
          operator: liveGrant.operatorId,
          expiresAt,
        });
        setCred({ kind: "system", id: liveGrant.grantId });
        c.set("sessionExp", expiresAt);
        c.set("sessionIat", impToken.iat);
        c.set("sessionEpoch", impRow.sessionEpoch);
        c.set("sessionSid", impToken.sid);
      } else {
        c.set("clearSupportCookie", true);
      }
      return;
    }
    const s = await readSignedSession(
      c.env,
      getCookie(c, sessionCookieName(c.env)),
      now,
    );
    const row = s
      ? await getUserWithEpoch(c.env, s.uid, { cookie: true })
      : null;
    if (s && !row && isBreakGlassRoute(c.req.method, c.req.path))
      await breakGlass(c, s);
    else if (s && !row && c.req.method === "GET" && c.req.path === R.me)
      await meBreakGlass(c, s);
    else if (
      s &&
      row &&
      (await sessionStillValid(c.env, s, row)) &&
      !sessionCapped(row.capSince, s.iat, Date.now())
    ) {
      // The cap travels on the member itself (authz CAP, set once by getUser
      // from authConfig.guestsReadOnly and P3's restriction); a code session
      // outside the verified domains is capped when guestsReadOnly is on or if
      // the row is no longer a guest (so a weak guest code session can never
      // keep member/admin/billing powers).
      // A restricted member stays "restricted"; anyone else becomes "guest",
      // whatever the billing plan says: the plan cap exempts admin reads
      // and billing, which a session this weak must not keep.
      // A row's code session (m) passed sessionStillValid: the owner, admin
      // or member, uncapped, as a domain member's code session is.
      if (
        s.p === "code" &&
        s.t === undefined &&
        s.m !== 1 &&
        (authConfig(c.env).guestsReadOnly || !isGuestRole(row.user.role))
      )
        setUser(
          c,
          withCap(
            row.user,
            capOfCaller(callerOf(row.user)) === "restricted"
              ? "restricted"
              : "guest",
          ),
        );
      else setUser(c, row.user);
      if (renewalDue(s, now)) c.set("renewal", { session: s, at: now });
      c.set("authMethod", s.p);
      setCred({ kind: "session", id: sessionCredId(s) });
      c.set("sessionExp", c.var.renewal ? now + MAX_AGE_S * 1000 : s.exp);
      c.set("sessionIat", s.iat);
      c.set("sessionAuthAt", s.a ?? null);
      c.set("sessionGeneration", s.g ?? null);
      c.set("sessionHd", s.h ?? null);
      c.set("sessionEpoch", row.sessionEpoch);
      c.set("sessionSid", s.sid);
    }
  }
}

/** A browser session older than this is refused while sync is unhealthy over 1 h (T18). */
export const SESSION_CAP_MS = 24 * 3600_000;
/** Break-glass needs a Google sign-in at most this old (T18). */
export const BREAK_GLASS_MS = 10 * 60_000;
/** Break-glass uses are audited at most once per this, per session and route. */
const BREAK_GLASS_AUDIT_MS = 60_000;

/**
 * The 24 h browser session cap (P3 T18): directory sync unhealthy for over
 * 1 h (capSince, set for synced users only) and a cookie session issued over
 * 24 h ago. PATs and MCP OAuth grants are exempt (decided).
 */
export const sessionCapped = (
  capSince: number | null,
  iat: number,
  now: number,
): boolean =>
  capSince !== null &&
  capSince < now - BANNER_AFTER_MS &&
  iat < now - SESSION_CAP_MS;

/**
 * The routes a protected owner locked out by customer_mismatch may reach with a
 * fresh Google sign-in (T18): directory status, connect (with its confirm
 * and cancel steps) and sync. Exact method and path.
 */
const BREAK_GLASS_ROUTES: ReadonlySet<string> = new Set([
  `GET ${R.directory}`,
  `GET ${R.directoryConnect}`,
  `GET ${R.directoryCallback}`,
  `POST ${R.directoryConfirm}`,
  `POST ${R.directoryCancel}`,
  `POST ${R.directorySync}`,
]);

export const isBreakGlassRoute = (method: string, path: string) =>
  BREAK_GLASS_ROUTES.has(`${method} ${path}`);

/**
 * The session meets break-glass: a verified-hd Google sign-in under 10 min
 * old whose Google authentication was forced and is under 10 min old too.
 */
const breakGlassFresh = (s: Session, now: number): boolean =>
  s.p === "google" &&
  s.t !== undefined &&
  s.iat >= now - BREAK_GLASS_MS &&
  s.a !== undefined &&
  s.a >= now - BREAK_GLASS_MS;

/**
 * directory.break_glass for this request's route, at most once a minute per
 * session (iat) and route; the first use always. One statement (D1 runs them
 * one at a time), so parallel uses in the same minute write one row.
 */
const auditBreakGlass = (
  c: Context<AppEnv>,
  uid: string,
  s: Session,
  now: number,
) => {
  const route = `${c.req.method} ${c.req.path}`;
  return audit(
    c.env,
    "directory.break_glass",
    { type: "directory", id: "google" },
    userActor(uid),
    {
      detail: { route, iat: s.iat },
      when: {
        sql: `not exists (select 1 from audit_events where at >= ? and action = 'directory.break_glass'
          and actor_id = ? and json_extract(detail, '$.iat') = ? and json_extract(detail, '$.route') = ?)`,
        args: [now - BREAK_GLASS_AUDIT_MS, uid, s.iat, route],
      },
    },
  ).run();
};

/**
 * GET R.me for a cookie that getUserWithEpoch refused: for a protected
 * owner refused for customer_mismatch, 401 break_glass_required { fresh }
 * (fresh: the session meets break-glass), audited as a break-glass use
 * (throttled as above; no email). Anyone else falls through to a plain 401.
 */
async function meBreakGlass(c: Context<AppEnv>, s: Session): Promise<void> {
  const row = await getMismatchOwner(c.env, s.uid);
  if (!row || !(await sessionStillValid(c.env, s, row))) return;
  const now = Date.now();
  // The 401 still names the session that asked: its use is audited as such.
  setCred({ kind: "session", id: sessionCredId(s) });
  await auditBreakGlass(c, row.user.id, s, now);
  throw new ApiError(
    "break_glass_required",
    "Directory sync is blocked by a Google Workspace mismatch",
    { fresh: breakGlassFresh(s, now) } satisfies BreakGlassRequiredDetails,
  );
}

/**
 * Break-glass (T18), on BREAK_GLASS_ROUTES only, for a cookie that
 * getUserWithEpoch refused: a protected owner refused for customer_mismatch is
 * resolved when the session is a verified-hd Google sign-in under 10 min old
 * whose Google authentication was forced and is under 10 min old too
 * (?reauth=1: max_age=0, auth_time checked at the callback); else 401
 * reauth_required. Uses are audited (directory.break_glass, with the
 * session's iat) at most once a minute per session and route, the first use
 * always. That owner gets one email per break-glass session on its first
 * use if they still hold the address. Anyone else stays anonymous.
 */
async function breakGlass(c: Context<AppEnv>, s: Session): Promise<void> {
  const row = await getMismatchOwner(c.env, s.uid);
  if (!row || !(await sessionStillValid(c.env, s, row))) return;
  const now = Date.now();
  if (!breakGlassFresh(s, now))
    throw new ApiError(
      "reauth_required",
      "Log in with Google again to manage the directory",
    );
  setCookieUser(c, s, row);
  c.set("breakGlass", true);
  await auditBreakGlass(c, row.user.id, s, now);
  if (row.emailRecycled) return;
  const mail = (async () => {
    // One email per session (keyed on its iat): an atomic counter upsert, so
    // parallel first requests can't both send. Swept by the daily cron. A
    // failed send gives the slot back, so the next use retries.
    const caps: Cap[] = [
      [
        `email:bg:${row.user.id}:${s.iat}`,
        1,
        new Date(s.iat).toISOString().slice(0, 10),
      ],
    ];
    if ((await takeAll(c.env, caps)) !== -1) return;
    const instance = (await getSettings(c.env)).name;
    const sent = await sendEmail(
      c.env,
      null,
      row.user.email,
      () =>
        directoryAlertEmail({
          instance,
          recipient: row.user.email,
          appHost: c.env.APP_HOST,
          why: "break_glass",
        }),
      { kind: "directory", instance },
    );
    if (!sent) {
      logError("break_glass_email_unsent");
      await refundAll(c.env, caps);
    }
  })().catch((e) => logError("break_glass_email", e));
  const ctx = execCtx(c);
  if (ctx) ctx.waitUntil(mail);
  else await mail;
}

function setCookieUser(c: Context<AppEnv>, s: Session, row: UserWithEpoch) {
  setUser(c, row.user);
  c.set("authMethod", s.p);
  setCred({ kind: "session", id: sessionCredId(s) });
  c.set("sessionExp", s.exp);
  c.set("sessionIat", s.iat);
  c.set("sessionAuthAt", s.a ?? null);
  c.set("sessionGeneration", s.g ?? null);
  c.set("sessionHd", s.h ?? null);
  c.set("sessionEpoch", row.sessionEpoch);
  c.set("sessionSid", s.sid);
}

export const CSRF_HEADER = "X-OA-Request";

/**
 * The non-GET routes a capped caller keeps, matched exactly (method and whole
 * path, never a prefix): their own display name, a data query (a read sent as
 * POST), revoking their own tokens, agent grants and bus machines (each
 * route checks ownership), and dismissing their own guest-share notice.
 */
const CAPPED_ALLOWED: readonly (readonly [string, RegExp])[] = [
  ["PATCH", /^\/api\/v1\/me$/],
  // #3087 slice 7: removing one's own sign-in method (guests and capped callers keep managing their own account).
  ["DELETE", /^\/api\/v1\/me\/sign-in-methods\/[^/]+$/],
  ["POST", /^\/api\/v1\/artifacts\/[^/]+\/data\/[^/]+\/query$/],
  // #3996: minting a PDF download link is a read-shaped POST for any viewer.
  ["POST", /^\/api\/v1\/artifacts\/[^/]+\/pdf$/],
  // #3929: a person's own Library pins (every role pins what it can list;
  // the route needs a browser session and, to pin, a page in their lists).
  ["POST", /^\/api\/v1\/artifacts\/[^/]+\/pin$/],
  ["DELETE", /^\/api\/v1\/artifacts\/[^/]+\/pin$/],
  ["DELETE", /^\/api\/v1\/tokens\/[^/]+$/],
  ["DELETE", /^\/api\/v1\/oauth-clients\/[^/]+$/],
  // #6135: turning an existing connected app OFF works under any cap; the
  // route refuses enable / label / githubReads for capped callers (404).
  ["PATCH", /^\/api\/v1\/oauth-clients$/],
  ["PATCH", /^\/api\/v1\/oauth-clients\/[^/]+$/],
  // #1291: revoking one's own bus machine (the route checks ownership).
  ["DELETE", /^\/api\/v1\/bus\/machines\/[^/]+$/],
  // #1346: removing one of their own reach grants (a remove always works, #863).
  ["DELETE", /^\/api\/v1\/bus\/reach\/[^/]+$/],
  // Dismissing their own guest-share notice (notices.own; guests get 404 there).
  ["POST", /^\/api\/v1\/notices\/guest_shares\/dismiss$/],
  // A comment or a reply: the route's policy refuses it (404) unless the
  // caller is a guest holding a commenter share.
  // A live-data doc write: the policy refuses it (404) unless a guest holds a
  // commenter share and the page lets viewers write.
  ["PUT", /^\/api\/v1\/artifacts\/[^/]+\/data\/[^/]+\/[^/]+$/],
  ["PATCH", /^\/api\/v1\/artifacts\/[^/]+\/data\/[^/]+\/[^/]+$/],
  ["DELETE", /^\/api\/v1\/artifacts\/[^/]+\/data\/[^/]+\/[^/]+$/],
  ["POST", /^\/api\/v1\/artifacts\/[^/]+\/comments$/],
  ["POST", /^\/api\/v1\/artifacts\/[^/]+\/comments\/[^/]+\/replies$/],
];

/**
 * Sharing is free on every plan: a plan-capped member keeps sharing and
 * unsharing their artifacts and changing who can open them (the PATCH is
 * visibility only for them: services/artifacts.ts patch). The artifact rule
 * still decides whose artifact it is. Only the plan cap: a guest or a
 * restricted member stays read-only.
 */
const PLAN_CAP_SHARING: readonly (readonly [string, RegExp])[] = [
  ["POST", /^\/api\/v1\/xshare\/home\/confirm$/],
  ["POST", /^\/api\/v1\/xshare\/inbox\/[^/]+\/(accept|hide|block|open)$/],
  ["PUT", /^\/api\/v1\/xshare\/inbox\/[^/]+\/network$/],
  ["DELETE", /^\/api\/v1\/xshare\/network\/[^/]+$/],
  ["PUT", /^\/api\/v1\/artifacts\/[^/]+\/shares$/],
  ["DELETE", /^\/api\/v1\/artifacts\/[^/]+\/shares\/[^/]+$/],
  ["PATCH", /^\/api\/v1\/artifacts\/[^/]+$/],
];

/**
 * #1499: make, rename, trash and restore of a folder are the owner's own page
 * edits in My Artifacts, so a plan lock leaves them (the share-row contract,
 * "Who can do what with folders"). Only the plan cap, and not under a
 * suspension. The route is the same for every caller: the service decides
 * personal versus shared (a shared space stays refused under the cap), so
 * REST, PAT and MCP answer alike.
 */
const PLAN_CAP_FOLDERS: readonly (readonly [string, RegExp])[] = [
  ["POST", /^\/api\/v1\/folders$/],
  ["POST", /^\/api\/v1\/folders\/suggest$/],
  ["POST", /^\/api\/v1\/folders\/merge\/undo$/],
  ["PATCH", /^\/api\/v1\/folders\/[^/]+$/],
  ["POST", /^\/api\/v1\/folders\/[^/]+\/(?:trash|restore|merge)$/],
];

/**
 * #5711: what removing the workspace's own model key takes. A plan-capped owner
 * or admin may still do it, under a suspension too: it only takes a secret
 * back. The prompt route refuses them a save (ai/byok.ts).
 */
const BYOK_REMOVALS: ReadonlySet<string> = new Set([
  `DELETE ${R.aiByok}`,
  `POST ${R.aiByokChallenge}`,
]);

/** The billing routes a plan-capped owner or admin may still mutate. */
const BILLING_MUTATIONS: ReadonlySet<string> = new Set([
  `POST ${R.billingCheckout}`,
  `POST ${R.billingPortal}`,
  `POST ${R.billingUsage}`,
  `POST ${R.billingAiCreditsCheckout}`,
  `POST ${R.billingAiCreditsSync}`,
  `PATCH ${R.billingAiCreditsAutoReload}`,
]);

/**
 * A capped caller (CapReason on the member: a guest while the guest cap is on,
 * any code session outside the verified domains, a P3 restricted member) is
 * read-only on the whole API, as defence in depth behind P3's can():
 * every mutation is refused here, before any route, so no write path can be
 * missed (artifacts, versions, shares, data, storage, uploads, tokens). Only
 * CAPPED_ALLOWED passes. Creating an artifact is 403 space_forbidden (#359);
 * everything else 404 (never 403).
 */
export const readOnlyCap = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  const m = c.req.method;
  const cap =
    m !== "GET" && m !== "HEAD" ? capOfCaller(callerOf(c.var.user)) : null;
  if (cap) {
    const path = c.req.path;
    if (
      cap === "guest" &&
      (m === "PATCH" || m === "DELETE") &&
      /^\/api\/v1\/artifacts\/[^/]+\/comments\/[^/]+\/comments\/[^/]+$/.test(
        path,
      )
    )
      return next();
    if (CAPPED_ALLOWED.some(([am, re]) => am === m && re.test(path)))
      return next();
    // Not under a suspension (an operator's stop, not a payment state), where
    // only removing a share passes.
    if (
      cap === "plan" &&
      PLAN_CAP_SHARING.some(
        ([am, re]) =>
          am === m &&
          re.test(path) &&
          (m === "DELETE" || !suspendedMember(c.var.user)),
      )
    )
      return next();
    if (
      cap === "plan" &&
      !suspendedMember(c.var.user) &&
      PLAN_CAP_FOLDERS.some(([am, re]) => am === m && re.test(path))
    )
      return next();
    // Hosted billing's plan cap: the owner and admins can still pay
    // (Checkout, Portal, the usage report; orgCan billing.manage). Members
    // cannot.
    if (
      cap === "plan" &&
      BILLING_MUTATIONS.has(`${m} ${path}`) &&
      c.var.user &&
      orgCan(c.var.user, "billing.manage", { cap })
    )
      return next();
    if (
      cap === "plan" &&
      BYOK_REMOVALS.has(`${m} ${path}`) &&
      c.var.user &&
      orgCan(c.var.user, "byok.remove", { cap })
    )
      return next();
    // Otherwise a clear 403 (the caller can see what they can't change),
    // never a 404.
    const lock = cap === "plan" ? planOfMember(c.var.user)?.lock : null;
    if (lock) return toErrorResponse(planError(lock));
    if (m === "POST" && path === R.artifacts)
      return toErrorResponse(
        new ApiError("space_forbidden", "Guests can't publish here"),
      );
    return toErrorResponse(new ApiError("not_found", "Not found"));
  }
  await next();
};

/**
 * Mutating requests (anything but GET/HEAD) that authenticate by session cookie
 * (no `Authorization: Bearer`, and a sessionCookieName(env) cookie present) must send
 * `X-OA-Request: 1`, else 403 csrf. Bearer/PAT requests are exempt. Mount on
 * `/api/v1/*` and `/auth/logout`.
 */
export const csrf = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  const m = c.req.method;
  if (m !== "GET" && m !== "HEAD") {
    const bearer = BEARER.test(c.req.header("authorization") ?? "");
    const cookie =
      getCookie(c, sessionCookieName(c.env)) !== undefined ||
      getCookie(c, supportSessionCookieName(c.env)) !== undefined;
    if (!bearer && cookie && c.req.header(CSRF_HEADER) !== "1")
      return toErrorResponse(
        new ApiError("csrf", `Missing ${CSRF_HEADER}: 1 header`),
      );
  }
  await next();
};

/**
 * Rejects cross-site requests (403 csrf): `Sec-Fetch-Site: cross-site`, or an
 * `Origin` header that differs from the app origin. Used for POST /auth/logout,
 * which must not be triggerable by another site.
 */
export const sameOrigin = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  const site = c.req.header("sec-fetch-site");
  const origin = c.req.header("origin");
  if (
    site === "cross-site" ||
    (origin !== undefined && origin !== appOrigin(c.env))
  )
    return toErrorResponse(new ApiError("csrf", "Cross-site request"));
  await next();
};

/** c.executionCtx, or undefined where there is none (direct app.fetch in tests). */
export const execCtx = (c: Context<AppEnv>) => {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
};
