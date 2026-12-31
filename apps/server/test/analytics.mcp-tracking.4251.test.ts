// #4251: privacy-safe server-side PostHog MCP tracking across /mcp and /memory/mcp
// behind Quonfig flag `analytics.mcp_tracking` (default false in prod).
// Zero sleeps: deterministic execution with waitOnExecutionContext / explicit waitUntil.
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { LINK_KIND_HEADER, newMachineToken } from "@oa/bus-protocol";
import {
  ANALYTICS_MCP_TRACKING_FLAG,
  DEFAULT_RUNTIME_FLAGS,
  MCP_PATH,
  MEMORY_MCP_PATH,
  newId,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import { resetFlagsMemoryCache, runtimeFlags } from "../src/flags/index.js";
import worker from "../src/index.js";
import {
  authKindOf,
  detectMcpClientProduct,
  errorCodeFromThrown,
  errorCodeFromToolResult,
  instrumentMcpServer,
  trackPreDispatchMcpRejection,
} from "../src/mcp/analytics.js";
import * as analyticsService from "../src/services/analytics.js";
import {
  isTrackableMember,
  MCP_CLIENT_PRODUCTS,
  MCP_ERROR_CODES,
  mcpTrackingOn,
  memberDistinctId,
  normalizeMcpClientProduct,
  normalizeMcpDurationMs,
  normalizeMcpErrorCode,
  normalizeMcpProtocolVersion,
  normalizeMcpToolName,
  resetAnalyticsMemo,
  trackMcpSessionInitialized,
  trackMcpToolCalled,
} from "../src/services/analytics.js";
import { login } from "./helpers.js";
import { MCP_URL, MEMORY_URL, memoryToken, oauthToken } from "./mcp-helpers.js";

const tag = newId().slice(0, 6).toLowerCase();

const hostedEnv = (over: Partial<Env> = {}) =>
  ({
    ...env,
    HOSTED: "1",
    POSTHOG_KEY: "phc_test_mcp",
    INSTALL_ID: "inst-mcp-4251",
    ...over,
  }) as Env;

const trackedEnv = (over: Partial<Env> = {}) =>
  hostedEnv({
    FLAG_OVERRIDES: `${ANALYTICS_MCP_TRACKING_FLAG}=1`,
    ...over,
  });

const fetchSpy = vi.fn();
let held: Promise<unknown>[] = [];
const fakeCtx = { waitUntil: (p: Promise<unknown>) => void held.push(p) };
const flushFakeCtx = async () => {
  await Promise.all(held);
  held = [];
};

const posthogCalls = () =>
  fetchSpy.mock.calls.filter(([url]) =>
    String(url).includes("posthog.com/capture/"),
  );

type CapturedEvent = {
  api_key: string;
  event: string;
  distinct_id: string;
  properties: Record<string, unknown>;
};

const posthogBodies = (): CapturedEvent[] =>
  posthogCalls().map(([, init]) => JSON.parse(String(init.body)));

const mcpEvents = () =>
  posthogBodies().filter(
    (b) =>
      b.event === "mcp_tool_called" || b.event === "mcp_session_initialized",
  );

function rpcReq(
  url: string,
  token: string,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...extraHeaders,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
  });
}

function rpcBatchReq(
  url: string,
  token: string,
  bodies: Array<Record<string, unknown>>,
  extraHeaders: Record<string, string> = {},
): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...extraHeaders,
    },
    body: JSON.stringify(
      bodies.map((b, i) => ({ jsonrpc: "2.0", id: i + 1, ...b })),
    ),
  });
}

/**
 * Calls the Worker for an MCP request, drains the response stream so the
 * Streamable HTTP handler finishes and registers its `ctx.waitUntil(...)`
 * PostHog work, and then awaits `waitOnExecutionContext(ctx)`.
 */
async function callMcpRpc(
  req: Request,
  e: Env,
): Promise<{ status: number; text: string }> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(req as never, e as never, ctx as never);
  const text = await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, text };
}

async function createMachineToken(userId: string, label: string) {
  const rawToken = newMachineToken();
  const hashBuf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(rawToken),
  );
  const tokenHash = [...new Uint8Array(hashBuf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  await env.DB.prepare(
    "insert into bus_machines (id, user_id, label, token_hash, created_at) values (?1, ?2, ?3, ?4, ?5)",
  )
    .bind(newId(), userId, label, tokenHash, Date.now())
    .run();
  return rawToken;
}

beforeEach(async () => {
  held = [];
  fetchSpy.mockReset();
  fetchSpy.mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchSpy);
  resetAnalyticsMemo();
  await env.DB.prepare(
    "delete from settings where key like 'analytics:%'",
  ).run();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("MCP analytics strict privacy allowlists (#4251)", () => {
  it("mcpTrackingOn requires BOTH analyticsOn(env) and analytics.mcp_tracking flag", () => {
    const onFlags = {
      ...DEFAULT_RUNTIME_FLAGS,
      [ANALYTICS_MCP_TRACKING_FLAG]: true,
    };
    const offFlags = { ...DEFAULT_RUNTIME_FLAGS };
    expect(mcpTrackingOn(hostedEnv(), onFlags)).toBe(true);
    expect(mcpTrackingOn(hostedEnv(), offFlags)).toBe(false);
    expect(mcpTrackingOn(hostedEnv(), undefined)).toBe(false);
    expect(mcpTrackingOn(hostedEnv({ HOSTED: undefined }), onFlags)).toBe(
      false,
    );
    expect(mcpTrackingOn(hostedEnv({ POSTHOG_KEY: undefined }), onFlags)).toBe(
      false,
    );
    expect(mcpTrackingOn(hostedEnv({ POSTHOG_KEY: "   " }), onFlags)).toBe(
      false,
    );
    expect(mcpTrackingOn(hostedEnv({ INSTALL_ID: "" }), onFlags)).toBe(false);
  });

  it("normalizeMcpToolName allowlists registered tools per endpoint and normalizes unknown names", () => {
    expect(normalizeMcpToolName("publish_artifact", MCP_PATH)).toBe(
      "publish_artifact",
    );
    expect(normalizeMcpToolName("memory_search", MCP_PATH)).toBe(
      "memory_search",
    );
    expect(normalizeMcpToolName("save_memory", MCP_PATH)).toBe("save_memory");
    expect(normalizeMcpToolName("save_memory", MEMORY_MCP_PATH)).toBe(
      "save_memory",
    );
    expect(normalizeMcpToolName("load_memory", MEMORY_MCP_PATH)).toBe(
      "load_memory",
    );
    expect(normalizeMcpToolName("publish_artifact", MEMORY_MCP_PATH)).toBe(
      "unknown",
    );
    expect(normalizeMcpToolName("secret_tool_alice@corp.com", MCP_PATH)).toBe(
      "unknown",
    );
    expect(normalizeMcpToolName("", MCP_PATH)).toBe("unknown");
    expect(normalizeMcpToolName(undefined, MCP_PATH)).toBe("unknown");
  });

  it("normalizeMcpErrorCode only ever returns fixed enum values, never raw text", () => {
    for (const code of MCP_ERROR_CODES) {
      expect(normalizeMcpErrorCode(code)).toBe(code);
    }
    expect(normalizeMcpErrorCode("insufficient_scope")).toBe("forbidden");
    expect(normalizeMcpErrorCode("version_conflict")).toBe("conflict");
    expect(normalizeMcpErrorCode("similar_exists")).toBe("conflict");
    expect(normalizeMcpErrorCode("bad_request")).toBe("invalid_input");
    expect(normalizeMcpErrorCode("too_large")).toBe("invalid_input");
    expect(normalizeMcpErrorCode("reauth_required")).toBe("unauthorized");
    expect(normalizeMcpErrorCode("quota_exceeded")).toBe("internal");
    expect(normalizeMcpErrorCode("storage_unavailable")).toBe("internal");
    expect(normalizeMcpErrorCode("not_linked")).toBe("internal");
    expect(normalizeMcpErrorCode("rate_limited")).toBe("rate_limited");
    expect(normalizeMcpErrorCode("not_found")).toBe("not_found");
    expect(
      normalizeMcpErrorCode("SQLITE_ERROR: secret user bob@acme.com"),
    ).toBe("unknown");
    expect(normalizeMcpErrorCode("toString")).toBe("unknown");
    expect(normalizeMcpErrorCode(null)).toBe("unknown");
  });

  it("normalizeMcpClientProduct maps every known product bucket and sends freeform strings to other", () => {
    for (const p of MCP_CLIENT_PRODUCTS) {
      expect(normalizeMcpClientProduct(p)).toBe(p);
    }
    expect(normalizeMcpClientProduct("Claude Code")).toBe("claude_code");
    expect(normalizeMcpClientProduct("claude-code")).toBe("claude_code");
    expect(normalizeMcpClientProduct("Claude Desktop")).toBe("claude_desktop");
    expect(normalizeMcpClientProduct("claude-ai")).toBe("claude_desktop");
    expect(normalizeMcpClientProduct("codex-mcp-client")).toBe("codex");
    expect(normalizeMcpClientProduct("Google Antigravity")).toBe("antigravity");
    expect(normalizeMcpClientProduct("agy")).toBe("antigravity");
    expect(normalizeMcpClientProduct("cursor-vscode")).toBe("cursor");
    expect(normalizeMcpClientProduct("opencode")).toBe("opencode");
    expect(normalizeMcpClientProduct("FreeHand")).toBe("freehand");
    expect(normalizeMcpClientProduct("T3 Code")).toBe("t3_code");
    expect(normalizeMcpClientProduct("t3-code")).toBe("t3_code");
    expect(normalizeMcpClientProduct("pi")).toBe("pi");
    expect(normalizeMcpClientProduct("pi-mcp-adapter")).toBe("pi");
    expect(normalizeMcpClientProduct("Hermes")).toBe("hermes");
    expect(normalizeMcpClientProduct("Orca")).toBe("orca");
    expect(normalizeMcpClientProduct("orca-ide")).toBe("orca");
    expect(normalizeMcpClientProduct("orchestrator")).toBe("other");
    // Unrelated words containing "pi" or arbitrary PII must map to "other".
    expect(normalizeMcpClientProduct("api-client")).toBe("other");
    expect(normalizeMcpClientProduct("copilot")).toBe("other");
    expect(
      normalizeMcpClientProduct("Alice's Secret Internal Tool <a@b.com>"),
    ).toBe("other");
    expect(normalizeMcpClientProduct(undefined)).toBe("other");
  });

  it("normalizeMcpProtocolVersion and normalizeMcpDurationMs enforce strict formats", () => {
    expect(normalizeMcpProtocolVersion("2025-06-18")).toBe("2025-06-18");
    expect(normalizeMcpProtocolVersion("2025-11-25")).toBe("2025-11-25");
    expect(normalizeMcpProtocolVersion("2026-07-28")).toBe("2026-07-28");
    expect(normalizeMcpProtocolVersion(" 2025-11-25 ")).toBe("other");
    expect(normalizeMcpProtocolVersion("\t2025-11-25")).toBe("other");
    expect(normalizeMcpProtocolVersion("2025-11-25\n")).toBe("other");
    expect(normalizeMcpProtocolVersion("2025-6-18")).toBe("other");
    expect(normalizeMcpProtocolVersion("2025-06-18; evil")).toBe("other");
    expect(normalizeMcpProtocolVersion("not-a-version")).toBe("other");
    expect(normalizeMcpProtocolVersion(null)).toBe("other");

    expect(normalizeMcpDurationMs(12.6)).toBe(13);
    expect(normalizeMcpDurationMs(0)).toBe(0);
    expect(normalizeMcpDurationMs(-5)).toBe(0);
    expect(normalizeMcpDurationMs(Number.NaN)).toBe(0);
    expect(normalizeMcpDurationMs(Number.POSITIVE_INFINITY)).toBe(0);
  });

  it("detectMcpClientProduct ignores user-chosen PAT/machine labels and reads _meta, clientInfo, OAuth, linkKind", () => {
    expect(
      detectMcpClientProduct({
        agent: {
          name: "Claude Code personal token",
          version: null,
          via: { kind: "token", id: "tok1" },
        },
      }),
    ).toBe("other");
    expect(
      detectMcpClientProduct({
        agent: {
          name: "Claude Code",
          version: null,
          via: { kind: "grant", id: "g1" },
        },
      }),
    ).toBe("claude_code");
    expect(
      detectMcpClientProduct({
        meta: { "antigravity.google/conversation_id": "conv-1" },
      }),
    ).toBe("antigravity");
    expect(
      detectMcpClientProduct({
        meta: { "ai.opencode/sessionID": "sess-1" },
      }),
    ).toBe("opencode");
    expect(detectMcpClientProduct({ linkKind: "hermes" })).toBe("hermes");
    expect(authKindOf({ kind: "machine", machineId: "m1" })).toBe(
      "linked_proxy",
    );
    expect(authKindOf({ kind: "pat", tokenId: "t1", scope: "full" })).toBe(
      "pat",
    );
    expect(
      authKindOf({
        kind: "oauth_grant",
        grantId: "g1",
        tokenId: "t1",
        expiresAt: null,
      }),
    ).toBe("oauth");
    expect(
      errorCodeFromToolResult({
        isError: true,
        content: [
          {
            type: "text",
            text: "Input validation error: Invalid arguments for tool publish_artifact: secret",
          },
        ],
      }),
    ).toBe("invalid_input");
    expect(
      errorCodeFromThrown({ code: -32602, message: "Tool secret_x not found" }),
    ).toBe("not_found");
    expect(
      errorCodeFromThrown({
        code: -32602,
        message: "Tool publish_artifact disabled",
      }),
    ).toBe("forbidden");
  });

  it("fails closed: raw send helpers are unexported and track helpers require flag ON, callable ctx.waitUntil, valid non-guest role, and non-empty userId", async () => {
    expect("sendMcpToolCalled" in analyticsService).toBe(false);
    expect("sendMcpSessionInitialized" in analyticsService).toBe(false);

    const onFlags = {
      ...DEFAULT_RUNTIME_FLAGS,
      [ANALYTICS_MCP_TRACKING_FLAG]: true,
    };
    const offFlags = { ...DEFAULT_RUNTIME_FLAGS };
    const badCtx = { waitUntil: "nope" } as unknown as typeof fakeCtx;

    // Flag OFF / undefined -> fail closed.
    trackMcpToolCalled(
      hostedEnv(),
      offFlags,
      {
        userId: "member-flag-off",
        userRole: "member",
        endpoint: MCP_PATH,
        toolName: "list_artifacts",
        status: "ok",
        durationMs: 5,
        clientProduct: "codex",
        authKind: "pat",
      },
      fakeCtx,
    );
    trackMcpToolCalled(
      hostedEnv(),
      undefined,
      {
        userId: "member-flag-undef",
        userRole: "member",
        endpoint: MCP_PATH,
        toolName: "list_artifacts",
        status: "ok",
        durationMs: 5,
        clientProduct: "codex",
        authKind: "pat",
      },
      fakeCtx,
    );
    trackMcpSessionInitialized(
      hostedEnv(),
      offFlags,
      {
        userId: "member-flag-off",
        userRole: "member",
        endpoint: MCP_PATH,
        clientProduct: "codex",
        protocolVersion: "2025-06-18",
        authKind: "pat",
      },
      fakeCtx,
    );
    trackMcpSessionInitialized(
      hostedEnv(),
      undefined,
      {
        userId: "member-flag-undef",
        userRole: "member",
        endpoint: MEMORY_MCP_PATH,
        clientProduct: "codex",
        protocolVersion: "2025-06-18",
        authKind: "oauth",
      },
      fakeCtx,
    );

    // Missing ctx or non-callable ctx.waitUntil -> fail closed, never fire-and-forget.
    trackMcpToolCalled(hostedEnv(), onFlags, {
      userId: "member-no-ctx",
      userRole: "member",
      endpoint: MCP_PATH,
      toolName: "list_artifacts",
      status: "ok",
      durationMs: 5,
      clientProduct: "codex",
      authKind: "pat",
    });
    trackMcpToolCalled(
      hostedEnv(),
      onFlags,
      {
        userId: "member-bad-ctx",
        userRole: "member",
        endpoint: MCP_PATH,
        toolName: "list_artifacts",
        status: "ok",
        durationMs: 5,
        clientProduct: "codex",
        authKind: "pat",
      },
      badCtx,
    );
    trackMcpSessionInitialized(hostedEnv(), onFlags, {
      userId: "member-no-ctx",
      userRole: "member",
      endpoint: MEMORY_MCP_PATH,
      clientProduct: "codex",
      protocolVersion: "2026-07-28",
      authKind: "oauth",
    });
    trackMcpSessionInitialized(
      hostedEnv(),
      onFlags,
      {
        userId: "member-bad-ctx",
        userRole: "member",
        endpoint: MEMORY_MCP_PATH,
        clientProduct: "codex",
        protocolVersion: "2026-07-28",
        authKind: "oauth",
      },
      badCtx,
    );

    // Guest, missing, or invalid role -> fail closed.
    trackMcpToolCalled(
      hostedEnv(),
      onFlags,
      {
        userId: "guest-user-1",
        userRole: "guest",
        endpoint: MCP_PATH,
        toolName: "list_artifacts",
        status: "ok",
        durationMs: 10,
        clientProduct: "claude_code",
        authKind: "pat",
      },
      fakeCtx,
    );
    trackMcpToolCalled(
      hostedEnv(),
      onFlags,
      {
        userId: "missing-role-user",
        endpoint: MCP_PATH,
        toolName: "list_artifacts",
        status: "ok",
        durationMs: 10,
        clientProduct: "claude_code",
        authKind: "pat",
      },
      fakeCtx,
    );
    trackMcpToolCalled(
      hostedEnv(),
      onFlags,
      {
        userId: "invalid-role-user",
        userRole: "unknown_role" as never,
        endpoint: MCP_PATH,
        toolName: "list_artifacts",
        status: "ok",
        durationMs: 10,
        clientProduct: "claude_code",
        authKind: "pat",
      },
      fakeCtx,
    );
    trackMcpSessionInitialized(
      hostedEnv(),
      onFlags,
      {
        userId: "guest-user-2",
        userRole: "guest",
        endpoint: MEMORY_MCP_PATH,
        clientProduct: "codex",
        protocolVersion: "2025-06-18",
        authKind: "oauth",
      },
      fakeCtx,
    );
    trackMcpSessionInitialized(
      hostedEnv(),
      onFlags,
      {
        userId: "missing-role-init",
        endpoint: MCP_PATH,
        clientProduct: "claude_code",
        protocolVersion: "2025-06-18",
        authKind: "pat",
      },
      fakeCtx,
    );
    trackMcpSessionInitialized(
      hostedEnv(),
      onFlags,
      {
        userId: "invalid-role-init",
        userRole: "unknown_role" as never,
        endpoint: MCP_PATH,
        clientProduct: "claude_code",
        protocolVersion: "2025-06-18",
        authKind: "pat",
      },
      fakeCtx,
    );

    // Empty or whitespace-only userId -> fail closed.
    trackMcpToolCalled(
      hostedEnv(),
      onFlags,
      {
        userId: "",
        userRole: "member",
        endpoint: MCP_PATH,
        toolName: "list_artifacts",
        status: "ok",
        durationMs: 5,
        clientProduct: "claude_code",
        authKind: "pat",
      },
      fakeCtx,
    );
    trackMcpToolCalled(
      hostedEnv(),
      onFlags,
      {
        userId: "   ",
        userRole: "admin",
        endpoint: MCP_PATH,
        toolName: "list_artifacts",
        status: "ok",
        durationMs: 5,
        clientProduct: "claude_code",
        authKind: "pat",
      },
      fakeCtx,
    );
    trackMcpSessionInitialized(
      hostedEnv(),
      onFlags,
      {
        userId: "",
        userRole: "member",
        endpoint: MCP_PATH,
        clientProduct: "claude_code",
        protocolVersion: "2025-06-18",
        authKind: "pat",
      },
      fakeCtx,
    );
    trackMcpSessionInitialized(
      hostedEnv(),
      onFlags,
      {
        userId: "   ",
        userRole: "owner",
        endpoint: MCP_PATH,
        clientProduct: "claude_code",
        protocolVersion: "2025-06-18",
        authKind: "pat",
      },
      fakeCtx,
    );

    await flushFakeCtx();
    await Promise.resolve();
    expect(held).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Positive control: explicit allowlisted non-guest roles (owner/admin/member)
    // + flag ON + callable ctx.waitUntil emit via ctx.waitUntil.
    trackMcpToolCalled(
      hostedEnv(),
      onFlags,
      {
        userId: "member-ok-1",
        userRole: "member",
        endpoint: MCP_PATH,
        toolName: "list_artifacts",
        status: "ok",
        durationMs: 5,
        clientProduct: "claude_code",
        authKind: "pat",
      },
      fakeCtx,
    );
    trackMcpToolCalled(
      hostedEnv(),
      onFlags,
      {
        userId: "admin-ok-1",
        userRole: "admin",
        endpoint: MCP_PATH,
        toolName: "list_artifacts",
        status: "ok",
        durationMs: 5,
        clientProduct: "claude_code",
        authKind: "pat",
      },
      fakeCtx,
    );
    trackMcpSessionInitialized(
      hostedEnv(),
      onFlags,
      {
        userId: "owner-ok-1",
        userRole: "owner",
        endpoint: MEMORY_MCP_PATH,
        clientProduct: "codex",
        protocolVersion: "2026-07-28",
        authKind: "oauth",
      },
      fakeCtx,
    );
    expect(held).toHaveLength(3);
    await flushFakeCtx();
    expect(mcpEvents()).toHaveLength(3);
  });

  it("unknown role returns immediately in instrumentMcpServer (no tools/call wrap) and trackPreDispatchMcpRejection (no req.clone().json())", async () => {
    const onFlags = {
      ...DEFAULT_RUNTIME_FLAGS,
      [ANALYTICS_MCP_TRACKING_FLAG]: true,
    };
    const unknownRole = "custom" as never;
    expect(isTrackableMember("user-custom-1", unknownRole)).toBe(false);
    expect(isTrackableMember("user-member-1", "member")).toBe(true);

    const origCall = vi.fn(async () => ({ content: [] }));
    const origInit = vi.fn(async () => ({}));
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>([
      ["tools/call", origCall],
      ["initialize", origInit],
    ]);
    const setSpy = vi.spyOn(handlers, "set");
    const fakeServer = {
      server: { _requestHandlers: handlers },
    } as unknown as Parameters<typeof instrumentMcpServer>[0];

    instrumentMcpServer(fakeServer, {
      env: hostedEnv(),
      flags: onFlags,
      endpoint: MCP_PATH,
      user: { id: "user-custom-1", role: unknownRole },
      agent: null,
      exec: fakeCtx,
    });

    expect(handlers.get("tools/call")).toBe(origCall);
    expect(handlers.get("initialize")).toBe(origInit);
    expect(setSpy).not.toHaveBeenCalled();

    const jsonSpy = vi.fn(async () => ({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "publish_artifact", arguments: {} },
    }));
    const cloneSpy = vi.fn(() => ({ json: jsonSpy }));
    const req = {
      method: "POST",
      headers: new Headers(),
      clone: cloneSpy,
    };

    await trackPreDispatchMcpRejection(req, 403, {
      env: hostedEnv(),
      flags: onFlags,
      endpoint: MCP_PATH,
      user: { id: "user-custom-1", role: unknownRole },
      agent: null,
      exec: fakeCtx,
    });
    await trackPreDispatchMcpRejection(req, 400, {
      env: hostedEnv(),
      flags: onFlags,
      endpoint: MCP_PATH,
      user: { id: "user-custom-1", role: unknownRole },
      agent: null,
      exec: fakeCtx,
    });

    expect(cloneSpy).not.toHaveBeenCalled();
    expect(jsonSpy).not.toHaveBeenCalled();
    expect(held).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("MCP PostHog tracking end-to-end across /mcp and /memory/mcp (#4251)", () => {
  it("Flag OFF (default): emits ZERO PostHog MCP calls on /mcp and /memory/mcp initialize & tools/call", async () => {
    const u = await login(`mcp-off-${tag}@x.com`);
    const pat = (await createPat(env, u.userId, "pat-flag-off")).token;
    const e = hostedEnv();
    // Pre-mark one-time activation steps so we can assert zero PostHog calls total.
    for (const step of ["agent_connected", "memory_connected"]) {
      await env.DB.prepare(
        "insert into settings (key, value) values (?1, ?2) on conflict (key) do nothing",
      )
        .bind(`analytics:first:${step}:${u.userId}`, String(Date.now()))
        .run();
    }

    const r1 = await callMcpRpc(
      rpcReq(MCP_URL, pat, {
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "claude-code", version: "1.0.0" },
        },
      }),
      e,
    );
    expect(r1.status).toBe(200);
    const r2 = await callMcpRpc(
      rpcReq(MCP_URL, pat, {
        method: "tools/call",
        params: { name: "list_artifacts", arguments: {} },
      }),
      e,
    );
    expect(r2.status).toBe(200);

    const r3 = await callMcpRpc(
      rpcReq(MEMORY_URL, pat, {
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "codex-mcp-client", version: "0.9.0" },
        },
      }),
      e,
    );
    expect(r3.status).toBe(200);
    const r4 = await callMcpRpc(
      rpcReq(MEMORY_URL, pat, {
        method: "tools/call",
        params: { name: "load_memory", arguments: {} },
      }),
      e,
    );
    expect(r4.status).toBe(200);

    expect(mcpEvents()).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("Self-hosted (HOSTED off or missing POSTHOG_KEY / INSTALL_ID): emits ZERO PostHog calls even with flag ON", async () => {
    const u = await login(`mcp-selfhost-${tag}@x.com`);
    const pat = (await createPat(env, u.userId, "pat-selfhost")).token;

    const disabledEnvs = [
      trackedEnv({ HOSTED: undefined }),
      trackedEnv({ POSTHOG_KEY: undefined }),
      trackedEnv({ POSTHOG_KEY: "   " }),
      trackedEnv({ INSTALL_ID: undefined }),
      trackedEnv({ INSTALL_ID: "" }),
    ];

    for (const e of disabledEnvs) {
      for (const url of [MCP_URL, MEMORY_URL]) {
        const initRes = await callMcpRpc(
          rpcReq(url, pat, {
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "cursor-vscode", version: "1.0.0" },
            },
          }),
          e,
        );
        expect(initRes.status).toBe(200);
        const callRes = await callMcpRpc(
          rpcReq(url, pat, {
            method: "tools/call",
            params: {
              name: url === MCP_URL ? "list_artifacts" : "load_memory",
              arguments: {},
            },
          }),
          e,
        );
        expect(callRes.status).toBe(200);
      }
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("Flag ON + hosted on /mcp (PAT + linked_proxy + OAuth): emits exact allowlisted payloads with zero PII or content leaks", async () => {
    const email = `mcp-track-main-${tag}@secretcorp.test`;
    const u = await login(email);
    await env.DB.prepare(
      "update users set name = 'Alice TopSecret' where id = ?1",
    )
      .bind(u.userId)
      .run();
    const pat = (await createPat(env, u.userId, "Alice Secret PAT Label"))
      .token;
    const e = trackedEnv({ FEATURES: "bus" });
    const expectedDistinctId = await memberDistinctId(e, u.userId);
    expect(expectedDistinctId).toMatch(/^[0-9a-f]{32}$/);
    expect(expectedDistinctId).not.toBe(u.userId);

    // 1. PAT initialize on /mcp
    const initRes = await callMcpRpc(
      rpcReq(MCP_URL, pat, {
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "claude-code", version: "2.1.0" },
        },
      }),
      e,
    );
    expect(initRes.status).toBe(200);

    // 2. PAT tools/call ok (publish_artifact with secret title/content)
    const secretTitle = "CONFIDENTIAL-Q4-ACQUISITION-PLAN";
    const secretContent = "# Top secret merger numbers $999M";
    const pubRes = await callMcpRpc(
      rpcReq(MCP_URL, pat, {
        method: "tools/call",
        params: {
          name: "publish_artifact",
          arguments: {
            title: secretTitle,
            format: "markdown",
            content: secretContent,
          },
          _meta: { "antigravity.google/conversation_id": "conv-secret-123" },
        },
      }),
      e,
    );
    expect(pubRes.status).toBe(200);
    const publishedIdMatch = /"id":"([A-Za-z0-9_-]+)"/.exec(pubRes.text);
    const publishedArtifactId = publishedIdMatch?.[1] ?? "NONE";

    // 3. PAT tools/call error (not_found on nonexistent artifact)
    const missingId = newId();
    const errRes = await callMcpRpc(
      rpcReq(MCP_URL, pat, {
        method: "tools/call",
        params: {
          name: "get_artifact",
          arguments: { id: missingId },
        },
      }),
      e,
    );
    expect(errRes.status).toBe(200);

    // 4. PAT tools/call error (Zod invalid_input)
    const badInputRes = await callMcpRpc(
      rpcReq(MCP_URL, pat, {
        method: "tools/call",
        params: {
          name: "get_artifact",
          arguments: { id: 12345 },
        },
      }),
      e,
    );
    expect(badInputRes.status).toBe(200);

    // 5. Linked proxy (oa_machine_...) on /mcp with X-OA-Agent-Link-Kind
    const machineTok = await createMachineToken(u.userId, "Alice MacBook Pro");
    const proxyRes = await callMcpRpc(
      rpcReq(
        MCP_URL,
        machineTok,
        {
          method: "tools/call",
          params: { name: "list_artifacts", arguments: {} },
        },
        { [LINK_KIND_HEADER]: "codex" },
      ),
      e,
    );
    expect(proxyRes.status).toBe(200);

    // 6. OAuth on /mcp (Claude Desktop)
    const { accessToken: oauthAccess } = await oauthToken(
      email,
      "Claude Desktop",
      u,
      e,
    );
    const oauthCallRes = await callMcpRpc(
      rpcReq(MCP_URL, oauthAccess, {
        method: "tools/call",
        params: { name: "list_artifacts", arguments: {} },
      }),
      e,
    );
    expect(oauthCallRes.status).toBe(200);

    const events = mcpEvents();
    expect(events).toHaveLength(6);

    // Verify PostHog HTTP request shape (no extra headers, exact capture URL)
    for (const [url, init] of posthogCalls()) {
      expect(url).toBe("https://us.i.posthog.com/capture/");
      expect(init.method).toBe("POST");
      expect(Object.keys(init.headers)).toEqual(["content-type"]);
    }

    // Event 0: mcp_session_initialized (PAT)
    expect(events[0].event).toBe("mcp_session_initialized");
    expect(events[0].api_key).toBe("phc_test_mcp");
    expect(events[0].distinct_id).toBe(expectedDistinctId);
    expect(Object.keys(events[0].properties).sort()).toEqual([
      "$geoip_disable",
      "$groups",
      "auth_kind",
      "client_product",
      "endpoint",
      "instance_id",
      "plan",
      "protocol_version",
      "time",
    ]);
    expect(events[0].properties).toMatchObject({
      instance_id: "inst-mcp-4251",
      plan: null,
      $groups: { instance: "inst-mcp-4251" },
      $geoip_disable: true,
      endpoint: "/mcp",
      client_product: "claude_code",
      protocol_version: "2025-06-18",
      auth_kind: "pat",
    });

    // Event 1: mcp_tool_called (ok, publish_artifact via Antigravity _meta)
    expect(events[1].event).toBe("mcp_tool_called");
    expect(events[1].distinct_id).toBe(expectedDistinctId);
    expect("error_code" in events[1].properties).toBe(false);
    expect(Object.keys(events[1].properties).sort()).toEqual([
      "$geoip_disable",
      "$groups",
      "auth_kind",
      "client_product",
      "duration_ms",
      "endpoint",
      "instance_id",
      "plan",
      "status",
      "time",
      "tool_name",
    ]);
    expect(events[1].properties).toMatchObject({
      endpoint: "/mcp",
      tool_name: "publish_artifact",
      status: "ok",
      client_product: "antigravity",
      auth_kind: "pat",
      $geoip_disable: true,
    });
    expect(Number.isInteger(events[1].properties.duration_ms)).toBe(true);
    expect(events[1].properties.duration_ms as number).toBeGreaterThanOrEqual(
      0,
    );

    // Event 2: mcp_tool_called (error: not_found)
    expect(events[2].event).toBe("mcp_tool_called");
    expect(events[2].properties).toMatchObject({
      endpoint: "/mcp",
      tool_name: "get_artifact",
      status: "error",
      error_code: "not_found",
      client_product: "other",
      auth_kind: "pat",
    });

    // Event 3: mcp_tool_called (error: invalid_input)
    expect(events[3].event).toBe("mcp_tool_called");
    expect(events[3].properties).toMatchObject({
      endpoint: "/mcp",
      tool_name: "get_artifact",
      status: "error",
      error_code: "invalid_input",
      auth_kind: "pat",
    });

    // Event 4: mcp_tool_called (linked_proxy / codex)
    expect(events[4].event).toBe("mcp_tool_called");
    expect(events[4].properties).toMatchObject({
      endpoint: "/mcp",
      tool_name: "list_artifacts",
      status: "ok",
      client_product: "codex",
      auth_kind: "linked_proxy",
    });

    // Event 5: mcp_tool_called (oauth / claude_desktop)
    expect(events[5].event).toBe("mcp_tool_called");
    expect(events[5].properties).toMatchObject({
      endpoint: "/mcp",
      tool_name: "list_artifacts",
      status: "ok",
      client_product: "claude_desktop",
      auth_kind: "oauth",
    });

    // Strict zero-PII / zero-content assertion across ALL serialized payloads
    const allRaw = posthogCalls()
      .map(([, init]) => String(init.body))
      .join("\n");
    for (const forbidden of [
      u.userId,
      email,
      "secretcorp",
      "Alice TopSecret",
      "Alice Secret PAT Label",
      "Alice MacBook Pro",
      secretTitle,
      secretContent,
      "$999M",
      publishedArtifactId,
      missingId,
      "conv-secret-123",
      "Invalid arguments",
      "Not found",
    ]) {
      expect(allRaw).not.toContain(forbidden);
    }
    expect(allRaw).not.toMatch(/\$set|"\$ip"|\bip\b|user_agent|user-agent/i);
  });

  it("Flag ON + hosted on /memory/mcp (PAT + OAuth): emits mcp_session_initialized and mcp_tool_called (ok + error) with zero memory content", async () => {
    const email = `mcp-track-mem-${tag}@secretmem.test`;
    const u = await login(email);
    const pat = (await createPat(env, u.userId, "pat-mem")).token;
    const e = trackedEnv({ PLAN: "paid", FEATURES: "spaces" });
    const expectedDistinctId = await memberDistinctId(e, u.userId);

    // 1. PAT initialize on /memory/mcp
    const initRes = await callMcpRpc(
      rpcReq(MEMORY_URL, pat, {
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "opencode", version: "0.5.0" },
        },
      }),
      e,
    );
    expect(initRes.status).toBe(200);

    // 2. PAT save_memory (ok) with sensitive memory content
    const secretMemTitle = "PRIVATE-SALARY-NOTES-2026";
    const secretMemSummary = "Confidential compensation notes";
    const secretMemBody = "Executive bonus details for bob@secretmem.test";
    const saveRes = await callMcpRpc(
      rpcReq(MEMORY_URL, pat, {
        method: "tools/call",
        params: {
          name: "save_memory",
          arguments: {
            title: secretMemTitle,
            summary: secretMemSummary,
            body: secretMemBody,
          },
        },
      }),
      e,
    );
    expect(saveRes.status).toBe(200);

    // 3. PAT forget_memory (error: not_found)
    const missingMemId = newId();
    const forgetRes = await callMcpRpc(
      rpcReq(MEMORY_URL, pat, {
        method: "tools/call",
        params: {
          name: "forget_memory",
          arguments: { id: missingMemId, expectedVersion: 1 },
        },
      }),
      e,
    );
    expect(forgetRes.status).toBe(200);

    // 4. OAuth on /memory/mcp (Cursor)
    const { accessToken: memOAuth } = await memoryToken(email, "Cursor", u, e);
    const loadRes = await callMcpRpc(
      rpcReq(MEMORY_URL, memOAuth, {
        method: "tools/call",
        params: { name: "load_memory", arguments: {} },
      }),
      e,
    );
    expect(loadRes.status).toBe(200);

    const events = mcpEvents();
    expect(events).toHaveLength(4);

    expect(events[0].event).toBe("mcp_session_initialized");
    expect(events[0].distinct_id).toBe(expectedDistinctId);
    expect(events[0].properties).toMatchObject({
      endpoint: "/memory/mcp",
      client_product: "opencode",
      protocol_version: "2025-11-25",
      auth_kind: "pat",
      $geoip_disable: true,
    });

    expect(events[1].event).toBe("mcp_tool_called");
    expect(events[1].properties).toMatchObject({
      endpoint: "/memory/mcp",
      tool_name: "save_memory",
      status: "ok",
      auth_kind: "pat",
    });
    expect("error_code" in events[1].properties).toBe(false);
    expect(Number.isInteger(events[1].properties.duration_ms)).toBe(true);

    expect(events[2].event).toBe("mcp_tool_called");
    expect(events[2].properties).toMatchObject({
      endpoint: "/memory/mcp",
      tool_name: "forget_memory",
      status: "error",
      error_code: "not_found",
      auth_kind: "pat",
    });

    expect(events[3].event).toBe("mcp_tool_called");
    expect(events[3].properties).toMatchObject({
      endpoint: "/memory/mcp",
      tool_name: "load_memory",
      status: "ok",
      client_product: "cursor",
      auth_kind: "oauth",
    });

    const allRaw = posthogCalls()
      .map(([, init]) => String(init.body))
      .join("\n");
    for (const forbidden of [
      u.userId,
      email,
      secretMemTitle,
      secretMemSummary,
      secretMemBody,
      missingMemId,
      "bob@secretmem.test",
    ]) {
      expect(allRaw).not.toContain(forbidden);
    }
  });

  it("normalizes unrecognized tool names to unknown and malformed protocolVersion to other", async () => {
    const u = await login(`mcp-norm-${tag}@x.com`);
    const pat = (await createPat(env, u.userId, "pat-norm")).token;
    const e = trackedEnv();

    const evilProto = "not-a-date-secret@evil.test";
    const initRes = await callMcpRpc(
      rpcReq(MCP_URL, pat, {
        method: "initialize",
        params: {
          protocolVersion: evilProto,
          capabilities: {},
          clientInfo: { name: "custom-secret-agent-corp", version: "9.9.9" },
        },
      }),
      e,
    );
    expect(initRes.status).toBe(200);

    const evilTool = "drop_table_users_secret_tool";
    const callRes = await callMcpRpc(
      rpcReq(MCP_URL, pat, {
        method: "tools/call",
        params: { name: evilTool, arguments: { secret: "top-secret-arg" } },
      }),
      e,
    );
    expect(callRes.status).toBe(200);

    // Also test cross-endpoint tool name on /memory/mcp -> normalized to "unknown"
    const crossRes = await callMcpRpc(
      rpcReq(MEMORY_URL, pat, {
        method: "tools/call",
        params: { name: "publish_artifact", arguments: {} },
      }),
      e,
    );
    expect(crossRes.status).toBe(200);

    const events = mcpEvents();
    expect(events).toHaveLength(3);

    expect(events[0].event).toBe("mcp_session_initialized");
    expect(events[0].properties).toMatchObject({
      endpoint: "/mcp",
      client_product: "other",
      protocol_version: "other",
      auth_kind: "pat",
    });

    expect(events[1].event).toBe("mcp_tool_called");
    expect(events[1].properties).toMatchObject({
      endpoint: "/mcp",
      tool_name: "unknown",
      status: "error",
      error_code: "not_found",
      client_product: "other",
      auth_kind: "pat",
    });

    expect(events[2].event).toBe("mcp_tool_called");
    expect(events[2].properties).toMatchObject({
      endpoint: "/memory/mcp",
      tool_name: "unknown",
      status: "error",
      error_code: "not_found",
      auth_kind: "pat",
    });

    const raw = JSON.stringify(events);
    expect(raw).not.toContain(evilProto);
    expect(raw).not.toContain(evilTool);
    expect(raw).not.toContain("custom-secret-agent-corp");
    expect(raw).not.toContain("top-secret-arg");
    expect(raw).not.toContain("publish_artifact");
  });

  it("slow or failing PostHog capture never blocks or fails the MCP response", async () => {
    const u = await login(`mcp-resilient-${tag}@x.com`);
    const pat = (await createPat(env, u.userId, "pat-resilient")).token;
    const e = trackedEnv();

    // 1. Failing fetch (rejected promise)
    fetchSpy.mockRejectedValueOnce(new Error("posthog down https://x/?k=sec"));
    const res1 = await callMcpRpc(
      rpcReq(MCP_URL, pat, {
        method: "tools/call",
        params: { name: "list_artifacts", arguments: {} },
      }),
      e,
    );
    expect(res1.status).toBe(200);
    expect(res1.text).not.toContain("posthog down");

    // 2. Failing fetch (HTTP 500)
    fetchSpy.mockResolvedValueOnce(new Response("nope", { status: 500 }));
    const res2 = await callMcpRpc(
      rpcReq(MEMORY_URL, pat, {
        method: "tools/call",
        params: { name: "load_memory", arguments: {} },
      }),
      e,
    );
    expect(res2.status).toBe(200);

    // 3. Never-resolving PostHog fetch: worker.fetch must still resolve immediately
    // because PostHog capture runs strictly in ctx.waitUntil(...) and is never awaited inline.
    fetchSpy.mockReturnValue(new Promise(() => {}));
    const ctx = createExecutionContext();
    const res3 = await worker.fetch(
      rpcReq(MCP_URL, pat, {
        method: "tools/call",
        params: { name: "list_artifacts", arguments: {} },
      }) as never,
      e as never,
      ctx as never,
    );
    expect(res3.status).toBe(200);
    const body3 = await res3.text();
    expect(body3).toContain("items");
  });

  it("tracks authenticated pre-dispatch 403 (read-only PAT + mixed batch) and 400 (protocol header/body mismatch) failures without double-emitting", async () => {
    const email = `mcp-predispatch-${tag}@x.com`;
    const u = await login(email);
    const roPat = (await createPat(env, u.userId, "ro-pat-secret", "read"))
      .token;
    const fullPat = (await createPat(env, u.userId, "full-pat", "full")).token;
    const e = trackedEnv();
    const expectedDistinctId = await memberDistinctId(e, u.userId);

    // 1. Read-only PAT single write denied on /mcp (403 -> forbidden)
    const r1 = await callMcpRpc(
      rpcReq(
        MCP_URL,
        roPat,
        {
          method: "tools/call",
          params: {
            name: "publish_artifact",
            arguments: { title: "nope", format: "markdown", content: "secret" },
          },
        },
        { [LINK_KIND_HEADER]: "claude_code" },
      ),
      e,
    );
    expect(r1.status).toBe(403);

    // 2. Read-only PAT single write denied on /memory/mcp (403 -> forbidden)
    const r2 = await callMcpRpc(
      rpcReq(MEMORY_URL, roPat, {
        method: "tools/call",
        params: {
          name: "save_memory",
          arguments: { title: "nope", summary: "s", body: "secret" },
        },
      }),
      e,
    );
    expect(r2.status).toBe(403);

    // 3. Read-only PAT mixed read/write batch on /mcp (403 -> forbidden for each tools/call)
    const r3 = await callMcpRpc(
      rpcBatchReq(MCP_URL, roPat, [
        {
          method: "tools/call",
          params: { name: "list_artifacts", arguments: {} },
        },
        {
          method: "tools/call",
          params: {
            name: "publish_artifact",
            arguments: { title: "nope", format: "markdown", content: "secret" },
          },
        },
      ]),
      e,
    );
    expect(r3.status).toBe(403);

    // 4. Read-only PAT allowed read on /mcp (200 -> exactly 1 ok event, zero double-emission)
    const r4 = await callMcpRpc(
      rpcReq(MCP_URL, roPat, {
        method: "tools/call",
        params: { name: "list_artifacts", arguments: {} },
      }),
      e,
    );
    expect(r4.status).toBe(200);

    // 5. MCP-Protocol-Version header/body mismatch on /mcp tools/call (400 -> invalid_input)
    const r5 = await callMcpRpc(
      rpcReq(
        MCP_URL,
        fullPat,
        {
          method: "tools/call",
          params: {
            name: "list_artifacts",
            arguments: {},
            _meta: {
              [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
              [CLIENT_CAPABILITIES_META_KEY]: {},
              [CLIENT_INFO_META_KEY]: { name: "codex", version: "1.0.0" },
            },
          },
        },
        {
          "mcp-protocol-version": "2025-11-25",
          "mcp-method": "tools/call",
          "mcp-name": "list_artifacts",
        },
      ),
      e,
    );
    expect(r5.status).toBe(400);

    // 6. MCP-Protocol-Version header/body mismatch on /memory/mcp tools/call (400 -> invalid_input)
    const r6 = await callMcpRpc(
      rpcReq(
        MEMORY_URL,
        fullPat,
        {
          method: "tools/call",
          params: {
            name: "load_memory",
            arguments: {},
            _meta: {
              [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
              [CLIENT_CAPABILITIES_META_KEY]: {},
              [CLIENT_INFO_META_KEY]: { name: "cursor", version: "1.0.0" },
            },
          },
        },
        {
          "mcp-protocol-version": "2025-11-25",
          "mcp-method": "tools/call",
          "mcp-name": "load_memory",
        },
      ),
      e,
    );
    expect(r6.status).toBe(400);

    // 7. Legacy initialize with modern MCP-Protocol-Version header on /mcp (400 -> invalid_input)
    const r7 = await callMcpRpc(
      rpcReq(
        MCP_URL,
        fullPat,
        {
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "claude-code", version: "1.0.0" },
          },
        },
        { "mcp-protocol-version": "2026-07-28" },
      ),
      e,
    );
    expect(r7.status).toBe(400);

    const events = mcpEvents();
    expect(events).toHaveLength(8);
    for (const ev of events) {
      expect(ev.event).toBe("mcp_tool_called");
      expect(ev.distinct_id).toBe(expectedDistinctId);
    }

    expect(events[0].properties).toMatchObject({
      endpoint: "/mcp",
      tool_name: "publish_artifact",
      status: "error",
      error_code: "forbidden",
      client_product: "claude_code",
      auth_kind: "pat",
    });
    expect(events[1].properties).toMatchObject({
      endpoint: "/memory/mcp",
      tool_name: "save_memory",
      status: "error",
      error_code: "forbidden",
      auth_kind: "pat",
    });
    expect(events[2].properties).toMatchObject({
      endpoint: "/mcp",
      tool_name: "list_artifacts",
      status: "error",
      error_code: "forbidden",
      auth_kind: "pat",
    });
    expect(events[3].properties).toMatchObject({
      endpoint: "/mcp",
      tool_name: "publish_artifact",
      status: "error",
      error_code: "forbidden",
      auth_kind: "pat",
    });
    expect(events[4].properties).toMatchObject({
      endpoint: "/mcp",
      tool_name: "list_artifacts",
      status: "ok",
      auth_kind: "pat",
    });
    expect("error_code" in events[4].properties).toBe(false);
    expect(events[5].properties).toMatchObject({
      endpoint: "/mcp",
      tool_name: "list_artifacts",
      status: "error",
      error_code: "invalid_input",
      client_product: "codex",
      auth_kind: "pat",
    });
    expect(events[6].properties).toMatchObject({
      endpoint: "/memory/mcp",
      tool_name: "load_memory",
      status: "error",
      error_code: "invalid_input",
      client_product: "cursor",
      auth_kind: "pat",
    });
    expect(events[7].properties).toMatchObject({
      endpoint: "/mcp",
      tool_name: "unknown",
      status: "error",
      error_code: "invalid_input",
      client_product: "claude_code",
      auth_kind: "pat",
    });

    // Flag OFF emits zero PostHog calls for pre-dispatch 403 / 400 rejections.
    fetchSpy.mockClear();
    const offEnv = hostedEnv();
    const off403 = await callMcpRpc(
      rpcReq(MCP_URL, roPat, {
        method: "tools/call",
        params: {
          name: "publish_artifact",
          arguments: { title: "x", format: "markdown", content: "y" },
        },
      }),
      offEnv,
    );
    expect(off403.status).toBe(403);
    expect(mcpEvents()).toEqual([]);
  });

  it("tracks server/discover as mcp_session_initialized on both /mcp and /memory/mcp and enforces strict untrimmed protocol_version", async () => {
    const email = `mcp-discover-${tag}@x.com`;
    const u = await login(email);
    const pat = (await createPat(env, u.userId, "pat-discover")).token;
    const e = trackedEnv();
    const expectedDistinctId = await memberDistinctId(e, u.userId);

    const discoverReq = (url: string, clientName: string) =>
      rpcReq(
        url,
        pat,
        {
          method: "server/discover",
          params: {
            _meta: {
              [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
              [CLIENT_CAPABILITIES_META_KEY]: {},
              [CLIENT_INFO_META_KEY]: { name: clientName, version: "2.0.0" },
            },
          },
        },
        {
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "server/discover",
        },
      );

    // 1. server/discover on /mcp
    const d1 = await callMcpRpc(discoverReq(MCP_URL, "claude-code"), e);
    expect(d1.status).toBe(200);
    expect(d1.text).toContain("2026-07-28");

    // 2. server/discover on /memory/mcp
    const d2 = await callMcpRpc(discoverReq(MEMORY_URL, "codex-cli"), e);
    expect(d2.status).toBe(200);
    expect(d2.text).toContain("2026-07-28");

    // 3. initialize with whitespace-padded protocolVersion (" 2025-11-25 ") -> strictly "other"
    const i3 = await callMcpRpc(
      rpcReq(MCP_URL, pat, {
        method: "initialize",
        params: {
          protocolVersion: " 2025-11-25 ",
          capabilities: {},
          clientInfo: { name: "opencode", version: "1.0.0" },
        },
      }),
      e,
    );
    expect(i3.status).toBe(200);

    const events = mcpEvents();
    expect(events).toHaveLength(3);

    expect(events[0].event).toBe("mcp_session_initialized");
    expect(events[0].distinct_id).toBe(expectedDistinctId);
    expect(events[0].properties).toMatchObject({
      endpoint: "/mcp",
      client_product: "claude_code",
      protocol_version: "2026-07-28",
      auth_kind: "pat",
      $geoip_disable: true,
    });

    expect(events[1].event).toBe("mcp_session_initialized");
    expect(events[1].distinct_id).toBe(expectedDistinctId);
    expect(events[1].properties).toMatchObject({
      endpoint: "/memory/mcp",
      client_product: "codex",
      protocol_version: "2026-07-28",
      auth_kind: "pat",
      $geoip_disable: true,
    });

    expect(events[2].event).toBe("mcp_session_initialized");
    expect(events[2].properties).toMatchObject({
      endpoint: "/mcp",
      client_product: "opencode",
      protocol_version: "other",
      auth_kind: "pat",
    });
  });

  it("cold Quonfig cache + flag OFF: read-only PAT 403 refusal makes ZERO outbound fetch calls (Quonfig or PostHog)", async () => {
    const email = `mcp-cold-403-${tag}@x.com`;
    const u = await login(email);
    const roPat = (await createPat(env, u.userId, "ro-cold-403", "read")).token;
    // Pre-mark the pre-existing one-time `agent_connected` activation step so
    // we can assert strictly ZERO outbound fetch calls (Quonfig or PostHog).
    await env.DB.prepare(
      "insert into settings (key, value) values (?1, ?2) on conflict (key) do nothing",
    )
      .bind(`analytics:first:agent_connected:${u.userId}`, String(Date.now()))
      .run();

    // Cold cache (cleared memory + fresh unique QUONFIG_SDK_KEY) and flag OFF.
    resetFlagsMemoryCache();
    const coldSdkKey = `qf_sk_cold_${newId()}`;
    const coldEnv = hostedEnv({
      QUONFIG_SDK_KEY: coldSdkKey,
      FLAG_OVERRIDES: undefined,
    });

    const res = await callMcpRpc(
      rpcReq(
        MCP_URL,
        roPat,
        {
          method: "tools/call",
          params: {
            name: "publish_artifact",
            arguments: { title: "nope", format: "markdown", content: "secret" },
          },
        },
        { [LINK_KIND_HEADER]: "claude_code" },
      ),
      coldEnv,
    );
    expect(res.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Warm the Quonfig cache with analytics.mcp_tracking = true, then verify a
    // subsequent read-only PAT 403 emits the expected PostHog event with ZERO
    // outbound Quonfig fetches on the refusal path.
    const warmSdkKey = `qf_sk_warm_${newId()}`;
    const warmEnv = hostedEnv({
      QUONFIG_SDK_KEY: warmSdkKey,
      FLAG_OVERRIDES: undefined,
    });
    const warmSnap = {
      configs: [
        {
          key: ANALYTICS_MCP_TRACKING_FLAG,
          type: "feature_flag",
          valueType: "bool",
          default: {
            rules: [{ criteria: [], value: { type: "bool", value: true } }],
          },
        },
      ],
    };
    const warmedFlags = await runtimeFlags(
      warmEnv,
      { id: u.userId, role: "owner", email },
      undefined,
      {
        fetchImpl: (async () =>
          new Response(JSON.stringify(warmSnap), {
            status: 200,
          })) as unknown as typeof fetch,
      },
    );
    expect(warmedFlags[ANALYTICS_MCP_TRACKING_FLAG]).toBe(true);
    fetchSpy.mockClear();

    const warmRes = await callMcpRpc(
      rpcReq(
        MCP_URL,
        roPat,
        {
          method: "tools/call",
          params: {
            name: "publish_artifact",
            arguments: { title: "nope", format: "markdown", content: "secret" },
          },
        },
        { [LINK_KIND_HEADER]: "claude_code" },
      ),
      warmEnv,
    );
    expect(warmRes.status).toBe(403);
    const quonfigCalls = fetchSpy.mock.calls.filter(([url]) =>
      String(url).includes("quonfig.com"),
    );
    expect(quonfigCalls).toHaveLength(0);
    const events = mcpEvents();
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe("mcp_tool_called");
    expect(events[0].properties).toMatchObject({
      endpoint: "/mcp",
      tool_name: "publish_artifact",
      status: "error",
      error_code: "forbidden",
      client_product: "claude_code",
      auth_kind: "pat",
    });
  });
});
