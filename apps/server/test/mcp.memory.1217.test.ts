import { env } from "cloudflare:workers";
import { MCP_PATH, MEMORY_FLAG, MEMORY_MCP_PATH, newId, R } from "@oa/shared";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createPat } from "../src/auth/pat.js";
import { resetFlagsMemoryCache } from "../src/flags/index.js";
import worker from "../src/index.js";
import * as entry from "../src/mcp/entry.js";
import { oauthEnv } from "../src/mcp/oauth-store.js";
import { grantUsage } from "../src/services/agent-usage.js";
import * as bus from "../src/services/bus.js";
import { SYSTEM_ACTOR } from "../src/services/members.js";
import {
  completeGuestRoleFixture,
  completeStatusCutoffFixture,
} from "./auth-helpers.js";
import { api, login } from "./helpers.js";
import {
  APP,
  authorizeUrl,
  callWorker,
  close,
  connect,
  consentPage,
  E,
  MCP_URL,
  MEMORY_ENV,
  MEMORY_URL,
  memoryToken,
  nextIp,
  oauthToken,
  pkce,
  REDIRECT,
  register,
  tokenRequest,
} from "./mcp-helpers.js";

// Include the real canonical owner/store lifetime, as the main MCP auth suite does.
const app = worker as Parameters<typeof api>[0];
const tag = newId().slice(0, 6).toLowerCase();

const memEnv = () => MEMORY_ENV();

const rpc = (
  url: string,
  auth?: string,
  extra: Record<string, string> = {},
  e: unknown = memEnv(),
) =>
  callWorker(
    new Request(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(auth ? { authorization: auth } : {}),
        ...extra,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    e,
  );

const META_MAIN = `resource_metadata="${APP}/.well-known/oauth-protected-resource/mcp"`;
const META_MEMORY = `resource_metadata="${APP}/.well-known/oauth-protected-resource/memory/mcp"`;

describe("the memory connection (#1217): Quonfig memory.enabled=false (default in prod) fails closed", () => {
  it("POST/GET/DELETE /memory/mcp and /memory/mcp/* return 404 with security headers for unauthenticated, PAT, main OAuth and memory OAuth callers", async () => {
    const u = await login(`mem-off-pat-${tag}@x.com`);
    const { token: pat } = await createPat(env, u.userId, "off-pat");
    const main = await oauthToken(`mem-off-main-${tag}@x.com`);
    // A memory token minted while memory.enabled was on must still 404 once flipped off.
    const mem = await memoryToken(`mem-off-tok-${tag}@x.com`);

    for (const method of ["POST", "GET", "DELETE"] as const) {
      for (const path of [
        MEMORY_MCP_PATH,
        `${MEMORY_MCP_PATH}/`,
        `${MEMORY_MCP_PATH}/extra`,
      ]) {
        for (const auth of [
          undefined,
          `Bearer ${pat}`,
          `Bearer ${main.accessToken}`,
          `Bearer ${mem.accessToken}`,
        ]) {
          const r = await callWorker(
            new Request(`${APP}${path}`, {
              method,
              headers: {
                ...(method === "POST"
                  ? {
                      "content-type": "application/json",
                      accept: "application/json, text/event-stream",
                    }
                  : {}),
                ...(auth ? { authorization: auth } : {}),
              },
              ...(method === "POST"
                ? {
                    body: JSON.stringify({
                      jsonrpc: "2.0",
                      id: 1,
                      method: "tools/list",
                    }),
                  }
                : {}),
            }),
            E(),
          );
          expect(r.status, `${method} ${path} ${auth ?? "anon"}`).toBe(404);
          expect(r.headers.get("x-robots-tag")).toBe("noindex, nofollow");
          expect(r.headers.get("x-content-type-options")).toBe("nosniff");
          const body = (await r.json()) as { error: { code: string } };
          expect(body.error.code).toBe("not_found");
        }
      }
    }

    // Existing /mcp PAT and OAuth behavior stays 100% unchanged when memory.enabled is false.
    expect((await rpc(MCP_URL, `Bearer ${pat}`, {}, E())).status).toBe(200);
    expect(
      (await rpc(MCP_URL, `Bearer ${main.accessToken}`, {}, E())).status,
    ).toBe(200);
    // A memory token presented at /mcp is still rejected with 401.
    expect(
      (await rpc(MCP_URL, `Bearer ${mem.accessToken}`, {}, E())).status,
    ).toBe(401);
  });

  it("protected-resource metadata for /memory/mcp returns 404 while /mcp metadata and authorization-server metadata only expose /mcp", async () => {
    const memMeta = await callWorker(
      new Request(`${APP}/.well-known/oauth-protected-resource/memory/mcp`),
      E(),
    );
    expect(memMeta.status).toBe(404);
    expect(memMeta.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(memMeta.headers.get("x-content-type-options")).toBe("nosniff");
    expect(
      ((await memMeta.json()) as { error: { code: string } }).error.code,
    ).toBe("not_found");

    const mainMeta = await callWorker(
      new Request(`${APP}/.well-known/oauth-protected-resource/mcp`),
      E(),
    );
    expect(mainMeta.status).toBe(200);
    expect(await mainMeta.json()).toEqual({
      resource: MCP_URL,
      authorization_servers: [APP],
      bearer_methods_supported: ["header"],
      resource_name: "Open Artifacts",
    });

    const asMeta = await callWorker(
      new Request(`${APP}/.well-known/oauth-authorization-server`),
      E(),
    );
    expect(asMeta.status).toBe(200);
    const as = (await asMeta.json()) as Record<string, unknown>;
    expect(as.protected_resources).toEqual([MCP_URL]);
  });

  it("OAuth authorization and token endpoints reject /memory/mcp when memory.enabled is false", async () => {
    const m = await login(`mem-off-oauth-${tag}@x.com`);
    const clientId = await register("Off Agent", E());
    const { challenge } = await pkce();
    const url = authorizeUrl(clientId, challenge).replace(
      encodeURIComponent(MCP_URL),
      encodeURIComponent(MEMORY_URL),
    );
    const page = await consentPage(url, m.cookie, E());
    expect(page.r.status).toBe(302);
    const loc = new URL(page.r.headers.get("location") ?? "");
    expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
    expect(loc.searchParams.get("error")).toBe("invalid_target");
    expect(page.csrf).toBe("");

    // Token refresh naming /memory/mcp on a main grant is rejected as invalid_target.
    const main = await oauthToken(`mem-off-tok-main-${tag}@x.com`);
    const badRefresh = await tokenRequest(
      {
        grant_type: "refresh_token",
        refresh_token: main.refreshToken,
        client_id: main.clientId,
        resource: MEMORY_URL,
      },
      E(),
    );
    expect(badRefresh.status).toBe(400);
    expect(((await badRefresh.json()) as { error: string }).error).toBe(
      "invalid_target",
    );

    // Refreshing a previously minted memory grant while memory.enabled is false is rejected.
    const mem = await memoryToken(`mem-off-refresh-${tag}@x.com`);
    const memRefresh = await tokenRequest(
      {
        grant_type: "refresh_token",
        refresh_token: mem.refreshToken,
        client_id: mem.clientId,
      },
      E(),
    );
    expect(memRefresh.status).toBe(400);
    expect(((await memRefresh.json()) as { error: string }).error).toBe(
      "invalid_grant",
    );

    // Normal /mcp refresh still works with memory.enabled=false.
    const okRefresh = await tokenRequest(
      {
        grant_type: "refresh_token",
        refresh_token: main.refreshToken,
        client_id: main.clientId,
      },
      E(),
    );
    expect(okRefresh.status).toBe(200);
  });

  it("an expired Quonfig snapshot fails closed to 404 when Quonfig becomes unreachable", async () => {
    const t0 = Date.now();
    vi.useFakeTimers({ now: t0, toFake: ["Date"] });
    resetFlagsMemoryCache();
    let reachable = true;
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
        if (url.endsWith("/api/v2/configs")) {
          if (!reachable) return new Response("upstream down", { status: 500 });
          return new Response(
            JSON.stringify({
              configs: [
                {
                  key: MEMORY_FLAG,
                  type: "feature_flag",
                  valueType: "bool",
                  default: {
                    rules: [
                      { criteria: [], value: { type: "bool", value: true } },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return realFetch(input, init);
      });
    onTestFinished(() => {
      fetchSpy.mockRestore();
      vi.useRealTimers();
      resetFlagsMemoryCache();
    });

    const quonfigEnv = E({
      QUONFIG_SDK_KEY: `qf_sk_mem_stale_${tag}`,
      FLAG_OVERRIDES: undefined,
    });

    // Fresh snapshot at t0 enables memory.enabled: metadata is 200 and /memory/mcp reaches auth (401).
    const openMeta = await callWorker(
      new Request(`${APP}/.well-known/oauth-protected-resource/memory/mcp`),
      quonfigEnv,
    );
    expect(openMeta.status).toBe(200);
    expect((await rpc(MEMORY_URL, undefined, {}, quonfigEnv)).status).toBe(401);

    // Advance past the 30s snapshot TTL while Quonfig is unreachable: must fail closed (404), never serve stale true.
    vi.setSystemTime(t0 + 31_000);
    reachable = false;

    const closedMeta = await callWorker(
      new Request(`${APP}/.well-known/oauth-protected-resource/memory/mcp`),
      quonfigEnv,
    );
    expect(closedMeta.status).toBe(404);
    expect(
      ((await closedMeta.json()) as { error: { code: string } }).error.code,
    ).toBe("not_found");

    const closedMcp = await rpc(MEMORY_URL, undefined, {}, quonfigEnv);
    expect(closedMcp.status).toBe(404);
    expect(
      ((await closedMcp.json()) as { error: { code: string } }).error.code,
    ).toBe("not_found");
  });
});

describe("the memory connection (#1217): tokens do not cross (memory.enabled=true)", () => {
  it("a main token works at /mcp and is a 401 at /memory/mcp, naming the memory metadata", async () => {
    const { accessToken } = await oauthToken(`mem-main-${tag}@x.com`);
    expect((await rpc(MCP_URL, `Bearer ${accessToken}`)).status).toBe(200);
    const r = await rpc(MEMORY_URL, `Bearer ${accessToken}`);
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(META_MEMORY);
    expect(r.headers.get("www-authenticate")).toContain(
      'error="invalid_token"',
    );
    expect(((await r.json()) as { error: string }).error).toBe("invalid_token");
  });

  it("a memory token works at /memory/mcp and is a 401 at /mcp, naming the main metadata", async () => {
    const { accessToken } = await memoryToken(`mem-tok-${tag}@x.com`);
    expect((await rpc(MEMORY_URL, `Bearer ${accessToken}`)).status).toBe(200);
    const r = await rpc(MCP_URL, `Bearer ${accessToken}`);
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(META_MAIN);
    expect(((await r.json()) as { error: string }).error).toBe("invalid_token");
  });

  it("refresh keeps the resource; naming the other resource is invalid_target", async () => {
    const m = await memoryToken(`mem-refresh-${tag}@x.com`);
    const other = await tokenRequest(
      {
        grant_type: "refresh_token",
        refresh_token: m.refreshToken,
        client_id: m.clientId,
        resource: MCP_URL,
      },
      memEnv(),
    );
    expect(other.status).toBe(400);
    expect(((await other.json()) as { error: string }).error).toBe(
      "invalid_target",
    );
    const r = await tokenRequest(
      {
        grant_type: "refresh_token",
        refresh_token: m.refreshToken,
        client_id: m.clientId,
      },
      memEnv(),
    );
    expect(r.status).toBe(200);
    const t = (await r.json()) as { access_token: string };
    expect((await rpc(MEMORY_URL, `Bearer ${t.access_token}`)).status).toBe(
      200,
    );
    expect((await rpc(MCP_URL, `Bearer ${t.access_token}`)).status).toBe(401);
  });

  it("a main grant refreshed naming the memory resource is invalid_target", async () => {
    const m = await oauthToken(`mem-refresh-main-${tag}@x.com`);
    const r = await tokenRequest(
      {
        grant_type: "refresh_token",
        refresh_token: m.refreshToken,
        client_id: m.clientId,
        resource: MEMORY_URL,
      },
      memEnv(),
    );
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toBe(
      "invalid_target",
    );
  });

  describe("a record with no resource (from before resources)", () => {
    it("keeps working at /mcp, is refused at /memory/mcp, and is backfilled to /mcp on refresh", async () => {
      const m = await oauthToken(`mem-legacy-${tag}@x.com`);
      const kv = oauthEnv(env).OAUTH_KV;
      const grantId = m.accessToken.split(":")[1] ?? "";
      const gKey = `grant:${m.member.userId}:${grantId}`;
      const grant = (await kv.get(gKey, "json")) as Record<string, unknown>;
      expect(grant.resource).toBe(MCP_URL);
      delete grant.resource;
      await kv.put(gKey, JSON.stringify(grant));
      const prefix = `token:${m.member.userId}:${grantId}:`;
      for (const k of (await kv.list({ prefix })).keys) {
        const t = (await kv.get(k.name, "json")) as Record<string, unknown>;
        delete t.audience;
        await kv.put(k.name, JSON.stringify(t));
      }
      expect((await rpc(MCP_URL, `Bearer ${m.accessToken}`)).status).toBe(200);
      expect((await rpc(MEMORY_URL, `Bearer ${m.accessToken}`)).status).toBe(
        401,
      );
      const r = await tokenRequest({
        grant_type: "refresh_token",
        refresh_token: m.refreshToken,
        client_id: m.clientId,
      });
      expect(r.status).toBe(200);
      const t = (await r.json()) as { access_token: string };
      expect((await rpc(MCP_URL, `Bearer ${t.access_token}`)).status).toBe(200);
      expect((await rpc(MEMORY_URL, `Bearer ${t.access_token}`)).status).toBe(
        401,
      );
      const after = (await kv.get(gKey, "json")) as { resource?: string };
      expect(after.resource).toBe(MCP_URL);
    });
  });
});

describe("the memory connection (#1217): the server", () => {
  it("is open-artifacts-memory, with the preamble, and lists the 5 memory tools", async () => {
    const { accessToken } = await memoryToken(`mem-srv-${tag}@x.com`);
    const c = await connect(accessToken, { url: MEMORY_URL, env: memEnv() });
    expect(c.getServerVersion()?.name).toBe("open-artifacts-memory");
    expect(c.getInstructions()).toMatch(
      /^This is your owner's memory connection/,
    );
    expect((await c.listTools()).tools.map((t) => t.name).sort()).toEqual([
      "forget_memory",
      "load_memory",
      "memory_read",
      "memory_search",
      "save_memory",
    ]);
    await close(c);
    const main = await oauthToken(`mem-srv-main-${tag}@x.com`);
    const m = await connect(main.accessToken, { env: memEnv() });
    expect(m.getServerVersion()?.name).toBe("open-artifacts");
    await close(m);
  });

  it("one PAT works at both endpoints", async () => {
    const u = await login(`mem-pat-${tag}@x.com`);
    const { token } = await createPat(env, u.userId, "both");
    expect((await rpc(MCP_URL, `Bearer ${token}`)).status).toBe(200);
    expect((await rpc(MEMORY_URL, `Bearer ${token}`)).status).toBe(200);
    const c = await connect(token, { url: MEMORY_URL, env: memEnv() });
    expect(c.getServerVersion()?.name).toBe("open-artifacts-memory");
    await close(c);
  });
});

describe("the memory connection (#1217): the same access rules as /mcp", () => {
  it("a revoked PAT is a 401 naming the memory metadata", async () => {
    const u = await login(`mem-rev-${tag}@x.com`);
    const { id, token } = await createPat(env, u.userId, "rev");
    expect((await rpc(MEMORY_URL, `Bearer ${token}`)).status).toBe(200);
    await env.DB.prepare("update tokens set revoked_at = ? where id = ?")
      .bind(Date.now(), id)
      .run();
    const r = await rpc(MEMORY_URL, `Bearer ${token}`);
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(META_MEMORY);
    expect(
      await rpc(MEMORY_URL, `Bearer oa_pat_${"1".repeat(32)}`).then(
        (x) => x.status,
      ),
    ).toBe(401);
  });

  it("a guest's PAT and a restricted member's PAT are refused (members only)", async () => {
    const g = await login(`mem-guest-${tag}@x.com`, "guest");
    const gp = await createPat(env, g.userId, "g");
    const r = await rpc(MEMORY_URL, `Bearer ${gp.token}`);
    expect(r.status).toBe(401);
    expect(
      ((await r.json()) as { error: { message: string } }).error.message,
    ).toBe("Only members can connect agents");
    expect(r.headers.get("www-authenticate")).toContain(META_MEMORY);
    const m = await login(`mem-restricted-${tag}@x.com`);
    const mp = await createPat(env, m.userId, "r");
    await env.DB.prepare("update users set restricted_manual = 1 where id = ?")
      .bind(m.userId)
      .run();
    const r2 = await rpc(MEMORY_URL, `Bearer ${mp.token}`);
    expect(r2.status).toBe(401);
    expect(
      ((await r2.json()) as { error: { message: string } }).error.message,
    ).toBe("Only members can connect agents");
  });

  it("a suspended member's memory grant is refused", async () => {
    const { member, accessToken } = await memoryToken(`mem-susp-${tag}@x.com`);
    expect((await rpc(MEMORY_URL, `Bearer ${accessToken}`)).status).toBe(200);
    await completeStatusCutoffFixture(
      env,
      member.userId,
      "suspended",
      "admin_suspend",
      SYSTEM_ACTOR,
    );
    expect((await rpc(MEMORY_URL, `Bearer ${accessToken}`)).status).toBe(401);
  });

  it("a memory grant issued before a status change is refused (issuedAt)", async () => {
    const { member, accessToken } = await memoryToken(`mem-epoch-${tag}@x.com`);
    await env.DB.prepare("update users set status_changed_at = ? where id = ?")
      .bind(Date.now() + 60_000, member.userId)
      .run();
    expect((await rpc(MEMORY_URL, `Bearer ${accessToken}`)).status).toBe(401);
  });

  it("demotion to guest revokes memory grants too", async () => {
    const { member, accessToken } = await memoryToken(`mem-dem-${tag}@x.com`);
    await completeGuestRoleFixture(
      env,
      member.userId,
      { role: "guest" } as never,
      SYSTEM_ACTOR,
    );
    expect((await rpc(MEMORY_URL, `Bearer ${accessToken}`)).status).toBe(401);
  });

  it("revoking the grant (DELETE oauth client) ends the memory token", async () => {
    const { member, accessToken } = await memoryToken(`mem-del-${tag}@x.com`);
    const grantId = accessToken.split(":")[1] ?? "";
    const d = await api(app, R.oauthClient(grantId), member.cookie, {
      method: "DELETE",
    });
    expect(d.status).toBe(204);
    expect((await rpc(MEMORY_URL, `Bearer ${accessToken}`)).status).toBe(401);
  });

  it("a browser Origin other than the app host is rejected, for a PAT and a grant", async () => {
    const u = await login(`mem-origin-${tag}@x.com`);
    const { token } = await createPat(env, u.userId, "o");
    const r = await rpc(MEMORY_URL, `Bearer ${token}`, {
      origin: "https://evil.example",
    });
    expect(r.status).toBe(403);
    expect(r.headers.get("access-control-allow-origin")).toBeNull();
    const { accessToken } = await memoryToken(`mem-origin2-${tag}@x.com`);
    const r2 = await rpc(MEMORY_URL, `Bearer ${accessToken}`, {
      origin: "https://evil.example",
    });
    expect(r2.status).toBe(403);
  });

  it("401s explain a missing, empty, malformed or invalid token, as at /mcp", async () => {
    const cases: [string | undefined, string][] = [
      [undefined, "invalid_token"],
      ["Bearer ", "invalid_request"],
      ["Basic abc", "invalid_request"],
      ["Bearer u:g:nope", "invalid_token"],
    ];
    for (const [auth, error] of cases) {
      const r = await rpc(MEMORY_URL, auth);
      expect(r.status, String(auth)).toBe(401);
      expect(r.headers.get("www-authenticate")).toContain(META_MEMORY);
      expect(((await r.json()) as { error: string }).error).toBe(error);
    }
  });
});

describe("the memory connection (#1217): metadata", () => {
  const get = (p: string) => callWorker(new Request(`${APP}${p}`), memEnv());

  it("serves the memory resource metadata with the security headers", async () => {
    const r = await get("/.well-known/oauth-protected-resource/memory/mcp");
    expect(r.status).toBe(200);
    expect(r.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await r.json()).toEqual({
      resource: MEMORY_URL,
      authorization_servers: [APP],
      bearer_methods_supported: ["header"],
      resource_name: "Open Artifacts memory",
    });
  });

  it("leaves the /mcp metadata unchanged", async () => {
    const r = await get("/.well-known/oauth-protected-resource/mcp");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({
      resource: MCP_URL,
      authorization_servers: [APP],
      bearer_methods_supported: ["header"],
      resource_name: "Open Artifacts",
    });
  });

  it("the endpoints carry the security headers on a 401 too", async () => {
    for (const p of [MCP_PATH, MEMORY_PATH_SLASH]) {
      const r = await callWorker(
        new Request(`${APP}${p}`, { method: "POST" }),
        memEnv(),
      );
      expect(r.headers.get("x-content-type-options"), p).toBe("nosniff");
    }
  });
});

const MEMORY_PATH_SLASH = `${MEMORY_MCP_PATH}/`;

describe("the memory connection (#1217/#1218, #3846): OAuth consent gating", () => {
  const fresh = async (email: string) => {
    const m = await login(email);
    return { m, clientId: await register("Memory Asker") };
  };

  it("when memory.enabled is OFF, a memory authorization request is refused before consent with invalid_target", async () => {
    const { m, clientId } = await fresh(`mem-consent-off-${tag}@x.com`);
    const url = authorizeUrl(clientId, (await pkce()).challenge).replace(
      encodeURIComponent(MCP_URL),
      encodeURIComponent(MEMORY_URL),
    );
    expect(url).toContain(encodeURIComponent(MEMORY_URL));
    const page = await consentPage(url, m.cookie, E());
    expect(page.r.status).toBe(302);
    const loc = new URL(page.r.headers.get("location") ?? "");
    expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
    expect(loc.searchParams.get("error")).toBe("invalid_target");
    expect(loc.searchParams.get("state")).toBe("st4te");
    expect(page.csrf).toBe("");
  });

  it("when memory.enabled=true, a memory authorization request renders the #3846 memory consent screen", async () => {
    const { m, clientId } = await fresh(`mem-consent-${tag}@x.com`);
    const url = authorizeUrl(clientId, (await pkce()).challenge).replace(
      encodeURIComponent(MCP_URL),
      encodeURIComponent(MEMORY_URL),
    );
    expect(url).toContain(encodeURIComponent(MEMORY_URL));
    const page = await consentPage(url, m.cookie, memEnv());
    expect(page.r.status).toBe(200);
    expect(page.body).toContain(
      "Memory Asker wants to read and change your shared memory",
    );
    expect(page.body).toContain("/memory/mcp");
    expect(page.body).toContain("What it reaches");
    expect(page.csrf).not.toBe("");
  });

  it("Codex v3 Finding 10: when memory.enabled is ON, /memory/mcp OAuth consent & token exchange succeed cleanly and mint a /memory/mcp-scoped token", async () => {
    const { m, clientId } = await fresh(`mem-consent-on-${tag}@x.com`);
    const { verifier, challenge } = await pkce();
    const url = authorizeUrl(clientId, challenge).replace(
      encodeURIComponent(MCP_URL),
      encodeURIComponent(MEMORY_URL),
    );
    const page = await consentPage(url, m.cookie, memEnv());
    expect(page.r.status).toBe(200);
    expect(page.csrf).not.toBe("");
    expect(page.request).not.toBe("");

    const approveBody = new URLSearchParams({
      request: page.request,
      csrf: page.csrf,
      decision: "approve",
    }).toString();
    const approved = await callWorker(
      new Request(`${APP}/oauth/authorize`, {
        method: "POST",
        headers: {
          cookie: [m.cookie, ...page.cookies].join("; "),
          "content-type": "application/x-www-form-urlencoded",
          "content-length": String(approveBody.length),
          "sec-fetch-site": "same-origin",
        },
        body: approveBody,
      }),
      memEnv(),
    );
    expect(approved.status).toBe(302);
    const redir = new URL(approved.headers.get("location") ?? "");
    expect(`${redir.origin}${redir.pathname}`).toBe(REDIRECT);
    const code = redir.searchParams.get("code");
    expect(code).toBeTruthy();

    const tokRes = await callWorker(
      new Request(`${APP}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code as string,
          redirect_uri: REDIRECT,
          client_id: clientId,
          code_verifier: verifier,
          resource: MEMORY_URL,
        }).toString(),
      }),
      memEnv(),
    );
    expect(tokRes.status).toBe(200);
    const tok = (await tokRes.json()) as {
      access_token: string;
      refresh_token?: string;
    };
    expect(tok.access_token).toBeTruthy();
    // Accepted on /memory/mcp, refused on /mcp!
    expect((await rpc(MEMORY_URL, `Bearer ${tok.access_token}`)).status).toBe(
      200,
    );
    expect((await rpc(MCP_URL, `Bearer ${tok.access_token}`)).status).toBe(401);
  });

  it("no resource means /mcp (consent shows); an unknown resource is invalid_target", async () => {
    const { m, clientId } = await fresh(`mem-consent2-${tag}@x.com`);
    const base = authorizeUrl(clientId, (await pkce()).challenge);
    const none = new URL(base);
    none.searchParams.delete("resource");
    const ok = await consentPage(none.toString(), m.cookie, memEnv());
    expect(ok.r.status).toBe(200);
    expect(ok.csrf).not.toBe("");
    const bad = new URL(base);
    bad.searchParams.set("resource", `${APP}/elsewhere`);
    const r = await consentPage(bad.toString(), m.cookie, memEnv());
    expect(r.r.status).toBe(302);
    expect(
      new URL(r.r.headers.get("location") ?? "").searchParams.get("error"),
    ).toBe("invalid_target");
  });

  it("the test hook and PATs can still reach /memory/mcp (grant minted through the helpers)", async () => {
    const { accessToken } = await memoryToken(`mem-hook-${tag}@x.com`);
    expect((await rpc(MEMORY_URL, `Bearer ${accessToken}`)).status).toBe(200);
  });
});

describe("the memory connection (#1217): bus link, grant use and first-agent mark", () => {
  it("a grant's request at /memory/mcp links, reports and touches the grant like /mcp", async () => {
    const link = vi.spyOn(entry, "linkOrUnlinked");
    const report = vi.spyOn(bus, "reportLink");
    try {
      const { member, accessToken } = await memoryToken(`mem-bus-${tag}@x.com`);
      expect((await rpc(MEMORY_URL, `Bearer ${accessToken}`)).status).toBe(200);
      expect(link.mock.calls.map((c) => c[1])).toContain(member.userId);
      const grantId = accessToken.split(":")[1] ?? "";
      expect(report.mock.calls.map((c) => c[2])).toContain(`grant:${grantId}`);
      const used = await grantUsage(env, member.userId, [grantId]);
      expect(used.get(grantId)?.lastUsedAt).toBeGreaterThan(0);
    } finally {
      link.mockRestore();
      report.mockRestore();
    }
  });

  it("a PAT's request at /memory/mcp links and reports like /mcp", async () => {
    const link = vi.spyOn(entry, "linkOrUnlinked");
    const report = vi.spyOn(bus, "reportLink");
    try {
      const u = await login(`mem-bus-pat-${tag}@x.com`);
      const { id, token } = await createPat(env, u.userId, "bus");
      expect((await rpc(MEMORY_URL, `Bearer ${token}`)).status).toBe(200);
      expect(link.mock.calls.map((c) => c[1])).toContain(u.userId);
      expect(report.mock.calls.map((c) => c[2])).toContain(`token:${id}`);
    } finally {
      link.mockRestore();
      report.mockRestore();
    }
  });
});

describe("the memory connection (#1217): the OAuth servers", () => {
  it("the authorization server lists both resources when memory.enabled is true", async () => {
    const r = await callWorker(
      new Request(`${APP}/.well-known/oauth-authorization-server`),
      memEnv(),
    );
    const as = (await r.json()) as Record<string, unknown>;
    expect(as.issuer).toBe(APP);
    expect(as.authorization_endpoint).toBe(`${APP}/oauth/authorize`);
    expect(as.protected_resources).toEqual([MCP_URL, MEMORY_URL]);
  });
});

describe("dev on a non-loopback host (#1217): the issuer is https, the dev server is http", () => {
  const DEV = "mem1217.app.localhost";
  const dev = () =>
    E({
      ENVIRONMENT: "dev",
      APP_HOST: DEV,
      FLAG_OVERRIDES: "memory.enabled=1",
    });
  const at = (path: string, init?: RequestInit) =>
    callWorker(new Request(`http://${DEV}${path}`, init), dev());

  it("metadata, registration, consent and token exchange work over http", async () => {
    const meta = await at("/.well-known/oauth-authorization-server");
    expect(meta.status).toBe(200);
    expect(((await meta.json()) as { issuer: string }).issuer).toBe(
      `https://${DEV}`,
    );
    const reg = await at("/oauth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Dev Agent",
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
      }),
    });
    expect(reg.status).toBe(201);
    const clientId = ((await reg.json()) as { client_id: string }).client_id;
    const member = await login(`mem-dev-${tag}@x.com`);
    const { verifier, challenge } = await pkce();
    const consent = await callWorker(
      new Request(
        `http://${DEV}/oauth/authorize?${new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: REDIRECT,
          code_challenge: challenge,
          code_challenge_method: "S256",
          state: "st4te",
        })}`,
        { headers: { cookie: member.cookie } },
      ),
      dev(),
    );
    expect(consent.status).toBe(200);
    const body = await consent.text();
    const field = (n: string) =>
      new RegExp(`name="${n}" value="([^"]*)"`).exec(body)?.[1] ?? "";
    const form = new URLSearchParams({
      csrf: field("csrf"),
      request: field("request"),
      decision: "approve",
    }).toString();
    const approved = await callWorker(
      new Request(`http://${DEV}/oauth/authorize`, {
        method: "POST",
        headers: {
          cookie: [
            member.cookie,
            ...consent.headers.getSetCookie().map((c) => c.split(";")[0] ?? ""),
          ].join("; "),
          "content-type": "application/x-www-form-urlencoded",
          "content-length": String(form.length),
        },
        body: form,
      }),
      dev(),
    );
    expect(approved.status).toBe(302);
    const code = new URL(
      approved.headers.get("location") ?? "",
    ).searchParams.get("code");
    expect(code).toBeTruthy();
    const tok = await at("/oauth/token", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": nextIp(),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code ?? "",
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: verifier,
      }).toString(),
    });
    expect(tok.status).toBe(200);
    // The token is then usable over http: the resource servers get the same
    // issuer-origin request as the authorization server.
    const { access_token } = (await tok.json()) as { access_token: string };
    const call = (path: string) =>
      at(path, {
        method: "POST",
        headers: {
          authorization: `Bearer ${access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        }),
      });
    expect((await call("/mcp")).status).toBe(200);
    expect((await call("/memory/mcp")).status).toBe(401);
  });

  it("dev loopback aliases and alternate ports reach OAuth discovery and DCR registration without 404", async () => {
    const loopbackEnv = E({
      ENVIRONMENT: "dev",
      APP_HOST: "localhost:8787",
    });

    // Loopback alias (127.0.0.1 and [::1]) and alternate port (localhost:9999).
    for (const origin of [
      "http://127.0.0.1:8787",
      "http://[::1]:8787",
      "http://localhost:9999",
    ]) {
      const meta = await callWorker(
        new Request(`${origin}/.well-known/oauth-authorization-server`),
        loopbackEnv,
      );
      expect(meta.status, origin).toBe(200);
      expect(((await meta.json()) as { issuer: string }).issuer).toBe(
        "http://localhost:8787",
      );

      const prm = await callWorker(
        new Request(`${origin}/.well-known/oauth-protected-resource/mcp`),
        loopbackEnv,
      );
      expect(prm.status, origin).toBe(200);

      const reg = await callWorker(
        new Request(`${origin}/oauth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "Loopback Dev Agent",
            redirect_uris: [REDIRECT],
            token_endpoint_auth_method: "none",
          }),
        }),
        loopbackEnv,
      );
      expect(reg.status, origin).toBe(201);
      expect(
        ((await reg.json()) as { client_id: string }).client_id,
      ).toBeTruthy();
    }

    // Non-loopback dev APP_HOST reached via alternate port or loopback alias.
    for (const origin of [`http://${DEV}:8787`, "http://127.0.0.1:8787"]) {
      const meta = await callWorker(
        new Request(`${origin}/.well-known/oauth-authorization-server`),
        dev(),
      );
      expect(meta.status, origin).toBe(200);
      expect(((await meta.json()) as { issuer: string }).issuer).toBe(
        `https://${DEV}`,
      );

      const reg = await callWorker(
        new Request(`${origin}/oauth/register`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "Alias Dev Agent",
            redirect_uris: [REDIRECT],
            token_endpoint_auth_method: "none",
          }),
        }),
        dev(),
      );
      expect(reg.status, origin).toBe(201);
      expect(
        ((await reg.json()) as { client_id: string }).client_id,
      ).toBeTruthy();
    }
  });
});
