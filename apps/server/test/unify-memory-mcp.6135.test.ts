// #6135: Unify Private Memory into /mcp and replace Revoke with reversible ON/OFF per AI app.
// Covers BOTH mcp.unified_memory=false (fail-closed) and mcp.unified_memory=true (unified surface),
// plus Codex R1 regressions: atomic batch PATCH, refused second grant, cross-user refusal,
// OAuth refresh refusal while paused (without revoking grant) on both /mcp and /memory/mcp,
// and scoped legacy Memory dedup.
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { isMemoryResource, newId, type OAuthClient, R } from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createPat } from "../src/auth/pat.js";
import { sessionCookieName, signSession } from "../src/auth/session.js";
import type { Env } from "../src/env.js";
import worker from "../src/index.js";
import {
  memoryCredentialGuardSql,
  oauthTokenIdOf,
} from "../src/mcp/memory-auth.js";
import { grantListBounds, oauthApi } from "../src/mcp/oauth-api.js";
import {
  isGrantDisabled,
  pruneGrantUsage,
} from "../src/services/agent-usage.js";
import { direct, TEST_BROKER_KEY, uniq } from "./auth-helpers.js";
import { cachePlan, fakeBilling } from "./billing-helpers.js";
import { api, login } from "./helpers.js";
import {
  APP,
  authorizeUrl,
  callWorker,
  close,
  connect,
  consentPage,
  decide,
  E,
  MCP_URL,
  MEMORY_URL,
  memoryToken,
  oauthToken,
  pkce,
  REDIRECT,
  register,
  tokenRequest,
  tool,
} from "./mcp-helpers.js";

const app = createApp();
const INSTALL = "iunify6135r2";
const UNIFIED_ENV = (over: Record<string, unknown> = {}) =>
  E({
    FLAG_OVERRIDES: "mcp.unified_memory=1",
    ...over,
  });
const HOSTED_ENV: Env = direct({
  HOSTED: "1",
  INSTALL_ID: INSTALL,
  BROKER_SIGNING_KEY: TEST_BROKER_KEY,
  AUTH_BROKER_URL: "https://auth.h.test",
  GOOGLE_CLIENT_SECRET: "",
  AUTH_DOMAIN_JOIN: "invite",
  AUTH_DOMAINS: "u6135.test",
  FLAG_OVERRIDES: "mcp.unified_memory=1",
});

const billing = fakeBilling(INSTALL);
beforeAll(() => cachePlan(billing.s.row, Date.now(), HOSTED_ENV));

async function cookieFor(
  e: Env,
  userId: string,
  opts: { provider?: "access" | "code" | "google"; cap?: "revoke_only" } = {},
): Promise<string> {
  const row = await env.DB.prepare(
    "select session_epoch e from users where id = ?",
  )
    .bind(userId)
    .first<{ e: number }>();
  const token = await signSession(e, userId, Date.now(), {
    provider: opts.provider ?? "access",
    epoch: row?.e ?? 0,
    ...(opts.cap ? { cap: opts.cap } : {}),
  });
  return `${sessionCookieName(e)}=${token}`;
}

async function callApi(
  e: Env,
  path: string,
  cookie: string,
  opts: { method?: string; body?: unknown; hosted?: boolean } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    cookie,
    "x-oa-request": "1",
    origin: `https://${e.APP_HOST}`,
  };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const req = new Request(`https://${e.APP_HOST}${path}`, {
    method: opts.method ?? "GET",
    headers,
    body,
  });
  const ctx = createExecutionContext();
  if (opts.hosted) {
    Object.defineProperty(ctx, "props", {
      value: { BILLING: billing.gate },
    });
  }
  const res = await app.fetch(req, e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const rpc = (url: string, body: Record<string, unknown>, bearer?: string) =>
  new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
  });

async function callGatewayMcp(
  gw: Record<string, unknown>,
  body: Record<string, unknown> = { method: "tools/list" },
  e: Env = HOSTED_ENV,
): Promise<{ status: number; text: string; json: () => unknown }> {
  const ctx = createExecutionContext();
  Object.defineProperty(ctx, "props", {
    value: { mcpGateway: gw, BILLING: billing.gate },
  });
  const res = await worker.fetch(
    rpc(MCP_URL, body) as never,
    e as never,
    ctx as never,
  );
  const text = await res.text();
  await waitOnExecutionContext(ctx);
  return {
    status: res.status,
    text,
    json: () => {
      const line = text.split("\n").find((l) => l.startsWith("data:"));
      return JSON.parse(line ? line.slice(5) : text);
    },
  };
}

describe("#6135 flag OFF (mcp.unified_memory=false): fails closed to pre-#6135 behavior", () => {
  it("omits Private Memory CRUD tools from /mcp tools/list, refuses direct calls, returns 404 on toggle routes, and keeps read-only consent copy", async () => {
    const email = uniq("flag-off", "x.com");
    const { member, accessToken } = await oauthToken(email, "Claude Code");

    // 1. Consent page shows read-only Memory copy when flag is OFF.
    const cid = await register("FlagOff Consent Agent");
    const page = await consentPage(
      authorizeUrl(cid, (await pkce()).challenge),
      member.cookie,
    );
    expect(page.r.status).toBe(200);
    expect(page.body).toContain("<b>Search and read your private Memory</b>");
    expect(page.body).not.toContain("Read and change your private Memory");

    // 2. /mcp tools/list omits load_memory/save_memory/forget_memory/stage_memory_proposals,
    // and direct calls fail closed with not_found.
    const c = await connect(accessToken, {
      url: MCP_URL,
      env: E({ FLAG_OVERRIDES: "onboarding.context_bootstrap=1" }),
    });
    try {
      const names = (await c.listTools()).tools.map((t) => t.name);
      expect(names).toContain("memory_search");
      expect(names).toContain("memory_read");
      for (const gated of [
        "load_memory",
        "save_memory",
        "forget_memory",
        "stage_memory_proposals",
      ]) {
        expect(names).not.toContain(gated);
      }
      const directLoad = await tool(c, "load_memory", {});
      expect(directLoad.isError).toBe(true);
      const directSave = await tool(c, "save_memory", {
        title: "Blocked",
        summary: "Flag off",
        body: "Should fail closed",
      });
      expect(directSave.isError).toBe(true);
    } finally {
      await close(c);
    }

    // 3. Toggle routes fail closed with 404 while label editing keeps working.
    const [grant] = (await (
      await api(app, R.oauthClients, member.cookie)
    ).json()) as OAuthClient[];
    expect(
      (
        await api(app, R.oauthClients, member.cookie, {
          method: "PATCH",
          body: { enabled: false, grants: [{ grantId: grant!.grantId }] },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api(app, R.oauthClient(grant!.grantId), member.cookie, {
          method: "PATCH",
          body: { enabled: false },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api(app, R.oauthClient(grant!.grantId), member.cookie, {
          method: "PATCH",
          body: { label: "Still editable" },
        })
      ).status,
    ).toBe(200);
  });
});

describe("#6135 flag ON (mcp.unified_memory=true): Unified Private Memory on /mcp & reversible ON/OFF switches", () => {
  it("OAuth /mcp grant calls full Private Memory toolset (load, save, search, read, forget) end-to-end and consent discloses read+write", async () => {
    const email = uniq("mcp-mem-e2e", "x.com");
    const testEnv = E({
      FLAG_OVERRIDES: "mcp.unified_memory=1,onboarding.context_bootstrap=1",
    });
    const { member, accessToken } = await oauthToken(
      email,
      "Claude Code",
      undefined,
      testEnv,
    );

    const cid = await register("FlagOn Consent Agent", testEnv);
    const page = await consentPage(
      authorizeUrl(cid, (await pkce()).challenge),
      member.cookie,
      testEnv,
    );
    expect(page.r.status).toBe(200);
    expect(page.body).toContain("<b>Read and change your private Memory</b>");

    const c = await connect(accessToken, {
      url: MCP_URL,
      env: testEnv,
    });
    try {
      const names = (await c.listTools()).tools.map((t) => t.name);
      for (const expected of [
        "load_memory",
        "save_memory",
        "forget_memory",
        "stage_memory_proposals",
        "memory_search",
        "memory_read",
      ]) {
        expect(names).toContain(expected);
      }

      const saved = await tool(c, "save_memory", {
        title: "Unified /mcp rule",
        summary: "Saved over main /mcp endpoint",
        body: "# Unified /mcp\n\nPrivate memory now works directly on /mcp.",
      });
      expect(saved.isError).not.toBe(true);
      const savedSc = saved.structuredContent as {
        id: string;
        version: number;
      };
      expect(savedSc.id).toBeTruthy();

      const loaded = await tool(c, "load_memory", {});
      expect(loaded.isError).not.toBe(true);
      const loadedSc = loaded.structuredContent as {
        global: { index: Array<{ id: string; title: string }> };
      };
      expect(loadedSc.global.index.some((n) => n.id === savedSc.id)).toBe(true);

      const read = await tool(c, "memory_read", {
        kind: "memory",
        id: savedSc.id,
      });
      expect(read.isError).not.toBe(true);

      const forgot = await tool(c, "forget_memory", {
        id: savedSc.id,
        expectedVersion: savedSc.version,
        reason: "test cleanup",
      });
      expect(forgot.isError).not.toBe(true);
    } finally {
      await close(c);
    }
  });

  it("blocks OAuth token refresh while paused WITHOUT revoking the grant, on BOTH /mcp and /memory/mcp, and resumes on ON", async () => {
    const email = uniq("refresh-pause", "x.com");
    const testEnv = UNIFIED_ENV();
    const main = await oauthToken(email, "Cursor", undefined, testEnv);
    const mem = await memoryToken(email, "Cursor", main.member, testEnv);

    const list = (await (
      await callApi(testEnv, R.oauthClients, main.member.cookie)
    ).json()) as OAuthClient[];
    const mainGrant = list.find((g) => !isMemoryResource(g.resource))!;
    const memGrant = list.find((g) => isMemoryResource(g.resource))!;

    // Atomically pause BOTH grants in a single PATCH /api/v1/oauth-clients call!
    const offRes = await callApi(testEnv, R.oauthClients, main.member.cookie, {
      method: "PATCH",
      body: {
        enabled: false,
        grants: [
          { grantId: mainGrant.grantId, source: "oauth" },
          { grantId: memGrant.grantId, source: "oauth" },
        ],
      },
    });
    expect(offRes.status).toBe(200);
    const offGrants = (await offRes.json()) as OAuthClient[];
    expect(offGrants).toHaveLength(2);
    expect(offGrants.every((g) => Boolean(g.disabledAt))).toBe(true);

    // 1. Both /mcp and /memory/mcp access tokens immediately fail closed with 401.
    expect(
      (
        await callWorker(
          rpc(MCP_URL, { method: "tools/list" }, main.accessToken),
          testEnv,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await callWorker(
          rpc(MEMORY_URL, { method: "tools/list" }, mem.accessToken),
          testEnv,
        )
      ).status,
    ).toBe(401);

    // 2. Refreshing while paused MUST be refused (403 access_denied) WITHOUT deleting/revoking either grant!
    const mainRefreshPaused = await tokenRequest(
      {
        grant_type: "refresh_token",
        client_id: main.clientId,
        refresh_token: main.refreshToken,
        resource: MCP_URL,
      },
      testEnv,
    );
    expect(mainRefreshPaused.status).toBe(403);
    expect(await mainRefreshPaused.json()).toMatchObject({
      error: "access_denied",
    });

    const memRefreshPaused = await tokenRequest(
      {
        grant_type: "refresh_token",
        client_id: mem.clientId,
        refresh_token: mem.refreshToken,
        resource: MEMORY_URL,
      },
      testEnv,
    );
    expect(memRefreshPaused.status).toBe(403);
    expect(await memRefreshPaused.json()).toMatchObject({
      error: "access_denied",
    });

    // 3. Mid-flight SQL memory guard fails closed while disabled.
    const guard = memoryCredentialGuardSql(
      env,
      main.member.userId,
      {
        kind: "oauth_grant",
        grantId: mainGrant.grantId,
        tokenId: await oauthTokenIdOf(main.accessToken),
        issuedAt: Date.now(),
      },
      undefined,
      { allowWorkspace: true },
    );
    const allowed = () =>
      env.DB.prepare(`select 1 where ${guard.sql}`)
        .bind(...guard.params)
        .first();
    expect(await allowed()).toBeNull();

    // 4. Re-enable BOTH grants atomically -> existing grants & refresh tokens STILL work seamlessly!
    const onRes = await callApi(testEnv, R.oauthClients, main.member.cookie, {
      method: "PATCH",
      body: {
        enabled: true,
        grants: [
          { grantId: mainGrant.grantId, source: "oauth" },
          { grantId: memGrant.grantId, source: "oauth" },
        ],
      },
    });
    expect(onRes.status).toBe(200);
    expect(await allowed()).not.toBeNull();

    // Refresh now succeeds on BOTH /mcp and /memory/mcp without re-OAuth!
    const mainRefreshOk = await tokenRequest(
      {
        grant_type: "refresh_token",
        client_id: main.clientId,
        refresh_token: main.refreshToken,
        resource: MCP_URL,
      },
      testEnv,
    );
    expect(mainRefreshOk.status).toBe(200);
    const mainRotated = (await mainRefreshOk.json()) as {
      access_token: string;
    };
    expect(
      (
        await callWorker(
          rpc(MCP_URL, { method: "tools/list" }, mainRotated.access_token),
          testEnv,
        )
      ).status,
    ).toBe(200);

    const memRefreshOk = await tokenRequest(
      {
        grant_type: "refresh_token",
        client_id: mem.clientId,
        refresh_token: mem.refreshToken,
        resource: MEMORY_URL,
      },
      testEnv,
    );
    expect(memRefreshOk.status).toBe(200);
    const memRotated = (await memRefreshOk.json()) as {
      access_token: string;
    };
    expect(
      (
        await callWorker(
          rpc(MEMORY_URL, { method: "tools/list" }, memRotated.access_token),
          testEnv,
        )
      ).status,
    ).toBe(200);

    // 5. Verify audit trail recorded both agent.disable and agent.enable.
    const audits = await env.DB.prepare(
      "select action from audit_events where target_id = ? order by at asc",
    )
      .bind(mainGrant.grantId)
      .all<{ action: string }>();
    const actions = audits.results.map((r) => r.action);
    expect(actions).toContain("agent.disable");
    expect(actions).toContain("agent.enable");
  });

  it("atomic batch PATCH refuses when second grant is foreign or missing with zero partial writes, and blocks cross-user PATCH", async () => {
    const testEnv = UNIFIED_ENV();
    const userA = await oauthToken(
      uniq("user-a", "x.com"),
      "Claude Code",
      undefined,
      testEnv,
    );
    const userB = await oauthToken(
      uniq("user-b", "x.com"),
      "Claude Code",
      undefined,
      testEnv,
    );
    const [grantA] = (await (
      await callApi(testEnv, R.oauthClients, userA.member.cookie)
    ).json()) as OAuthClient[];
    const [grantB] = (await (
      await callApi(testEnv, R.oauthClients, userB.member.cookie)
    ).json()) as OAuthClient[];

    // 1. User A sends [own grantA, foreign grantB] -> 404 and grantA MUST stay enabled (no partial write!).
    const partialRes = await callApi(
      testEnv,
      R.oauthClients,
      userA.member.cookie,
      {
        method: "PATCH",
        body: {
          enabled: false,
          grants: [
            { grantId: grantA!.grantId, source: "oauth" },
            { grantId: grantB!.grantId, source: "oauth" },
          ],
        },
      },
    );
    expect(partialRes.status).toBe(404);
    expect(
      (
        await callWorker(
          rpc(MCP_URL, { method: "tools/list" }, userA.accessToken),
          testEnv,
        )
      ).status,
    ).toBe(200);
    const afterPartial = (await (
      await callApi(testEnv, R.oauthClients, userA.member.cookie)
    ).json()) as OAuthClient[];
    expect(
      afterPartial.find((g) => g.grantId === grantA!.grantId)?.disabledAt,
    ).toBeUndefined();

    // 2. Cross-user single-grant PATCH { enabled: false } by User B on User A's grant -> 404 and User A stays active.
    const crossSingle = await callApi(
      testEnv,
      R.oauthClient(grantA!.grantId),
      userB.member.cookie,
      { method: "PATCH", body: { enabled: false } },
    );
    expect(crossSingle.status).toBe(404);
    expect(
      (
        await callWorker(
          rpc(MCP_URL, { method: "tools/list" }, userA.accessToken),
          testEnv,
        )
      ).status,
    ).toBe(200);
  });

  it("hosted gateway grant toggle OFF -> immediate 401 disabled -> toggle ON -> immediate 200 without re-OAuth", async () => {
    const id = newId();
    const email = uniq("gw-toggle", "u6135.test");
    await env.DB.prepare(
      `insert into users (id, email, name, role, created_at, status, last_seen_at, restricted_manual)
       values (?, ?, ?, 'member', 1000, 'active', 5000, 0)`,
    )
      .bind(id, email, "gw-toggle")
      .run();

    const gwProps = {
      v: 1,
      grantId: `g_${crypto.randomUUID().slice(0, 12)}`,
      userId: "oagw_u_toggle6135",
      workspaceId: `hosted:${INSTALL}`,
      email,
      issuedAt: 10_000,
      method: "email",
      sub: null,
      hd: null,
      clientName: "Claude",
    };

    const first = await callGatewayMcp(gwProps, { method: "tools/list" });
    expect(first.status).toBe(200);
    const listed = first.json() as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listed.result.tools.map((t) => t.name)).toContain("load_memory");

    const cookie = await cookieFor(HOSTED_ENV, id, { provider: "google" });

    // Toggle OFF via atomic batch PATCH /api/v1/oauth-clients.
    const offRes = await callApi(HOSTED_ENV, R.oauthClients, cookie, {
      method: "PATCH",
      hosted: true,
      body: {
        enabled: false,
        grants: [{ grantId: gwProps.grantId, source: "gateway" }],
      },
    });
    expect(offRes.status).toBe(200);
    expect(
      ((await offRes.json()) as OAuthClient[])[0]?.disabledAt,
    ).toBeTruthy();

    const blocked = await callGatewayMcp(gwProps, { method: "tools/list" });
    expect(blocked.status).toBe(401);
    expect(blocked.text).toContain("disabled");

    const guard = memoryCredentialGuardSql(
      env,
      id,
      {
        kind: "gateway_grant",
        grantId: gwProps.grantId,
      },
      undefined,
      { allowWorkspace: true },
    );
    const allowed = () =>
      env.DB.prepare(`select 1 where ${guard.sql}`)
        .bind(...guard.params)
        .first();
    expect(await allowed()).toBeNull();

    // Toggle back ON -> gateway immediately returns 200 without re-OAuth.
    const onRes = await callApi(HOSTED_ENV, R.oauthClients, cookie, {
      method: "PATCH",
      hosted: true,
      body: {
        enabled: true,
        grants: [{ grantId: gwProps.grantId, source: "gateway" }],
      },
    });
    expect(onRes.status).toBe(200);
    expect(
      ((await onRes.json()) as OAuthClient[])[0]?.disabledAt,
    ).toBeUndefined();
    expect(await allowed()).not.toBeNull();

    const resumed = await callGatewayMcp(gwProps, { method: "tools/list" });
    expect(resumed.status).toBe(200);
  });

  it("capped caller can pause ({ enabled: false }) via batch PATCH, is refused enable (404), and PAT cannot toggle (403)", async () => {
    const testEnv = UNIFIED_ENV();
    const email = uniq("cap-pause", "x.com");
    const { member } = await oauthToken(email, "Codex", undefined, testEnv);
    const [grant] = (await (
      await callApi(testEnv, R.oauthClients, member.cookie)
    ).json()) as OAuthClient[];

    const cappedCookie = `${sessionCookieName(env)}=${await signSession(env, member.userId, Date.now(), { provider: "code", epoch: 0 })}`;
    expect(
      (
        await callApi(testEnv, R.oauthClients, cappedCookie, {
          method: "PATCH",
          body: { enabled: true, grants: [{ grantId: grant!.grantId }] },
        })
      ).status,
    ).toBe(404);

    const paused = await callApi(testEnv, R.oauthClients, cappedCookie, {
      method: "PATCH",
      body: { enabled: false, grants: [{ grantId: grant!.grantId }] },
    });
    expect(paused.status).toBe(200);
    expect(
      ((await paused.json()) as OAuthClient[])[0]?.disabledAt,
    ).toBeTruthy();

    const { token: pat } = await createPat(env, member.userId, "cli-pat");
    const patRes = await callWorker(
      new Request(APP + R.oauthClients, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${pat}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          enabled: true,
          grants: [{ grantId: grant!.grantId }],
        }),
      }),
      testEnv,
    );
    expect(patRes.status).toBe(403);
  });

  it("scoped PATs keep explicit memory:read / memory:write scopes on /mcp", async () => {
    const u = await login(uniq("scoped-mem-6135", "x.com"));
    const scopedEnv = E({
      FLAG_OVERRIDES: "auth.scoped_pats=1,mcp.unified_memory=1",
    });
    const makeScoped = async (label: string, scopes: string[]) => {
      const r = await callWorker(
        new Request(APP + R.tokens, {
          method: "POST",
          headers: {
            cookie: u.cookie,
            "content-type": "application/json",
            "x-oa-request": "1",
            origin: APP,
          },
          body: JSON.stringify({ label, scopes }),
        }),
        scopedEnv,
      );
      expect(r.status).toBe(201);
      return (await r.json<{ token: string }>()).token;
    };
    const readPat = await makeScoped("mem-read-only", ["memory:read"]);
    const rwPat = await makeScoped("mem-rw", ["memory:read", "memory:write"]);

    const cRead = await connect(readPat, { url: MCP_URL, env: scopedEnv });
    const cRw = await connect(rwPat, { url: MCP_URL, env: scopedEnv });
    try {
      const readNames = (await cRead.listTools()).tools.map((t) => t.name);
      expect(readNames).toContain("load_memory");
      expect(readNames).toContain("memory_search");
      expect(readNames).toContain("memory_read");
      expect(readNames).not.toContain("save_memory");
      expect(readNames).not.toContain("forget_memory");

      const rwNames = (await cRw.listTools()).tools.map((t) => t.name);
      expect(rwNames).toContain("load_memory");
      expect(rwNames).toContain("save_memory");
      expect(rwNames).toContain("forget_memory");

      expect((await tool(cRead, "load_memory", {})).isError).not.toBe(true);
      await expect(
        tool(cRead, "save_memory", {
          title: "Denied",
          summary: "Should fail",
          body: "Read-only PAT",
        }),
      ).rejects.toThrow(/insufficient_scope/);
    } finally {
      await Promise.all([close(cRead), close(cRw)]);
    }
  });

  it("scoped legacy Memory dedup supersedes only the exact same clientId and preserves distinct same-OS loopback clients", async () => {
    const email = uniq("dedup-mem-scoped", "x.com");
    const member = await login(email);
    const macUa =
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36";
    const authorizeMemoryWithClientId = async (clientId: string) => {
      const { challenge } = await pkce();
      const url = `${APP}/oauth/authorize?${new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT,
        code_challenge: challenge,
        code_challenge_method: "S256",
        state: "st4te",
        resource: MEMORY_URL,
      })}`;
      const page = await consentPage(url, member.cookie);
      expect(page.r.status).toBe(200);
      const r = await decide(
        [member.cookie, ...page.cookies].join("; "),
        {
          csrf: page.csrf,
          request: page.request,
          decision: "approve",
        },
        { "user-agent": macUa },
      );
      expect(r.status).toBe(302);
    };

    // Laptop A registers "Open Artifacts Memory" on loopback and authorizes twice with the SAME clientId -> supersedes stale unused grant (1 survivor).
    const laptopAClientId = await register("Open Artifacts Memory");
    await authorizeMemoryWithClientId(laptopAClientId);
    await authorizeMemoryWithClientId(laptopAClientId);
    let list = (await (
      await api(app, R.oauthClients, member.cookie)
    ).json()) as OAuthClient[];
    expect(list.filter((g) => isMemoryResource(g.resource))).toHaveLength(1);

    // Laptop B (same OS, same loopback redirect, SAME generic name "Open Artifacts Memory", DIFFERENT clientId) -> MUST preserve Laptop A's unused grant (2 survivors)!
    const laptopBClientId = await register("Open Artifacts Memory");
    expect(laptopBClientId).not.toBe(laptopAClientId);
    await authorizeMemoryWithClientId(laptopBClientId);
    list = (await (
      await api(app, R.oauthClients, member.cookie)
    ).json()) as OAuthClient[];
    const memGrants = list.filter((g) => isMemoryResource(g.resource));
    expect(memGrants).toHaveLength(2);
    expect(memGrants.map((g) => g.clientName)).toEqual([
      "Open Artifacts Memory",
      "Open Artifacts Memory",
    ]);
  });

  it("PATCH /api/v1/oauth-clients toggles a 51-grant group atomically ON and OFF (#6135)", async () => {
    const id = newId();
    const email = uniq("bulk-51-grants", "x.com");
    await env.DB.prepare(
      "insert into users (id, email, name, role, created_at) values (?, ?, ?, 'member', 1)",
    )
      .bind(id, email, "bulk-51")
      .run();

    // Seed 51 active gateway grants for the same canonical app ("Claude").
    const grantIds: string[] = [];
    const inserts: D1PreparedStatement[] = [];
    for (let i = 0; i < 51; i++) {
      const grantId = `g51_${String(i).padStart(3, "0")}_${crypto.randomUUID().slice(0, 6)}`;
      grantIds.push(grantId);
      inserts.push(
        env.DB.prepare(
          `insert into gateway_grants (grant_id, user_id, client_name, first_seen_at, last_seen_at)
           values (?, ?, 'Claude', ?, ?)`,
        ).bind(grantId, id, 10_000 + i, 20_000 + i),
      );
    }
    await env.DB.batch(inserts);

    const cookie = await cookieFor(HOSTED_ENV, id, { provider: "google" });
    const refs = grantIds.map((grantId) => ({
      grantId,
      source: "gateway" as const,
    }));

    // Toggle all 51 OFF atomically.
    const offRes = await callApi(HOSTED_ENV, R.oauthClients, cookie, {
      method: "PATCH",
      hosted: true,
      body: { enabled: false, grants: refs },
    });
    expect(offRes.status).toBe(200);
    const offBody = (await offRes.json()) as OAuthClient[];
    expect(offBody).toHaveLength(51);
    expect(offBody.every((g) => Boolean(g.disabledAt))).toBe(true);

    // Verify all 51 persisted disabled in GET /api/v1/oauth-clients.
    const listedOff = (await (
      await callApi(HOSTED_ENV, R.oauthClients, cookie, { hosted: true })
    ).json()) as OAuthClient[];
    expect(listedOff).toHaveLength(51);
    expect(listedOff.every((g) => Boolean(g.disabledAt))).toBe(true);

    // Toggle all 51 back ON atomically.
    const onRes = await callApi(HOSTED_ENV, R.oauthClients, cookie, {
      method: "PATCH",
      hosted: true,
      body: { enabled: true, grants: refs },
    });
    expect(onRes.status).toBe(200);
    const onBody = (await onRes.json()) as OAuthClient[];
    expect(onBody).toHaveLength(51);
    expect(onBody.every((g) => g.disabledAt === undefined)).toBe(true);
  });

  it("PATCH /api/v1/oauth-clients with { appKey } toggles a 1,001-grant named gateway group atomically ON and OFF (#6135)", async () => {
    const id = newId();
    const email = uniq("bulk-1001-grants", "x.com");
    await env.DB.prepare(
      "insert into users (id, email, name, role, created_at) values (?, ?, ?, 'member', 1)",
    )
      .bind(id, email, "bulk-1001")
      .run();

    // Seed 1,001 active "Claude" gateway grants + 1 unrelated "ChatGPT" grant in one SQLite batch.
    const claudeIds = Array.from(
      { length: 1001 },
      (_, i) => `g1001_${String(i).padStart(4, "0")}`,
    );
    const chatgptId = `g1001_chatgpt_${crypto.randomUUID().slice(0, 6)}`;
    await env.DB.batch([
      env.DB.prepare(
        `insert into gateway_grants (grant_id, user_id, client_name, first_seen_at, last_seen_at)
         select value, ?1, 'Claude', 10000 + key, 20000 + key from json_each(?2)`,
      ).bind(id, JSON.stringify(claudeIds)),
      env.DB.prepare(
        `insert into gateway_grants (grant_id, user_id, client_name, first_seen_at, last_seen_at)
         values (?, ?, 'ChatGPT', 50000, 60000)`,
      ).bind(chatgptId, id),
    ]);

    const cookie = await cookieFor(HOSTED_ENV, id, { provider: "google" });

    // Unknown appKey fails closed with 404.
    const missingRes = await callApi(HOSTED_ENV, R.oauthClients, cookie, {
      method: "PATCH",
      hosted: true,
      body: { enabled: false, appKey: "nonexistent-app" },
    });
    expect(missingRes.status).toBe(404);

    // Pause all 1,001 Claude grants atomically via { enabled: false, appKey: "claude" }.
    const offRes = await callApi(HOSTED_ENV, R.oauthClients, cookie, {
      method: "PATCH",
      hosted: true,
      body: { enabled: false, appKey: "claude" },
    });
    expect(offRes.status).toBe(200);
    const offBody = (await offRes.json()) as OAuthClient[];
    expect(offBody).toHaveLength(1001);
    expect(offBody.every((g) => Boolean(g.disabledAt))).toBe(true);

    // Verify all 1,001 Claude grants persisted disabled while ChatGPT stayed enabled.
    const listedOff = (await (
      await callApi(HOSTED_ENV, R.oauthClients, cookie, { hosted: true })
    ).json()) as OAuthClient[];
    expect(listedOff).toHaveLength(1002);
    const claudeOff = listedOff.filter((g) => g.clientName === "Claude");
    const chatgptOff = listedOff.find((g) => g.grantId === chatgptId);
    expect(claudeOff).toHaveLength(1001);
    expect(claudeOff.every((g) => Boolean(g.disabledAt))).toBe(true);
    expect(chatgptOff?.disabledAt).toBeUndefined();

    // Resume all 1,001 Claude grants atomically via { enabled: true, appKey: "claude" }.
    const onRes = await callApi(HOSTED_ENV, R.oauthClients, cookie, {
      method: "PATCH",
      hosted: true,
      body: { enabled: true, appKey: "claude" },
    });
    expect(onRes.status).toBe(200);
    const onBody = (await onRes.json()) as OAuthClient[];
    expect(onBody).toHaveLength(1001);
    expect(onBody.every((g) => g.disabledAt === undefined)).toBe(true);

    const listedOn = (await (
      await callApi(HOSTED_ENV, R.oauthClients, cookie, { hosted: true })
    ).json()) as OAuthClient[];
    expect(
      listedOn
        .filter((g) => g.clientName === "Claude")
        .every((g) => g.disabledAt === undefined),
    ).toBe(true);
  });

  it("Codex R4 #1: mixed direct OAuth (30) + gateway (30) group (>50) toggles OFF and ON atomically via bulk UPSERT + UPDATE", async () => {
    const id = newId();
    const email = uniq("mixed-60-grants", "x.com");
    await env.DB.prepare(
      "insert into users (id, email, name, role, created_at) values (?, ?, ?, 'member', 1)",
    )
      .bind(id, email, "mixed-60")
      .run();

    // Seed 30 real direct OAuth KV grants ("Claude") + 30 gateway grants ("Claude").
    const oauth = oauthApi(HOSTED_ENV);
    const { challenge } = await pkce();
    const clientId = await register("Claude");
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        oauth.completeAuthorization({
          request: {
            responseType: "code",
            clientId,
            redirectUri: REDIRECT,
            scope: [],
            state: `s${i}`,
            codeChallenge: challenge,
            codeChallengeMethod: "S256",
            resource: MCP_URL,
          },
          userId: id,
          metadata: { clientName: "Claude", redirectKind: "computer" },
          scope: [],
          props: { userId: id, clientName: "Claude", issuedAt: Date.now() },
        }),
      ),
    );
    const gwIds = Array.from({ length: 30 }, (_, i) => `gm60_${i}`);
    await env.DB.prepare(
      `insert into gateway_grants (grant_id, user_id, client_name, first_seen_at, last_seen_at)
       select value, ?1, 'Claude', 10000 + key, 20000 + key from json_each(?2)`,
    )
      .bind(id, JSON.stringify(gwIds))
      .run();

    const cookie = await cookieFor(HOSTED_ENV, id, { provider: "google" });

    // Pause all 60 (30 direct + 30 gateway) atomically -> must succeed with 200 and zero SQLite syntax error.
    const offRes = await callApi(HOSTED_ENV, R.oauthClients, cookie, {
      method: "PATCH",
      hosted: true,
      body: { enabled: false, appKey: "claude" },
    });
    expect(offRes.status).toBe(200);
    const offBody = (await offRes.json()) as OAuthClient[];
    expect(offBody).toHaveLength(60);
    expect(offBody.filter((g) => g.source === "gateway")).toHaveLength(30);
    expect(offBody.filter((g) => g.source !== "gateway")).toHaveLength(30);
    expect(offBody.every((g) => Boolean(g.disabledAt))).toBe(true);

    // Confirm persistence in GET /api/v1/oauth-clients for BOTH direct and gateway grants.
    const listedOff = (await (
      await callApi(HOSTED_ENV, R.oauthClients, cookie, { hosted: true })
    ).json()) as OAuthClient[];
    expect(listedOff).toHaveLength(60);
    expect(listedOff.every((g) => Boolean(g.disabledAt))).toBe(true);

    // Resume all 60 atomically -> every direct and gateway grant clears disabledAt.
    const onRes = await callApi(HOSTED_ENV, R.oauthClients, cookie, {
      method: "PATCH",
      hosted: true,
      body: { enabled: true, appKey: "claude" },
    });
    expect(onRes.status).toBe(200);
    const onBody = (await onRes.json()) as OAuthClient[];
    expect(onBody).toHaveLength(60);
    expect(onBody.every((g) => g.disabledAt === undefined)).toBe(true);

    const listedOn = (await (
      await callApi(HOSTED_ENV, R.oauthClients, cookie, { hosted: true })
    ).json()) as OAuthClient[];
    expect(listedOn.every((g) => g.disabledAt === undefined)).toBe(true);
  });

  it("Codex R4 #2: PATCH { appKey } fails closed with 503 and zero writes when direct-grant pagination is incomplete", async () => {
    const id = newId();
    const email = uniq("incomplete-kv-page", "x.com");
    await env.DB.prepare(
      "insert into users (id, email, name, role, created_at) values (?, ?, ?, 'member', 1)",
    )
      .bind(id, email, "incomplete-kv")
      .run();

    const oauth = oauthApi(HOSTED_ENV);
    const { challenge } = await pkce();
    const clientId = await register("Claude");
    await Promise.all(
      Array.from({ length: 3 }, (_, i) =>
        oauth.completeAuthorization({
          request: {
            responseType: "code",
            clientId,
            redirectUri: REDIRECT,
            scope: [],
            state: `p${i}`,
            codeChallenge: challenge,
            codeChallengeMethod: "S256",
            resource: MCP_URL,
          },
          userId: id,
          metadata: { clientName: "Claude", redirectKind: "computer" },
          scope: [],
          props: { userId: id, clientName: "Claude", issuedAt: Date.now() },
        }),
      ),
    );

    const cookie = await cookieFor(HOSTED_ENV, id, { provider: "google" });
    const prevMaxPages = grantListBounds.maxPages;
    const prevPageSize = grantListBounds.pageSize;
    try {
      // Force listAllUserGrants to stop after 1 page of 1 grant -> complete=false.
      grantListBounds.pageSize = 1;
      grantListBounds.maxPages = 1;
      const res = await callApi(HOSTED_ENV, R.oauthClients, cookie, {
        method: "PATCH",
        hosted: true,
        body: { enabled: false, appKey: "claude" },
      });
      expect(res.status).toBe(503);
    } finally {
      grantListBounds.maxPages = prevMaxPages;
      grantListBounds.pageSize = prevPageSize;
    }

    // Zero writes must have occurred while pagination was incomplete.
    const listed = (await (
      await callApi(HOSTED_ENV, R.oauthClients, cookie, { hosted: true })
    ).json()) as OAuthClient[];
    expect(listed).toHaveLength(3);
    expect(listed.every((g) => g.disabledAt === undefined)).toBe(true);
  });

  it("Codex R4 #3: direct grant with invisible control/bidi chars (Ac\\u061cme) normalizes identically on GET and PATCH { appKey: 'acme' }", async () => {
    const testEnv = E({ FLAG_OVERRIDES: "mcp.unified_memory=1" });
    const id = newId();
    const email = uniq("bidi-client-name", "x.com");
    await env.DB.prepare(
      "insert into users (id, email, name, role, created_at) values (?, ?, ?, 'member', 1)",
    )
      .bind(id, email, "bidi-user")
      .run();
    const cookie = await cookieFor(testEnv, id, { provider: "google" });
    const oauth = oauthApi(testEnv);
    const { challenge } = await pkce();
    const rawName = "Ac\u061cme";
    const clientId = await register(rawName);
    await oauth.completeAuthorization({
      request: {
        responseType: "code",
        clientId,
        redirectUri: REDIRECT,
        scope: [],
        state: "bidi",
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        resource: MCP_URL,
      },
      userId: id,
      metadata: { clientName: rawName, redirectKind: "computer" },
      scope: [],
      props: {
        userId: id,
        clientName: rawName,
        issuedAt: Date.now(),
      },
    });

    // GET strips bidi control characters -> clientName is "Acme".
    const listed = (await (
      await callApi(testEnv, R.oauthClients, cookie)
    ).json()) as OAuthClient[];
    expect(listed).toHaveLength(1);
    expect(listed[0]?.clientName).toBe("Acme");

    // PATCH with { appKey: "acme" } resolves the exact same grant -> pauses and resumes cleanly!
    const offRes = await callApi(testEnv, R.oauthClients, cookie, {
      method: "PATCH",
      body: { enabled: false, appKey: "acme" },
    });
    expect(offRes.status).toBe(200);
    const offBody = (await offRes.json()) as OAuthClient[];
    expect(offBody).toHaveLength(1);
    expect(offBody[0]?.disabledAt).toBeTruthy();

    const onRes = await callApi(testEnv, R.oauthClients, cookie, {
      method: "PATCH",
      body: { enabled: true, appKey: "acme" },
    });
    expect(onRes.status).toBe(200);
    const onBody = (await onRes.json()) as OAuthClient[];
    expect(onBody).toHaveLength(1);
    expect(onBody[0]?.disabledAt).toBeUndefined();
  });

  it("Codex R5: stale GET pruneGrantUsage never erases a paused direct grant with null last_used_at", async () => {
    const testEnv = E({ FLAG_OVERRIDES: "mcp.unified_memory=1" });
    const id = newId();
    const email = uniq("prune-race-pause", "x.com");
    await env.DB.prepare(
      "insert into users (id, email, name, role, created_at) values (?, ?, ?, 'member', 1)",
    )
      .bind(id, email, "prune-race")
      .run();
    const cookie = await cookieFor(testEnv, id, { provider: "google" });
    const oauth = oauthApi(testEnv);
    const { challenge } = await pkce();
    const clientId = await register("Claude");

    const makeGrant = (i: number, cid = clientId) =>
      oauth.completeAuthorization({
        request: {
          responseType: "code",
          clientId: cid,
          redirectUri: REDIRECT,
          scope: [],
          state: `pr${i}`,
          codeChallenge: challenge,
          codeChallengeMethod: "S256",
          resource: MCP_URL,
        },
        userId: id,
        metadata: { clientName: "Claude", redirectKind: "computer" },
        scope: [],
        props: { userId: id, clientName: "Claude", issuedAt: Date.now() },
      });

    // 1. Seed 50 direct grants and snapshot their IDs (simulating an in-flight GET).
    await Promise.all(Array.from({ length: 50 }, (_, i) => makeGrant(i)));
    const snap50 = (
      (await (
        await callApi(testEnv, R.oauthClients, cookie)
      ).json()) as OAuthClient[]
    ).map((g) => g.grantId);
    expect(snap50).toHaveLength(50);

    // 2. Grant #51 is created (distinct clientId, never used -> last_used_at IS NULL) and ALL 51 are paused.
    const clientId51 = await register("Claude");
    await makeGrant(50, clientId51);
    const offRes = await callApi(testEnv, R.oauthClients, cookie, {
      method: "PATCH",
      body: { enabled: false, appKey: "claude" },
    });
    expect(offRes.status).toBe(200);
    const offBody = (await offRes.json()) as OAuthClient[];
    expect(offBody).toHaveLength(51);
    const snapSet = new Set(snap50);
    const grant51 = offBody.find((g) => !snapSet.has(g.grantId));
    expect(grant51?.disabledAt).toBeTruthy();

    // 3. Delayed GET runs pruneGrantUsage with the earlier 50-ID snapshot.
    await pruneGrantUsage(testEnv, id, snap50);

    // 4. Grant #51 (and all 51 rows) must stay paused — prune must never undo OFF.
    expect(await isGrantDisabled(testEnv, grant51?.grantId ?? "", id)).toBe(
      true,
    );
    const afterPrune = (await (
      await callApi(testEnv, R.oauthClients, cookie)
    ).json()) as OAuthClient[];
    expect(afterPrune).toHaveLength(51);
    expect(afterPrune.every((g) => Boolean(g.disabledAt))).toBe(true);
  });

  it("Codex R7: /skill.md, /skill/tools.md, /skill/setup.md and /skill/import.md gate unified memory guidance, tools, cache keys and ETags across modes in one process", async () => {
    const fetchSkill = (
      path: string,
      overrides: string,
      ifNoneMatch?: string,
    ) =>
      callWorker(
        new Request(`${APP}${path}`, {
          headers: ifNoneMatch ? { "if-none-match": ifNoneMatch } : undefined,
        }),
        E({ FLAG_OVERRIDES: overrides }),
      );

    const sectionNames = (md: string) =>
      [...md.matchAll(/^### ([a-z0-9_]+)$/gm)].map((m) => m[1]);

    // 1. Flag OFF (mcp.unified_memory=0, onboarding.context_bootstrap=0)
    const [skillOff, toolsOff, setupOff] = await Promise.all([
      fetchSkill("/skill.md", "mcp.unified_memory=0"),
      fetchSkill("/skill/tools.md", "mcp.unified_memory=0"),
      fetchSkill("/skill/setup.md", "mcp.unified_memory=0"),
    ]);
    const skillOffMd = await skillOff.text();
    const toolsOffMd = await toolsOff.text();
    const setupOffMd = await setupOff.text();
    const etagSkillOff = skillOff.headers.get("etag") ?? "";
    const etagToolsOff = toolsOff.headers.get("etag") ?? "";
    const etagSetupOff = setupOff.headers.get("etag") ?? "";
    expect(skillOffMd).toContain("open-artifacts-memory");
    expect(skillOffMd).toContain("/memory/mcp");
    const namesOff = sectionNames(toolsOffMd);
    expect(namesOff).not.toContain("load_memory");
    expect(namesOff).not.toContain("save_memory");
    expect(namesOff).not.toContain("forget_memory");
    expect(namesOff).not.toContain("stage_memory_proposals");
    expect(setupOffMd).toContain(`up to ${namesOff.length} tools`);

    // 2. Unified ON, contextBootstrap OFF (same process!)
    const [skillOn, toolsOn, setupOn] = await Promise.all([
      fetchSkill("/skill.md", "mcp.unified_memory=1", etagSkillOff),
      fetchSkill("/skill/tools.md", "mcp.unified_memory=1", etagToolsOff),
      fetchSkill("/skill/setup.md", "mcp.unified_memory=1", etagSetupOff),
    ]);
    expect(skillOn.status).toBe(200);
    expect(toolsOn.status).toBe(200);
    expect(setupOn.status).toBe(200);
    const skillOnMd = await skillOn.text();
    const toolsOnMd = await toolsOn.text();
    const setupOnMd = await setupOn.text();
    const etagSkillOn = skillOn.headers.get("etag") ?? "";
    const etagToolsOn = toolsOn.headers.get("etag") ?? "";
    const etagSetupOn = setupOn.headers.get("etag") ?? "";
    expect(etagSkillOn).not.toBe(etagSkillOff);
    expect(etagToolsOn).not.toBe(etagToolsOff);
    expect(etagSetupOn).not.toBe(etagSetupOff);
    expect(skillOnMd).not.toContain("open-artifacts-memory");
    expect(skillOnMd).not.toContain("/memory/mcp");
    expect(skillOnMd).toContain("At session start, call load_memory once");
    const namesOn = sectionNames(toolsOnMd);
    expect(namesOn).toContain("load_memory");
    expect(namesOn).toContain("save_memory");
    expect(namesOn).toContain("forget_memory");
    expect(namesOn).not.toContain("stage_memory_proposals");
    expect(namesOn.length).toBe(namesOff.length + 3);
    expect(setupOnMd).toContain(`up to ${namesOn.length} tools`);

    // 3. Both mcp.unified_memory=1 and onboarding.context_bootstrap=1 (same process!)
    const [toolsBoth, setupBoth, importOff, importOn] = await Promise.all([
      fetchSkill(
        "/skill/tools.md",
        "mcp.unified_memory=1,onboarding.context_bootstrap=1",
        etagToolsOn,
      ),
      fetchSkill(
        "/skill/setup.md",
        "mcp.unified_memory=1,onboarding.context_bootstrap=1",
        etagSetupOn,
      ),
      fetchSkill(
        "/skill/import.md",
        "mcp.unified_memory=0,onboarding.context_bootstrap=1",
      ),
      fetchSkill(
        "/skill/import.md",
        "mcp.unified_memory=1,onboarding.context_bootstrap=1",
      ),
    ]);
    expect(toolsBoth.status).toBe(200);
    expect(setupBoth.status).toBe(200);
    const toolsBothMd = await toolsBoth.text();
    const setupBothMd = await setupBoth.text();
    const importOffMd = await importOff.text();
    const importOnMd = await importOn.text();
    const namesBoth = sectionNames(toolsBothMd);
    expect(namesBoth).toContain("stage_memory_proposals");
    expect(namesBoth.length).toBe(namesOn.length + 1);
    expect(setupBothMd).toContain(`up to ${namesBoth.length} tools`);
    expect(toolsBoth.headers.get("etag")).not.toBe(etagToolsOn);
    expect(setupBoth.headers.get("etag")).not.toBe(etagSetupOn);
    expect(importOffMd).toContain("on the `open-artifacts-memory` connection");
    expect(importOnMd).toContain("on your `/mcp` connection");
    expect(importOnMd).not.toContain("open-artifacts-memory");
    expect(importOn.headers.get("etag")).not.toBe(
      importOff.headers.get("etag"),
    );

    // 4. Flipping back OFF in the same process never serves cached ON bytes!
    const skillBackOff = await fetchSkill(
      "/skill.md",
      "mcp.unified_memory=0",
      etagSkillOn,
    );
    expect(skillBackOff.status).toBe(200);
    expect(await skillBackOff.text()).toContain("open-artifacts-memory");
  });

  it("Desktop /auth/desktop/token and /api/v1/desktop/connections omit memory_oauth & connections.memory when mcp.unified_memory=1", async () => {
    const testEnv = E({
      FLAG_OVERRIDES: "desktop.app=1,mcp.unified_memory=1",
    });
    const email = uniq("desk-unified", "x.com");
    const { cookie } = await login(email);
    const { verifier, challenge } = await pkce();
    const loopback = "http://127.0.0.1:5321/auth/callback";
    const url = `${APP}/auth/desktop/authorize`;
    const q = new URLSearchParams({
      client: "desktop",
      response_type: "code",
      redirect_uri: loopback,
      state: newId() + newId(),
      code_challenge_method: "S256",
      code_challenge: challenge,
      memory: "1",
    });
    const page = await callWorker(
      new Request(`${url}?${q}`, { headers: { cookie } }),
      testEnv,
    );
    expect(page.status).toBe(200);
    const html = await page.text();
    const hidden = (name: string) =>
      new RegExp(`name="${name}"\\s+value="([^"]+)"`).exec(html)?.[1] ?? "";
    const approval = await callWorker(
      new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie,
        },
        body: new URLSearchParams({
          csrf: hidden("csrf"),
          request: hidden("request"),
          decision: "approve",
        }).toString(),
      }),
      testEnv,
    );
    expect(approval.status).toBe(302);
    const cb = new URL(approval.headers.get("location") ?? "");
    const tokRes = await callWorker(
      new Request(`${APP}/auth/desktop/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: cb.searchParams.get("code") ?? "",
          redirect_uri: loopback,
          code_verifier: verifier,
          bus_machine_label: "Test",
          memory: "1",
        }).toString(),
      }),
      testEnv,
    );
    expect(tokRes.status).toBe(200);
    const tokJson = (await tokRes.json()) as {
      session_token: string;
      memory_oauth?: unknown;
    };
    expect(tokJson.memory_oauth).toBeUndefined();

    const connRes = await callWorker(
      new Request(APP + R.desktopConnections, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokJson.session_token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      }),
      testEnv,
    );
    expect(connRes.status).toBe(200);
    expect((await connRes.json<{ memory?: unknown }>()).memory).toBeUndefined();
  });
});
