import { env } from "cloudflare:workers";
import { AUTH, DESKTOP_APP_FLAG, newId, R } from "@oa/shared";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import {
  hashReviewerPassword,
  parseReviewerPasswordHash,
  REVIEWER_SESSION_MAX_AGE_S,
  reviewerLoginConfig,
} from "../src/auth/reviewer.js";
import {
  readSignedSession,
  renewalDue,
  sessionCookieName,
  signSession,
} from "../src/auth/session.js";
import { getDb } from "../src/db/client.js";
import { users } from "../src/db/schema.js";
import { upsertWithRole } from "../src/services/users.js";
import {
  APP,
  authorizeUrl,
  callWorker,
  close,
  connect,
  consentPage,
  cookiePairs,
  decide,
  E,
  limiter,
  nextIp,
  pkce,
  REDIRECT,
  register,
  tool,
} from "./mcp-helpers.js";

const tag = newId().slice(0, 6).toLowerCase();
const REVIEWER_EMAIL = `reviewer-${tag}@sandbox.example`;
const REVIEWER_PASSWORD = `Rev!Pass-${tag}-987654321`;
const OTHER_MEMBER_EMAIL = `other-member-${tag}@sandbox.example`;
const ADMIN_EMAIL = `admin-${tag}@sandbox.example`;
const OWNER_EMAIL = `owner-${tag}@sandbox.example`;
const GUEST_EMAIL = `guest-${tag}@sandbox.example`;

let reviewerHash = "";
let reviewerUserId = "";

function extractField(html: string, name: string): string {
  return new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "";
}

function sessionCookieFrom(res: Response): string | null {
  for (const pair of cookiePairs(res)) {
    if (/^(?:__Host-)?oa_session=/.test(pair)) return pair;
  }
  return null;
}

function reviewerEnv(over: Record<string, unknown> = {}) {
  return E({
    ENVIRONMENT: "production",
    OWNER_EMAIL,
    REVIEWER_LOGIN_EMAIL: REVIEWER_EMAIL,
    REVIEWER_LOGIN_PASSWORD_HASH: reviewerHash,
    ...limiter(30),
    ...over,
  });
}

async function formSignIn(
  email: string,
  password: string,
  next = "/",
  e: unknown = reviewerEnv(),
  ip = nextIp(),
) {
  const getRes = await callWorker(
    new Request(
      `${APP}${AUTH.reviewerLogin}?next=${encodeURIComponent(next)}`,
      { headers: { "cf-connecting-ip": ip } },
    ),
    e,
  );
  expect(getRes.status).toBe(200);
  const html = await getRes.text();
  const csrf = extractField(html, "csrf");
  const csrfCookie = cookiePairs(getRes).find((c) =>
    c.includes("oa_rev_csrf="),
  );
  expect(csrf).toBeTruthy();
  expect(csrfCookie).toBeTruthy();

  const body = new URLSearchParams({
    csrf,
    next,
    email,
    password,
  }).toString();

  return callWorker(
    new Request(`${APP}${AUTH.reviewerLogin}`, {
      method: "POST",
      headers: {
        cookie: csrfCookie ?? "",
        "content-type": "application/x-www-form-urlencoded",
        origin: APP,
        "sec-fetch-site": "same-origin",
        "cf-connecting-ip": ip,
      },
      body,
    }),
    e,
  );
}

beforeAll(async () => {
  reviewerHash = await hashReviewerPassword(REVIEWER_PASSWORD);
  const rev = await upsertWithRole(env, REVIEWER_EMAIL, "member");
  reviewerUserId = rev.id;
  await upsertWithRole(env, OTHER_MEMBER_EMAIL, "member");
  await upsertWithRole(env, ADMIN_EMAIL, "admin");
  await upsertWithRole(env, OWNER_EMAIL, "owner");
  await upsertWithRole(env, GUEST_EMAIL, "guest");
});

describe("Reviewer sandbox auth (#5661 Deliverable 3): fail-closed config", () => {
  it("returns 404 on GET/POST /auth/reviewer and leaves /auth/login untouched when env bindings are unset", async () => {
    const plainEnv = E({
      ENVIRONMENT: "production",
      OWNER_EMAIL,
      REVIEWER_LOGIN_EMAIL: undefined,
      REVIEWER_LOGIN_PASSWORD_HASH: undefined,
    });
    expect(reviewerLoginConfig(plainEnv)).toBeNull();

    const g = await callWorker(
      new Request(`${APP}${AUTH.reviewerLogin}`),
      plainEnv,
    );
    expect(g.status).toBe(404);

    const p = await callWorker(
      new Request(`${APP}${AUTH.reviewerLogin}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: APP,
          "sec-fetch-site": "same-origin",
          "x-oa-request": "1",
        },
        body: JSON.stringify({
          email: REVIEWER_EMAIL,
          password: REVIEWER_PASSWORD,
        }),
      }),
      plainEnv,
    );
    expect(p.status).toBe(404);

    // /auth/login stays on normal Access/direct flow, never /auth/reviewer
    const loginRes = await callWorker(
      new Request(`${APP}${AUTH.login}?next=%2F`),
      plainEnv,
    );
    expect(loginRes.headers.get("location") ?? "").not.toContain(
      AUTH.reviewerLogin,
    );
  });

  it("fails closed when hash is malformed, partial, or REVIEWER_LOGIN_EMAIL matches OWNER_EMAIL", async () => {
    expect(parseReviewerPasswordHash("plain-password")).toBeNull();
    expect(parseReviewerPasswordHash("pbkdf2_sha256$1000$abc$def")).toBeNull();
    expect(
      reviewerLoginConfig(
        E({
          OWNER_EMAIL,
          REVIEWER_LOGIN_EMAIL: OWNER_EMAIL.toUpperCase(),
          REVIEWER_LOGIN_PASSWORD_HASH: reviewerHash,
        }),
      ),
    ).toBeNull();

    const badOwnerEnv = reviewerEnv({
      REVIEWER_LOGIN_EMAIL: OWNER_EMAIL,
    });
    const res = await callWorker(
      new Request(`${APP}${AUTH.reviewerLogin}`),
      badOwnerEnv,
    );
    expect(res.status).toBe(404);

    const partialEnv = reviewerEnv({
      REVIEWER_LOGIN_PASSWORD_HASH: undefined,
    });
    expect(
      (await callWorker(new Request(`${APP}${AUTH.reviewerLogin}`), partialEnv))
        .status,
    ).toBe(404);
  });
});

describe("Reviewer sandbox auth (#5661 Deliverable 3): security & rate limits", () => {
  it("rejects wrong email and wrong password with identical 401 and no session cookie", async () => {
    const e = reviewerEnv();
    const wrongPass = await callWorker(
      new Request(`${APP}${AUTH.reviewerLogin}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: APP,
          "sec-fetch-site": "same-origin",
          "x-oa-request": "1",
          "cf-connecting-ip": nextIp(),
        },
        body: JSON.stringify({
          email: REVIEWER_EMAIL,
          password: "wrong-password-123",
        }),
      }),
      e,
    );
    const wrongEmail = await callWorker(
      new Request(`${APP}${AUTH.reviewerLogin}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: APP,
          "sec-fetch-site": "same-origin",
          "x-oa-request": "1",
          "cf-connecting-ip": nextIp(),
        },
        body: JSON.stringify({
          email: OTHER_MEMBER_EMAIL,
          password: REVIEWER_PASSWORD,
        }),
      }),
      e,
    );

    expect(wrongPass.status).toBe(401);
    expect(wrongEmail.status).toBe(401);
    expect(wrongPass.headers.get("cache-control")).toBe("no-store");
    expect(wrongEmail.headers.get("cache-control")).toBe("no-store");
    expect(sessionCookieFrom(wrongPass)).toBeNull();
    expect(sessionCookieFrom(wrongEmail)).toBeNull();
    expect(await wrongPass.json()).toEqual(await wrongEmail.json());
  });

  it("enforces CSRF and same-origin checks on POST /auth/reviewer", async () => {
    const e = reviewerEnv();
    // Missing X-OA-Request on JSON
    const noHeader = await callWorker(
      new Request(`${APP}${AUTH.reviewerLogin}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: APP,
          "sec-fetch-site": "same-origin",
          "cf-connecting-ip": nextIp(),
        },
        body: JSON.stringify({
          email: REVIEWER_EMAIL,
          password: REVIEWER_PASSWORD,
        }),
      }),
      e,
    );
    expect(noHeader.status).toBe(403);

    // Mismatched Origin even with Sec-Fetch-Site: same-origin (JSON)
    const mismatchedOriginJson = await callWorker(
      new Request(`${APP}${AUTH.reviewerLogin}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example",
          "sec-fetch-site": "same-origin",
          "x-oa-request": "1",
          "cf-connecting-ip": nextIp(),
        },
        body: JSON.stringify({
          email: REVIEWER_EMAIL,
          password: REVIEWER_PASSWORD,
        }),
      }),
      e,
    );
    expect(mismatchedOriginJson.status).toBe(403);

    // Sec-Fetch-Site: same-site (non-same-origin) is rejected
    const sameSite = await callWorker(
      new Request(`${APP}${AUTH.reviewerLogin}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: APP,
          "sec-fetch-site": "same-site",
          "x-oa-request": "1",
          "cf-connecting-ip": nextIp(),
        },
        body: JSON.stringify({
          email: REVIEWER_EMAIL,
          password: REVIEWER_PASSWORD,
        }),
      }),
      e,
    );
    expect(sameSite.status).toBe(403);

    // Mismatched Origin with Sec-Fetch-Site: same-origin (form POST)
    const mismatchedOriginForm = await callWorker(
      new Request(`${APP}${AUTH.reviewerLogin}`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "https://evil.example",
          "sec-fetch-site": "same-origin",
          "cf-connecting-ip": nextIp(),
        },
        body: new URLSearchParams({
          csrf: "12345.fake",
          email: REVIEWER_EMAIL,
          password: REVIEWER_PASSWORD,
        }).toString(),
      }),
      e,
    );
    expect(mismatchedOriginForm.status).toBe(403);

    // Cross-site request
    const crossSite = await callWorker(
      new Request(`${APP}${AUTH.reviewerLogin}`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "https://evil.example",
          "sec-fetch-site": "cross-site",
          "cf-connecting-ip": nextIp(),
        },
        body: new URLSearchParams({
          csrf: "bad",
          email: REVIEWER_EMAIL,
          password: REVIEWER_PASSWORD,
        }).toString(),
      }),
      e,
    );
    expect(crossSite.status).toBe(403);

    // Form POST without valid CSRF cookie
    const badCsrf = await callWorker(
      new Request(`${APP}${AUTH.reviewerLogin}`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: APP,
          "sec-fetch-site": "same-origin",
          "cf-connecting-ip": nextIp(),
        },
        body: new URLSearchParams({
          csrf: "12345.fake",
          email: REVIEWER_EMAIL,
          password: REVIEWER_PASSWORD,
        }).toString(),
      }),
      e,
    );
    expect(badCsrf.status).toBe(403);
  });

  it("fails closed (503) when RL_ANON is unbound in production and enforces both per-IP and per-email limits (429)", async () => {
    const noRlEnv = reviewerEnv({ RL_ANON: undefined });
    const unboundRes = await callWorker(
      new Request(`${APP}${AUTH.reviewerLogin}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: APP,
          "sec-fetch-site": "same-origin",
          "x-oa-request": "1",
          "cf-connecting-ip": nextIp(),
        },
        body: JSON.stringify({
          email: REVIEWER_EMAIL,
          password: REVIEWER_PASSWORD,
        }),
      }),
      noRlEnv,
    );
    expect(unboundRes.status).toBe(503);
    expect(unboundRes.headers.get("cache-control")).toBe("no-store");

    // Per-IP limit (2 allowed, 3rd -> 429 even with different emails)
    const ipLim = limiter(2);
    const ipEnv = reviewerEnv({ RL_ANON: ipLim.RL_ANON });
    const sharedIp = nextIp();
    for (let i = 0; i < 2; i++) {
      const r = await callWorker(
        new Request(`${APP}${AUTH.reviewerLogin}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: APP,
            "sec-fetch-site": "same-origin",
            "x-oa-request": "1",
            "cf-connecting-ip": sharedIp,
          },
          body: JSON.stringify({
            email: `attempt-${i}@sandbox.example`,
            password: "wrong",
          }),
        }),
        ipEnv,
      );
      expect(r.status).toBe(401);
    }
    const blockedByIp = await callWorker(
      new Request(`${APP}${AUTH.reviewerLogin}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: APP,
          "sec-fetch-site": "same-origin",
          "x-oa-request": "1",
          "cf-connecting-ip": sharedIp,
        },
        body: JSON.stringify({
          email: "attempt-third@sandbox.example",
          password: "wrong",
        }),
      }),
      ipEnv,
    );
    expect(blockedByIp.status).toBe(429);
    expect(blockedByIp.headers.get("retry-after")).toBe("60");
    expect(blockedByIp.headers.get("cache-control")).toBe("no-store");

    // Per-email limit across distinct IPs (2 allowed, 3rd -> 429)
    const emailLim = limiter(2);
    const emailEnv = reviewerEnv({ RL_ANON: emailLim.RL_ANON });
    for (let i = 0; i < 2; i++) {
      const r = await callWorker(
        new Request(`${APP}${AUTH.reviewerLogin}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: APP,
            "sec-fetch-site": "same-origin",
            "x-oa-request": "1",
            "cf-connecting-ip": nextIp(),
          },
          body: JSON.stringify({
            email: REVIEWER_EMAIL,
            password: "wrong",
          }),
        }),
        emailEnv,
      );
      expect(r.status).toBe(401);
    }
    const blockedByEmail = await callWorker(
      new Request(`${APP}${AUTH.reviewerLogin}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: APP,
          "sec-fetch-site": "same-origin",
          "x-oa-request": "1",
          "cf-connecting-ip": nextIp(),
        },
        body: JSON.stringify({
          email: REVIEWER_EMAIL,
          password: REVIEWER_PASSWORD,
        }),
      }),
      emailEnv,
    );
    expect(blockedByEmail.status).toBe(429);
    expect(blockedByEmail.headers.get("cache-control")).toBe("no-store");
  });

  it("caps reviewer sessions to 8h without rolling renewal and prevents desktop-auth from minting reviewer web sessions", async () => {
    const e = reviewerEnv({ FLAG_OVERRIDES: `${DESKTOP_APP_FLAG}=true` });
    const now = Date.now();

    // (a) signSession defense-in-depth: even if maxAgeS is omitted or > 8h, cap to 8h and omit renewedAt.
    for (const maxAgeS of [undefined, 30 * 86_400] as const) {
      const signed = await signSession(e, reviewerUserId, now, {
        provider: "reviewer",
        epoch: 0,
        ...(maxAgeS !== undefined ? { maxAgeS } : {}),
      });
      const parsed = await readSignedSession(e, signed, now);
      expect(parsed).not.toBeNull();
      expect(parsed?.p).toBe("reviewer");
      expect(parsed?.renewedAt).toBeUndefined();
      expect((parsed?.exp ?? 0) - (parsed?.iat ?? 0)).toBe(
        REVIEWER_SESSION_MAX_AGE_S * 1000,
      );
      if (parsed) {
        expect(renewalDue(parsed, now + 2 * 86_400_000)).toBe(false);
        expect(
          renewalDue({ ...parsed, renewedAt: now }, now + 2 * 86_400_000),
        ).toBe(false);
      }
    }

    // (b) desktop-auth refuses to carry or mint a "reviewer" web session cookie.
    const loginRes = await formSignIn(
      REVIEWER_EMAIL,
      REVIEWER_PASSWORD,
      "/",
      e,
    );
    expect(loginRes.status).toBe(302);
    const revCookie = sessionCookieFrom(loginRes);
    if (!revCookie) throw new Error("expected reviewer session cookie");

    const { verifier, challenge } = await pkce();
    const redirectUri = "http://127.0.0.1:49211/auth/callback";
    const q = new URLSearchParams({
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "rev-desktop-state",
      redirect_uri: redirectUri,
    });
    const consentRes = await callWorker(
      new Request(`${APP}/auth/desktop/authorize?${q.toString()}`, {
        method: "GET",
        headers: { cookie: revCookie },
      }),
      e,
    );
    expect(consentRes.status).toBe(200);
    const consentHtml = await consentRes.text();
    const csrf = extractField(consentHtml, "csrf");
    const requestId = extractField(consentHtml, "request");

    const approveRes = await callWorker(
      new Request(`${APP}/auth/desktop/authorize`, {
        method: "POST",
        headers: {
          cookie: revCookie,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          csrf,
          request: requestId,
          decision: "approve",
        }).toString(),
      }),
      e,
    );
    expect(approveRes.status).toBe(302);
    const cb = new URL(approveRes.headers.get("location") ?? "");
    const code = cb.searchParams.get("code") ?? "";
    expect(code.length).toBeGreaterThanOrEqual(32);

    const tokenRes = await callWorker(
      new Request(`${APP}/auth/desktop/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": nextIp(),
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          redirect_uri: redirectUri,
        }).toString(),
      }),
      e,
    );
    expect(tokenRes.status).toBe(200);
    expect(sessionCookieFrom(tokenRes)).toBeNull();
    const tokenJson = (await tokenRes.json()) as {
      access_token?: string;
      session_cookie?: unknown;
      sessionCookie?: unknown;
    };
    expect(tokenJson.access_token).toBeTruthy();
    expect(tokenJson.session_cookie).toBeUndefined();
    expect(tokenJson.sessionCookie).toBeUndefined();
  });

  it("refuses admin, guest, unprovisioned, and non-configured users (never creates or escalates)", async () => {
    for (const [label, targetEmail] of [
      ["admin", ADMIN_EMAIL],
      ["guest", GUEST_EMAIL],
      ["unprovisioned", `ghost-${tag}@sandbox.example`],
    ] as const) {
      const e = reviewerEnv({ REVIEWER_LOGIN_EMAIL: targetEmail });
      const res = await callWorker(
        new Request(`${APP}${AUTH.reviewerLogin}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: APP,
            "sec-fetch-site": "same-origin",
            "x-oa-request": "1",
            "cf-connecting-ip": nextIp(),
          },
          body: JSON.stringify({
            email: targetEmail,
            password: REVIEWER_PASSWORD,
          }),
        }),
        e,
      );
      expect(res.status, label).toBe(401);
      expect(sessionCookieFrom(res), label).toBeNull();
    }
    // Confirm the unprovisioned email was never auto-created in D1.
    const ghost = await getDb(env)
      .select()
      .from(users)
      .where(eq(users.email, `ghost-${tag}@sandbox.example`))
      .get();
    expect(ghost).toBeUndefined();
  });

  it("invalidates an active reviewer session immediately if config is removed or role leaves member", async () => {
    const e = reviewerEnv();
    const res = await formSignIn(REVIEWER_EMAIL, REVIEWER_PASSWORD, "/", e);
    expect(res.status).toBe(302);
    const sess = sessionCookieFrom(res);
    if (!sess) throw new Error("expected reviewer session cookie");

    // Valid while configured and role === 'member'
    const meOk = await callWorker(
      new Request(`${APP}${R.me}`, { headers: { cookie: sess } }),
      e,
    );
    expect(meOk.status).toBe(200);
    const meData = (await meOk.json()) as {
      user: { email: string; role: string };
      auth: { method: string };
    };
    expect(meData.user.email).toBe(REVIEWER_EMAIL);
    expect(meData.user.role).toBe("member");
    expect(meData.auth.method).toBe("reviewer");

    // Config removed -> session immediately refused (401)
    const strippedEnv = E({
      ENVIRONMENT: "production",
      OWNER_EMAIL,
      REVIEWER_LOGIN_EMAIL: undefined,
      REVIEWER_LOGIN_PASSWORD_HASH: undefined,
    });
    const meOff = await callWorker(
      new Request(`${APP}${R.me}`, { headers: { cookie: sess } }),
      strippedEnv,
    );
    expect(meOff.status).toBe(401);

    // Role escalated to admin -> session immediately refused (401)
    await getDb(env)
      .update(users)
      .set({ role: "admin" })
      .where(eq(users.id, reviewerUserId));
    try {
      const meEscalated = await callWorker(
        new Request(`${APP}${R.me}`, { headers: { cookie: sess } }),
        e,
      );
      expect(meEscalated.status).toBe(401);
    } finally {
      await getDb(env)
        .update(users)
        .set({ role: "member" })
        .where(eq(users.id, reviewerUserId));
    }
  });
});

describe("Reviewer sandbox auth (#5661 Deliverable 3): end-to-end OAuth 2.1 PKCE + MCP review cases", () => {
  it("completes /oauth/authorize -> /auth/login -> /auth/reviewer -> consent -> /oauth/token -> /mcp without MFA/OTP", async () => {
    const e = reviewerEnv();
    const clientId = await register("Directory Reviewer Client", e);
    const { verifier, challenge } = await pkce();
    const authUrl = authorizeUrl(clientId, challenge);

    // 1. Unauthenticated GET /oauth/authorize -> 302 /auth/login?next=...
    const step1 = await callWorker(new Request(authUrl), e);
    expect(step1.status).toBe(302);
    const loginLoc = step1.headers.get("location") ?? "";
    expect(loginLoc.startsWith(`${AUTH.login}?next=`)).toBe(true);

    // 2. GET /auth/login?next=... -> 302 /auth/reviewer?next=...
    const step2 = await callWorker(new Request(`${APP}${loginLoc}`), e);
    expect(step2.status).toBe(302);
    const revLoc = step2.headers.get("location") ?? "";
    expect(revLoc.startsWith(`${AUTH.reviewerLogin}?next=`)).toBe(true);

    // 3. Submit reviewer credentials on /auth/reviewer form -> 302 back to /oauth/authorize with session cookie
    const nextParam = new URL(`${APP}${revLoc}`).searchParams.get("next") ?? "";
    expect(nextParam).toContain("/oauth/authorize?");
    const step3 = await formSignIn(
      REVIEWER_EMAIL,
      REVIEWER_PASSWORD,
      nextParam,
      e,
    );
    expect(step3.status).toBe(302);
    expect(step3.headers.get("location")).toBe(nextParam);
    const sess = sessionCookieFrom(step3);
    if (!sess) throw new Error("expected reviewer session cookie");
    expect(sess.startsWith(`${sessionCookieName(e)}=`)).toBe(true);

    // 4. Follow redirect to /oauth/authorize consent page and approve
    const consent = await consentPage(`${APP}${nextParam}`, sess, e);
    expect(consent.r.status).toBe(200);
    expect(consent.body).toContain("Directory Reviewer Client");
    expect(consent.body).toContain(REVIEWER_EMAIL);

    const approved = await decide(
      [sess, ...consent.cookies].join("; "),
      {
        csrf: consent.csrf,
        request: consent.request,
        decision: "approve",
      },
      {},
      e,
    );
    expect(approved.status).toBe(302);
    const callbackUrl = new URL(approved.headers.get("location") ?? "");
    expect(callbackUrl.origin + callbackUrl.pathname).toBe(REDIRECT);
    const code = callbackUrl.searchParams.get("code") ?? "";
    expect(code).toBeTruthy();

    // 5. Exchange authorization code + PKCE verifier at /oauth/token
    const tokRes = await callWorker(
      new Request(`${APP}/oauth/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": nextIp(),
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: REDIRECT,
          client_id: clientId,
          code_verifier: verifier,
        }),
      }),
      e,
    );
    expect(tokRes.status).toBe(200);
    const { access_token: accessToken } = (await tokRes.json()) as {
      access_token: string;
    };
    expect(accessToken).toBeTruthy();

    // 6. Seed another user's private artifact (negative test case #1: must NEVER be visible to reviewer)
    const otherLogin = await callWorker(
      new Request(
        `${APP}${AUTH.devLogin}?email=${encodeURIComponent(OTHER_MEMBER_EMAIL)}&role=member`,
      ),
      E({ ENVIRONMENT: "dev" }),
    );
    const otherCookie = sessionCookieFrom(otherLogin);
    if (!otherCookie) throw new Error("expected other member session cookie");
    const otherArtRes = await callWorker(
      new Request(`${APP}/api/v1/artifacts`, {
        method: "POST",
        headers: {
          cookie: otherCookie,
          "content-type": "application/json",
          origin: APP,
          "sec-fetch-site": "same-origin",
          "x-oa-request": "1",
        },
        body: JSON.stringify({
          title: "Confidential Other Org Launch Readiness Secret",
          format: "markdown",
          visibility: "private",
          content: "# Confidential\nOnly the other user may open this.",
        }),
      }),
      E({ ENVIRONMENT: "dev" }),
    );
    expect(otherArtRes.status).toBe(201);
    const otherArt = (await otherArtRes.json()) as { id: string };

    // 7. Seed 5+ reviewer private pages + open comment + answered Ask decision
    const client = await connect(accessToken, { env: e });
    try {
      const titles = [
        "Q2 Launch Readiness Checklist",
        "Release Rollout Dashboard",
        "API Rate Limit Architecture Note",
        "Health Check Probe Script",
        "Customer Onboarding Runbook",
      ];
      let launchId = "";
      for (const title of titles) {
        const pub = await tool(client, "publish_artifact", {
          title,
          format: "markdown",
          visibility: "private",
          content:
            title === "Q2 Launch Readiness Checklist"
              ? "# Q2 Launch Readiness Checklist\n\n## 1. Release Scope\nUnified search and OAuth 2.1.\n\n## 2. Rollout Plan\nStaged rollout over 48 hours."
              : `# ${title}\n\nSample workspace page for directory review.`,
        });
        expect(pub.isError).not.toBe(true);
        const out = pub.structuredContent as { id: string };
        if (title === "Q2 Launch Readiness Checklist") launchId = out.id;
      }

      // Open comment thread + Ask card via MCP, answered by reviewer's interactive browser session
      const openThread = await tool(client, "add_comment", {
        id: launchId,
        body: "Verify monitoring alert thresholds in staging before Stage 1.",
      });
      expect(openThread.isError).not.toBe(true);

      const askRes = await tool(client, "add_comment", {
        id: launchId,
        body: "Confirm Q2 launch readiness rollout cadence.",
        ask: {
          question: "Which rollout cadence should we use for Q2 release day?",
          options: [
            { id: "staged", label: "Staged 10% -> 50% -> 100% over 48 hours" },
            { id: "full", label: "Single-step 100% cutover" },
          ],
          to: [{ key: "me" }],
        },
      });
      expect(askRes.isError).not.toBe(true);
      const askOut = askRes.structuredContent as {
        threadId: string;
        commentId: string;
      };

      const answerRes = await callWorker(
        new Request(
          `${APP}/api/v1/artifacts/${launchId}/comments/${askOut.threadId}/comments/${askOut.commentId}/answer`,
          {
            method: "POST",
            headers: {
              cookie: sess,
              "content-type": "application/json",
              origin: APP,
              "sec-fetch-site": "same-origin",
              "x-oa-request": "1",
            },
            body: JSON.stringify({ optionId: "staged" }),
          },
        ),
        e,
      );
      expect(answerRes.status).toBe(200);

      // Positive Case 1: list_artifacts returns 5 most recently updated pages
      const listed = await tool(client, "list_artifacts", { limit: 5 });
      expect(listed.isError).not.toBe(true);
      const listedItems = (
        listed.structuredContent as {
          items: Array<{ id: string; visibility: string }>;
        }
      ).items;
      expect(listedItems.length).toBe(5);
      expect(listedItems.every((a) => a.visibility === "private")).toBe(true);
      expect(listedItems.some((a) => a.id === otherArt.id)).toBe(false);

      // Positive Case 2: search_artifacts("launch readiness") matches checklist, never other user's private page
      const searched = await tool(client, "search_artifacts", {
        q: "launch readiness",
      });
      expect(searched.isError).not.toBe(true);
      const searchItems = (
        searched.structuredContent as {
          items: Array<{ id: string; title: string }>;
        }
      ).items;
      expect(searchItems.some((a) => a.id === launchId)).toBe(true);
      expect(searchItems.some((a) => a.id === otherArt.id)).toBe(false);

      // Positive Case 3: get_artifact reads launch readiness sections; other user's private artifact fails closed
      const got = await tool(client, "get_artifact", { id: launchId });
      expect(got.isError).not.toBe(true);
      expect(JSON.stringify(got.structuredContent)).toContain("Release Scope");
      const forbiddenGet = await tool(client, "get_artifact", {
        id: otherArt.id,
      });
      expect(forbiddenGet.isError).toBe(true);

      // Positive Case 4: publish_artifact creates a new private markdown artifact titled 'Weekly Status'
      const weekly = await tool(client, "publish_artifact", {
        title: "Weekly Status",
        format: "markdown",
        content:
          "- Completed OAuth 2.1 testing\n- Verified search index\n- Ready for Q2 launch",
      });
      expect(weekly.isError).not.toBe(true);
      expect((weekly.structuredContent as { version: number }).version).toBe(1);

      // Positive Case 5: list_comments returns open threads & list_user_decisions returns recorded decision
      const comments = await tool(client, "list_comments", {
        id: launchId,
        status: "open",
      });
      expect(comments.isError).not.toBe(true);
      expect(JSON.stringify(comments.structuredContent)).toContain(
        "monitoring alert thresholds",
      );

      const decisions = await tool(client, "list_user_decisions", {
        artifactId: launchId,
      });
      expect(decisions.isError).not.toBe(true);
      const decEntries = (
        decisions.structuredContent as {
          entries: Array<{ optionId?: string; question?: string }>;
        }
      ).entries;
      expect(decEntries.length).toBeGreaterThanOrEqual(1);
      expect(decEntries.some((d) => d.optionId === "staged")).toBe(true);
    } finally {
      await close(client);
    }
  });
});
