import { normalizeEmail } from "@oa/auth-core";
import { AUTH, RATE_PREFIX } from "@oa/shared";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import { z } from "zod";
import { logAuth } from "../auth/audit.js";
import { safeNext } from "../auth/oidc.js";
import {
  isReviewerAccountEligible,
  REVIEWER_PASSWORD_MAX_LEN,
  REVIEWER_SESSION_MAX_AGE_S,
  type ReviewerLoginConfig,
  reviewerLoginConfig,
  verifyReviewerCredentials,
} from "../auth/reviewer.js";
import { sessionCookie, signSession } from "../auth/session.js";
import { stmt } from "../db/stmt.js";
import { readCapped } from "../http/body.js";
import { ApiError, appOrigin, errorJson } from "../http/errors.js";
import { FAVICON_TAGS } from "../http/head.js";
import { type AppEnv, CSRF_HEADER } from "../http/middleware.js";
import {
  checkFormCsrf,
  FORM_CSRF_TTL_S,
  formCsrf,
  html,
  pageResponse,
  SafeHtml,
} from "../http/pages.js";
import { ipKey } from "../runtime/routes.js";
import { signInAudit } from "../services/audit.js";
import { getUserWithEpoch } from "../services/users.js";
import { b64urlEncode, sha256Hex } from "../util/crypto.js";
import { utf8Decoder } from "../util/text.js";
import type { AppType } from "./index.js";

const CSRF_SCOPE = "reviewer-login";
const MAX_BODY_BYTES = 4096;
const INVALID_MESSAGE = "Invalid email or password.";

const JsonLoginSchema = z.strictObject({
  email: z.string().trim().min(1).max(320),
  password: z.string().min(1).max(REVIEWER_PASSWORD_MAX_LEN),
  next: z.string().optional(),
});

const csrfCookieName = (c: Context<AppEnv>) =>
  c.env.ENVIRONMENT === "dev" ? "oa_rev_csrf" : "__Host-oa_rev_csrf";

const csrfCookieAttrs = (c: Context<AppEnv>) =>
  c.env.ENVIRONMENT === "dev"
    ? "HttpOnly; SameSite=Lax; Path=/"
    : "HttpOnly; Secure; SameSite=Lax; Path=/";

const setCsrfCookie = (c: Context<AppEnv>, nonce: string) =>
  `${csrfCookieName(c)}=${nonce}; ${csrfCookieAttrs(c)}; Max-Age=${FORM_CSRF_TTL_S}`;

const clearCsrfCookie = (c: Context<AppEnv>) =>
  `${csrfCookieName(c)}=; ${csrfCookieAttrs(c)}; Max-Age=0`;

function requireReviewerConfig(c: Context<AppEnv>): ReviewerLoginConfig {
  const cfg = reviewerLoginConfig(c.env);
  if (!cfg) throw new ApiError("not_found", "Not found");
  return cfg;
}

async function renderLoginPage(
  c: Context<AppEnv>,
  opts: {
    next: string;
    status: 200 | 401 | 403 | 429 | 503;
    error?: string;
    email?: string;
  },
): Promise<Response> {
  const nonce = b64urlEncode(crypto.getRandomValues(new Uint8Array(16)));
  const csrf = await formCsrf(c.env, CSRF_SCOPE, "anon", nonce);
  const headers = new Headers();
  headers.append("set-cookie", setCsrfCookie(c, nonce));
  if (opts.status === 429) headers.set("retry-after", "60");
  const doc = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<meta name="referrer" content="no-referrer">
<title>Reviewer Sign In — Open Artifacts</title>
${new SafeHtml(FAVICON_TAGS)}
<style>
:root{color-scheme:light;--bg:#eef0f3;--surface:#fff;--divider:#e0e3e8;--border:#bec4cd;--border-strong:#848b95;--text:#15181c;--text-2:#454c56;--muted:#5f6670;--accent:#2350d0;--err:#b42318;--err-soft:#fef3f2;--shadow:0 1px 0 rgba(20,24,30,.04),0 0 0 1px var(--border)}
@media (prefers-color-scheme:dark){:root{color-scheme:dark;--bg:#131518;--surface:#1c1f23;--divider:#2c3037;--border:#3b414a;--border-strong:#676e78;--text:#e9ebee;--text-2:#b7bdc6;--muted:#9097a1;--accent:#7f9cff;--err:#f97066;--err-soft:#341a1a;--shadow:0 0 0 1px var(--border)}}
*{box-sizing:border-box}
html,body{margin:0}
body{min-height:100vh;display:flex;flex-direction:column;align-items:center;padding:0 16px;background:var(--bg);color:var(--text);font:400 14px/1.45 "Geist",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
header{width:100%;max-width:960px;height:56px;display:flex;align-items:center;font-weight:600;font-size:14px}
header span{margin-left:auto;font-weight:400;font-size:12px;color:var(--muted);font-family:ui-monospace,"SF Mono",Menlo,monospace}
main{flex:1;width:100%;display:flex;align-items:center;justify-content:center;padding:24px 0 64px}
.card{width:100%;max-width:400px;background:var(--surface);border-radius:8px;box-shadow:var(--shadow);padding:28px}
h1{margin:0 0 6px;font-size:20px;line-height:1.25;font-weight:600;letter-spacing:-.02em}
p.lead{margin:0 0 20px;color:var(--text-2);font-size:13px}
.error{margin:0 0 16px;padding:10px 12px;border-radius:6px;background:var(--err-soft);color:var(--err);font-size:13px;border:1px solid var(--err)}
label{display:block;font-size:13px;font-weight:500;margin:0 0 6px}
input[type="email"],input[type="password"]{width:100%;height:38px;padding:0 12px;margin:0 0 14px;border-radius:6px;border:1px solid var(--border);background:var(--surface);color:var(--text);font:inherit}
input:focus{outline:2px solid var(--accent);outline-offset:1px;border-color:var(--accent)}
button{width:100%;height:38px;border-radius:6px;border:1px solid var(--text);background:var(--text);color:var(--surface);font:inherit;font-weight:500;cursor:pointer}
button:hover{opacity:.92}
.foot{margin:16px 0 0;font-size:12px;color:var(--muted);text-align:center}
</style>
</head>
<body>
<header>Open Artifacts<span>${c.env.APP_HOST}</span></header>
<main>
  <form class="card" method="post" action="${AUTH.reviewerLogin}">
    <input type="hidden" name="csrf" value="${csrf}">
    <input type="hidden" name="next" value="${opts.next}">
    <h1>Directory reviewer sign in</h1>
    <p class="lead">Sign in with your assigned review sandbox credentials to continue.</p>
    ${opts.error ? html`<div class="error" role="alert">${opts.error}</div>` : ""}
    <label for="email">Email</label>
    <input id="email" name="email" type="email" autocomplete="username" required value="${opts.email ?? ""}">
    <label for="password">Password</label>
    <input id="password" name="password" type="password" autocomplete="current-password" required>
    <button type="submit">Sign in</button>
    <p class="foot">Dedicated review sandbox workspace.</p>
  </form>
</main>
</body>
</html>`;
  return pageResponse(doc.toString(), opts.status, headers);
}

async function enforceReviewerRateLimits(
  c: Context<AppEnv>,
  submittedEmail: string,
): Promise<{ ok: true } | { ok: false; status: 429 | 503; message: string }> {
  const rl = c.env.RL_ANON;
  if (!rl) {
    if (c.env.ENVIRONMENT === "dev") return { ok: true };
    return {
      ok: false,
      status: 503,
      message: "Sign-in is temporarily unavailable.",
    };
  }
  const ip = ipKey(c.req.header("cf-connecting-ip") ?? "") ?? "unknown";
  const emailNorm =
    normalizeEmail(submittedEmail) ?? submittedEmail.trim().toLowerCase();
  const emailHash = (await sha256Hex(emailNorm || "empty")).slice(0, 32);
  const [ipRes, emailRes] = await Promise.all([
    rl.limit({ key: RATE_PREFIX.reviewerLoginIp + ip }),
    rl.limit({ key: RATE_PREFIX.reviewerLoginEmail + emailHash }),
  ]);
  if (!ipRes.success || !emailRes.success) {
    return {
      ok: false,
      status: 429,
      message: "Too many sign-in attempts. Wait a minute and try again.",
    };
  }
  return { ok: true };
}

export function mountReviewerAuth(app: AppType): void {
  app.get(AUTH.reviewerLogin, async (c) => {
    requireReviewerConfig(c);
    const next = safeNext(c.env, c.req.query("next"));
    return renderLoginPage(c, { next, status: 200 });
  });

  app.post(AUTH.reviewerLogin, async (c) => {
    const cfg = requireReviewerConfig(c);
    const ct = (c.req.header("content-type") ?? "").toLowerCase();
    const isJson = ct.startsWith("application/json");
    const isForm = ct.startsWith("application/x-www-form-urlencoded");
    if (!isJson && !isForm) {
      throw new ApiError("bad_request", "Invalid content type");
    }

    const site = c.req.header("sec-fetch-site");
    const origin = c.req.header("origin");
    const expectedOrigin = appOrigin(c.env);
    if (
      (site !== undefined && site !== "same-origin") ||
      (origin !== undefined &&
        origin !== expectedOrigin &&
        !(isForm && origin === "null" && site === "same-origin"))
    ) {
      throw new ApiError("csrf", "Cross-site login request refused");
    }
    if (
      isJson &&
      ((site !== "same-origin" && origin !== expectedOrigin) ||
        c.req.header(CSRF_HEADER) !== "1")
    ) {
      throw new ApiError("csrf", "Cross-site or malformed login request");
    }

    const raw = await readCapped(c, MAX_BODY_BYTES);
    const bodyText = utf8Decoder.decode(raw);

    let email = "";
    let password = "";
    let next = "/";

    if (isJson) {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(bodyText);
      } catch {
        throw new ApiError("bad_request", "Invalid JSON body");
      }
      const parsed = JsonLoginSchema.safeParse(parsedJson);
      if (!parsed.success) {
        throw new ApiError("bad_request", "Invalid request body");
      }
      email = parsed.data.email;
      password = parsed.data.password;
      next = safeNext(c.env, parsed.data.next);
    } else {
      const params = new URLSearchParams(bodyText);
      const csrf = params.get("csrf") ?? "";
      const nonce = getCookie(c, csrfCookieName(c)) ?? "";
      next = safeNext(c.env, params.get("next") ?? undefined);
      if (
        !nonce ||
        !(await checkFormCsrf(c.env, CSRF_SCOPE, "anon", nonce, csrf))
      ) {
        return renderLoginPage(c, {
          next,
          status: 403,
          error: "This sign-in page expired. Please try again.",
        });
      }
      email = (params.get("email") ?? "").trim();
      password = params.get("password") ?? "";
    }

    const limited = await enforceReviewerRateLimits(c, email);
    if (!limited.ok) {
      logAuth({
        provider: "reviewer",
        outcome: "refused",
        stage: limited.status === 429 ? "rate_limited" : "limiter_unbound",
      });
      if (isJson) {
        return errorJson(
          limited.status,
          limited.status === 429 ? "rate_limited" : "internal",
          limited.message,
          undefined,
          limited.status === 429
            ? { "cache-control": "no-store", "retry-after": "60" }
            : { "cache-control": "no-store" },
        );
      }
      return renderLoginPage(c, {
        next,
        status: limited.status,
        error: limited.message,
      });
    }

    const failUnauthorized = (stage: string) => {
      logAuth({ provider: "reviewer", outcome: "refused", stage });
      if (isJson) {
        return errorJson(401, "unauthorized", INVALID_MESSAGE, undefined, {
          "cache-control": "no-store",
        });
      }
      return renderLoginPage(c, {
        next,
        status: 401,
        error: INVALID_MESSAGE,
        email,
      });
    };

    const valid = await verifyReviewerCredentials(cfg, email, password);
    if (!valid) {
      return failUnauthorized("invalid_credentials");
    }

    // Look up the single pre-provisioned active member account (never auto-creates,
    // never admits owner/admin/guest or recycled mailboxes).
    const found = await stmt(
      c.env.DB,
      "select id from users where email = ?1 and status = 'active' and email_recycled = 0",
    )
      .bind(cfg.email)
      .first<{ id: string }>();
    const row = found ? await getUserWithEpoch(c.env, found.id) : null;
    if (!row || !isReviewerAccountEligible(cfg, row)) {
      return failUnauthorized("account_unavailable");
    }

    const now = Date.now();
    await c.env.DB.batch([
      stmt(
        c.env.DB,
        "update users set last_seen_at = ?1 where id = ?2 and status = 'active' and role = 'member' and email_recycled = 0",
      ).bind(now, row.user.id),
      signInAudit(c.env, row.user.id, "reviewer"),
    ]);

    const sess = sessionCookie(
      await signSession(c.env, row.user.id, now, {
        provider: "reviewer",
        epoch: row.sessionEpoch,
        maxAgeS: REVIEWER_SESSION_MAX_AGE_S,
      }),
      c.env,
      REVIEWER_SESSION_MAX_AGE_S,
    );

    logAuth({ provider: "reviewer", outcome: "ok", uid: row.user.id });

    if (isJson) {
      const res = c.json({ next, user: row.user });
      res.headers.append("set-cookie", sess);
      res.headers.set("cache-control", "no-store");
      return res;
    }

    const headers = new Headers({
      location: next,
      "cache-control": "no-store",
    });
    headers.append("set-cookie", clearCsrfCookie(c));
    headers.append("set-cookie", sess);
    return new Response(null, { status: 302, headers });
  });
}
