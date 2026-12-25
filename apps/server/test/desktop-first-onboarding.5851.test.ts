import { env } from "cloudflare:workers";
import {
  DesktopHandoffResponseSchema,
  newId,
  OnboardingSchema,
  R,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { hashReviewerPassword } from "../src/auth/reviewer.js";
import { sessionCookieName, signSession } from "../src/auth/session.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import { DESKTOP_TOKEN_PATH } from "../src/routes/desktop-auth.js";
import { sha256Hex } from "../src/util/crypto.js";
import { api, login } from "./helpers.js";

const app = createApp();
const tag = () => newId().slice(0, 6).toLowerCase();

const desktopFirstEnv = (over: Record<string, unknown> = {}) =>
  ({
    ...(env as object),
    FLAG_OVERRIDES: "desktop.app=true,onboarding.desktop_first=true",
    ...over,
  }) as typeof env;

const desktopOnlyEnv = () =>
  ({
    ...(env as object),
    FLAG_OVERRIDES: "desktop.app=true,onboarding.desktop_first=false",
  }) as typeof env;

describe("Desktop-first onboarding (#5851)", () => {
  it("fails closed when onboarding.desktop_first is off", async () => {
    resetFlagsMemoryCache();
    const o = await login(`df-off-${tag()}@example.com`, "owner");
    const offEnv = desktopOnlyEnv();

    // GET /api/v1/onboarding omits desktopConnected and desktopNudgeDismissed.
    const getRes = await app.fetch(
      new Request(`http://localhost${R.onboarding}`, {
        headers: { cookie: o.cookie },
      }),
      offEnv,
    );
    expect(getRes.status).toBe(200);
    const body = OnboardingSchema.parse(await getRes.json());
    expect(body.desktopConnected).toBeUndefined();
    expect(body.desktopNudgeDismissed).toBeUndefined();

    // PUT /api/v1/onboarding with desktopNudgeDismissed fails closed with 404.
    const putRes = await app.fetch(
      new Request(`http://localhost${R.onboarding}`, {
        method: "PUT",
        headers: {
          cookie: o.cookie,
          "content-type": "application/json",
          "x-oa-request": "1",
        },
        body: JSON.stringify({ desktopNudgeDismissed: true }),
      }),
      offEnv,
    );
    expect(putRes.status).toBe(404);

    // POST /api/v1/desktop/handoff fails closed with 404.
    const handoffRes = await app.fetch(
      new Request(`http://localhost${R.desktopHandoff}`, {
        method: "POST",
        headers: {
          cookie: o.cookie,
          "x-oa-request": "1",
        },
      }),
      offEnv,
    );
    expect(handoffRes.status).toBe(404);
  });

  it("tracks desktopConnected and permanent desktopNudgeDismissed when flag is on", async () => {
    resetFlagsMemoryCache();
    const o = await login(`df-on-${tag()}@example.com`, "owner");
    const m = await login(`df-mem-${tag()}@example.com`, "member");
    const onEnv = desktopFirstEnv();

    const beforeRes = await app.fetch(
      new Request(`http://localhost${R.onboarding}`, {
        headers: { cookie: o.cookie },
      }),
      onEnv,
    );
    expect(beforeRes.status).toBe(200);
    const before = OnboardingSchema.parse(await beforeRes.json());
    expect(before.desktopConnected).toBe(false);
    expect(before.desktopNudgeDismissed).toBe(false);

    // Dismissing "Not now" persists per user.
    const dismissRes = await app.fetch(
      new Request(`http://localhost${R.onboarding}`, {
        method: "PUT",
        headers: {
          cookie: o.cookie,
          "content-type": "application/json",
          "x-oa-request": "1",
        },
        body: JSON.stringify({ desktopNudgeDismissed: true }),
      }),
      onEnv,
    );
    expect(dismissRes.status).toBe(200);
    const dismissed = OnboardingSchema.parse(await dismissRes.json());
    expect(dismissed.desktopNudgeDismissed).toBe(true);

    // Other users are unaffected.
    const memRes = await app.fetch(
      new Request(`http://localhost${R.onboarding}`, {
        headers: { cookie: m.cookie },
      }),
      onEnv,
    );
    expect(
      OnboardingSchema.parse(await memRes.json()).desktopNudgeDismissed,
    ).toBe(false);
  });

  it("mints a single-use Web->Desktop handoff code, exchanges it once, and marks desktopConnected", async () => {
    resetFlagsMemoryCache();
    const o = await login(`df-handoff-${tag()}@example.com`, "owner");
    const g = await login(`df-guest-${tag()}@example.com`, "guest");
    const onEnv = desktopFirstEnv();

    // Guest is refused (403).
    const guestRes = await app.fetch(
      new Request(`http://localhost${R.desktopHandoff}`, {
        method: "POST",
        headers: { cookie: g.cookie, "x-oa-request": "1" },
      }),
      onEnv,
    );
    expect(guestRes.status).toBe(403);

    // PAT bearer auth is refused (interactive browser session only).
    const pat = await createPat(env, o.userId, "cli-test");
    const patRes = await app.fetch(
      new Request(`http://localhost${R.desktopHandoff}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${pat.token}`,
          "x-oa-request": "1",
        },
      }),
      onEnv,
    );
    expect(patRes.status).toBe(403);

    // Owner interactive browser session mints a short-lived code.
    const mintRes = await app.fetch(
      new Request(`http://localhost${R.desktopHandoff}`, {
        method: "POST",
        headers: { cookie: o.cookie, "x-oa-request": "1" },
      }),
      onEnv,
    );
    expect(mintRes.status).toBe(200);
    expect(mintRes.headers.get("cache-control")).toBe("no-store");
    const minted = DesktopHandoffResponseSchema.parse(await mintRes.json());
    expect(minted.code.length).toBeGreaterThanOrEqual(32);

    // Handoff code cannot be exchanged via PKCE authorization_code grant.
    const wrongGrant = await app.fetch(
      new Request(`http://localhost${DESKTOP_TOKEN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: minted.code,
          code_verifier: "v".repeat(43),
          redirect_uri: "open-artifacts://auth/callback",
        }).toString(),
      }),
      onEnv,
    );
    expect(wrongGrant.status).toBe(400);

    // Re-mint (since the failed attempt burned the code, as designed).
    const mintRes2 = await app.fetch(
      new Request(`http://localhost${R.desktopHandoff}`, {
        method: "POST",
        headers: { cookie: o.cookie, "x-oa-request": "1" },
      }),
      onEnv,
    );
    const minted2 = DesktopHandoffResponseSchema.parse(await mintRes2.json());

    // Fail closed if onboarding.desktop_first flips off before exchange.
    const offExchange = await app.fetch(
      new Request(`http://localhost${DESKTOP_TOKEN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "handoff_code",
          code: minted2.code,
        }).toString(),
      }),
      desktopOnlyEnv(),
    );
    expect(offExchange.status).toBe(404);

    // Mint again and exchange cleanly with flag on.
    const mintRes3 = await app.fetch(
      new Request(`http://localhost${R.desktopHandoff}`, {
        method: "POST",
        headers: { cookie: o.cookie, "x-oa-request": "1" },
      }),
      onEnv,
    );
    const minted3 = DesktopHandoffResponseSchema.parse(await mintRes3.json());

    const exchangeRes = await app.fetch(
      new Request(`http://localhost${DESKTOP_TOKEN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "handoff_code",
          code: minted3.code,
          os: "macos",
        }).toString(),
      }),
      onEnv,
    );
    expect(exchangeRes.status).toBe(200);
    const exchanged = (await exchangeRes.json()) as {
      access_token: string;
      token_type: string;
    };
    expect(exchanged.token_type).toBe("Bearer");
    expect(exchanged.access_token).toMatch(/^oa_/);
    expect(exchangeRes.headers.get("set-cookie")).toContain("oa_session=");

    // Replay is rejected (single-use).
    const replayRes = await app.fetch(
      new Request(`http://localhost${DESKTOP_TOKEN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "handoff_code",
          code: minted3.code,
        }).toString(),
      }),
      onEnv,
    );
    expect(replayRes.status).toBe(400);

    // GET /api/v1/onboarding now reports desktopConnected: true!
    const afterRes = await app.fetch(
      new Request(`http://localhost${R.onboarding}`, {
        headers: { cookie: o.cookie },
      }),
      onEnv,
    );
    expect(OnboardingSchema.parse(await afterRes.json()).desktopConnected).toBe(
      true,
    );

    // Works in hosted mode too.
    const hostedRes = await app.fetch(
      new Request(`http://localhost${R.onboarding}`, {
        headers: { cookie: o.cookie },
      }),
      desktopFirstEnv({ HOSTED: "1" }),
    );
    expect(hostedRes.status).toBe(200);
    expect(
      OnboardingSchema.parse(await hostedRes.json()).desktopConnected,
    ).toBe(true);

    // Clean up helper import reference.
    expect(typeof api).toBe("function");
  });

  it("hardens POST /api/v1/desktop/handoff against cross-site, reviewer sessions, rate limits, expiry, and PKCE cross-grant", async () => {
    resetFlagsMemoryCache();
    const o = await login(`df-sec-${tag()}@example.com`, "owner");
    const onEnv = desktopFirstEnv();

    // 1. Cross-site Sec-Fetch-Site is rejected with 403.
    const crossSiteRes = await app.fetch(
      new Request(`http://localhost${R.desktopHandoff}`, {
        method: "POST",
        headers: {
          cookie: o.cookie,
          "x-oa-request": "1",
          "sec-fetch-site": "cross-site",
        },
      }),
      onEnv,
    );
    expect(crossSiteRes.status).toBe(403);

    // 2. Mismatched Origin header is rejected with 403.
    const badOriginRes = await app.fetch(
      new Request(`http://localhost${R.desktopHandoff}`, {
        method: "POST",
        headers: {
          cookie: o.cookie,
          "x-oa-request": "1",
          origin: "https://evil.example.com",
        },
      }),
      onEnv,
    );
    expect(badOriginRes.status).toBe(403);

    // 3. Reviewer session cookie authenticates /me (200) but cannot mint persistent Desktop PATs (403).
    const reviewerEmail = `df-rev-${tag()}@example.com`;
    const reviewerUser = await login(reviewerEmail, "member");
    const reviewerHash = await hashReviewerPassword("Rev!Pass-5851-987654321");
    const reviewerEnv = desktopFirstEnv({
      REVIEWER_LOGIN_EMAIL: reviewerEmail,
      REVIEWER_LOGIN_PASSWORD_HASH: reviewerHash,
    });
    const epochRow = await env.DB.prepare(
      "select session_epoch e from users where id = ?",
    )
      .bind(reviewerUser.userId)
      .first<{ e: number }>();
    const reviewerToken = await signSession(
      reviewerEnv,
      reviewerUser.userId,
      Date.now(),
      {
        provider: "reviewer",
        epoch: Number(epochRow?.e ?? 0),
      },
    );
    const reviewerCookie = `${sessionCookieName(reviewerEnv)}=${reviewerToken}`;
    const reviewerMe = await app.fetch(
      new Request(`http://localhost${R.me}`, {
        headers: { cookie: reviewerCookie },
      }),
      reviewerEnv,
    );
    expect(reviewerMe.status).toBe(200);
    const reviewerRes = await app.fetch(
      new Request(`http://localhost${R.desktopHandoff}`, {
        method: "POST",
        headers: {
          cookie: reviewerCookie,
          "x-oa-request": "1",
        },
      }),
      reviewerEnv,
    );
    expect(reviewerRes.status).toBe(403);

    // 4. Rate limit returns 429.
    const limitedEnv = desktopFirstEnv({
      RL_ANON: {
        limit: async () => ({ success: false }),
      },
    });
    const rlRes = await app.fetch(
      new Request(`http://localhost${R.desktopHandoff}`, {
        method: "POST",
        headers: {
          cookie: o.cookie,
          "x-oa-request": "1",
        },
      }),
      limitedEnv,
    );
    expect(rlRes.status).toBe(429);

    // 5. Expired handoff code (>60s) is rejected with 400.
    const mintForExpiry = await app.fetch(
      new Request(`http://localhost${R.desktopHandoff}`, {
        method: "POST",
        headers: { cookie: o.cookie, "x-oa-request": "1" },
      }),
      onEnv,
    );
    expect(mintForExpiry.status).toBe(200);
    const expiredMinted = DesktopHandoffResponseSchema.parse(
      await mintForExpiry.json(),
    );
    const expiredHash = await sha256Hex(expiredMinted.code);
    await env.DB.prepare(
      "update desktop_auth_codes set expires_at = ? where token_hash = ?",
    )
      .bind(Date.now() - 1000, expiredHash)
      .run();
    const expiredRes = await app.fetch(
      new Request(`http://localhost${DESKTOP_TOKEN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "handoff_code",
          code: expiredMinted.code,
        }).toString(),
      }),
      onEnv,
    );
    expect(expiredRes.status).toBe(400);

    // 6. A PKCE authorization_code cannot be redeemed as grant_type=handoff_code.
    const pkceCode = "p".repeat(43);
    const pkceHash = await sha256Hex(pkceCode);
    await env.DB.prepare(
      `insert into desktop_auth_codes
        (token_hash, kind, user_id, redirect_uri, code_challenge, state, created_at, expires_at, session_meta, client)
       values (?1, 'code', ?2, 'open-artifacts://auth/callback', 'pkce-challenge', '', ?3, ?4, null, 'desktop')`,
    )
      .bind(pkceHash, o.userId, Date.now(), Date.now() + 60_000)
      .run();
    const pkceAsHandoffRes = await app.fetch(
      new Request(`http://localhost${DESKTOP_TOKEN_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "handoff_code",
          code: pkceCode,
        }).toString(),
      }),
      onEnv,
    );
    expect(pkceAsHandoffRes.status).toBe(400);
  });
});
