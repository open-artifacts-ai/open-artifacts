import { AUTH, SIGN_IN_PAGE } from "@oa/shared";
import type { Context } from "hono";
import { ApiError } from "../http/errors.js";
import { type AppEnv, BREAK_GLASS_MS } from "../http/middleware.js";
import { authConfig } from "./config.js";

/** How recent the session's forced sign-in must be for a sensitive change (the break-glass window). */
export const REAUTH_FRESH_MS = BREAK_GLASS_MS;

/** Allowed clock skew when checking freshness of auth timestamps. */
export const REAUTH_CLOCK_SKEW_MS = 60_000;

/** Whether a timestamp (ms) is within the fresh re-auth window (with clock skew). */
export function isFreshAuthTime(
  t: number | null | undefined,
  now = Date.now(),
): boolean {
  return (
    t !== null &&
    t !== undefined &&
    t >= now - REAUTH_FRESH_MS &&
    t <= now + REAUTH_CLOCK_SKEW_MS
  );
}

/**
 * Whether this cookie session is a forced sign-in recent enough: the session
 * is new and its re-auth marker (`a`, set when a forced (?reauth=1) flow with
 * provider re-authentication completes, or by an email code sign-in) is too.
 * Google's auth_time is not used: it ignores max_age=0 for a signed-in user.
 * A plain silent sign-in has no marker, so a fresh iat alone never passes (as
 * bus/role-confirm.ts).
 */
export function freshReauth(c: Context<AppEnv>, now = Date.now()): boolean {
  return (
    isFreshAuthTime(c.var.sessionIat, now) &&
    isFreshAuthTime(c.var.sessionAuthAt, now)
  );
}

/**
 * The forced sign-in that brings the member back to `next`, or null when the
 * current sign-in method cannot step up interactively (GitHub OAuth Apps do
 * not support prompt=login/max_age=0 and email codes are unavailable).
 */
export function reauthUrl(c: Context<AppEnv>, next: string): string | null {
  const n = encodeURIComponent(next);
  if (c.var.authMethod === "google")
    return `${AUTH.loginGoogle}?reauth=1&next=${n}`;
  if (c.var.authMethod === "microsoft")
    return `${AUTH.loginMicrosoft}?reauth=1&next=${n}`;
  if (c.var.authMethod === "github") {
    const cfg = authConfig(c.env);
    const emailCodesOn =
      cfg.emailCodes && !(c.env.HOSTED === "1" && !cfg.turnstile);
    return emailCodesOn ? `${SIGN_IN_PAGE}?next=${n}` : null;
  }
  if (c.var.authMethod === "apple")
    return `${AUTH.loginApple}?reauth=1&next=${n}`;
  if (c.var.authMethod === "access")
    return `${AUTH.login}?via=access&reauth=1&next=${n}`;
  return `${SIGN_IN_PAGE}?next=${n}`;
}

/** 401 reauth_required (details { reauthUrl }) unless the session is a fresh forced sign-in. */
export function requireFreshReauth(
  c: Context<AppEnv>,
  next = "/settings/security",
): void {
  if (!freshReauth(c))
    throw new ApiError("reauth_required", "Confirm it's you: log in again", {
      reauthUrl: reauthUrl(c, next),
    });
}
