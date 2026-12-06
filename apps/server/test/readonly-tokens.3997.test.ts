import { env } from "cloudflare:workers";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import {
  type Me,
  type Member,
  newId,
  R,
  TokenCreatedSchema,
  TokenSchema,
} from "@oa/shared";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import {
  READONLY_TOKEN_ROUTES,
  ROUTE_POLICY,
  TOOL_POLICY,
} from "../src/auth/route-policy.js";
import { PLAN_KEY } from "../src/billing/plan.js";
import type { Env } from "../src/env.js";
import { createServer } from "../src/mcp/server.js";
import {
  READ_TOOLS,
  READONLY_TOKEN_TOOLS,
  WRITE_TOOLS,
} from "../src/mcp/write-tools.js";
import * as chatService from "../src/services/chat.js";
import { getUser } from "../src/services/users.js";
import { fakeBilling, send } from "./billing-helpers.js";
import { api, errOf, login } from "./helpers.js";
import { callWorker, E, MCP_URL } from "./mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

const FLAG_ON: Partial<Env> = {
  FLAG_OVERRIDES: "auth.readonly_tokens=true",
};
const FLAG_OFF: Partial<Env> = {
  FLAG_OVERRIDES: "auth.readonly_tokens=false",
};
const ENV_ON = { ...env, ...FLAG_ON };
const ENV_OFF = { ...env, ...FLAG_OFF };

type U = { cookie: string; userId: string; member: Member };

const mk = async (prefix: string, role: Member["role"]): Promise<U> => {
  const l = await login(`${prefix}-${tag}@x.com`, role);
  const member = await getUser(env, l.userId);
  if (!member) throw new Error("no user");
  return { ...l, member };
};

const mcpPost = (
  token: string,
  body: unknown,
  envOverrides: Partial<Env> = {},
) =>
  callWorker(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    }),
    E(envOverrides),
  );

/** Parse either application/json or text/event-stream MCP responses. */
async function readMcpJson(res: Response): Promise<Record<string, unknown>> {
  const ct = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (ct.includes("text/event-stream")) {
    const dataLine = text
      .split("\n")
      .find((l) => l.startsWith("data:") && l.slice(5).trim().startsWith("{"));
    if (!dataLine) throw new Error(`No JSON SSE data in: ${text}`);
    return JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

describe("read-only token allowlist invariants (#3997)", () => {
  it("READONLY_TOKEN_TOOLS is a strict subset of READ_TOOLS and TOOL_POLICY, disjoint from WRITE_TOOLS", () => {
    const known = new Set(Object.keys(TOOL_POLICY));
    expect([...READONLY_TOKEN_TOOLS].filter((t) => !known.has(t))).toEqual([]);
    expect([...READONLY_TOKEN_TOOLS].filter((t) => !READ_TOOLS.has(t))).toEqual(
      [],
    );
    expect([...READONLY_TOKEN_TOOLS].filter((t) => WRITE_TOOLS.has(t))).toEqual(
      [],
    );
    expect([...WRITE_TOOLS].filter((t) => READONLY_TOKEN_TOOLS.has(t))).toEqual(
      [],
    );
    // Never exposes GitHub repo reads or bus proposals.
    expect(
      [...READONLY_TOKEN_TOOLS].filter(
        (t) => t.startsWith("github_") || t.startsWith("bus_"),
      ),
    ).toEqual([]);
  });

  it("READONLY_TOKEN_ROUTES is a strict subset of ROUTE_POLICY with no mutations or private/admin routes", () => {
    const known = new Set(Object.keys(ROUTE_POLICY));
    expect([...READONLY_TOKEN_ROUTES].filter((r) => !known.has(r))).toEqual([]);
    for (const r of READONLY_TOKEN_ROUTES) {
      const [method, path] = r.split(" ");
      expect(
        method === "GET" || r === "POST /api/v1/artifacts/:id/data/:col/query",
      ).toBe(true);
      expect(path).not.toMatch(
        /\/(tokens|settings|members|audit|directory|billing|passkeys|oauth-clients|bus|shares|storage|uploads|trash|integrations\/github)(\/|$)/,
      );
    }
  });
});

describe("scoped read-only API keys (#3997)", () => {
  let owner: U;
  let artifactId: string;
  let roToken: string;
  let roTokenId: string;
  let fullToken: string;
  let fullTokenId: string;

  beforeAll(async () => {
    owner = await mk("ro-owner", "owner");
    const pubRes = await api(app, R.artifacts, owner.cookie, {
      method: "POST",
      body: {
        title: "Read-only test page",
        format: "markdown",
        content: "# Hello read-only",
        capabilities: { db: true, viewer: false, storage: false },
      },
    });
    expect(pubRes.status).toBe(201);
    artifactId = ((await pubRes.json()) as { id: string }).id;

    // Seed a live-data doc via full token so data reads/queries have content.
    const fullRes = await api(
      app,
      R.tokens,
      owner.cookie,
      { method: "POST", body: { label: "full-key" } },
      ENV_ON,
    );
    expect(fullRes.status).toBe(201);
    const fullCreated = TokenCreatedSchema.parse(await fullRes.json());
    expect(fullCreated.scope).toBe("full");
    fullToken = fullCreated.token;
    fullTokenId = fullCreated.id;

    const roRes = await api(
      app,
      R.tokens,
      owner.cookie,
      { method: "POST", body: { label: "ci-readonly", scope: "read" } },
      ENV_ON,
    );
    expect(roRes.status).toBe(201);
    const roCreated = TokenCreatedSchema.parse(await roRes.json());
    expect(roCreated.scope).toBe("read");
    roToken = roCreated.token;
    roTokenId = roCreated.id;
  });

  it("refuses creating a read-only token when auth.readonly_tokens is off (404)", async () => {
    const res = await api(
      app,
      R.tokens,
      owner.cookie,
      { method: "POST", body: { label: "blocked-ro", scope: "read" } },
      ENV_OFF,
    );
    expect(res.status).toBe(404);
    // Default/full token creation still works when flag is off.
    const ok = await api(
      app,
      R.tokens,
      owner.cookie,
      { method: "POST", body: { label: "allowed-full" } },
      ENV_OFF,
    );
    expect(ok.status).toBe(201);
    expect(TokenCreatedSchema.parse(await ok.json()).scope).toBe("full");
  });

  it("lists tokens with their scope", async () => {
    const res = await api(app, R.tokens, owner.cookie, {}, ENV_ON);
    expect(res.status).toBe(200);
    const list = (await res.json()) as unknown[];
    const parsed = list.map((x) => TokenSchema.parse(x));
    expect(parsed.find((t) => t.id === roTokenId)?.scope).toBe("read");
  });

  it("allows read-only REST endpoints with a read-only token", async () => {
    for (const path of [
      R.me,
      R.artifacts,
      R.artifact(artifactId),
      R.versions(artifactId),
      R.comments(artifactId),
      `${R.search}?q=Hello`,
      R.dataCollection(artifactId, "items"),
    ]) {
      const r = await api(app, path, roToken, {}, ENV_ON);
      expect(r.status, `GET ${path}`).toBe(200);
    }
    const q = await api(
      app,
      R.dataQuery(artifactId, "items"),
      roToken,
      { method: "POST", body: {} },
      ENV_ON,
    );
    expect(q.status).toBe(200);
  });

  it("refuses every REST mutation and private/admin endpoint with 403 insufficient_scope", async () => {
    const denied: Array<{
      method: string;
      path: string;
      body?: unknown;
    }> = [
      {
        method: "POST",
        path: R.artifacts,
        body: { title: "nope", format: "markdown", content: "x" },
      },
      {
        method: "PATCH",
        path: R.artifact(artifactId),
        body: { title: "nope" },
      },
      { method: "DELETE", path: R.artifact(artifactId) },
      {
        method: "POST",
        path: R.versions(artifactId),
        body: { format: "markdown", content: "v2" },
      },
      {
        method: "PUT",
        path: R.shares(artifactId),
        body: { email: "someone@x.com", role: "viewer" },
      },
      { method: "GET", path: R.shares(artifactId) },
      {
        method: "POST",
        path: R.comments(artifactId),
        body: { body: "nope" },
      },
      { method: "POST", path: R.uploads, body: { artifactId } },
      { method: "POST", path: R.folders, body: { name: "nope" } },
      {
        method: "PUT",
        path: R.dataDoc(artifactId, "items", "d1"),
        body: { data: { a: 1 } },
      },
      { method: "DELETE", path: R.dataDoc(artifactId, "items", "d1") },
      { method: "GET", path: R.tokens },
      { method: "POST", path: R.tokens, body: { label: "mint" } },
      {
        method: "PATCH",
        path: R.token(roTokenId),
        body: { label: "renamed" },
      },
      { method: "DELETE", path: R.token(roTokenId) },
      { method: "GET", path: R.settings },
      { method: "PATCH", path: R.settings, body: { name: "nope" } },
      { method: "PATCH", path: R.me, body: { displayName: "nope" } },
      { method: "GET", path: R.audit },
      { method: "GET", path: R.passkeys },
      { method: "GET", path: R.oauthClients },
      { method: "GET", path: R.trash },
    ];
    for (const req of denied) {
      const res = await api(
        app,
        req.path,
        roToken,
        { method: req.method, body: req.body },
        ENV_ON,
      );
      expect(res.status, `${req.method} ${req.path}`).toBe(403);
      const err = await errOf(res);
      expect(err.code, `${req.method} ${req.path}`).toBe("insufficient_scope");
    }
  });

  it("omits all non-read-only tools from MCP tools/list", async () => {
    const res = await mcpPost(
      roToken,
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      FLAG_ON,
    );
    expect(res.status).toBe(200);
    const payload = await readMcpJson(res);
    const tools = (
      (payload.result as { tools: Array<{ name: string }> }).tools ?? []
    ).map((t) => t.name);
    expect(tools.length).toBeGreaterThan(0);
    for (const name of tools) {
      expect(READONLY_TOKEN_TOOLS.has(name), `unexpected tool ${name}`).toBe(
        true,
      );
    }
    for (const w of WRITE_TOOLS) {
      expect(tools).not.toContain(w);
    }
    expect(tools).toContain("get_artifact");
    expect(tools).toContain("list_artifacts");
    expect(tools).toContain("search_artifacts");
    expect(tools).toContain("list_versions");
    expect(tools).toContain("list_comments");
    expect(tools).toContain("list_user_decisions");
    expect(tools).toContain("artifact_data_get");
    expect(tools).toContain("artifact_data_list");
    expect(tools).toContain("artifact_data_query");
  });

  it("allows MCP read tools and refuses EVERY write tool and unknown tool with 403 insufficient_scope", async () => {
    const getRes = await mcpPost(
      roToken,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_artifact", arguments: { id: artifactId } },
      },
      FLAG_ON,
    );
    expect(getRes.status).toBe(200);
    const getJson = await readMcpJson(getRes);
    expect((getJson.result as { isError?: boolean }).isError).not.toBe(true);

    const listRes = await mcpPost(
      roToken,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "list_artifacts", arguments: {} },
      },
      FLAG_ON,
    );
    expect(listRes.status).toBe(200);

    // Every WRITE_TOOL + github_get_pr + unknown future tool is refused 403 insufficient_scope.
    const refusedTools = [
      ...WRITE_TOOLS,
      "github_get_pr",
      "brand_new_future_tool",
    ];
    for (const name of refusedTools) {
      const r = await mcpPost(
        roToken,
        {
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name, arguments: {} },
        },
        FLAG_ON,
      );
      expect(r.status, `MCP tools/call ${name}`).toBe(403);
      const err = await errOf(r);
      expect(err.code, `MCP tools/call ${name}`).toBe("insufficient_scope");
    }

    // Full-access PAT still exposes write tools in tools/list.
    const fullList = await mcpPost(
      fullToken,
      { jsonrpc: "2.0", id: 20, method: "tools/list" },
      FLAG_ON,
    );
    expect(fullList.status).toBe(200);
    const fullTools = (
      (await readMcpJson(fullList)).result as {
        tools: Array<{ name: string }>;
      }
    ).tools.map((t) => t.name);
    expect(fullTools).toContain("publish_artifact");
  });

  it("keeps existing read-only tokens strictly read-only even after auth.readonly_tokens is flipped off", async () => {
    const restWrite = await api(
      app,
      R.artifacts,
      roToken,
      {
        method: "POST",
        body: { title: "escalate", format: "markdown", content: "nope" },
      },
      ENV_OFF,
    );
    expect(restWrite.status).toBe(403);
    expect((await errOf(restWrite)).code).toBe("insufficient_scope");

    const restTokens = await api(app, R.tokens, roToken, {}, ENV_OFF);
    expect(restTokens.status).toBe(403);
    expect((await errOf(restTokens)).code).toBe("insufficient_scope");

    const mcpWrite = await mcpPost(
      roToken,
      {
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: {
          name: "publish_artifact",
          arguments: { title: "escalate", format: "markdown", content: "nope" },
        },
      },
      FLAG_OFF,
    );
    expect(mcpWrite.status).toBe(403);
    expect((await errOf(mcpWrite)).code).toBe("insufficient_scope");

    const mcpList = await mcpPost(
      roToken,
      { jsonrpc: "2.0", id: 31, method: "tools/list" },
      FLAG_OFF,
    );
    expect(mcpList.status).toBe(200);
    const names = (
      (await readMcpJson(mcpList)).result as { tools: Array<{ name: string }> }
    ).tools.map((t) => t.name);
    expect(names).not.toContain("publish_artifact");
    expect(names).toContain("get_artifact");
  });

  it("GET /api/v1/me reports auth.readOnly: true and gates admin details and on-demand billing refresh", async () => {
    const storedPlan = JSON.stringify({
      tier: "business",
      status: "active",
      trialEndsAt: null,
      graceUntil: null,
      hasCustomer: true,
      version: 1,
      asOf: Date.now(),
    });
    const prev = await env.DB.prepare(
      "select value from settings where key = ?",
    )
      .bind(PLAN_KEY)
      .first<{ value: string }>();
    await env.DB.prepare(
      "insert or replace into settings (key, value) values (?, ?)",
    )
      .bind(PLAN_KEY, storedPlan)
      .run();

    const billing = fakeBilling();
    const hostedEnv: Env = {
      ...ENV_ON,
      HOSTED: "1",
      TIER: "business",
      // Unknown provider in AUTH_PROVIDERS triggers AuthConfig.problems for owners.
      AUTH_PROVIDERS: "access,bogus",
    };

    try {
      const roRes = await send(billing.props, R.me, roToken, { e: hostedEnv });
      expect(roRes.status).toBe(200);
      const roMe = (await roRes.json()) as Me;
      expect(roMe.auth?.readOnly).toBe(true);
      expect(roMe.instance.signIn?.problems).toBeUndefined();
      expect(roMe.instance.directory).toBeDefined();
      expect(roMe.instance.directory?.bound).toBeUndefined();
      expect(roMe.instance.billing?.status).toBeNull();
      expect(roMe.instance.billing?.hasCustomer).toBeUndefined();
      expect(roMe.instance.billing?.creatorsThisMonth).toBeUndefined();
      expect(billing.s.calls.filter((c) => c.path === "/tier")).toHaveLength(0);

      const fullRes = await send(billing.props, R.me, fullToken, {
        e: hostedEnv,
      });
      expect(fullRes.status).toBe(200);
      const fullMe = (await fullRes.json()) as Me;
      expect(fullMe.auth?.readOnly).toBe(false);
      expect(fullMe.instance.signIn?.problems?.length).toBeGreaterThan(0);
      expect(fullMe.instance.directory?.bound).toBeDefined();
      expect(fullMe.instance.billing?.status).toBe("active");
      expect(fullMe.instance.billing?.hasCustomer).toBe(true);
      expect(fullMe.instance.billing?.creatorsThisMonth).toBeDefined();
      expect(billing.s.calls.filter((c) => c.path === "/tier")).toHaveLength(1);
    } finally {
      if (prev) {
        await env.DB.prepare(
          "insert or replace into settings (key, value) values (?, ?)",
        )
          .bind(PLAN_KEY, prev.value)
          .run();
      } else {
        await env.DB.prepare("delete from settings where key = ?")
          .bind(PLAN_KEY)
          .run();
      }
    }
  });

  it("MCP list_chat passes reader: undefined for read-only tokens so no read receipts are written", async () => {
    const listChatSpy = vi.spyOn(chatService, "listChat");
    const chatEnv: Env = {
      ...ENV_ON,
      FLAG_OVERRIDES: "auth.readonly_tokens=true,comments.page_chat=true",
    };
    const identity = {
      identityId: `id-${tag}`,
      name: "test-agent",
      namespace: "default",
      kind: "claude",
      verified: true,
    };

    async function callListChat(tokenScope: "read" | "full") {
      const server = createServer({
        env: chatEnv,
        user: owner.member,
        sessionEpoch: 0,
        agent: { name: "test-agent", version: null, identity },
        tokenScope,
      });
      const [cT, sT] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: "test", version: "1.0.0" });
      await Promise.all([server.connect(sT), client.connect(cT)]);
      try {
        return await client.callTool({
          name: "list_chat",
          arguments: { id: artifactId },
        });
      } finally {
        await client.close();
        await server.close();
      }
    }

    try {
      const roRes = await callListChat("read");
      expect(roRes.isError).not.toBe(true);
      expect(listChatSpy).toHaveBeenCalledTimes(1);
      expect(listChatSpy.mock.calls[0]?.[4]).toBeUndefined();

      listChatSpy.mockClear();

      const fullRes = await callListChat("full");
      expect(fullRes.isError).not.toBe(true);
      expect(listChatSpy).toHaveBeenCalledTimes(1);
      expect(listChatSpy.mock.calls[0]?.[4]).toEqual({
        userId: owner.userId,
        identityId: identity.identityId,
      });
    } finally {
      listChatSpy.mockRestore();
    }
  });

  it("PATCH /api/v1/tokens/:id refuses githubReads: true on a read-only token (400 bad_request)", async () => {
    const denyRes = await api(
      app,
      R.token(roTokenId),
      owner.cookie,
      { method: "PATCH", body: { githubReads: true } },
      ENV_ON,
    );
    expect(denyRes.status).toBe(400);
    expect((await errOf(denyRes)).code).toBe("bad_request");

    // Token remains githubReads: false.
    const listRes = await api(app, R.tokens, owner.cookie, {}, ENV_ON);
    expect(listRes.status).toBe(200);
    const listed = ((await listRes.json()) as unknown[]).map((x) =>
      TokenSchema.parse(x),
    );
    expect(listed.find((t) => t.id === roTokenId)?.githubReads).toBe(false);

    // Renaming or setting githubReads: false on a read-only token still works.
    const okRo = await api(
      app,
      R.token(roTokenId),
      owner.cookie,
      {
        method: "PATCH",
        body: { label: "ci-readonly-renamed", githubReads: false },
      },
      ENV_ON,
    );
    expect(okRo.status).toBe(200);
    const parsedRo = TokenSchema.parse(await okRo.json());
    expect(parsedRo.label).toBe("ci-readonly-renamed");
    expect(parsedRo.githubReads).toBe(false);

    // Setting githubReads: true on a full-access token still succeeds.
    const okFull = await api(
      app,
      R.token(fullTokenId),
      owner.cookie,
      { method: "PATCH", body: { githubReads: true } },
      ENV_ON,
    );
    expect(okFull.status).toBe(200);
    expect(TokenSchema.parse(await okFull.json()).githubReads).toBe(true);
  });
});
