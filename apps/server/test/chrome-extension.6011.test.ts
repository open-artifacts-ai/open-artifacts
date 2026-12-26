import { env } from "cloudflare:workers";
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
import {
  getChromeExtensionStatus,
  isChromeExtensionGrant,
} from "../src/services/chrome-extension.js";
import { fetchAndWait, login } from "./helpers.js";

const app = createApp();
const FLAG_ON = "capture.chrome_extension=true";

function makeEnv(flagOverrides?: string): Env {
  return {
    ...(env as unknown as Env),
    APP_HOST: "app.localhost",
    QUONFIG_SDK_KEY: undefined,
    FLAG_OVERRIDES: flagOverrides,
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
  headers.set("origin", "http://app.localhost");
  if (opts.cookie) headers.set("cookie", opts.cookie);
  if (opts.token) headers.set("authorization", `Bearer ${opts.token}`);
  if (opts.body !== undefined) headers.set("content-type", "application/json");
  return new Request(`http://app.localhost${path}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
}

async function seedOAuthGrant(
  targetEnv: Env,
  userId: string,
  opts: {
    redirectUri: string;
    clientName: string;
    redirectHost?: string;
  },
): Promise<string> {
  const o = oauthApi(targetEnv);
  const client = await o.createClient({
    clientName: opts.clientName,
    redirectUris: [opts.redirectUri],
    tokenEndpointAuthMethod: "none",
  });
  await o.completeAuthorization({
    request: {
      responseType: "code",
      clientId: client.clientId,
      redirectUri: opts.redirectUri,
      scope: ["publish"],
      state: "s",
      codeChallenge: "c".repeat(43),
      codeChallengeMethod: "S256",
    },
    userId,
    metadata: {
      clientName: opts.clientName,
      redirectKind: "hosted",
      ...(opts.redirectHost ? { redirectHost: opts.redirectHost } : {}),
    },
    scope: ["publish"],
    props: { userId, clientName: opts.clientName },
  });
  const grants = await o.listUserGrants(userId);
  const created = grants.items.find((g) => g.clientId === client.clientId);
  if (!created) throw new Error("Expected seeded OAuth grant");
  return created.id;
}

afterEach(() => {
  vi.restoreAllMocks();
  resetFlagsMemoryCache();
});

describe("isChromeExtensionGrant (#6011)", () => {
  it("matches valid Chrome extension redirect hosts and client name", () => {
    expect(
      isChromeExtensionGrant({
        metadata: {
          redirectHost: "abcdefghijklmnopabcdefghijklmnop.chromiumapp.org",
          clientName: "Anything",
        },
      }),
    ).toBe(true);
    expect(
      isChromeExtensionGrant({
        metadata: {
          clientName: CHROME_EXTENSION_OAUTH_CLIENT_NAME,
          redirectHost: "custom.example.org",
        },
      }),
    ).toBe(true);
  });

  it("ignores unrelated OAuth clients and spoofed redirect hosts", () => {
    expect(
      isChromeExtensionGrant({
        metadata: {
          clientName: "Claude Code",
          redirectHost: "claude.ai",
        },
      }),
    ).toBe(false);
    expect(
      isChromeExtensionGrant({
        metadata: {
          clientName: "Other App",
          redirectHost: "a.b.chromiumapp.org",
        },
      }),
    ).toBe(false);
    expect(
      isChromeExtensionGrant({
        metadata: {
          clientName: "Other App",
          redirectHost: "chromiumapp.org.evil.com",
        },
      }),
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

  it("refuses unauthenticated, PAT, and guest callers when flag is on", async () => {
    const e = makeEnv(FLAG_ON);
    const owner = await login(`ce-owner-${newId()}@example.org`, "owner");

    const unauth = await fetchAndWait(
      app,
      makeReq("GET", R.captureChromeExtension),
      e,
    );
    expect(unauth.status).toBe(401);

    // PAT caller is non-interactive -> 404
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

  it("persists account-level dismissal per user and detects active Chrome extension OAuth grants", async () => {
    const e = makeEnv(FLAG_ON);
    const a = await login(`ce-a-${newId()}@example.org`);
    const b = await login(`ce-b-${newId()}@example.org`);

    // Initial GET is side-effect-free and returns false/false.
    const initRes = await fetchAndWait(
      app,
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

    // User A dismisses the Save-from-URL offer.
    const putRes = await fetchAndWait(
      app,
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

    // User A sees offerDismissed=true on a fresh GET (across browsers/sessions).
    const afterPut = await fetchAndWait(
      app,
      makeReq("GET", R.captureChromeExtension, { cookie: a.cookie }),
      e,
    );
    expect(ChromeExtensionStatusSchema.parse(await afterPut.json())).toEqual({
      connected: false,
      offerDismissed: true,
    });

    // User B is completely isolated.
    const bRes = await fetchAndWait(
      app,
      makeReq("GET", R.captureChromeExtension, { cookie: b.cookie }),
      e,
    );
    expect(ChromeExtensionStatusSchema.parse(await bRes.json())).toEqual({
      connected: false,
      offerDismissed: false,
    });

    // Unrelated OAuth grant does not mark Chrome extension as connected.
    await seedOAuthGrant(e, a.userId, {
      redirectUri: "https://claude.ai/api/mcp/auth_callback",
      clientName: "Claude",
      redirectHost: "claude.ai",
    });
    expect(await getChromeExtensionStatus(e, a.userId)).toEqual({
      connected: false,
      offerDismissed: true,
    });

    // Chrome extension OAuth grant flips connected=true for user A only.
    const extGrantId = await seedOAuthGrant(e, a.userId, {
      redirectUri:
        "https://abcdefghijklmnopabcdefghijklmnop.chromiumapp.org/oauth-callback",
      clientName: CHROME_EXTENSION_OAUTH_CLIENT_NAME,
      redirectHost: "abcdefghijklmnopabcdefghijklmnop.chromiumapp.org",
    });
    const connectedRes = await fetchAndWait(
      app,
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

    // Revoking the Chrome extension OAuth grant flips connected back to false.
    await oauthApi(e).revokeGrant(extGrantId, a.userId);
    const revokedRes = await fetchAndWait(
      app,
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
