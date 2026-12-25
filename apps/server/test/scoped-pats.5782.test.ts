import { env } from "cloudflare:workers";
import {
  type Member,
  newId,
  PAT_SCOPES,
  type PatScope,
  R,
  TokenCreatedSchema,
  TokenSchema,
} from "@oa/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import {
  canPatSendTo,
  PAT_SCOPE_MCP_TOOLS,
  PAT_SCOPE_MEMORY_TOOLS,
  PAT_SCOPE_ROUTES,
  parsePatScopes,
} from "../src/auth/pat-scopes.js";
import { ROUTE_POLICY, TOOL_POLICY } from "../src/auth/route-policy.js";
import type { Env } from "../src/env.js";
import { getUser } from "../src/services/users.js";
import { api, errOf, login } from "./helpers.js";
import { callWorker, E, MCP_URL } from "./mcp-helpers.js";

const app = createApp();
const tag = newId().slice(0, 6).toLowerCase();

const FLAG_ON: Partial<Env> = {
  FLAG_OVERRIDES: "auth.scoped_pats=true,memory.enabled=true",
};
const FLAG_OFF: Partial<Env> = {
  FLAG_OVERRIDES: "auth.scoped_pats=false,memory.enabled=true",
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
  path = "/mcp",
  envOverrides: Partial<Env> = FLAG_ON,
) =>
  callWorker(
    new Request(path === "/mcp" ? MCP_URL : new URL(path, MCP_URL).toString(), {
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

describe("scoped PAT allowlist invariants (#5782)", () => {
  it("every PAT_SCOPE_ROUTES entry exists in ROUTE_POLICY and never grants sensitive routes", () => {
    const known = new Set(Object.keys(ROUTE_POLICY));
    for (const scope of PAT_SCOPES) {
      const routes = [...PAT_SCOPE_ROUTES[scope]];
      expect(
        routes.filter((r) => !known.has(r)),
        `unknown routes in ${scope}`,
      ).toEqual([]);
      for (const r of routes) {
        expect(r, `${scope} must not allow ${r}`).not.toMatch(
          /\/(tokens|settings|members|audit|directory|billing|passkeys|oauth-clients|shares|integrations\/github|ai\/byok|memory\/proposals\/review|comments\/:threadId\/comments\/:commentId\/answer)(\/|$)/,
        );
      }
    }
  });

  it("every PAT_SCOPE_MCP_TOOLS entry exists in TOOL_POLICY and excludes privilege-escalation tools", () => {
    const known = new Set(Object.keys(TOOL_POLICY));
    for (const scope of PAT_SCOPES) {
      const tools = [...PAT_SCOPE_MCP_TOOLS[scope]];
      expect(
        tools.filter((t) => !known.has(t)),
        `unknown MCP tools in ${scope}`,
      ).toEqual([]);
      for (const t of tools) {
        expect(t).not.toMatch(
          /^(github_|share_|unshare_|set_visibility|bus_role_propose|manage_connectors|propose_instance_change|request_signatures|withdraw_signature_request|inspect_instance_config)/,
        );
      }
    }
  });

  it("memory MCP tools are split strictly between memory:read and memory:write", () => {
    expect([...PAT_SCOPE_MEMORY_TOOLS["memory:read"]].sort()).toEqual([
      "load_memory",
      "memory_read",
      "memory_search",
    ]);
    expect([...PAT_SCOPE_MEMORY_TOOLS["memory:write"]].sort()).toEqual([
      "forget_memory",
      "save_memory",
      "stage_memory_proposals",
    ]);
    expect([...PAT_SCOPE_MEMORY_TOOLS["bus:send"]]).toEqual([]);
    expect([...PAT_SCOPE_MEMORY_TOOLS["artifacts:read"]]).toEqual([]);
    expect([...PAT_SCOPE_MEMORY_TOOLS["artifacts:write"]]).toEqual([]);
    expect([...PAT_SCOPE_MEMORY_TOOLS["comments:write"]]).toEqual([]);
  });

  it("parsePatScopes fails closed on malformed JSON or unknown scopes", () => {
    expect(parsePatScopes(null)).toBeNull();
    expect(parsePatScopes(undefined)).toBeNull();
    expect(parsePatScopes("not-json")).toEqual([]);
    expect(parsePatScopes("{}")).toEqual([]);
    expect(parsePatScopes('["artifacts:read","admin:all"]')).toEqual([]);
    expect(parsePatScopes('["artifacts:read","artifacts:read"]')).toEqual([
      "artifacts:read",
    ]);
  });

  it("canPatSendTo enforces bus:send and case-insensitive pinned recipients", () => {
    expect(canPatSendTo({ scopes: null, busRecipient: null }, "@Design")).toBe(
      false,
    );
    expect(
      canPatSendTo(
        { scopes: ["artifacts:read"], busRecipient: null },
        "@Design",
      ),
    ).toBe(false);
    expect(
      canPatSendTo({ scopes: ["bus:send"], busRecipient: null }, "@Design"),
    ).toBe(true);
    expect(
      canPatSendTo(
        { scopes: ["bus:send"], busRecipient: "@Design" },
        "@design",
      ),
    ).toBe(true);
    expect(
      canPatSendTo(
        { scopes: ["bus:send"], busRecipient: "@Design" },
        "@Runtime",
      ),
    ).toBe(false);
  });
});

describe("scoped PAT runtime enforcement (#5782)", () => {
  let owner: U;
  let artifactId: string;

  async function mintScoped(
    label: string,
    scopes: PatScope[],
    extra: { busRecipient?: string | null; expiresAt?: string | null } = {},
  ) {
    const res = await api(
      app,
      R.tokens,
      owner.cookie,
      { method: "POST", body: { label, scopes, ...extra } },
      ENV_ON,
    );
    expect(res.status).toBe(201);
    return TokenCreatedSchema.parse(await res.json());
  }

  beforeAll(async () => {
    owner = await mk("scoped-owner", "owner");
    const pub = await api(
      app,
      R.artifacts,
      owner.cookie,
      {
        method: "POST",
        body: {
          title: "Scoped PAT fixture",
          format: "markdown",
          content: "hello scoped world",
          visibility: "private",
        },
      },
      ENV_ON,
    );
    expect(pub.status).toBe(201);
    artifactId = ((await pub.json()) as { id: string }).id;
  });

  it("fails closed with 404 when auth.scoped_pats is off", async () => {
    for (const body of [
      { label: "S1", scopes: ["artifacts:read"] },
      { label: "S2", scopes: ["bus:send"], busRecipient: "@Design" },
      {
        label: "S3",
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      },
    ]) {
      const res = await api(
        app,
        R.tokens,
        owner.cookie,
        { method: "POST", body },
        ENV_OFF,
      );
      expect(res.status).toBe(404);
    }
  });

  it("rejects past expiration dates and invalid recipient combinations", async () => {
    const past = await api(
      app,
      R.tokens,
      owner.cookie,
      {
        method: "POST",
        body: {
          label: "Past",
          scopes: ["artifacts:read"],
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
        },
      },
      ENV_ON,
    );
    expect(past.status).toBe(400);

    const noBusScope = await api(
      app,
      R.tokens,
      owner.cookie,
      {
        method: "POST",
        body: {
          label: "Bad recipient",
          scopes: ["artifacts:read"],
          busRecipient: "@Design",
        },
      },
      ENV_ON,
    );
    expect(noBusScope.status).toBe(400);
  });

  it("stores fail-closed scope='read' and never returns the raw secret after creation", async () => {
    const created = await mintScoped("Write test", ["artifacts:write"], {
      expiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    expect(created.token).toMatch(/^oa_pat_/);
    expect(created.scope).toBe("read");
    expect(created.scopes).toEqual(["artifacts:write"]);
    expect(created.expiresAt).toBeTruthy();

    const listRes = await api(app, R.tokens, owner.cookie, {}, ENV_ON);
    expect(listRes.status).toBe(200);
    const list = ((await listRes.json()) as unknown[]).map((r) =>
      TokenSchema.parse(r),
    );
    const found = list.find((t) => t.id === created.id);
    expect(found).toMatchObject({
      id: created.id,
      label: "Write test",
      scope: "read",
      scopes: ["artifacts:write"],
    });
    expect(found && "token" in found).toBe(false);
    expect(JSON.stringify(list)).not.toContain(created.token);
  });

  it("enforces artifacts:read vs artifacts:write vs comments:write vs bus:send strictly on REST", async () => {
    const readPat = await mintScoped("Only read", ["artifacts:read"]);
    const writePat = await mintScoped("Only write", ["artifacts:write"]);
    const commentPat = await mintScoped("Only comment", ["comments:write"]);
    const busPat = await mintScoped("Only bus", ["bus:send"], {
      busRecipient: "@Design",
    });

    expect(
      (
        await api(
          app,
          R.artifact(artifactId),
          readPat.token,
          { method: "GET" },
          ENV_ON,
        )
      ).status,
    ).toBe(200);
    const readWriteRes = await api(
      app,
      R.artifacts,
      readPat.token,
      {
        method: "POST",
        body: { title: "Nope", format: "markdown", content: "x" },
      },
      ENV_ON,
    );
    expect(readWriteRes.status).toBe(403);
    expect((await errOf(readWriteRes)).code).toBe("insufficient_scope");

    expect(
      (
        await api(
          app,
          R.artifacts,
          writePat.token,
          {
            method: "POST",
            body: { title: "Allowed write", format: "markdown", content: "ok" },
          },
          ENV_ON,
        )
      ).status,
    ).toBe(201);
    const writeReadRes = await api(
      app,
      R.artifact(artifactId),
      writePat.token,
      { method: "GET" },
      ENV_ON,
    );
    expect(writeReadRes.status).toBe(403);
    expect((await errOf(writeReadRes)).code).toBe("insufficient_scope");
    const writeShareRes = await api(
      app,
      R.shares(artifactId),
      writePat.token,
      { method: "PUT", body: { email: "x@y.com", role: "viewer" } },
      ENV_ON,
    );
    expect(writeShareRes.status).toBe(403);
    expect((await errOf(writeShareRes)).code).toBe("insufficient_scope");

    const cRes = await api(
      app,
      R.comments(artifactId),
      commentPat.token,
      {
        method: "POST",
        body: { anchor: { kind: "note" }, body: "Scoped comment" },
      },
      ENV_ON,
    );
    expect(cRes.status).toBe(201);
    const commentReadRes = await api(
      app,
      R.artifact(artifactId),
      commentPat.token,
      { method: "GET" },
      ENV_ON,
    );
    expect(commentReadRes.status).toBe(403);
    expect((await errOf(commentReadRes)).code).toBe("insufficient_scope");

    for (const [method, path] of [
      ["GET", R.me],
      ["GET", R.artifacts],
      ["GET", R.artifact(artifactId)],
      ["GET", R.tokens],
      ["POST", R.tokens],
    ] as const) {
      const r = await api(
        app,
        path,
        busPat.token,
        {
          method,
          body: method === "POST" ? { label: "Escalate" } : undefined,
        },
        ENV_ON,
      );
      expect(r.status, `${method} ${path}`).toBe(403);
      expect((await errOf(r)).code, `${method} ${path}`).toBe(
        "insufficient_scope",
      );
    }
  });

  it("prevents scoped PATs from creating/revoking tokens or enabling githubReads", async () => {
    const allScopes = await mintScoped("All six", [...PAT_SCOPES]);
    const createRes = await api(
      app,
      R.tokens,
      allScopes.token,
      { method: "POST", body: { label: "Nested" } },
      ENV_ON,
    );
    expect(createRes.status).toBe(403);
    expect((await errOf(createRes)).code).toBe("insufficient_scope");

    const delRes = await api(
      app,
      R.token(allScopes.id),
      allScopes.token,
      { method: "DELETE" },
      ENV_ON,
    );
    expect(delRes.status).toBe(403);
    expect((await errOf(delRes)).code).toBe("insufficient_scope");

    const ghRes = await api(
      app,
      R.token(allScopes.id),
      owner.cookie,
      { method: "PATCH", body: { githubReads: true } },
      ENV_ON,
    );
    expect(ghRes.status).toBe(400);
  });

  it("keeps enforcing scoped PAT restrictions even after auth.scoped_pats is turned off", async () => {
    const readPat = await mintScoped("Persists off", ["artifacts:read"]);
    const okRes = await api(
      app,
      R.artifact(artifactId),
      readPat.token,
      { method: "GET" },
      ENV_OFF,
    );
    expect(okRes.status).toBe(200);
    const denied = await api(
      app,
      R.artifacts,
      readPat.token,
      {
        method: "POST",
        body: { title: "No", format: "markdown", content: "x" },
      },
      ENV_OFF,
    );
    expect(denied.status).toBe(403);
    expect((await errOf(denied)).code).toBe("insufficient_scope");
  });

  it("rejects expired PATs immediately with 401 on REST and MCP", async () => {
    const pat = await mintScoped("Expires soon", ["artifacts:read"], {
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await env.DB.prepare("update tokens set expires_at = ? where id = ?")
      .bind(Date.now() - 1000, pat.id)
      .run();
    expect(
      (await api(app, R.me, pat.token, { method: "GET" }, ENV_ON)).status,
    ).toBe(401);
    expect(
      (
        await api(
          app,
          R.artifact(artifactId),
          pat.token,
          { method: "GET" },
          ENV_ON,
        )
      ).status,
    ).toBe(404);
    const mcpRes = await mcpPost(pat.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "get_artifact", arguments: { id: artifactId } },
    });
    expect(mcpRes.status).toBe(401);
  });

  it("enforces MCP tools/list filtering and tools/call 403 insufficient_scope", async () => {
    const readPat = await mintScoped("MCP read", ["artifacts:read"]);
    const listRes = await mcpPost(readPat.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    expect(listRes.status).toBe(200);
    const listJson = await readMcpJson(listRes);
    const names = (
      (listJson.result as { tools: { name: string }[] }).tools ?? []
    ).map((t) => t.name);
    expect(names).toContain("get_artifact");
    expect(names).not.toContain("publish_artifact");
    expect(names).not.toContain("add_comment");
    expect(names).not.toContain("bus_role_propose");

    const denied = await mcpPost(readPat.token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "publish_artifact",
        arguments: { title: "No", format: "markdown", content: "x" },
      },
    });
    expect(denied.status).toBe(403);
    expect(
      ((await denied.json()) as { error: { code: string } }).error.code,
    ).toBe("insufficient_scope");

    const busPat = await mintScoped("MCP bus", ["bus:send"]);
    const busDenied = await mcpPost(busPat.token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_artifact", arguments: { id: artifactId } },
    });
    expect(busDenied.status).toBe(403);
  });

  it("keeps legacy full PATs (scopes=NULL) working with full access", async () => {
    const fullRes = await api(
      app,
      R.tokens,
      owner.cookie,
      { method: "POST", body: { label: "Legacy full" } },
      ENV_ON,
    );
    expect(fullRes.status).toBe(201);
    const full = TokenCreatedSchema.parse(await fullRes.json());
    expect(full.scope).toBe("full");
    expect(full.scopes).toBeUndefined();
    expect(
      (
        await api(
          app,
          R.artifact(artifactId),
          full.token,
          { method: "GET" },
          ENV_ON,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await api(
          app,
          R.artifacts,
          full.token,
          {
            method: "POST",
            body: { title: "Legacy write", format: "markdown", content: "ok" },
          },
          ENV_ON,
        )
      ).status,
    ).toBe(201);
  });

  it("R2 #1: blocks /memory/mcp initialize for PATs without memory scopes and hides L0 instructions for memory:write-only", async () => {
    const busPat = await mintScoped("Bus no memory", ["bus:send"]);
    const artPat = await mintScoped("Art no memory", ["artifacts:read"]);
    const writeOnlyMem = await mintScoped("Only mem write", ["memory:write"]);
    const readMem = await mintScoped("Mem read", ["memory:read"]);

    // Seed an L0 always-on memory note via a legacy full PAT on /memory/mcp.
    const fullRes = await api(
      app,
      R.tokens,
      owner.cookie,
      { method: "POST", body: { label: "Legacy mem seed" } },
      ENV_ON,
    );
    const full = TokenCreatedSchema.parse(await fullRes.json());
    const seedRes = await mcpPost(
      full.token,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "save_memory",
          arguments: {
            title: "R2 Secret Rule",
            summary: "ULTRA_SECRET_L0_MARKER_5782",
            body: "ULTRA_SECRET_L0_MARKER_5782",
          },
        },
      },
      "/memory/mcp",
    );
    expect(seedRes.status).toBe(200);
    const seedJson = await readMcpJson(seedRes);
    expect((seedJson.result as { isError?: boolean }).isError).toBeFalsy();
    const seededId =
      (seedJson.result as { structuredContent?: { id?: string } })
        .structuredContent?.id ?? "";
    expect(seededId).toBeTruthy();
    // Promote the seeded note to confirmed always-on L0 in memory_meta.
    // (POST /memory-always-on opens an Ask confirmation card rather than flipping directly.)
    await env.DB.prepare(
      "update memory_meta set always_on = 1, always_on_version = (select current_version from artifacts where id = ?1), always_on_title = (select title from artifacts where id = ?1), always_on_chars = 45 where artifact_id = ?1",
    )
      .bind(seededId)
      .run();

    // Non-memory scoped PATs get 403 insufficient_scope on initialize.
    for (const tok of [busPat.token, artPat.token]) {
      const initRes = await mcpPost(
        tok,
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
          },
        },
        "/memory/mcp",
      );
      expect(initRes.status).toBe(403);
      expect(
        ((await initRes.json()) as { error: { code: string } }).error.code,
      ).toBe("insufficient_scope");
    }

    // memory:write-only PAT can initialize, but receives NO L0 always-on rules.
    const writeInit = await mcpPost(
      writeOnlyMem.token,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0" },
        },
      },
      "/memory/mcp",
    );
    expect(writeInit.status).toBe(200);
    const writeInitJson = await readMcpJson(writeInit);
    expect(
      (writeInitJson.result as { instructions?: string }).instructions ?? "",
    ).not.toContain("ULTRA_SECRET_L0_MARKER_5782");

    // memory:read PAT DOES receive the L0 always-on rule.
    const readInit = await mcpPost(
      readMem.token,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0" },
        },
      },
      "/memory/mcp",
    );
    expect(readInit.status).toBe(200);
    const readInitJson = await readMcpJson(readInit);
    expect(
      (readInitJson.result as { instructions?: string }).instructions ?? "",
    ).toContain("R2 Secret Rule");
  });

  it("R2 #2: prevents memory:read-only PAT on main /mcp from reading private workspace artifacts", async () => {
    const memOnly = await mintScoped("Mem read only", ["memory:read"]);
    const memAndArt = await mintScoped("Mem and art read", [
      "memory:read",
      "artifacts:read",
    ]);

    const readDenied = await mcpPost(memOnly.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "memory_read",
        arguments: { kind: "artifact", id: artifactId },
      },
    });
    const readDeniedJson = await readMcpJson(readDenied);
    const deniedResult = readDeniedJson.result as { isError?: boolean };
    expect(deniedResult.isError).toBe(true);

    const searchRes = await mcpPost(memOnly.token, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "memory_search",
        arguments: { query: "hello scoped world" },
      },
    });
    const searchJson = await readMcpJson(searchRes);
    const searchText = JSON.stringify(searchJson);
    expect(searchText).not.toContain(artifactId);

    const allowedRead = await mcpPost(memAndArt.token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "memory_read",
        arguments: { kind: "artifact", id: artifactId },
      },
    });
    const allowedJson = await readMcpJson(allowedRead);
    expect((allowedJson.result as { isError?: boolean }).isError).toBeFalsy();
    expect(JSON.stringify(allowedJson)).toContain("hello scoped world");
  });

  it("R2 #3: allows memory:write scoped PAT to save/forget memory and enforces mid-flight expires_at", async () => {
    const memWrite = await mintScoped("Mem writer", ["memory:write"], {
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const memRead = await mintScoped("Mem reader", ["memory:read"]);

    // memory:read cannot save_memory (403 insufficient_scope).
    const readSave = await mcpPost(
      memRead.token,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "save_memory",
          arguments: {
            key: "r2-blocked-key",
            title: "Blocked",
            content: "nope",
          },
        },
      },
      "/memory/mcp",
    );
    expect(readSave.status).toBe(403);

    // memory:write CAN save_memory and forget_memory end-to-end!
    const saveRes = await mcpPost(
      memWrite.token,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "save_memory",
          arguments: {
            title: "Deployment cadence",
            summary: "saved via scoped memory:write",
            body: "saved via scoped memory:write",
            confirmNew: true,
          },
        },
      },
      "/memory/mcp",
    );
    expect(saveRes.status).toBe(200);
    const saveJson = await readMcpJson(saveRes);
    expect(
      (saveJson.result as { isError?: boolean }).isError,
      JSON.stringify(saveJson),
    ).toBeFalsy();
    const savedId =
      (saveJson.result as { structuredContent?: { id?: string } })
        .structuredContent?.id ?? "";
    expect(savedId).toBeTruthy();

    const forgetRes = await mcpPost(
      memWrite.token,
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "forget_memory",
          arguments: { id: savedId, expectedVersion: 1 },
        },
      },
      "/memory/mcp",
    );
    expect(forgetRes.status).toBe(200);
    const forgetJson = await readMcpJson(forgetRes);
    expect((forgetJson.result as { isError?: boolean }).isError).toBeFalsy();

    // Mid-flight expiry check in memory-auth.ts SQL guard & verifyMemoryCredential.
    const { memoryReadCredentialGuardSql, verifyMemoryWriteCredential } =
      await import("../src/mcp/memory-auth.js");
    const patCred = {
      kind: "pat" as const,
      tokenId: memWrite.id,
      scope: "read" as const,
      scopes: ["memory:write"] as const,
    };
    const guard = memoryReadCredentialGuardSql(ENV_ON, owner.userId, patCred);
    expect(guard.sql).toContain("expires_at");
    await env.DB.prepare("update tokens set expires_at = ? where id = ?")
      .bind(Date.now() - 1000, memWrite.id)
      .run();
    await expect(
      verifyMemoryWriteCredential(ENV_ON, owner.userId, patCred),
    ).rejects.toThrow(/revoked or expired/i);
  });

  it("R2 #4: blocks artifacts:write from changing visibility, capabilities, dataWriters, or moving spaces", async () => {
    const writePat = await mintScoped("Narrow write", ["artifacts:write"]);

    // Non-private visibility on create refused with 403 insufficient_scope.
    const pubCreate = await api(
      app,
      R.artifacts,
      writePat.token,
      {
        method: "POST",
        body: {
          title: "No public",
          format: "markdown",
          content: "x",
          visibility: "public",
        },
      },
      ENV_ON,
    );
    expect(pubCreate.status).toBe(403);
    expect((await errOf(pubCreate)).code).toBe("insufficient_scope");

    // Visibility, capabilities, dataWriters, allowAnonymousWrites on PATCH refused.
    for (const body of [
      { visibility: "public" },
      { capabilities: { db: true } },
      { dataWriters: "editors" },
      { allowAnonymousWrites: true },
    ]) {
      const r = await api(
        app,
        R.artifact(artifactId),
        writePat.token,
        { method: "PATCH", body },
        ENV_ON,
      );
      expect(r.status).toBe(403);
      expect((await errOf(r)).code).toBe("insufficient_scope");
    }

    // POST /versions with visibility refused.
    const verRes = await api(
      app,
      `${R.artifact(artifactId)}/versions`,
      writePat.token,
      {
        method: "POST",
        body: { format: "markdown", content: "v2", visibility: "public" },
      },
      ENV_ON,
    );
    expect(verRes.status).toBe(403);
    expect((await errOf(verRes)).code).toBe("insufficient_scope");

    // POST /move removed from ARTIFACTS_WRITE_ROUTES (403 insufficient_scope).
    const moveRes = await api(
      app,
      `${R.artifact(artifactId)}/move`,
      writePat.token,
      { method: "POST", body: { spaceId: "some-space" } },
      ENV_ON,
    );
    expect(moveRes.status).toBe(403);
    expect((await errOf(moveRes)).code).toBe("insufficient_scope");

    // MCP publish_artifact settings-only visibility escalation refused.
    const mcpPub = await mcpPost(writePat.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "publish_artifact",
        arguments: { id: artifactId, visibility: "public" },
      },
    });
    const mcpPubJson = await readMcpJson(mcpPub);
    expect((mcpPubJson.result as { isError?: boolean }).isError).toBe(true);
    expect(JSON.stringify(mcpPubJson)).toContain("insufficient_scope");
  });

  it("R2 #6: excludes expired tokens from the MAX_ACTIVE = 50 cap", async () => {
    const capOwner = await mk("cap-owner", "owner");
    const pastMs = Date.now() - 60_000;
    const stmts = Array.from({ length: 50 }, (_, i) =>
      env.DB.prepare(
        "insert into tokens (id, user_id, label, token_hash, created_at, scope, expires_at) values (?1, ?2, ?3, ?4, ?5, 'read', ?6)",
      ).bind(
        newId(),
        capOwner.userId,
        `Expired ${i}`,
        `hash-exp-${tag}-${i}`,
        pastMs - 10_000,
        pastMs,
      ),
    );
    await env.DB.batch(stmts);
    const created = await api(
      app,
      R.tokens,
      capOwner.cookie,
      {
        method: "POST",
        body: { label: "Fresh after expired", scopes: ["artifacts:read"] },
      },
      ENV_ON,
    );
    expect(created.status).toBe(201);
  });
});
