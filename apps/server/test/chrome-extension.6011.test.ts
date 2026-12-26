import { env } from "cloudflare:workers";
import type { Grant } from "@cloudflare/workers-oauth-provider";
import {
  CHROME_EXTENSION_OAUTH_CLIENT_NAME,
  ChromeExtensionStatusSchema,
  newId,
  R,
} from "@oa/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import { oauthApi } from "../src/mcp/oauth-api.js";
import { oauthEnv } from "../src/mcp/oauth-store.js";
import {
  CHROME_EXTENSION_OAUTH_CALLBACK_PATH,
  getChromeExtensionStatus,
  isChromeExtensionGrant,
  isLiveExchangedGrant,
  parseTrustedChromeExtensionIds,
} from "../src/services/chrome-extension.js";
import { fetchAndWait, login } from "./helpers.js";
import { APP, callWorker, nextIp, pkce } from "./mcp-helpers.js";

const app = createApp();
const FLAG_ON = "capture.chrome_extension=true";
const EXT_ID = "abcdefghijklmnopabcdefghijklmnop";
const EXT_HOST = `${EXT_ID}.chromiumapp.org`;
const EXT_REDIRECT_URI = `https://${EXT_HOST}${CHROME_EXTENSION_OAUTH_CALLBACK_PATH}`;
const OTHER_EXT_ID = "ponmlkjihgfedcbaponmlkjihgfedcba";
const OTHER_EXT_HOST = `${OTHER_EXT_ID}.chromiumapp.org`;
const OTHER_EXT_REDIRECT_URI = `https://${OTHER_EXT_HOST}${CHROME_EXTENSION_OAUTH_CALLBACK_PATH}`;
const TRUSTED_EXT_IDS = new Set([EXT_ID]);

function makeEnv(flagOverrides?: string, chromeExtensionIds?: string): Env {
  return {
    ...(env as unknown as Env),
    APP_HOST: "app.localhost",
    QUONFIG_SDK_KEY: undefined,
    FLAG_OVERRIDES: flagOverrides,
    CHROME_EXTENSION_IDS: chromeExtensionIds,
  };
}

function makeReq(
  method: "GET" | "PUT" | "POST",
  path: string,
  opts: {
    cookie?: string;
    token?: string;
    body?: unknown;
  } = {},
): Request {
  const headers = new Headers();
  headers.set("x-oa-request", "1");
  headers.set("origin", APP);
  if (opts.cookie) headers.set("cookie", opts.cookie);
  if (opts.token) headers.set("authorization", `Bearer ${opts.token}`);
  if (opts.body !== undefined) headers.set("content-type", "application/json");
  return new Request(`${APP}${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

async function registerOAuthClient(
  e: Env,
  opts: { clientName: string; redirectUri: string; scope?: string },
): Promise<string> {
  const res = await callWorker(
    new Request(`${APP}/oauth/register`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": nextIp(),
      },
      body: JSON.stringify({
        client_name: opts.clientName,
        redirect_uris: [opts.redirectUri],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        ...(opts.scope ? { scope: opts.scope } : {}),
      }),
    }),
    e,
  );
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

/** Runs real OAuth consent (`GET` + `POST /oauth/authorize`), returning an unredeemed code + verifier. */
async function approveOAuthConsent(
  e: Env,
  cookie: string,
  opts: { clientId: string; redirectUri: string; scope?: string },
): Promise<{ code: string; verifier: string; grantId: string }> {
  const { verifier, challenge } = await pkce();
  const authUrl = new URL(`${APP}/oauth/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", opts.clientId);
  authUrl.searchParams.set("redirect_uri", opts.redirectUri);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", "s");
  if (opts.scope) authUrl.searchParams.set("scope", opts.scope);

  const r0 = await callWorker(
    new Request(authUrl.toString(), { headers: { cookie } }),
    e,
  );
  const html = await r0.text();
  expect(r0.status).toBe(200);
  const field = (name: string) =>
    new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1] ?? "";
  const cookies = r0.headers.getSetCookie().map((c) => c.split(";")[0] ?? "");
  const fields = new URLSearchParams({
    csrf: field("csrf"),
    request: field("request"),
    decision: "approve",
  }).toString();

  const r1 = await callWorker(
    new Request(`${APP}/oauth/authorize`, {
      method: "POST",
      headers: {
        cookie: [cookie, ...cookies].join("; "),
        "content-type": "application/x-www-form-urlencoded",
        "content-length": String(fields.length),
      },
      body: fields,
    }),
    e,
  );
  expect(r1.status).toBe(302);
  const code =
    new URL(r1.headers.get("location") ?? "").searchParams.get("code") ?? "";
  const grantId = code.split(":")[1] ?? "";
  expect(grantId.length).toBeGreaterThan(0);
  return { code, verifier, grantId };
}

/** Exchanges an authorization code at `/oauth/token` with PKCE. */
async function exchangeOAuthCode(
  e: Env,
  opts: {
    clientId: string;
    redirectUri: string;
    code: string;
    verifier: string;
  },
): Promise<{ access_token: string; refresh_token?: string }> {
  const res = await callWorker(
    new Request(`${APP}/oauth/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": nextIp(),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: opts.code,
        redirect_uri: opts.redirectUri,
        client_id: opts.clientId,
        code_verifier: opts.verifier,
      }).toString(),
    }),
    e,
  );
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string; refresh_token?: string };
}

afterEach(() => {
  vi.restoreAllMocks();
  resetFlagsMemoryCache();
});

describe("isChromeExtensionGrant & isLiveExchangedGrant (#6011)", () => {
  it("parses trusted Chrome extension IDs and ignores empty or malformed entries", () => {
    expect([...parseTrustedChromeExtensionIds(undefined)]).toEqual([]);
    expect([...parseTrustedChromeExtensionIds(" , , not-valid , ")]).toEqual(
      [],
    );
    expect([
      ...parseTrustedChromeExtensionIds(
        ` ${EXT_ID.toUpperCase()} , invalid-123, ${"q".repeat(32)}, ${OTHER_EXT_ID} `,
      ),
    ]).toEqual([EXT_ID, OTHER_EXT_ID]);
  });

  it("matches only allowlisted [a-p]{32}.chromiumapp.org + /oauth-callback + Open Artifacts Chrome Extension", () => {
    const grant = {
      metadata: {
        redirectKind: "hosted",
        redirectHost: EXT_HOST,
        redirectPath: CHROME_EXTENSION_OAUTH_CALLBACK_PATH,
        clientName: CHROME_EXTENSION_OAUTH_CLIENT_NAME,
      },
    };
    expect(isChromeExtensionGrant(grant, TRUSTED_EXT_IDS)).toBe(true);
    // Fails closed when no trusted IDs are configured.
    expect(isChromeExtensionGrant(grant, new Set())).toBe(false);
    // Rejects another well-formed [a-p]{32} extension ID not on the allowlist.
    expect(
      isChromeExtensionGrant(
        {
          metadata: {
            redirectKind: "hosted",
            redirectHost: OTHER_EXT_HOST,
            redirectPath: CHROME_EXTENSION_OAUTH_CALLBACK_PATH,
            clientName: CHROME_EXTENSION_OAUTH_CLIENT_NAME,
          },
        },
        TRUSTED_EXT_IDS,
      ),
    ).toBe(false);
  });

  it("rejects spoofed client names, non-[a-p]{32} extension hosts, wrong callback paths, and unrelated clients", () => {
    // Ordinary localhost client spoofing client_name
    expect(
      isChromeExtensionGrant(
        {
          metadata: {
            redirectKind: "computer",
            clientName: CHROME_EXTENSION_OAUTH_CLIENT_NAME,
          },
        },
        TRUSTED_EXT_IDS,
      ),
    ).toBe(false);
    // Ordinary hosted client spoofing client_name
    expect(
      isChromeExtensionGrant(
        {
          metadata: {
            redirectKind: "hosted",
            redirectHost: "evil.example.org",
            redirectPath: CHROME_EXTENSION_OAUTH_CALLBACK_PATH,
            clientName: CHROME_EXTENSION_OAUTH_CLIENT_NAME,
          },
        },
        TRUSTED_EXT_IDS,
      ),
    ).toBe(false);
    // Non-[a-p]{32} chromiumapp.org label (digits/hyphens/wrong length)
    expect(
      isChromeExtensionGrant(
        {
          metadata: {
            redirectKind: "hosted",
            redirectHost: "other-ext-123.chromiumapp.org",
            redirectPath: CHROME_EXTENSION_OAUTH_CALLBACK_PATH,
            clientName: CHROME_EXTENSION_OAUTH_CLIENT_NAME,
          },
        },
        TRUSTED_EXT_IDS,
      ),
    ).toBe(false);
    // Valid [a-p]{32} host but wrong client_name
    expect(
      isChromeExtensionGrant(
        {
          metadata: {
            redirectKind: "hosted",
            redirectHost: EXT_HOST,
            redirectPath: CHROME_EXTENSION_OAUTH_CALLBACK_PATH,
            clientName: "Unrelated Chrome Extension",
          },
        },
        TRUSTED_EXT_IDS,
      ),
    ).toBe(false);
    // Valid [a-p]{32} host and client_name but wrong callback path
    expect(
      isChromeExtensionGrant(
        {
          metadata: {
            redirectKind: "hosted",
            redirectHost: EXT_HOST,
            redirectPath: "/other-callback",
            clientName: CHROME_EXTENSION_OAUTH_CLIENT_NAME,
          },
        },
        TRUSTED_EXT_IDS,
      ),
    ).toBe(false);
    // Missing callback path
    expect(
      isChromeExtensionGrant(
        {
          metadata: {
            redirectKind: "hosted",
            redirectHost: EXT_HOST,
            clientName: CHROME_EXTENSION_OAUTH_CLIENT_NAME,
          },
        },
        TRUSTED_EXT_IDS,
      ),
    ).toBe(false);
    // Subdomain / suffix spoofing
    expect(
      isChromeExtensionGrant(
        {
          metadata: {
            redirectKind: "hosted",
            redirectHost: `${EXT_ID}.sub.chromiumapp.org`,
            redirectPath: CHROME_EXTENSION_OAUTH_CALLBACK_PATH,
            clientName: CHROME_EXTENSION_OAUTH_CLIENT_NAME,
          },
        },
        TRUSTED_EXT_IDS,
      ),
    ).toBe(false);
  });

  it("distinguishes pending, live exchanged, and expired grants", () => {
    const nowMs = 1_700_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    // Pending authorization code (authCodeWrappedKey still set, no refreshTokenId)
    expect(
      isLiveExchangedGrant(
        {
          id: "g1",
          userId: "u1",
          authCodeWrappedKey: "wrapped",
          expiresAt: nowSec + 600,
        },
        "u1",
        "g1",
        nowMs,
      ),
    ).toBe(false);
    // Live exchanged grant
    expect(
      isLiveExchangedGrant(
        {
          id: "g1",
          userId: "u1",
          refreshTokenId: "rt-hash",
          expiresAt: nowSec + 3600,
        },
        "u1",
        "g1",
        nowMs,
      ),
    ).toBe(true);
    // Expired exchanged grant
    expect(
      isLiveExchangedGrant(
        {
          id: "g1",
          userId: "u1",
          refreshTokenId: "rt-hash",
          expiresAt: nowSec - 1,
        },
        "u1",
        "g1",
        nowMs,
      ),
    ).toBe(false);
    // Mismatched userId
    expect(
      isLiveExchangedGrant(
        {
          id: "g1",
          userId: "u2",
          refreshTokenId: "rt-hash",
          expiresAt: nowSec + 3600,
        },
        "u1",
        "g1",
        nowMs,
      ),
    ).toBe(false);
  });
});

describe("Chrome extension status & dismissal API (#6011)", () => {
  it("fails closed with 404 when capture.chrome_extension flag is off", async () => {
    const e = makeEnv();
    const member = await login(`ce-off-${newId()}@example.org`);

    for (const [method, body] of [
      ["GET", undefined],
      ["PUT", { offerDismissed: true }],
    ] as const) {
      const res = await fetchAndWait(
        app,
        makeReq(method, R.captureChromeExtension, {
          cookie: member.cookie,
          body,
        }),
        e,
      );
      expect(res.status, method).toBe(404);
    }
  });

  it("refuses unauthenticated, PAT, OAuth bearer, and guest callers when flag is on", async () => {
    const e = makeEnv(FLAG_ON);
    const owner = await login(`ce-owner-${newId()}@example.org`, "owner");

    // Unauthenticated -> 401
    const unauth = await fetchAndWait(
      app,
      makeReq("GET", R.captureChromeExtension),
      e,
    );
    expect(unauth.status).toBe(401);

    // PAT caller -> resolved as non-interactive -> 404
    const patRes = await fetchAndWait(
      app,
      makeReq("POST", R.tokens, {
        cookie: owner.cookie,
        body: { label: "ce-pat" },
      }),
      e,
    );
    expect(patRes.status).toBe(201);
    const { token } = (await patRes.json()) as { token: string };
    const patGet = await fetchAndWait(
      app,
      makeReq("GET", R.captureChromeExtension, { token }),
      e,
    );
    expect(patGet.status).toBe(404);
    const patPut = await fetchAndWait(
      app,
      makeReq("PUT", R.captureChromeExtension, {
        token,
        body: { offerDismissed: true },
      }),
      e,
    );
    expect(patPut.status).toBe(404);

    // Real exchanged OAuth bearer access token -> 401 unauthorized on REST INTERACTIVE_ROUTES
    // and zero DB mutation on PUT.
    const extClientId = await registerOAuthClient(e, {
      clientName: CHROME_EXTENSION_OAUTH_CLIENT_NAME,
      redirectUri: EXT_REDIRECT_URI,
      scope: "publish",
    });
    const approved = await approveOAuthConsent(e, owner.cookie, {
      clientId: extClientId,
      redirectUri: EXT_REDIRECT_URI,
      scope: "publish",
    });
    const exchanged = await exchangeOAuthCode(e, {
      clientId: extClientId,
      redirectUri: EXT_REDIRECT_URI,
      code: approved.code,
      verifier: approved.verifier,
    });
    const oauthGet = await callWorker(
      makeReq("GET", R.captureChromeExtension, {
        token: exchanged.access_token,
      }),
      e,
    );
    expect(oauthGet.status).toBe(401);
    const oauthPut = await callWorker(
      makeReq("PUT", R.captureChromeExtension, {
        token: exchanged.access_token,
        body: { offerDismissed: true },
      }),
      e,
    );
    expect(oauthPut.status).toBe(401);
    const prefAfterDeniedPut = await e.DB.prepare(
      "select user_id from chrome_extension_prefs where user_id = ?1",
    )
      .bind(owner.userId)
      .first();
    expect(prefAfterDeniedPut).toBeNull();

    // Flag off with OAuth bearer still fails closed 404 on both GET and PUT.
    const oauthFlagOffGet = await callWorker(
      makeReq("GET", R.captureChromeExtension, {
        token: exchanged.access_token,
      }),
      makeEnv(),
    );
    expect(oauthFlagOffGet.status).toBe(404);
    const oauthFlagOffPut = await callWorker(
      makeReq("PUT", R.captureChromeExtension, {
        token: exchanged.access_token,
        body: { offerDismissed: true },
      }),
      makeEnv(),
    );
    expect(oauthFlagOffPut.status).toBe(404);
    const prefAfterFlagOffPut = await e.DB.prepare(
      "select user_id from chrome_extension_prefs where user_id = ?1",
    )
      .bind(owner.userId)
      .first();
    expect(prefAfterFlagOffPut).toBeNull();

    // Guest member -> 403
    const guest = await login(`ce-guest-${newId()}@example.org`, "guest");
    const guestGet = await fetchAndWait(
      app,
      makeReq("GET", R.captureChromeExtension, { cookie: guest.cookie }),
      e,
    );
    expect(guestGet.status).toBe(403);
    const guestPut = await fetchAndWait(
      app,
      makeReq("PUT", R.captureChromeExtension, {
        cookie: guest.cookie,
        body: { offerDismissed: true },
      }),
      e,
    );
    expect(guestPut.status).toBe(403);
  });

  it("fails closed when CHROME_EXTENSION_IDS is unset or empty even after a completed extension grant", async () => {
    const envUnset = makeEnv(FLAG_ON, undefined);
    const envEmpty = makeEnv(FLAG_ON, " , invalid-ext-id , ");
    const member = await login(`ce-unconfigured-${newId()}@example.org`);

    const extClientId = await registerOAuthClient(envUnset, {
      clientName: CHROME_EXTENSION_OAUTH_CLIENT_NAME,
      redirectUri: EXT_REDIRECT_URI,
      scope: "publish",
    });
    const auth = await approveOAuthConsent(envUnset, member.cookie, {
      clientId: extClientId,
      redirectUri: EXT_REDIRECT_URI,
      scope: "publish",
    });
    await exchangeOAuthCode(envUnset, {
      clientId: extClientId,
      redirectUri: EXT_REDIRECT_URI,
      code: auth.code,
      verifier: auth.verifier,
    });

    const resUnset = await callWorker(
      makeReq("GET", R.captureChromeExtension, { cookie: member.cookie }),
      envUnset,
    );
    expect(resUnset.status).toBe(200);
    expect(ChromeExtensionStatusSchema.parse(await resUnset.json())).toEqual({
      connected: false,
      offerDismissed: false,
    });

    const resEmpty = await callWorker(
      makeReq("GET", R.captureChromeExtension, { cookie: member.cookie }),
      envEmpty,
    );
    expect(resEmpty.status).toBe(200);
    expect(ChromeExtensionStatusSchema.parse(await resEmpty.json())).toEqual({
      connected: false,
      offerDismissed: false,
    });
  });

  it("persists account-level dismissal per user and tracks the full OAuth lifecycle (allowlist, spoofed, pending, exchanged, expired, revoked)", async () => {
    const e = makeEnv(FLAG_ON, EXT_ID);
    const a = await login(`ce-a-${newId()}@example.org`);
    const b = await login(`ce-b-${newId()}@example.org`);

    // Initial GET is side-effect-free and returns false/false.
    const initRes = await callWorker(
      makeReq("GET", R.captureChromeExtension, { cookie: a.cookie }),
      e,
    );
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("cache-control")).toBe("private, no-store");
    expect(ChromeExtensionStatusSchema.parse(await initRes.json())).toEqual({
      connected: false,
      offerDismissed: false,
    });
    const rowAfterGet = await e.DB.prepare(
      "select user_id from chrome_extension_prefs where user_id = ?1",
    )
      .bind(a.userId)
      .first();
    expect(rowAfterGet).toBeNull();

    // User A dismisses the Save-from-URL offer; user B stays isolated.
    const putRes = await callWorker(
      makeReq("PUT", R.captureChromeExtension, {
        cookie: a.cookie,
        body: { offerDismissed: true },
      }),
      e,
    );
    expect(putRes.status).toBe(200);
    expect(ChromeExtensionStatusSchema.parse(await putRes.json())).toEqual({
      connected: false,
      offerDismissed: true,
    });
    expect(await getChromeExtensionStatus(e, b.userId)).toEqual({
      connected: false,
      offerDismissed: false,
    });

    // Negative test 1: ordinary localhost OAuth client spoofing client_name
    // stays connected=false even after full PKCE token exchange.
    const spoofLocalRedirect = "http://127.0.0.1:43210/cb";
    const spoofLocalClient = await registerOAuthClient(e, {
      clientName: CHROME_EXTENSION_OAUTH_CLIENT_NAME,
      redirectUri: spoofLocalRedirect,
      scope: "publish",
    });
    const spoofLocalAuth = await approveOAuthConsent(e, a.cookie, {
      clientId: spoofLocalClient,
      redirectUri: spoofLocalRedirect,
      scope: "publish",
    });
    await exchangeOAuthCode(e, {
      clientId: spoofLocalClient,
      redirectUri: spoofLocalRedirect,
      code: spoofLocalAuth.code,
      verifier: spoofLocalAuth.verifier,
    });
    expect(await getChromeExtensionStatus(e, a.userId)).toEqual({
      connected: false,
      offerDismissed: true,
    });

    // Negative test 2: non-[a-p]{32} *.chromiumapp.org client with same name
    // stays connected=false even after full PKCE token exchange.
    const spoofExtRedirect =
      "https://not-a-chrome-id-123.chromiumapp.org/oauth-callback";
    const spoofExtClient = await registerOAuthClient(e, {
      clientName: CHROME_EXTENSION_OAUTH_CLIENT_NAME,
      redirectUri: spoofExtRedirect,
      scope: "publish",
    });
    const spoofExtAuth = await approveOAuthConsent(e, a.cookie, {
      clientId: spoofExtClient,
      redirectUri: spoofExtRedirect,
      scope: "publish",
    });
    await exchangeOAuthCode(e, {
      clientId: spoofExtClient,
      redirectUri: spoofExtRedirect,
      code: spoofExtAuth.code,
      verifier: spoofExtAuth.verifier,
    });
    expect(await getChromeExtensionStatus(e, a.userId)).toEqual({
      connected: false,
      offerDismissed: true,
    });

    // Negative test 3: valid [a-p]{32}.chromiumapp.org/oauth-callback with wrong client_name
    // stays connected=false even after exchange.
    const wrongNameClient = await registerOAuthClient(e, {
      clientName: "Some Other Extension",
      redirectUri: EXT_REDIRECT_URI,
      scope: "publish",
    });
    const wrongNameAuth = await approveOAuthConsent(e, a.cookie, {
      clientId: wrongNameClient,
      redirectUri: EXT_REDIRECT_URI,
      scope: "publish",
    });
    await exchangeOAuthCode(e, {
      clientId: wrongNameClient,
      redirectUri: EXT_REDIRECT_URI,
      code: wrongNameAuth.code,
      verifier: wrongNameAuth.verifier,
    });
    expect(await getChromeExtensionStatus(e, a.userId)).toEqual({
      connected: false,
      offerDismissed: true,
    });

    // Negative test 4: a SECOND well-formed [a-p]{32} Chrome extension ID with
    // exact client_name and /oauth-callback that is NOT in CHROME_EXTENSION_IDS
    // stays connected=false even after full PKCE token exchange.
    const otherExtClient = await registerOAuthClient(e, {
      clientName: CHROME_EXTENSION_OAUTH_CLIENT_NAME,
      redirectUri: OTHER_EXT_REDIRECT_URI,
      scope: "publish",
    });
    const otherExtAuth = await approveOAuthConsent(e, a.cookie, {
      clientId: otherExtClient,
      redirectUri: OTHER_EXT_REDIRECT_URI,
      scope: "publish",
    });
    await exchangeOAuthCode(e, {
      clientId: otherExtClient,
      redirectUri: OTHER_EXT_REDIRECT_URI,
      code: otherExtAuth.code,
      verifier: otherExtAuth.verifier,
    });
    expect(await getChromeExtensionStatus(e, a.userId)).toEqual({
      connected: false,
      offerDismissed: true,
    });

    // Lifecycle 1: Real Chrome extension consent approved, NOT yet exchanged
    // at /oauth/token (abandoned consent) -> connected MUST remain false.
    const extClientId = await registerOAuthClient(e, {
      clientName: CHROME_EXTENSION_OAUTH_CLIENT_NAME,
      redirectUri: EXT_REDIRECT_URI,
      scope: "publish",
    });
    const pendingAuth = await approveOAuthConsent(e, a.cookie, {
      clientId: extClientId,
      redirectUri: EXT_REDIRECT_URI,
      scope: "publish",
    });
    const pendingRes = await callWorker(
      makeReq("GET", R.captureChromeExtension, { cookie: a.cookie }),
      e,
    );
    expect(ChromeExtensionStatusSchema.parse(await pendingRes.json())).toEqual({
      connected: false,
      offerDismissed: true,
    });

    // Lifecycle 2: PKCE /oauth/token exchange succeeds -> connected flips true for A only.
    await exchangeOAuthCode(e, {
      clientId: extClientId,
      redirectUri: EXT_REDIRECT_URI,
      code: pendingAuth.code,
      verifier: pendingAuth.verifier,
    });
    const connectedRes = await callWorker(
      makeReq("GET", R.captureChromeExtension, { cookie: a.cookie }),
      e,
    );
    expect(
      ChromeExtensionStatusSchema.parse(await connectedRes.json()),
    ).toEqual({
      connected: true,
      offerDismissed: true,
    });
    expect(await getChromeExtensionStatus(e, b.userId)).toEqual({
      connected: false,
      offerDismissed: false,
    });

    // Lifecycle 3: Expired grant -> connected returns false.
    const storeEnv = oauthEnv(e);
    const grantKey = `grant:${a.userId}:${pendingAuth.grantId}`;
    const storedGrant = await storeEnv.OAUTH_KV.get<Grant>(grantKey, "json");
    expect(storedGrant).not.toBeNull();
    const expiredAtMs = ((storedGrant?.expiresAt ?? 0) + 60) * 1000;
    if (storedGrant?.expiresAt) {
      expect(await getChromeExtensionStatus(e, a.userId, expiredAtMs)).toEqual({
        connected: false,
        offerDismissed: true,
      });
    } else {
      // If provider issued a grant without TTL, simulate an expired stored grant directly.
      await storeEnv.OAUTH_KV.put(
        grantKey,
        JSON.stringify({
          ...storedGrant,
          expiresAt: Math.floor(Date.now() / 1000) - 10,
        }),
      );
      expect(await getChromeExtensionStatus(e, a.userId)).toEqual({
        connected: false,
        offerDismissed: true,
      });
      // Restore unexpired grant before testing revocation.
      await storeEnv.OAUTH_KV.put(grantKey, JSON.stringify(storedGrant));
      expect(await getChromeExtensionStatus(e, a.userId)).toEqual({
        connected: true,
        offerDismissed: true,
      });
    }

    // Lifecycle 4: Revoking the grant flips connected back to false.
    await oauthApi(e).revokeGrant(pendingAuth.grantId, a.userId);
    const revokedRes = await callWorker(
      makeReq("GET", R.captureChromeExtension, { cookie: a.cookie }),
      e,
    );
    expect(ChromeExtensionStatusSchema.parse(await revokedRes.json())).toEqual({
      connected: false,
      offerDismissed: true,
    });
  });

  it("returns structured sign_in_required details on 401/403 from URL capture", async () => {
    const e = makeEnv("capture.url=true,capture.chrome_extension=true");
    const member = await login(`ce-url-${newId()}@example.org`);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response("Unauthorized", { status: 401 }),
    );
    const res = await fetchAndWait(
      app,
      makeReq("POST", R.captureUrl, {
        cookie: member.cookie,
        body: { url: "https://example.org/private-post" },
      }),
      e,
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as {
      error: { code: string; message: string; details?: { reason?: string } };
    };
    expect(json.error.code).toBe("bad_request");
    expect(json.error.message).toBe(
      "Sign-in required to read this page. Try pasting the text instead.",
    );
    expect(json.error.details).toEqual({ reason: "sign_in_required" });
  });
});
