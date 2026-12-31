// #6135: Unify Private Memory into /mcp and replace Revoke with reversible ON/OFF per AI app.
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
import { direct, TEST_BROKER_KEY, uniq } from "./auth-helpers.js";
import { cachePlan, fakeBilling } from "./billing-helpers.js";
import { api, login } from "./helpers.js";
import {
  APP,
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
  tool,
} from "./mcp-helpers.js";

const app = createApp();
const INSTALL = "iunify6135a";
const HOSTED_ENV: Env = direct({
  HOSTED: "1",
  INSTALL_ID: INSTALL,
  BROKER_SIGNING_KEY: TEST_BROKER_KEY,
  AUTH_BROKER_URL: "https://auth.h.test",
  GOOGLE_CLIENT_SECRET: "",
  AUTH_DOMAIN_JOIN: "invite",
  AUTH_DOMAINS: "u6135.test",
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

async function callHostedApi(
  path: string,
  cookie: string,
  opts: { method?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    cookie,
    "x-oa-request": "1",
    origin: `https://${HOSTED_ENV.APP_HOST}`,
  };
  let body: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(opts.body);
  }
  const req = new Request(`https://${HOSTED_ENV.APP_HOST}${path}`, {
    method: opts.method ?? "GET",
    headers,
    body,
  });
  const ctx = createExecutionContext();
  Object.defineProperty(ctx, "props", {
    value: { BILLING: billing.gate },
  });
  const res = await app.fetch(req, HOSTED_ENV, ctx);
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
): Promise<{ status: number; text: string; json: () => unknown }> {
  const ctx = createExecutionContext();
  Object.defineProperty(ctx, "props", {
    value: { mcpGateway: gw, BILLING: billing.gate },
  });
  const res = await worker.fetch(
    rpc(MCP_URL, body) as never,
    HOSTED_ENV as never,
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

describe("#6135: Unified Private Memory on /mcp & reversible ON/OFF switches", () => {
  it("OAuth /mcp grant calls full Private Memory toolset (load, save, search, read, forget) end-to-end", async () => {
    const email = uniq("mcp-mem-e2e", "x.com");
    const { accessToken } = await oauthToken(email, "Claude Code");
    const c = await connect(accessToken, {
      url: MCP_URL,
      env: E({ FLAG_OVERRIDES: "onboarding.context_bootstrap=1" }),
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

  it("direct OAuth grant toggle OFF -> immediate 401 on /mcp & /memory/mcp -> toggle ON -> immediate 200 without re-OAuth", async () => {
    const email = uniq("oauth-toggle", "x.com");
    const { member, accessToken } = await oauthToken(email, "Cursor");
    const mem = await memoryToken(email, "Cursor", member, E());

    const list1 = (await (
      await api(app, R.oauthClients, member.cookie)
    ).json()) as OAuthClient[];
    const mainGrant = list1.find((g) => !isMemoryResource(g.resource));
    const memGrant = list1.find((g) => isMemoryResource(g.resource));
    expect(mainGrant?.disabledAt).toBeUndefined();
    expect(memGrant?.disabledAt).toBeUndefined();

    // Disable both grants.
    const offMain = await api(
      app,
      R.oauthClient(mainGrant!.grantId),
      member.cookie,
      { method: "PATCH", body: { enabled: false } },
    );
    expect(offMain.status).toBe(200);
    expect(((await offMain.json()) as OAuthClient).disabledAt).toBeTruthy();

    const offMem = await api(
      app,
      R.oauthClient(memGrant!.grantId),
      member.cookie,
      { method: "PATCH", body: { enabled: false } },
    );
    expect(offMem.status).toBe(200);

    // Both /mcp and /memory/mcp immediately fail closed with 401.
    expect(
      (await callWorker(rpc(MCP_URL, { method: "tools/list" }, accessToken)))
        .status,
    ).toBe(401);
    expect(
      (
        await callWorker(
          rpc(MEMORY_URL, { method: "tools/list" }, mem.accessToken),
        )
      ).status,
    ).toBe(401);

    // Mid-flight SQL memory guard also fails closed while disabled.
    const guard = memoryCredentialGuardSql(
      env,
      member.userId,
      {
        kind: "oauth_grant",
        grantId: mainGrant!.grantId,
        tokenId: await oauthTokenIdOf(accessToken),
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

    // Re-enable both grants -> immediately 200 without re-OAuth!
    const onMain = await api(
      app,
      R.oauthClient(mainGrant!.grantId),
      member.cookie,
      { method: "PATCH", body: { enabled: true } },
    );
    expect(onMain.status).toBe(200);
    expect(((await onMain.json()) as OAuthClient).disabledAt).toBeUndefined();
    expect(await allowed()).not.toBeNull();

    const onMem = await api(
      app,
      R.oauthClient(memGrant!.grantId),
      member.cookie,
      { method: "PATCH", body: { enabled: true } },
    );
    expect(onMem.status).toBe(200);

    expect(
      (await callWorker(rpc(MCP_URL, { method: "tools/list" }, accessToken)))
        .status,
    ).toBe(200);
    expect(
      (
        await callWorker(
          rpc(MEMORY_URL, { method: "tools/list" }, mem.accessToken),
        )
      ).status,
    ).toBe(200);

    // Verify audit trail recorded both agent.disable and agent.enable.
    const audits = await env.DB.prepare(
      "select action from audit_events where target_id = ? order by at asc",
    )
      .bind(mainGrant!.grantId)
      .all<{ action: string }>();
    const actions = audits.results.map((r) => r.action);
    expect(actions).toContain("agent.disable");
    expect(actions).toContain("agent.enable");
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

    // First call registers gateway grant and exposes load_memory on /mcp.
    const first = await callGatewayMcp(gwProps, { method: "tools/list" });
    expect(first.status).toBe(200);
    const listed = first.json() as {
      result: { tools: Array<{ name: string }> };
    };
    expect(listed.result.tools.map((t) => t.name)).toContain("load_memory");

    const cookie = await cookieFor(HOSTED_ENV, id, { provider: "google" });

    // Toggle OFF via PATCH ?source=gateway.
    const offRes = await callHostedApi(
      `${R.oauthClient(gwProps.grantId)}?source=gateway`,
      cookie,
      { method: "PATCH", body: { enabled: false } },
    );
    expect(offRes.status).toBe(200);
    expect(((await offRes.json()) as OAuthClient).disabledAt).toBeTruthy();

    // Gateway immediately refuses with 401 disabled.
    const blocked = await callGatewayMcp(gwProps, { method: "tools/list" });
    expect(blocked.status).toBe(401);
    expect(blocked.text).toContain("disabled");

    // SQL memory guard also fails closed for disabled gateway grant.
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
    const onRes = await callHostedApi(
      `${R.oauthClient(gwProps.grantId)}?source=gateway`,
      cookie,
      { method: "PATCH", body: { enabled: true } },
    );
    expect(onRes.status).toBe(200);
    expect(((await onRes.json()) as OAuthClient).disabledAt).toBeUndefined();
    expect(await allowed()).not.toBeNull();

    const resumed = await callGatewayMcp(gwProps, { method: "tools/list" });
    expect(resumed.status).toBe(200);
  });

  it("capped caller can pause ({ enabled: false }) via PATCH, is refused enable/label (404), and PAT cannot toggle (403)", async () => {
    const email = uniq("cap-pause", "x.com");
    const { member } = await oauthToken(email, "Codex");
    const [grant] = (await (
      await api(app, R.oauthClients, member.cookie)
    ).json()) as OAuthClient[];

    const cappedCookie = `${sessionCookieName(env)}=${await signSession(env, member.userId, Date.now(), { provider: "code", epoch: 0 })}`;
    // Capped caller CANNOT re-enable or edit label (404).
    expect(
      (
        await api(app, R.oauthClient(grant!.grantId), cappedCookie, {
          method: "PATCH",
          body: { enabled: true },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await api(app, R.oauthClient(grant!.grantId), cappedCookie, {
          method: "PATCH",
          body: { label: "Nope" },
        })
      ).status,
    ).toBe(404);

    // Capped caller CAN pause ({ enabled: false }).
    const paused = await api(app, R.oauthClient(grant!.grantId), cappedCookie, {
      method: "PATCH",
      body: { enabled: false },
    });
    expect(paused.status).toBe(200);
    expect(((await paused.json()) as OAuthClient).disabledAt).toBeTruthy();

    // PAT bearer cannot toggle enabled (403 Browser session required).
    const { token: pat } = await createPat(env, member.userId, "cli-pat");
    const patRes = await callWorker(
      new Request(APP + R.oauthClient(grant!.grantId), {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${pat}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ enabled: true }),
      }),
    );
    expect(patRes.status).toBe(403);
  });

  it("scoped PATs keep explicit memory:read / memory:write scopes on /mcp", async () => {
    const u = await login(uniq("scoped-mem-6135", "x.com"));
    const scopedEnv = E({ FLAG_OVERRIDES: "auth.scoped_pats=1" });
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

    const cRead = await connect(readPat, {
      url: MCP_URL,
      env: scopedEnv,
    });
    const cRw = await connect(rwPat, {
      url: MCP_URL,
      env: scopedEnv,
    });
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

  it("re-authorizing /memory/mcp deduplicates stale Never-used Memory grants for the same client", async () => {
    const email = uniq("dedup-mem", "x.com");
    const member = await login(email);
    const authorizeMemory = async () => {
      const clientId = await register("Open Artifacts Memory");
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
      const r = await decide([member.cookie, ...page.cookies].join("; "), {
        csrf: page.csrf,
        request: page.request,
        decision: "approve",
      });
      expect(r.status).toBe(302);
    };
    await authorizeMemory();
    await authorizeMemory();
    const list = (await (
      await api(app, R.oauthClients, member.cookie)
    ).json()) as OAuthClient[];
    const memGrants = list.filter((g) => isMemoryResource(g.resource));
    expect(memGrants).toHaveLength(1);
  });
});
