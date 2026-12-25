import { AUTH, R, RATE_PREFIX } from "@oa/shared";
import { interactiveSession, requireUser } from "../auth/authz.js";
import { authConfig } from "../auth/config.js";
import { isGuestRole } from "../auth/policy.js";
import {
  clearSupportSessionCookie,
  supportSessionCookie,
} from "../auth/support-impersonation.js";
import { ApiError } from "../http/errors.js";
import { execCtx } from "../http/middleware.js";
import {
  consumeSupportHandoffCode,
  createSupportAccessGrant,
  endImpersonationSession,
  getSupportAccessStatus,
  isSupportAccessEnabled,
  revokeOrEndSupportAccess,
} from "../services/support-access.js";
import type { AppType } from "./index.js";

const notFound = () => new ApiError("not_found", "Not found");

/**
 * Customer-facing support-access grant controls (Account > Profile, hosted only),
 * single-use browser handoff redemption, and read-only impersonation exit
 * (open-artifacts-cloud#1132, DoR J9yzBFEWY1qt38YW v1).
 */
export function mountSupportAccess(app: AppType): void {
  app.get(AUTH.supportAccessRedeem, async (c) => {
    const env = c.env;
    if (
      !(await isSupportAccessEnabled(
        env,
        { id: "system", role: "owner", email: "" },
        execCtx(c),
      ))
    ) {
      throw notFound();
    }
    const rl = env.RL_ANON;
    if (rl) {
      const ip = c.req.header("cf-connecting-ip") ?? "";
      const key =
        RATE_PREFIX.supportRedeem + `${authConfig(env).installKey}:${ip}`;
      if (!(await rl.limit({ key })).success) {
        throw new ApiError("rate_limited", "Too many requests");
      }
    }
    const code = c.req.query("code") ?? "";
    const consumed = await consumeSupportHandoffCode(env, code);
    if (!consumed) throw notFound();

    const headers = new Headers({
      location: "/",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    });
    headers.append(
      "set-cookie",
      supportSessionCookie(consumed.token, env, consumed.maxAgeS),
    );
    return new Response(null, { status: 302, headers });
  });

  app.get(R.meSupportAccess, async (c) => {
    const user = requireUser(c);
    if (
      c.env.HOSTED !== "1" ||
      !interactiveSession(c) ||
      c.var.impersonation !== null ||
      isGuestRole(user.role)
    ) {
      throw notFound();
    }
    c.header("cache-control", "private, no-store");
    return c.json(await getSupportAccessStatus(c.env, user.id));
  });

  app.post(R.meSupportAccess, async (c) => {
    const user = requireUser(c);
    if (
      c.env.HOSTED !== "1" ||
      !interactiveSession(c) ||
      c.var.impersonation !== null ||
      isGuestRole(user.role)
    ) {
      throw notFound();
    }
    c.header("cache-control", "private, no-store");
    return c.json(await createSupportAccessGrant(c.env, user.id));
  });

  app.delete(R.meSupportAccess, async (c) => {
    const user = requireUser(c);
    if (
      c.env.HOSTED !== "1" ||
      !interactiveSession(c) ||
      c.var.impersonation !== null ||
      isGuestRole(user.role)
    ) {
      throw notFound();
    }
    c.header("cache-control", "private, no-store");
    return c.json(
      await revokeOrEndSupportAccess(c.env, user.id, Date.now(), execCtx(c)),
    );
  });

  app.post(R.supportAccessExit, async (c) => {
    if (c.env.HOSTED !== "1") throw notFound();
    const imp = c.var.impersonation;
    if (!imp) throw notFound();
    await endImpersonationSession(c.env, imp, Date.now(), execCtx(c));
    c.header("set-cookie", clearSupportSessionCookie(c.env), { append: true });
    c.header("cache-control", "private, no-store");
    return c.json({ ok: true as const });
  });
}
