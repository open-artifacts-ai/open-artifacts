import { normalizeEmail, SILENT_TICKET_MAX_LEN } from "@oa/auth-core";
import {
  AUTH,
  PAGES,
  RoleSchema,
  SIGN_IN_PAGE,
  type SignInError,
  type SignInVia,
} from "@oa/shared";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { z } from "zod";
import { logAuth, oidcStage } from "../auth/audit.js";
import { authConfig } from "../auth/config.js";
import {
  buildAuthorizeRedirect,
  clearOidcCookie,
  handleCallback,
  logOidcFail,
  OidcRedeemError,
  OidcSilentFallback,
  OidcStateError,
  pickStateCookie,
  providerResponseMode,
  safeNext,
} from "../auth/oidc.js";
import { isGuestRole } from "../auth/policy.js";
import {
  type LinkOnlyProvider,
  providerGeneration,
} from "../auth/provider-sessions.js";
import { accessProvider } from "../auth/providers/access.js";
import { APPLE_ISSUER, appleProvider } from "../auth/providers/apple.js";
import { githubProvider } from "../auth/providers/github.js";
import { googleProvider } from "../auth/providers/google.js";
import { microsoftProvider } from "../auth/providers/microsoft.js";
import type { OidcProvider } from "../auth/providers/types.js";
import { isFreshAuthTime } from "../auth/reauth.js";
import { readRefused, refusedCookie } from "../auth/refused.js";
import { reviewerLoginConfig } from "../auth/reviewer.js";
import {
  clearSessionCookie,
  GUEST_MAX_AGE_S,
  readSession,
  revokeSession,
  sessionCookie,
  sessionCookieName,
  signSession,
} from "../auth/session.js";
import { authProvidersLive, signInMode } from "../auth/sign-in.js";
import { clearSupportSessionCookie } from "../auth/support-impersonation.js";
import { SignInRefused } from "../directory/signin.js";
import { readCapped } from "../http/body.js";
import { ApiError, toErrorResponse } from "../http/errors.js";
import { type AppEnv, execCtx } from "../http/middleware.js";
import { seedWelcomeAfter } from "../http/seed-welcome.js";
import { revokeUserLive } from "../runtime/revoke.js";
import { checkDirectorySignIn } from "../services/directory.js";
import { admit } from "../services/identity.js";
import { inviteInfo, v10Screens } from "../services/invite-page.js";
import { endImpersonationSession } from "../services/support-access.js";
import {
  getMismatchOwner,
  getUserWithEpoch,
  upsertOnLogin,
  upsertWithRole,
} from "../services/users.js";
import { utf8Decoder } from "../util/text.js";
import { clearLink, linkSetCookie } from "./codes.js";
import type { AppType } from "./index.js";

const redirect = (location: string, cookies: string[]) => {
  const h = new Headers({ location, "cache-control": "no-store" });
  for (const c of cookies) h.append("set-cookie", c);
  return new Response(null, { status: 302, headers: h });
};

const EmailSchema = z.string().email();

/**
 * Every refused redirect sign-in lands here (#359): the SPA shows the reason.
 * `next` is already safe (safeNext, in the OIDC state). A no_access refusal
 * also names the provider that refused (`via`, SignInVia), so the SPA can
 * say which account wasn't admitted.
 */
const toSignIn = (
  error: SignInError,
  next: string,
  cookies: string[],
  via: SignInVia,
) =>
  redirect(
    `${SIGN_IN_PAGE}?error=${error}&next=${encodeURIComponent(next)}${
      error === "no_access" ? `&via=${via}` : ""
    }`,
    cookies,
  );

/** The logged stage of a callback failure: an OidcStage enum value only. */
const catchStage = (e: unknown) =>
  e instanceof OidcStateError || e instanceof OidcRedeemError
    ? oidcStage(e.stage)
    : "failed";

/** #5958: which account was refused, kept for the no-access page. */
const keepRefused = async (
  c: Context<AppEnv>,
  email: string,
  cookies: string[],
): Promise<string[]> =>
  (await v10Screens(c.env, execCtx(c)))
    ? [...cookies, await refusedCookie(c.env, email)]
    : cookies;

export function mountAuth(app: AppType): void {
  // #5958: the named invite page. The token is the only key; a 404 says
  // nothing about why.
  app.get(AUTH.inviteInfo, async (c) => {
    const info = (await v10Screens(c.env, execCtx(c)))
      ? await inviteInfo(c.env, c.req.query("t") ?? "")
      : null;
    if (!info) throw new ApiError("not_found", "Not found");
    c.header("cache-control", "no-store");
    return c.json(info);
  });

  // #5958: this browser's own refused account, for the no-access page.
  app.get(AUTH.refused, async (c) => {
    if (!(await v10Screens(c.env, execCtx(c))))
      throw new ApiError("not_found", "Not found");
    const email = await readRefused(c);
    c.header("cache-control", "no-store");
    return c.json(email ? { email } : {});
  });

  app.get(AUTH.login, async (c) => {
    // Dedicated connector-directory review sandbox (#5661): direct un-parameterized
    // /auth/login (including /oauth/authorize redirects) to the reviewer form.
    // Ordinary installs leave REVIEWER_LOGIN_* unset (reviewerLoginConfig -> null).
    if (reviewerLoginConfig(c.env) && !c.req.query("via")) {
      return redirect(
        `${AUTH.reviewerLogin}?next=${encodeURIComponent(safeNext(c.env, c.req.query("next")))}`,
        [],
      );
    }
    const cfg = authConfig(c.env);
    const live = await authProvidersLive(c.env);
    // Direct sign-in: the SPA chooser; its Access button comes back with via=access.
    if (
      live.mode === "direct" &&
      !(cfg.providers.has("access") && c.req.query("via") === "access")
    )
      return redirect(
        `${SIGN_IN_PAGE}?next=${encodeURIComponent(safeNext(c.env, c.req.query("next")))}`,
        [],
      );
    if (!cfg.providers.has("access"))
      throw new ApiError("not_found", "Not found");
    const { location, stateCookie, evict } = await buildAuthorizeRedirect(
      c.env,
      accessProvider,
      c.req.query("next") ?? "/",
      {
        retry: c.req.query("retry") === "1",
        cookieHeader: c.req.header("cookie"),
        // A forced sign-in (#1372): the role proposal confirm page's
        // "Sign in again" (prompt=login, max_age=0 at Access).
        reauth: c.req.query("reauth") === "1",
      },
    );
    return redirect(location, [...evict, stateCookie]);
  });

  app.get(AUTH.callback, async (c) => {
    // The Access callback exists only while Access sign-in is enabled.
    if (!authConfig(c.env).providers.has("access"))
      throw new ApiError("not_found", "Not found");
    // This attempt's state cookie is single-use: cleared on success and on
    // every failure. Other attempts' cookies (other tabs) are left alone.
    const picked = await pickStateCookie(
      c.env,
      c.req.raw,
      c.req.query("state") ?? "",
    );
    const clear = picked ? [clearOidcCookie(c.env, picked.name)] : [];
    // A refused Access sign-in: in direct mode the SPA sign-in page with the
    // reason and `next` (like every other direct-mode refusal, #359; review
    // item 12); Access-only installs keep PAGES.noAccess.
    const refuse = async (next: string, email: string) => {
      const cookies = await keepRefused(c, email, clear);
      return signInMode(authConfig(c.env)) === "direct"
        ? toSignIn("no_access", next, cookies, "access")
        : redirect(PAGES.noAccess, cookies);
    };
    try {
      const { email, name, next, reauth } = await handleCallback(
        c.env,
        accessProvider,
        c.req.raw,
      );
      // The admission and its auth.signin audit row commit in one batch.
      const user = await upsertOnLogin(c.env, email, name, {
        provider: "access",
      });
      if (!user) {
        logOidcFail("no_access");
        logAuth({ provider: "access", outcome: "refused", stage: "no_access" });
        return refuse(next, email);
      }
      // The epoch must come from the row: a guest reactivated after #368,
      // or any user whose epoch a role change bumped, is otherwise issued a
      // dead cookie (e:0) and loops 401 -> /auth/login.
      const row = await getUserWithEpoch(c.env, user.id);
      if (!row || row.emailRecycled || row.user.email !== user.email) {
        logOidcFail("no_access");
        logAuth({ provider: "access", outcome: "refused", stage: "no_access" });
        return refuse(next, email);
      }
      // #2632: a member's own Welcome, once (Access sign-in too); never throws.
      await seedWelcomeAfter(c, user);
      const now = Date.now();
      const sess = sessionCookie(
        await signSession(c.env, user.id, now, {
          provider: "access",
          epoch: row.sessionEpoch,
          // The forced sign-in's marker (#1372), only when it was asked for
          // (?reauth=1: prompt=login, max_age=0). Access issues no auth_time
          // to check, so this trusts Access to honor prompt=login.
          ...(reauth ? { authAt: now } : {}),
        }),
        c.env,
      );
      logAuth({ provider: "access", outcome: "ok", uid: user.id });
      return redirect(next, [...clear, sess]);
    } catch (e) {
      logAuth({
        provider: "access",
        outcome: e instanceof ApiError ? "refused" : "error",
        stage: catchStage(e),
      });
      if (e instanceof OidcStateError) {
        // A second state failure stops here (no redirect loop): the sign-in
        // page says so, and only a click starts another attempt (#5959).
        if (e.retry) return toSignIn("expired", e.next, clear, "access");
        return redirect(
          `${AUTH.login}?next=${encodeURIComponent(e.next)}&retry=1`,
          clear,
        );
      }
      const res = toErrorResponse(e);
      for (const k of clear) res.headers.append("set-cookie", k);
      res.headers.set("cache-control", "no-store");
      return res;
    }
  });

  app.get(AUTH.loginGoogle, async (c) => {
    const g = authConfig(c.env).google;
    if (!g) throw new ApiError("not_found", "Not found");
    // Silent sign-in (#2026): the sign-up host's ticket rides this URL to the
    // broker, which alone decides (prompt=none + login_hint, or the picker).
    // Never with reauth, off the hosted broker, or when ANY session already
    // exists here (a silent result must not replace another user's session).
    const ticket = c.req.query("silent") ?? "";
    const reauth = c.req.query("reauth") === "1";
    const silent =
      ticket &&
      ticket.length <= SILENT_TICKET_MAX_LEN &&
      /^[A-Za-z0-9._-]+$/.test(ticket) &&
      g.transport.kind === "broker" &&
      !reauth &&
      !(await readSession(c.env, getCookie(c, sessionCookieName(c.env))))
        ? ticket
        : undefined;
    const { location, stateCookie, evict } = await buildAuthorizeRedirect(
      c.env,
      googleProvider,
      c.req.query("next") ?? "/",
      {
        retry: c.req.query("retry") === "1",
        cookieHeader: c.req.header("cookie"),
        // The owner's break-glass sign-in (P3 T18): Google re-authenticates.
        reauth,
        ...(silent ? { silent } : {}),
      },
    );
    // A URL that carried a ticket is never cached or sent on as a Referer.
    return redirect(location, [...evict, stateCookie]);
  });

  app.get(AUTH.callbackGoogle, async (c) => {
    // Single-use state cookie, as for Access.
    const picked = await pickStateCookie(
      c.env,
      c.req.raw,
      c.req.query("state") ?? "",
    );
    const clear = picked ? [clearOidcCookie(c.env, picked.name)] : [];
    let next = "/";
    try {
      const id = await handleCallback(c.env, googleProvider, c.req.raw);
      next = id.next;
      // A silent result never touches a session that appeared mid-flow (the
      // login route only starts one with none). Checked before admit() and
      // the directory sync, so a refusal leaves no user row or other effect.
      // The uid is unknown until admit, so any session refuses; the person is
      // already signed in and lands on `next`.
      if (id.silent) {
        const have = await readSession(
          c.env,
          getCookie(c, sessionCookieName(c.env)),
        );
        if (have) {
          logAuth({
            provider: "google",
            outcome: "refused",
            stage: "silent_other_session",
          });
          return redirect(id.next, clear);
        }
      }
      const r = await admit(c.env, authConfig(c.env), id);
      if (!r.ok) {
        logOidcFail(r.reason);
        logAuth({ provider: "google", outcome: "refused", stage: r.reason });
        // Weak evidence (#2590 G2): where codes are on, keep the verified
        // Google account in this browser so a code to this exact address can
        // link it; the sign-in page then asks for that code. Codes off: the
        // refusal stays needs_code, nothing is sent.
        if (r.reason === "needs_code") {
          const link = await linkSetCookie(c, id);
          if (link)
            return redirect(
              `${SIGN_IN_PAGE}?error=needs_code&next=${encodeURIComponent(
                id.next,
              )}&link=1`,
              [...clear, link],
            );
        }
        return toSignIn(
          r.reason,
          id.next,
          r.reason === "no_access"
            ? await keepRefused(c, id.email, clear)
            : clear,
          "google",
        );
      }
      // #2287, #2632: every member's own Welcome, once; never throws.
      await seedWelcomeAfter(c, r.user);
      try {
        await checkDirectorySignIn(c.env, r.user);
      } catch (e) {
        // The directory refused this user (P3 T14): no session.
        if (e instanceof SignInRefused) {
          logAuth({
            provider: "google",
            outcome: "refused",
            stage: "directory",
          });
          return toSignIn(
            e.why === "suspended" || e.why === "gone" ? "removed" : "failed",
            id.next,
            clear,
            "google",
          );
        }
        logAuth({ evt: "directory_sync_failed" });
      }
      // A protected owner refused by customer_mismatch still gets a session: only
      // the break-glass routes resolve it (P3 T18).
      const row =
        (await getUserWithEpoch(c.env, r.user.id)) ??
        (await getMismatchOwner(c.env, r.user.id));
      if (!row) {
        logAuth({ provider: "google", outcome: "error", stage: "no_user" });
        return toSignIn("failed", id.next, clear, "google");
      }
      // Break-glass (T18, #2470) needs a forced re-authentication. The flow
      // asked for it (?reauth=1, flow-bound: `ra` rides the signed state cookie,
      // never the callback URL) and it just completed interactively (account
      // chooser, state/PKCE/nonce, inside the flow TTL), so the marker is now.
      // Google ignores max_age=0 for a signed-in user, so auth_time can stay
      // at their last real login: it is not consulted.
      const now = Date.now();
      const authAt = id.reauth ? now : undefined;
      // A silent result never replaces a session that belongs to someone else.
      if (id.silent) {
        const have = await readSession(
          c.env,
          getCookie(c, sessionCookieName(c.env)),
        );
        if (have && have.uid !== r.user.id) {
          logAuth({
            provider: "google",
            outcome: "refused",
            stage: "silent_other_session",
          });
          return redirect(id.next, clear);
        }
      }
      const maxAgeS = isGuestRole(row.user.role) ? GUEST_MAX_AGE_S : undefined;
      const sess = sessionCookie(
        await signSession(c.env, r.user.id, now, {
          provider: "google",
          maxAgeS,
          tenant: id.tenant ?? undefined,
          hd: id.hd ?? id.tenant ?? undefined,
          epoch: row.sessionEpoch,
          ...(authAt !== undefined ? { authAt } : {}),
        }),
        c.env,
        maxAgeS,
      );
      logAuth({
        provider: "google",
        outcome: "ok",
        uid: r.user.id,
        tenant: id.tenant ?? undefined,
      });
      return redirect(id.next, [...clear, sess]);
    } catch (e) {
      // A silent attempt that needs the user: ONE retry with the picker (fresh
      // state and PKCE, no ticket, so it cannot loop).
      if (e instanceof OidcSilentFallback) {
        logAuth({
          provider: "google",
          outcome: "refused",
          stage: "silent_fallback",
        });
        return redirect(
          `${AUTH.loginGoogle}?next=${encodeURIComponent(e.next)}`,
          clear,
        );
      }
      logAuth({
        provider: "google",
        outcome: e instanceof ApiError ? "refused" : "error",
        stage: catchStage(e),
      });
      if (e instanceof OidcStateError) {
        if (e.retry) return toSignIn("expired", e.next, clear, "google");
        return redirect(
          `${AUTH.loginGoogle}?next=${encodeURIComponent(e.next)}&retry=1`,
          clear,
        );
      }
      if (e instanceof OidcRedeemError)
        return toSignIn(
          e.stage === "tenant" || e.stage === "expired" ? e.stage : "failed",
          e.next,
          clear,
          "google",
        );
      if (e instanceof ApiError) {
        const res = toErrorResponse(e);
        for (const k of clear) res.headers.append("set-cookie", k);
        res.headers.set("cache-control", "no-store");
        return res;
      }
      // Anything unexpected (D1, signing): the sign-in page, never a 500.
      logOidcFail("internal");
      return toSignIn("failed", next, clear, "google");
    }
  });

  // #3087: Microsoft, GitHub, and Apple (link-only providers).
  mountLinkOnlyProvider(
    app,
    microsoftProvider,
    "microsoft",
    AUTH.loginMicrosoft,
    AUTH.callbackMicrosoft,
  );
  mountLinkOnlyProvider(
    app,
    githubProvider,
    "github",
    AUTH.loginGithub,
    AUTH.callbackGithub,
  );
  mountLinkOnlyProvider(
    app,
    appleProvider,
    "apple",
    AUTH.loginApple,
    AUTH.callbackApple,
  );

  // CSRF-guarded by csrf() in createApp.
  app.post(AUTH.logout, async (c) => {
    if (c.var.impersonation) {
      await endImpersonationSession(
        c.env,
        c.var.impersonation,
        Date.now(),
        execCtx(c),
      );
      const h = new Headers({ "cache-control": "no-store" });
      h.append("set-cookie", clearSupportSessionCookie(c.env));
      return new Response(null, { status: 204, headers: h });
    }
    const revoked = await revokeSession(
      c.env,
      getCookie(c, sessionCookieName(c.env)),
    );
    if (revoked) {
      await revokeUserLive(c.env, revoked.uid, "session_logout", execCtx(c));
    }
    const h = new Headers({ "cache-control": "no-store" });
    h.append("set-cookie", clearSessionCookie(c.env));
    return new Response(null, { status: 204, headers: h });
  });

  app.get(AUTH.devLogin, async (c) => {
    if (c.env.ENVIRONMENT !== "dev")
      throw new ApiError("not_found", "Not found");
    const email = EmailSchema.safeParse((c.req.query("email") ?? "").trim());
    const role = RoleSchema.safeParse(c.req.query("role") ?? "member");
    if (!email.success || normalizeEmail(email.data) === null)
      throw new ApiError("bad_request", "Invalid email");
    if (!role.success) throw new ApiError("bad_request", "Invalid role");
    const user = await upsertWithRole(c.env, email.data, role.data);
    const row = await getUserWithEpoch(c.env, user.id);
    // ?fresh=1 (dev only, like the whole route): a session that stands in for
    // a forced interactive sign-in, so the real-browser e2e of the confirm
    // pages (#1426) can get past what a dev session is refused.
    const fresh = c.req.query("fresh") === "1";
    const now = Date.now();
    const sess = sessionCookie(
      await signSession(
        c.env,
        user.id,
        now,
        fresh
          ? { provider: "access", epoch: row?.sessionEpoch ?? 0, authAt: now }
          : { provider: "dev", epoch: row?.sessionEpoch ?? 0 },
      ),
      c.env,
    );
    return redirect(safeNext(c.env, c.req.query("next")), [sess]);
  });
}

function mountLinkOnlyProvider(
  app: AppType,
  provider: OidcProvider,
  id: LinkOnlyProvider,
  loginPath: string,
  callbackPath: string,
): void {
  app.get(loginPath, async (c) => {
    const cfg = authConfig(c.env);
    if (!cfg[id] || !(await providerGeneration(c.env, id)))
      throw new ApiError("not_found", "Not found");
    const { location, stateCookie, evict } = await buildAuthorizeRedirect(
      c.env,
      provider,
      c.req.query("next") ?? "/",
      {
        retry: c.req.query("retry") === "1",
        cookieHeader: c.req.header("cookie"),
        // GitHub OAuth Apps do not support prompt=login / max_age=0 and
        // redirect back silently; never mark a GitHub flow as step-up reauth.
        reauth: id !== "github" && c.req.query("reauth") === "1",
      },
    );
    return redirect(location, [...evict, stateCookie]);
  });

  const handle = async (c: Context<AppEnv>) => {
    const cfg = authConfig(c.env);
    const gen = cfg[id] ? await providerGeneration(c.env, id) : null;
    if (!gen) throw new ApiError("not_found", "Not found");
    const mode = providerResponseMode(provider, c.env);
    const sameSite: "Lax" | "None" = mode === "form_post" ? "None" : "Lax";
    let params: URLSearchParams;
    if (mode === "form_post") {
      if (c.req.method !== "POST") throw new ApiError("not_found", "Not found");
      const origin = c.req.header("origin");
      if (origin !== undefined && origin !== APPLE_ISSUER)
        throw new ApiError("forbidden", "Invalid origin");
      const ct = (c.req.header("content-type") ?? "").toLowerCase();
      if (!ct.startsWith("application/x-www-form-urlencoded"))
        throw new ApiError("bad_request", "Invalid content type");
      const raw = await readCapped(c, 32_768);
      params = new URLSearchParams(utf8Decoder.decode(raw));
    } else {
      if (c.req.method !== "GET") throw new ApiError("not_found", "Not found");
      params = new URL(c.req.raw.url).searchParams;
    }
    const picked = await pickStateCookie(
      c.env,
      c.req.raw,
      params.get("state") ?? "",
    );
    const clear = picked ? [clearOidcCookie(c.env, picked.name, sameSite)] : [];
    let next = "/";
    try {
      const verified = await handleCallback(c.env, provider, c.req.raw, params);
      next = verified.next;
      const r = await admit(c.env, cfg, verified);
      if (!r.ok) {
        logOidcFail(r.reason);
        logAuth({ provider: id, outcome: "refused", stage: r.reason });
        if (r.reason === "needs_code") {
          const link = await linkSetCookie(c, verified);
          return redirect(
            `${SIGN_IN_PAGE}?link=1&next=${encodeURIComponent(verified.next)}${verified.privateEmail ? "&relay=1" : ""}`,
            [...clear, link ?? clearLink(c)],
          );
        }
        return toSignIn(
          r.reason,
          verified.next,
          r.reason === "no_access"
            ? await keepRefused(c, verified.email, clear)
            : clear,
          id,
        );
      }
      // admit() has already checked the bound Workspace identity, customer_mismatch,
      // and session_epoch before touch().
      const row = await getUserWithEpoch(c.env, r.user.id);
      if (!row || row.sessionEpoch !== r.sessionEpoch) {
        logAuth({ provider: id, outcome: "error", stage: "no_user" });
        return toSignIn("failed", verified.next, clear, id);
      }
      const now = Date.now();
      // Only stamp fresh authAt on a requested step-up when the provider
      // actually vouches for a fresh authentication via auth_time (never GitHub).
      const authAt =
        verified.reauth &&
        id !== "github" &&
        isFreshAuthTime(verified.authTime, now)
          ? Math.min(verified.authTime, now)
          : undefined;
      await seedWelcomeAfter(c, row.user);
      const maxAgeS = isGuestRole(row.user.role) ? GUEST_MAX_AGE_S : undefined;
      const sess = sessionCookie(
        await signSession(c.env, r.user.id, now, {
          provider: id,
          maxAgeS,
          linkGeneration: gen,
          epoch: row.sessionEpoch,
          ...(authAt !== undefined ? { authAt } : {}),
        }),
        c.env,
        maxAgeS,
      );
      logAuth({ provider: id, outcome: "ok", uid: r.user.id });
      return redirect(verified.next, [...clear, sess]);
    } catch (e) {
      logAuth({
        provider: id,
        outcome: e instanceof ApiError ? "refused" : "error",
        stage: catchStage(e),
      });
      if (e instanceof OidcStateError) {
        if (e.retry) return toSignIn("expired", e.next, clear, id);
        return redirect(
          `${loginPath}?next=${encodeURIComponent(e.next)}&retry=1`,
          clear,
        );
      }
      if (e instanceof OidcRedeemError)
        return toSignIn(
          e.stage === "expired" ? "expired" : "failed",
          e.next,
          clear,
          id,
        );
      if (e instanceof ApiError) {
        const res = toErrorResponse(e);
        for (const k of clear) res.headers.append("set-cookie", k);
        res.headers.set("cache-control", "no-store");
        return res;
      }
      logOidcFail("internal");
      return toSignIn("failed", next, clear, id);
    }
  };

  if (typeof provider.responseMode === "function") {
    app.get(callbackPath, handle);
    app.post(callbackPath, handle);
  } else if (provider.responseMode === "form_post") {
    app.post(callbackPath, handle);
  } else {
    app.get(callbackPath, handle);
  }
}
