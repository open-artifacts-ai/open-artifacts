import { env } from "cloudflare:workers";
import {
  MCP_PATH,
  MEMORY_MCP_PATH,
  newId,
  type OAuthClient,
  OAuthClientSchema,
  R,
} from "@oa/shared";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import designConsent from "../../../design/screens/oauth-consent.html?raw";
import { createApp } from "../src/app.js";
import { createPat, verifyPat } from "../src/auth/pat.js";
import { sessionCookieName, signSession } from "../src/auth/session.js";
import { FAVICON_TAGS } from "../src/http/head.js";
import { CONSENT_TEMPLATE } from "../src/mcp/consent-template.js";
import { clientNameOf, oauthApi, resourceServer } from "../src/mcp/oauth.js";
import * as oauthApiModule from "../src/mcp/oauth-api.js";
import { authServer, oauthApi as helpers } from "../src/mcp/oauth-api.js";
import { KV_WRITES_OFF_KEY } from "../src/mcp/oauth-store.js";
import {
  MAX_REGISTRATIONS_PER_DAY,
  sweepUngrantedClients,
} from "../src/mcp/registrations.js";
import { stripTemplateComment } from "../src/mcp/template.js";
import {
  patchMember,
  removeMember,
  SYSTEM_ACTOR,
  setUserStatus,
} from "../src/services/members.js";
import { api, login } from "./helpers.js";
import {
  APP,
  authorizeUrl,
  BUS_TOOLS,
  callWorker,
  connect,
  consentPage,
  decide,
  E,
  limiter,
  MCP_URL,
  nextIp,
  oauthToken,
  pkce,
  REDIRECT,
  register,
  TOOLS,
  tool,
} from "./mcp-helpers.js";
import { pinMiddayUtc } from "./midday.js";

const app = createApp();

const tag = newId().slice(0, 6).toLowerCase();

const listTools = (auth?: string) =>
  callWorker(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(auth ? { authorization: auth } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  );

describe("MCP auth: PAT", () => {
  it("a revoked PAT → 401 with a resource-metadata challenge", async () => {
    const u = await login(`auth-rev-${tag}@x.com`);
    const { id, token } = await createPat(env, u.userId, "rev");
    const c = await connect(token);
    expect((await c.listTools()).tools.map(({ name }) => name).sort()).toEqual(
      [...TOOLS, ...BUS_TOOLS].sort(),
    );
    await c.close();
    await env.DB.prepare("update tokens set revoked_at = ? where id = ?")
      .bind(Date.now(), id)
      .run();
    const r = await listTools(`Bearer ${token}`);
    expect(r.status).toBe(401);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe(
      "unauthorized",
    );
    expect(r.headers.get("www-authenticate")).toContain(
      `resource_metadata="${APP}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(r.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  it("an unknown PAT → 401; a deleted PAT → 401", async () => {
    const r = await listTools(`Bearer oa_pat_${"1".repeat(32)}`);
    expect(r.status).toBe(401);
    const u = await login(`auth-del-${tag}@x.com`);
    const { token } = await createPat(env, u.userId, "del");
    await env.DB.prepare("delete from tokens where user_id = ?")
      .bind(u.userId)
      .run();
    expect((await listTools(`Bearer ${token}`)).status).toBe(401);
  });

  it("a browser Origin other than the app host is rejected", async () => {
    const u = await login(`auth-origin-${tag}@x.com`);
    const { token } = await createPat(env, u.userId, "o");
    const r = await callWorker(
      new Request(MCP_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          origin: "https://evil.example",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(r.status).toBe(403);
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("valid chrome-extension:// Origin is allowed on /mcp; malformed extension Origin is rejected 403", async () => {
    const u = await login(`auth-ext-origin-${tag}@x.com`);
    const { token } = await createPat(env, u.userId, "ext");
    const allowed = await callWorker(
      new Request(MCP_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          origin: "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    expect(allowed.status).toBe(200);

    const malformed = await callWorker(
      new Request(MCP_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
          origin: "chrome-extension://not-a-valid-32-char-id",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      }),
    );
    expect(malformed.status).toBe(403);
    expect(malformed.headers.get("access-control-allow-origin")).toBeNull();
  });
});

// ------------------------------------------------------------------- OAuth

describe("MCP auth: OAuth", () => {
  it("no auth → 401 with WWW-Authenticate pointing at the resource metadata", async () => {
    const r = await listTools();
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(
      `resource_metadata="${APP}/.well-known/oauth-protected-resource/mcp"`,
    );
    expect(r.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  describe("401s explain a missing or empty token", () => {
    const META = `resource_metadata="${APP}/.well-known/oauth-protected-resource/mcp"`;
    const HINT =
      /^No token sent\. Check that your MCP client actually sends the token/;
    const expect401 = async (
      r: Response,
      error: string,
      description: RegExp,
    ) => {
      expect(r.status).toBe(401);
      expect(r.headers.get("content-type")).toBe("application/json");
      expect(r.headers.get("www-authenticate")).toContain(META);
      expect(r.headers.get("www-authenticate")).toMatch(
        /^Bearer realm="OAuth"/,
      );
      expect(r.headers.get("cache-control")).toBe("no-store");
      const body = (await r.json()) as Record<string, string>;
      expect(body.error).toBe(error);
      expect(body.error_description).toMatch(description);
      expect(body.error_description).not.toContain("\u2014");
    };

    it("missing → invalid_token, discovery challenge unchanged", async () => {
      const r = await listTools();
      // The challenge carries no error (RFC 6750 §3.1), so clients start OAuth.
      expect(r.headers.get("www-authenticate")).not.toContain("error=");
      await expect401(r, "invalid_token", HINT);
    });

    it("empty and whitespace-only bearer → invalid_request", async () => {
      for (const auth of ["Bearer ", "Bearer   ", "bearer\t", "   "])
        await expect401(await listTools(auth), "invalid_request", HINT);
    });

    it("malformed header → invalid_request", async () => {
      await expect401(
        await listTools("Basic abc"),
        "invalid_request",
        /malformed/,
      );
    });

    it("comma-containing Bearer credential → invalid_request (matches main even with memory.enabled off)", async () => {
      for (const auth of [
        "Bearer foo,bar",
        "Bearer u:g:tok,extra",
        "Bearer a, b",
      ]) {
        const r = await listTools(auth);
        expect(r.headers.get("www-authenticate")).not.toContain("error=");
        await expect401(r, "invalid_request", /malformed/);
      }
    });

    it("an invalid OAuth token → JSON invalid_token", async () => {
      await expect401(
        await listTools("Bearer u:g:nope"),
        "invalid_token",
        /Invalid access token/,
      );
    });

    it("a valid OAuth token is unaffected", async () => {
      const { accessToken } = await oauthToken(`oauth-401-${tag}@x.com`);
      expect((await listTools(`Bearer ${accessToken}`)).status).toBe(200);
    });

    it("suspended user → 401 via OAuth (P3 T6)", async () => {
      const { member, accessToken } = await oauthToken(
        `oauth-susp-${tag}@x.com`,
      );
      expect((await listTools(`Bearer ${accessToken}`)).status).toBe(200);
      await setUserStatus(
        env,
        member.userId,
        "suspended",
        "admin_suspend",
        SYSTEM_ACTOR,
      );
      expect((await listTools(`Bearer ${accessToken}`)).status).toBe(401);
    });

    /** A fresh session cookie at the user's current epoch. */
    const freshCookie = async (userId: string) => {
      const row = await env.DB.prepare(
        "select session_epoch e from users where id = ?",
      )
        .bind(userId)
        .first<{ e: number }>();
      return `${sessionCookieName(env)}=${await signSession(env, userId, Date.now(), { provider: "access", epoch: row?.e ?? 0 })}`;
    };

    it("a grant the KV revocation missed is refused after an unsuspend; a new one works", async () => {
      const email = `oauth-miss-${tag}@x.com`;
      // Only Date is faked: the grant's issuedAt and the status change must
      // differ by a millisecond, which a moved clock gives without a wait.
      vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const { member, accessToken } = await oauthToken(email);
      expect((await listTools(`Bearer ${accessToken}`)).status).toBe(200);
      // listUserGrants lagged: setUserStatus's D1 writes landed (a suspend,
      // then an unsuspend), the KV revocation missed this grant.
      vi.setSystemTime(Date.now() + 5);
      await env.DB.prepare(
        "update users set status = 'active', status_changed_at = ? where id = ?",
      )
        .bind(Date.now(), member.userId)
        .run();
      expect(
        (await helpers(env).listUserGrants(member.userId)).items,
      ).toHaveLength(1);
      expect((await listTools(`Bearer ${accessToken}`)).status).toBe(401);
      // Past the status change: a grant approved now is honoured.
      vi.setSystemTime(Date.now() + 5);
      const again = await oauthToken(email, "Again", {
        userId: member.userId,
        cookie: await freshCookie(member.userId),
      });
      expect((await listTools(`Bearer ${again.accessToken}`)).status).toBe(200);
    });

    it("a legacy grant (no issuedAt) keeps working while status never changed", async () => {
      // A grant written before P3 T6: its props carry no issuedAt.
      const real = oauthApiModule.oauthApi;
      const spy = vi
        .spyOn(oauthApiModule, "oauthApi")
        .mockImplementation((e) => {
          const api = real(e);
          return new Proxy(api, {
            get(t, k) {
              if (k === "completeAuthorization")
                return (o: Parameters<typeof api.completeAuthorization>[0]) => {
                  const { issuedAt: _, ...legacy } = o.props as {
                    issuedAt?: number;
                  };
                  return t.completeAuthorization({ ...o, props: legacy });
                };
              const v = Reflect.get(t, k);
              return typeof v === "function" ? v.bind(t) : v;
            },
          });
        });
      let token: { member: { userId: string }; accessToken: string };
      try {
        token = await oauthToken(`oauth-legacy-${tag}@x.com`, "Legacy");
      } finally {
        spy.mockRestore();
      }
      const row = await env.DB.prepare(
        "select status_changed_at s from users where id = ?",
      )
        .bind(token.member.userId)
        .first<{ s: number | null }>();
      expect(row?.s).toBeNull();
      expect((await listTools(`Bearer ${token.accessToken}`)).status).toBe(200);
    });

    it("consent approved while the user is suspended writes no grant", async () => {
      const email = `oauth-late-${tag}@x.com`;
      const m = await login(email);
      // The suspension commits after the session read, before the grant.
      const real = oauthApiModule.oauthApi;
      const spy = vi
        .spyOn(oauthApiModule, "oauthApi")
        .mockImplementation((e) => {
          const api = real(e);
          return new Proxy(api, {
            get(t, k) {
              if (k === "approveConsent")
                return async (...a: Parameters<typeof api.approveConsent>) => {
                  await setUserStatus(
                    env,
                    m.userId,
                    "suspended",
                    "admin_suspend",
                    SYSTEM_ACTOR,
                  );
                  return t.approveConsent(...a);
                };
              const v = Reflect.get(t, k);
              return typeof v === "function" ? v.bind(t) : v;
            },
          });
        });
      try {
        const clientId = await register("Late");
        const page = await consentPage(
          authorizeUrl(clientId, (await pkce()).challenge),
          m.cookie,
        );
        expect(page.r.status).toBe(200);
        const r = await decide([m.cookie, ...page.cookies].join("; "), {
          csrf: page.csrf,
          request: page.request,
          decision: "approve",
        });
        expect(r.status).toBe(401);
      } finally {
        spy.mockRestore();
      }
      expect((await helpers(env).listUserGrants(m.userId)).items).toEqual([]);
    });
  });

  it("metadata endpoints are served with the security headers", async () => {
    for (const p of [
      "/.well-known/oauth-protected-resource/mcp",
      "/.well-known/oauth-authorization-server",
    ]) {
      const r = await callWorker(new Request(`${APP}${p}`));
      expect(r.status, p).toBe(200);
      expect(r.headers.get("x-robots-tag")).toBe("noindex, nofollow");
      expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    }
    const as = (await (
      await callWorker(
        new Request(`${APP}/.well-known/oauth-authorization-server`),
      )
    ).json()) as Record<string, string>;
    expect(as.authorization_endpoint).toBe(`${APP}/oauth/authorize`);
    expect(as.token_endpoint).toBe(`${APP}/oauth/token`);
    expect(as.registration_endpoint).toBe(`${APP}/oauth/register`);
    expect(as.client_id_metadata_document_supported).toBe(true);
  });

  it("CIMD: advertises support, completes consent + token + MCP call, and fails closed on bad metadata", async () => {
    const cimdId = "https://cimd-client.example/oauth/metadata.json";
    const badCimdId = "https://cimd-bad.example/oauth/metadata.json";
    const realFetch = globalThis.fetch;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url === cimdId) {
          return new Response(
            JSON.stringify({
              client_id: cimdId,
              client_name: "CIMD Test Agent",
              redirect_uris: [REDIRECT],
              grant_types: ["authorization_code", "refresh_token"],
              response_types: ["code"],
              token_endpoint_auth_method: "none",
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        if (url === badCimdId) {
          return new Response("upstream error", { status: 502 });
        }
        return realFetch(input, init);
      });
    onTestFinished(() => fetchSpy.mockRestore());

    const m = await login(`oauth-cimd-${tag}@x.com`);
    const { verifier, challenge } = await pkce();

    // 1. Bad CIMD metadata fails closed with 400 ("This app could not be verified.").
    const badRes = await callWorker(
      new Request(authorizeUrl(badCimdId, challenge), {
        headers: { cookie: m.cookie },
      }),
    );
    expect(badRes.status).toBe(400);
    expect(await badRes.text()).toContain("This app could not be verified.");

    // 2. Valid CIMD metadata renders consent with the document's client_name and completes token exchange.
    const page = await consentPage(authorizeUrl(cimdId, challenge), m.cookie);
    expect(page.r.status).toBe(200);
    expect(page.body).toContain("CIMD Test Agent");

    const approved = await decide([m.cookie, ...page.cookies].join("; "), {
      csrf: page.csrf,
      request: page.request,
      decision: "approve",
    });
    expect(approved.status).toBe(302);
    const code = new URL(
      approved.headers.get("location") ?? "",
    ).searchParams.get("code");
    expect(code).toBeTruthy();

    const tokRes = await callWorker(
      new Request(`${APP}/oauth/token`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "cf-connecting-ip": nextIp(),
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code ?? "",
          redirect_uri: REDIRECT,
          client_id: cimdId,
          code_verifier: verifier,
        }),
      }),
    );
    expect(tokRes.status).toBe(200);
    const { access_token } = (await tokRes.json()) as { access_token: string };
    expect(access_token).toBeTruthy();
    expect((await listTools(`Bearer ${access_token}`)).status).toBe(200);
  });

  it("full flow: register, consent as a member, token, tools/list; agent = client_name + clientInfo.version", async () => {
    const { accessToken } = await oauthToken(`oauth-m-${tag}@x.com`);
    const c = await connect(accessToken, {
      modern: true,
      clientInfo: { name: "self-reported", version: "4.5.6" },
    });
    expect((await c.listTools()).tools.map(({ name }) => name).sort()).toEqual(
      [...TOOLS, ...BUS_TOOLS].sort(),
    );
    const pub = (
      await tool(c, "publish_artifact", {
        title: "oauth",
        format: "markdown",
        content: "# oauth",
      })
    ).structuredContent as { id: string };
    const v = await env.DB.prepare(
      "select agent_name, agent_version from versions where artifact_id = ?",
    )
      .bind(pub.id)
      .first<{ agent_name: string; agent_version: string | null }>();
    expect(v).toEqual({ agent_name: "Test Agent", agent_version: "4.5.6" });
    await c.close();
    // 2025-era clients send clientInfo only at initialize: version unknown.
    const legacy = await connect(accessToken);
    const r = await tool(legacy, "publish_artifact", {
      id: pub.id,
      format: "markdown",
      content: "# v2",
    });
    expect(r.isError).toBeFalsy();
    const v2 = await env.DB.prepare(
      "select agent_name, agent_version from versions where artifact_id = ? and version = 2",
    )
      .bind(pub.id)
      .first();
    expect(v2).toEqual({ agent_name: "Test Agent", agent_version: null });
    await legacy.close();
  });

  it("oauth-clients lists the grant; revoking it makes the token fail", async () => {
    const email = `oauth-rv-${tag}@x.com`;
    const { member, accessToken } = await oauthToken(email, "Revokable");
    const l = await api(app, R.oauthClients, member.cookie);
    expect(l.status).toBe(200);
    const clients = (await l.json()) as OAuthClient[];
    expect(clients).toHaveLength(1);
    expect(OAuthClientSchema.parse(clients[0])).toMatchObject({
      clientName: "Revokable",
    });
    const grantId = clients[0]?.grantId ?? "";
    // Someone else can't see or revoke it.
    const other = await login(`oauth-other-${tag}@x.com`);
    expect(
      (
        await api(app, R.oauthClient(grantId), other.cookie, {
          method: "DELETE",
        })
      ).status,
    ).toBe(404);
    // CSRF header required for the cookie DELETE.
    expect(
      (
        await api(app, R.oauthClient(grantId), member.cookie, {
          method: "DELETE",
          headers: { "x-oa-request": "0" },
        })
      ).status,
    ).toBe(403);
    const d = await api(app, R.oauthClient(grantId), member.cookie, {
      method: "DELETE",
    });
    expect(d.status).toBe(204);
    expect((await listTools(`Bearer ${accessToken}`)).status).toBe(401);
    expect(
      (await (await api(app, R.oauthClients, member.cookie)).json()) as [],
    ).toEqual([]);
  });

  // Red-line's grant existence read (src/surfaces.ts) depends on this order:
  // ownGrant runs before the body is validated, so an invalid body answers
  // 400 for a live grant of the caller's and 404 for any other.
  it("PATCH oauth-clients checks the grant before the body", async () => {
    const { member } = await oauthToken(`oauth-order-${tag}@x.com`, "Order");
    const list = await api(app, R.oauthClients, member.cookie);
    const [client] = (await list.json()) as OAuthClient[];
    const grantId = client?.grantId ?? "";
    const invalid = (cookie: string) =>
      api(app, R.oauthClient(grantId), cookie, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ label: 5 }),
      });
    expect((await invalid(member.cookie)).status).toBe(400);
    const other = await login(`oauth-order-other-${tag}@x.com`);
    expect((await invalid(other.cookie)).status).toBe(404);
    const d = await api(app, R.oauthClient(grantId), member.cookie, {
      method: "DELETE",
    });
    expect(d.status).toBe(204);
    expect((await invalid(member.cookie)).status).toBe(404);
  });

  it("a grant is its owner's: another member can't label or revoke it, or see it", async () => {
    const email = `oauth-own-${tag}@x.com`;
    const { member, accessToken } = await oauthToken(email, "Owned");
    const clients = (await (
      await api(app, R.oauthClients, member.cookie)
    ).json()) as OAuthClient[];
    const grantId = clients[0]?.grantId ?? "";
    expect(grantId).not.toBe("");

    const other = await login(`oauth-own-other-${tag}@x.com`);
    expect(
      (await (await api(app, R.oauthClients, other.cookie)).json()) as [],
    ).toEqual([]);
    const label = await api(app, R.oauthClient(grantId), other.cookie, {
      method: "PATCH",
      body: { label: "taken" },
    });
    expect(label.status).toBe(404);
    const revoke = await api(app, R.oauthClient(grantId), other.cookie, {
      method: "DELETE",
    });
    expect(revoke.status).toBe(404);

    // Untouched: the same label, and the token still works.
    const after = (await (
      await api(app, R.oauthClients, member.cookie)
    ).json()) as OAuthClient[];
    expect(after.map((c) => [c.grantId, c.label])).toEqual([
      [grantId, undefined],
    ]);
    expect((await listTools(`Bearer ${accessToken}`)).status).toBe(200);
  });

  it("deny → redirect with access_denied", async () => {
    const m = await login(`oauth-deny-${tag}@x.com`);
    const clientId = await register();
    const page = await consentPage(
      authorizeUrl(clientId, (await pkce()).challenge),
      m.cookie,
    );
    const r = await decide([m.cookie, ...page.cookies].join("; "), {
      csrf: page.csrf,
      request: page.request,
      decision: "deny",
    });
    expect(r.status).toBe(302);
    const loc = new URL(r.headers.get("location") ?? "");
    expect(loc.searchParams.get("error")).toBe("access_denied");
    expect(loc.searchParams.get("state")).toBe("st4te");
  });

  it("consent POST needs the signed CSRF token, bound to the session, single use", async () => {
    const m = await login(`oauth-csrf-${tag}@x.com`);
    const other = await login(`oauth-csrf2-${tag}@x.com`);
    const clientId = await register();
    const page = await consentPage(
      authorizeUrl(clientId, (await pkce()).challenge),
      m.cookie,
    );
    const cookie = [m.cookie, ...page.cookies].join("; ");
    const ok = { csrf: page.csrf, request: page.request, decision: "approve" };
    expect((await decide(cookie, { ...ok, csrf: "1.x" })).status).toBe(403);
    // Another user's session can't use this token.
    expect(
      (await decide([other.cookie, ...page.cookies].join("; "), ok)).status,
    ).toBe(403);
    expect(
      (await decide(cookie, ok, { "sec-fetch-site": "cross-site" })).status,
    ).toBe(403);
    expect((await decide(cookie, ok)).status).toBe(302);
    // The handle is consumed: a replay fails.
    const replay = await decide(cookie, ok);
    expect(replay.status).toBe(400);
  });

  it("consent page escapes the client name and sets anti-framing headers", async () => {
    const m = await login(`oauth-xss-${tag}@x.com`);
    const clientId = await register('<img src=x onerror="alert(1)">');
    const page = await consentPage(
      authorizeUrl(clientId, (await pkce()).challenge),
      m.cookie,
    );
    expect(page.r.status).toBe(200);
    expect(page.body).not.toContain("<img src=x");
    expect(page.body).toContain(
      "&lt;img src=x onerror=&quot;alert(1)&quot;&gt;",
    );
    expect(page.body).not.toMatch(/\{\{[a-z_]+\}\}/);
    expect(page.r.headers.get("x-frame-options")).toBe("DENY");
    expect(page.r.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(page.r.headers.get("content-security-policy")).toContain(
      "img-src 'self'",
    );
    expect(page.r.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  });

  it("no session → redirect to login, back to the authorize URL", async () => {
    const clientId = await register();
    const url = authorizeUrl(clientId, (await pkce()).challenge);
    const r = await callWorker(new Request(url));
    expect(r.status).toBe(302);
    const loc = new URL(r.headers.get("location") ?? "", APP);
    expect(loc.pathname).toBe("/auth/login");
    const u = new URL(url);
    expect(loc.searchParams.get("next")).toBe(`${u.pathname}${u.search}`);
  });

  it("a guest at the consent page gets the members-only message", async () => {
    const g = await login(`oauth-guest-${tag}@x.com`, "guest");
    const clientId = await register();
    const page = await consentPage(
      authorizeUrl(clientId, (await pkce()).challenge),
      g.cookie,
    );
    expect(page.r.status).toBe(403);
    expect(page.body).toContain("Only members can connect agents");
    expect(page.body).toContain(`${FAVICON_TAGS}\n</head>`);
    expect(page.r.headers.get("content-security-policy")).toContain(
      "img-src 'self'",
    );
    expect(page.body).not.toContain('name="csrf"');
  });

  it("consent page has every FAVICON_TAGS tag and the connect title", async () => {
    const m = await login(`oauth-fav-${tag}@x.com`);
    const clientId = await register("Fav Agent");
    const page = await consentPage(
      authorizeUrl(clientId, (await pkce()).challenge),
      m.cookie,
    );
    expect(page.r.status).toBe(200);
    const head = page.body.slice(0, page.body.indexOf("</head>"));
    // Design's file has one tag per line; each must be in <head>.
    for (const t of FAVICON_TAGS.split(/(?=<)/)) expect(head).toContain(t);
    expect(head).toContain(
      "<title>Connect Fav Agent to Open Artifacts</title>",
    );
  });

  // Review item 40: the grant is full access, so the page names the
  // destructive part too, not only publish and data.
  it("consent page lists delete, public visibility and sharing", async () => {
    const m = await login(`oauth-destr-${tag}@x.com`);
    const clientId = await register("Destr Agent");
    const page = await consentPage(
      authorizeUrl(clientId, (await pkce()).challenge),
      m.cookie,
    );
    expect(page.r.status).toBe(200);
    expect(page.body).toContain("<b>Delete and share as you</b>");
    expect(page.body).toContain(
      "<small>Delete artifacts and share them, including with anyone with the link.</small>",
    );
    expect(page.body).not.toContain("Search and read your private Memory");
    expect(page.body).not.toContain("{{desktop_memory}}");
    expect(page.body).not.toContain("\u2014");
  });

  it.each([false, true])(
    "standard /mcp OAuth consent discloses private Memory search/read when memory.enabled is on and omits it when off (hosted=%s)",
    async (hosted) => {
      const base = hosted
        ? { HOSTED: "1", OAUTH_STORE: "d1", OAUTH_KV: undefined }
        : {};
      if (hosted) {
        onTestFinished(async () => {
          await env.DB.prepare("delete from settings where key = ?")
            .bind(KV_WRITES_OFF_KEY)
            .run();
        });
      }
      const memOnEnv = E({ ...base, FLAG_OVERRIDES: "memory.enabled=1" });
      const memOffEnv = E({ ...base, FLAG_OVERRIDES: "memory.enabled=0" });
      const m = await login(
        `oauth-mem-disc-${hosted ? "h" : "s"}-${tag}@x.com`,
      );
      const clientId = await register("Memory Recall Agent", memOnEnv);

      const onPage = await consentPage(
        authorizeUrl(clientId, (await pkce()).challenge),
        m.cookie,
        memOnEnv,
      );
      expect(onPage.r.status).toBe(200);
      expect(onPage.body).toContain(
        "<b>Search and read your private Memory</b>",
      );
      expect(onPage.body).toContain(
        "<small>Search and read your private memory notes, decisions, and threads. Cannot save or delete memory notes.</small>",
      );
      expect(onPage.body).not.toContain("Read and change your private Memory");
      expect(onPage.body).not.toContain("{{desktop_memory}}");
      expect(onPage.body).not.toContain("\u2014");
      expect(onPage.body.match(/<li>/g)).toHaveLength(4);

      const offPage = await consentPage(
        authorizeUrl(clientId, (await pkce()).challenge),
        m.cookie,
        memOffEnv,
      );
      expect(offPage.r.status).toBe(200);
      expect(offPage.body).not.toContain("Search and read your private Memory");
      expect(offPage.body).not.toContain("Read and change your private Memory");
      expect(offPage.body).not.toContain("{{desktop_memory}}");
      expect(offPage.body).not.toContain("\u2014");
      expect(offPage.body.match(/<li>/g)).toHaveLength(3);
    },
  );

  it("the consent template is Design's file, comment stripped", () => {
    expect(CONSENT_TEMPLATE).toBe(stripTemplateComment(designConsent));
  });
});

describe("MCP auth: capped callers (P2 T9 review)", () => {
  /** A code session outside the verified domains: capped whatever the role. */
  const codeCookie = async (userId: string) =>
    `${sessionCookieName(env)}=${await signSession(env, userId, Date.now(), { provider: "code", epoch: 0 })}`;

  it("a capped member at the consent page gets the members-only message", async () => {
    const m = await login(`oauth-capped-${tag}@x.com`);
    const clientId = await register();
    const page = await consentPage(
      authorizeUrl(clientId, (await pkce()).challenge),
      await codeCookie(m.userId),
    );
    expect(page.r.status).toBe(403);
    expect(page.body).toContain("Only members can connect agents");
  });

  it("a capped caller can still revoke their own grant", async () => {
    const { member } = await oauthToken(`oauth-caprv-${tag}@x.com`);
    const capped = await codeCookie(member.userId);
    const [g] = (await (
      await api(app, R.oauthClients, capped)
    ).json()) as OAuthClient[];
    expect(g).toBeDefined();
    const d = await api(app, R.oauthClient(g?.grantId ?? ""), capped, {
      method: "DELETE",
    });
    expect(d.status).toBe(204);
  });
});

describe("MCP auth: fix round 1", () => {
  const grantsOf = async (userId: string) =>
    (await oauthApi(env).listUserGrants(userId)).items;

  it("consent POST with Origin: null (no-referrer page) is accepted", async () => {
    const m = await login(`oauth-onull-${tag}@x.com`);
    const clientId = await register();
    const page = await consentPage(
      authorizeUrl(clientId, (await pkce()).challenge),
      m.cookie,
    );
    const r = await decide(
      [m.cookie, ...page.cookies].join("; "),
      { csrf: page.csrf, request: page.request, decision: "approve" },
      { origin: "null", "sec-fetch-site": "same-origin" },
    );
    expect(r.status).toBe(302);
    expect(
      new URL(r.headers.get("location") ?? "").searchParams.get("code"),
    ).toBeTruthy();
  });

  it("a guest's PAT verifies but is refused at /mcp (members only)", async () => {
    const g = await login(`pat-guest-${tag}@x.com`, "guest");
    const { token } = await createPat(env, g.userId, "g");
    expect(await verifyPat(env, token)).not.toBeNull();
    const r = await listTools(`Bearer ${token}`);
    expect(r.status).toBe(401);
    expect(
      ((await r.json()) as { error: { message: string } }).error.message,
    ).toBe("Only members can connect agents");
  });

  it("a restricted member's PAT is refused at /mcp, like an OAuth grant", async () => {
    const m = await login(`pat-restricted-${tag}@x.com`);
    const { token } = await createPat(env, m.userId, "r");
    await env.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(m.userId)
      .run();
    const r = await listTools(`Bearer ${token}`);
    expect(r.status).toBe(401);
    expect(
      ((await r.json()) as { error: { message: string } }).error.message,
    ).toBe("Only members can connect agents");
  });

  it("a restricted member's PAT is refused on REST too, the same rule as /mcp (item 34)", async () => {
    const m = await login(`pat-rest-restricted-${tag}@x.com`);
    const { token } = await createPat(env, m.userId, "r");
    expect((await api(app, R.me, token)).status).toBe(200);
    await env.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(m.userId)
      .run();
    // A refused bearer is no one (no cookie fallback): 401 on REST.
    expect((await api(app, R.me, token)).status).toBe(401);
    expect((await api(app, R.artifacts, token)).status).toBe(401);
    // Lifted, the same PAT works again (restriction never revoked it).
    await env.DB.prepare("update users set restricted_manual = 0 where id = ?")
      .bind(m.userId)
      .run();
    expect((await api(app, R.me, token)).status).toBe(200);
  });

  it("a refresh with a stale refresh token logs oauth_refresh_mismatch, and nothing secret (#769)", async () => {
    const { refreshToken, clientId } = await oauthToken(
      `oauth-rtm-${tag}@x.com`,
    );
    // Same grant, wrong secret: the provider's refresh_token_mismatch.
    const [userId, grantId] = refreshToken.split(":");
    const stale = `${userId}:${grantId}:${"x".repeat(32)}`;
    const lines: string[] = [];
    const spies = (["log", "warn", "error"] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => {
        lines.push(a.map(String).join(" "));
      }),
    );
    try {
      const refresh = (token: string) =>
        callWorker(
          new Request(`${APP}/oauth/token`, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              "cf-connecting-ip": "203.0.113.77",
            },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: token,
              client_id: clientId,
            }).toString(),
          }),
        );
      const r = await refresh(stale);
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({
        error: "invalid_grant",
        error_description: "Invalid refresh token",
      });
      const evts = lines.flatMap((l) => {
        try {
          return [JSON.parse(l) as Record<string, unknown>];
        } catch {
          return [];
        }
      });
      expect(evts.filter((x) => x.evt === "oauth_refresh_mismatch")).toEqual([
        { evt: "oauth_refresh_mismatch" },
      ]);
      for (const l of lines) {
        expect(l).not.toContain(grantId);
        expect(l).not.toContain(userId);
        expect(l).not.toContain(clientId);
      }
      // A good refresh logs no mismatch.
      lines.length = 0;
      expect((await refresh(refreshToken)).status).toBe(200);
      expect(lines.some((l) => l.includes("oauth_refresh_mismatch"))).toBe(
        false,
      );
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });

  it("demotion to guest revokes the user's OAuth grants and PATs", async () => {
    const { member, accessToken } = await oauthToken(`oauth-dem-${tag}@x.com`);
    const { token } = await createPat(env, member.userId, "p");
    expect(await grantsOf(member.userId)).toHaveLength(1);
    // MemberPatch allows admin|member only; exercise the guard directly.
    await patchMember(
      env,
      member.userId,
      { role: "guest" } as never,
      SYSTEM_ACTOR,
    );
    expect(await grantsOf(member.userId)).toEqual([]);
    expect(await verifyPat(env, token)).toBeNull();
    expect((await listTools(`Bearer ${accessToken}`)).status).toBe(401);
  });

  it("removing a member revokes their OAuth grants", async () => {
    await login(`oauth-rmv-owner-${tag}@x.com`, "owner");
    const { member } = await oauthToken(`oauth-rmv-${tag}@x.com`);
    expect(await grantsOf(member.userId)).toHaveLength(1);
    await removeMember(env, member.userId, SYSTEM_ACTOR);
    expect(await grantsOf(member.userId)).toEqual([]);
  });

  it("/oauth/register fails closed without RL_ANON outside dev", async () => {
    const body = JSON.stringify({
      client_name: "x",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
    });
    const req = () =>
      new Request(`${APP}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
    const prod = await callWorker(
      req(),
      E({ RL_ANON: undefined, ENVIRONMENT: "production" }),
    );
    expect(prod.status).toBe(503);
    expect(prod.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect((await callWorker(req(), E({ RL_ANON: undefined }))).status).toBe(
      201,
    );
  });

  it("registration is limited per IP (reg:ip:<ipKey>, IPv6 per /64)", async () => {
    const e = E({ RL_ANON: limiter().RL_ANON });
    const reg = (ip: string) =>
      callWorker(
        new Request(`${APP}/oauth/register`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": ip,
          },
          body: JSON.stringify({
            client_name: "rl",
            redirect_uris: [REDIRECT],
            token_endpoint_auth_method: "none",
          }),
        }),
        e,
      );
    const net = `2001:db8:${Math.floor(Math.random() * 0xffff).toString(16)}:7`;
    let limitedAt = 0;
    // A frozen clock: a window boundary mid-loop would reset the count.
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    try {
      for (let i = 1; i <= 40 && !limitedAt; i++)
        if ((await reg(`${net}::${i.toString(16)}`)).status === 429)
          limitedAt = i;
    } finally {
      vi.useRealTimers();
    }
    // Different hosts in one /64 share the key; another IP is unaffected.
    expect(limitedAt).toBe(31);
    expect((await reg(nextIp())).status).toBe(201);
  });

  it("instance-wide daily cap: over it → 429 'registration limit reached; try tomorrow'", async () => {
    // The seed's day and the server's own Date.now() must agree.
    const today = new Date(pinMiddayUtc()).toISOString().slice(0, 10);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await env.DB.prepare(
      "insert into counters (key, n, day) values ('oauth_register', ?, ?) on conflict (key) do update set n = excluded.n, day = excluded.day",
    )
      .bind(MAX_REGISTRATIONS_PER_DAY, today)
      .run();
    try {
      const r = await callWorker(
        new Request(`${APP}/oauth/register`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": nextIp(),
          },
          body: JSON.stringify({
            client_name: "cap",
            redirect_uris: [REDIRECT],
            token_endpoint_auth_method: "none",
          }),
        }),
      );
      expect(r.status).toBe(429);
      expect(
        ((await r.json()) as { error: { message: string } }).error.message,
      ).toBe("registration limit reached; try tomorrow");
      // Yesterday's count doesn't carry over.
      await env.DB.prepare(
        "update counters set day = '2000-01-01' where key = 'oauth_register'",
      ).run();
      expect(await register()).toBeTruthy();
    } finally {
      await env.DB.prepare(
        "delete from counters where key = 'oauth_register'",
      ).run();
    }
  });

  it("cron deletes clients that never completed a grant within a day", async () => {
    const stale = await register("never granted");
    const fresh = await register("registered today");
    const { clientId: granted } = await oauthToken(`oauth-sweep-${tag}@x.com`);
    await env.DB.prepare(
      "update counters set day = '2000-01-01' where key in (?, ?)",
    )
      .bind(`client:${stale}`, `client:${granted}`)
      .run();
    expect(await sweepUngrantedClients(env)).toBeGreaterThanOrEqual(1);
    const api = helpers(env);
    expect(await api.lookupClient(stale)).toBeNull();
    expect(await api.lookupClient(fresh)).not.toBeNull();
    expect(await api.lookupClient(granted)).not.toBeNull();
  });

  it("client names lose bidi/zero-width characters and are capped at 64", () => {
    expect(clientNameOf("Good‮LIVE​⁦x﻿", "id")).toBe("GoodLIVEx");
    expect(clientNameOf("a".repeat(100), "id")).toHaveLength(64);
    expect(clientNameOf("​‏", "fallback-id")).toBe("fallback-id");
  });

  it("the authorization server is cached per install and memory-flag state, and each endpoint has its own resource server", () => {
    expect(authServer(env)).toBe(authServer(env));
    expect(authServer(env, false)).toBe(authServer(env));
    expect(authServer(env, true)).toBe(authServer(env, true));
    expect(authServer(env, false)).not.toBe(authServer(env, true));
    expect(authServer(env)).not.toBe(
      authServer(E({ APP_HOST: "other.localhost" }) as typeof env),
    );
    expect(resourceServer(env, MCP_PATH)).toBe(resourceServer(env, MCP_PATH));
    expect(resourceServer(env, MCP_PATH)).not.toBe(
      resourceServer(env, MEMORY_MCP_PATH),
    );
  });
});
