// #4278: PostHog MCP analytics schema (`$mcp_tool_call`, `$mcp_initialize`,
// `$mcp_resource_read`) on hosted `/mcp` and `/memory/mcp`, alongside the
// legacy #4251 events. Same gate (hosted + POSTHOG_KEY + INSTALL_ID + flag
// `analytics.mcp_tracking`), same anonymous distinct_id, `$geoip_disable`,
// zero PII. Zero sleeps: time is a controlled clock, work is drained with
// waitOnExecutionContext / explicit waitUntil.
import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  ProtocolError,
  ResourceNotFoundError,
} from "@modelcontextprotocol/server";
import {
  ANALYTICS_MCP_TRACKING_FLAG,
  DEFAULT_RUNTIME_FLAGS,
  MCP_PATH,
  MEMORY_FLAG,
  MEMORY_MCP_PATH,
  newId,
} from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPat } from "../src/auth/pat.js";
import type { Env } from "../src/env.js";
import worker from "../src/index.js";
import {
  errorCodeFromThrown,
  instrumentMcpServer,
} from "../src/mcp/analytics.js";
import { RUNTIME_DOC_URI } from "../src/mcp/instructions.js";
import { IMPORT_DOC_URI, SKILL_DOC_URI } from "../src/mcp/skill.js";
import {
  MCP_RESOURCE_URIS,
  MCP_SERVER_NAMES,
  type McpResourceReadInput,
  type McpSessionInitializedInput,
  type McpToolCalledInput,
  mcpSurfaceOf,
  memberDistinctId,
  normalizeMcpClientVersion,
  normalizeMcpResourceName,
  POSTHOG_MCP_SOURCE,
  resetAnalyticsMemo,
  trackMcpResourceRead,
  trackMcpSessionInitialized,
  trackMcpToolCalled,
} from "../src/services/analytics.js";
import { login } from "./helpers.js";
import { MCP_URL, MEMORY_URL, memoryToken } from "./mcp-helpers.js";

const tag = newId().slice(0, 6).toLowerCase();

const hostedEnv = (over: Partial<Env> = {}) =>
  ({
    ...env,
    HOSTED: "1",
    POSTHOG_KEY: "phc_test_mcp_4278",
    INSTALL_ID: "inst-mcp-4278",
    ...over,
  }) as Env;

const trackedEnv = (over: Partial<Env> = {}) =>
  hostedEnv({
    FLAG_OVERRIDES: `${MEMORY_FLAG}=1,${ANALYTICS_MCP_TRACKING_FLAG}=1`,
    ...over,
  });

const ON_FLAGS = {
  ...DEFAULT_RUNTIME_FLAGS,
  [ANALYTICS_MCP_TRACKING_FLAG]: true,
};

const fetchSpy = vi.fn();
let held: Promise<unknown>[] = [];
const fakeCtx = { waitUntil: (p: Promise<unknown>) => void held.push(p) };
const flushFakeCtx = async () => {
  await Promise.all(held);
  held = [];
};

type CapturedEvent = {
  api_key: string;
  event: string;
  distinct_id: string;
  properties: Record<string, unknown>;
};

const posthogCalls = () =>
  fetchSpy.mock.calls.filter(([url]) => String(url).includes("/capture/"));
const posthogBodies = (): CapturedEvent[] =>
  posthogCalls().map(([, init]) => JSON.parse(String(init.body)));
const schemaEvents = () =>
  posthogBodies().filter((b) => b.event.startsWith("$mcp_"));
const legacyEvents = () =>
  posthogBodies().filter(
    (b) =>
      b.event === "mcp_tool_called" || b.event === "mcp_session_initialized",
  );
const allRaw = () =>
  posthogCalls()
    .map(([, init]) => String(init.body))
    .join("\n");

/** Fixed base keys shared with activation events (#2479) and #4251. */
const BASE_KEYS = ["$geoip_disable", "$groups", "instance_id", "plan", "time"];
/** PostHog MCP schema keys on every `$mcp_*` event (protocol version aside). */
const SCHEMA_KEYS = [
  "$mcp_client_name",
  "$mcp_interface",
  "$mcp_server_name",
  "$mcp_server_version",
  "$mcp_source",
  "auth_kind",
  "mcp_surface",
];
const keys = (...groups: string[][]) => groups.flat().sort();

/** Never sent, on any event: raw payloads, error text, user agents, persons. */
const FORBIDDEN_PROPS = [
  "$mcp_parameters",
  "$mcp_response",
  "$mcp_error_message",
  "$mcp_client_user_agent",
  "$mcp_vendor_client",
  "$mcp_input_keys",
  "$mcp_intent",
  "$mcp_llm_model",
  "$mcp_conversation_id",
  "$session_id",
  "$set",
  "$set_once",
  "$ip",
];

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

/** Calls the Worker, drains the stream, then awaits every ctx.waitUntil. */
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

const initialize = (clientName: string, version = "2.1.0") => ({
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: clientName, version },
  },
});

/** A minimal McpServer stand-in whose handlers the instrumentation wraps. */
function fakeServer(
  handlers: Map<string, (...args: unknown[]) => Promise<unknown>>,
  resources: Record<string, unknown> = {},
) {
  return {
    server: {
      _requestHandlers: handlers,
      getClientVersion: () => ({ name: "claude-code", version: "2.1.0" }),
      getNegotiatedProtocolVersion: () => "2025-11-25",
    },
    _registeredResources: resources,
  } as unknown as Parameters<typeof instrumentMcpServer>[0];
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("PostHog MCP schema allowlists (#4278)", () => {
  it("resource names: only the fixed server doc URIs pass, in sync with the registered constants", () => {
    expect([...MCP_RESOURCE_URIS].sort()).toEqual(
      [RUNTIME_DOC_URI, SKILL_DOC_URI, IMPORT_DOC_URI].sort(),
    );
    for (const uri of MCP_RESOURCE_URIS)
      expect(normalizeMcpResourceName(uri)).toBe(uri);
    for (const bad of [
      undefined,
      null,
      "",
      "openartifacts://docs/alice-secret",
      "https://artifacts.example.com/a/abc123",
      "file:///Users/alice/notes.md",
      `${RUNTIME_DOC_URI}?q=secret`,
    ])
      expect(normalizeMcpResourceName(bad)).toBe("unknown");
  });

  it("client versions: numeric dotted only, anything else is 'other'", () => {
    expect(normalizeMcpClientVersion("2.1.0")).toBe("2.1.0");
    expect(normalizeMcpClientVersion(" 1.0 ")).toBe("1.0");
    expect(normalizeMcpClientVersion("10")).toBe("10");
    for (const bad of [
      undefined,
      null,
      "",
      "1.0.0-alice@example.com",
      "v1.2",
      "1.2.3.4.5",
      "latest",
      "9".repeat(20),
    ])
      expect(normalizeMcpClientVersion(bad)).toBe("other");
  });

  it("surfaces and server names: /mcp → mcp, /memory/mcp → memory_mcp", () => {
    expect(mcpSurfaceOf(MCP_PATH)).toBe("mcp");
    expect(mcpSurfaceOf(MEMORY_MCP_PATH)).toBe("memory_mcp");
    expect(mcpSurfaceOf("/anything-else")).toBe("mcp");
    expect(MCP_SERVER_NAMES).toEqual({
      mcp: "open-artifacts",
      memory_mcp: "open-artifacts-memory",
    });
    expect(POSTHOG_MCP_SOURCE).toBe("posthog_mcp_analytics");
  });

  it("errorCodeFromThrown maps resource-read failures to fixed codes", () => {
    expect(errorCodeFromThrown(new ResourceNotFoundError("x://secret"))).toBe(
      "not_found",
    );
    expect(
      errorCodeFromThrown({ code: -32002, message: "Resource x not found" }),
    ).toBe("not_found");
    expect(
      errorCodeFromThrown({ code: -32602, message: "Resource x://y disabled" }),
    ).toBe("forbidden");
    expect(
      errorCodeFromThrown({
        code: -32602,
        message: "Resource URI x is invalid",
      }),
    ).toBe("invalid_input");
  });
});

describe("PostHog MCP schema gating (#4278)", () => {
  const toolInput: McpToolCalledInput = {
    userId: "member-1",
    userRole: "member" as const,
    endpoint: MCP_PATH,
    toolName: "list_artifacts",
    status: "ok" as const,
    durationMs: 3,
    clientProduct: "claude-code",
    authKind: "pat" as const,
  };
  const readInput: McpResourceReadInput = {
    userId: "member-1",
    userRole: "member" as const,
    endpoint: MCP_PATH,
    resourceUri: RUNTIME_DOC_URI,
    status: "ok" as const,
    durationMs: 3,
    clientProduct: "claude-code",
    authKind: "pat" as const,
  };
  const initInput: McpSessionInitializedInput = {
    userId: "member-1",
    userRole: "member" as const,
    endpoint: MEMORY_MCP_PATH,
    clientProduct: "codex",
    protocolVersion: "2025-06-18",
    authKind: "oauth" as const,
    clientVersion: "0.9.0",
  };
  const fireAll = (e: Env, flags: typeof ON_FLAGS | undefined) => {
    trackMcpToolCalled(e, flags, toolInput, fakeCtx);
    trackMcpResourceRead(e, flags, readInput, fakeCtx);
    trackMcpSessionInitialized(e, flags, initInput, fakeCtx);
  };

  it("flag off (or missing): no waitUntil, no fetch", async () => {
    fireAll(hostedEnv(), DEFAULT_RUNTIME_FLAGS);
    fireAll(hostedEnv(), undefined);
    expect(held).toHaveLength(0);
    await flushFakeCtx();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("self-hosted (billingOn false) or no key / install id: no waitUntil, no fetch, even with the flag on", async () => {
    for (const e of [
      hostedEnv({ HOSTED: undefined }),
      hostedEnv({ POSTHOG_KEY: undefined }),
      hostedEnv({ POSTHOG_KEY: "  " }),
      hostedEnv({ INSTALL_ID: undefined }),
    ])
      fireAll(e, ON_FLAGS);
    expect(held).toHaveLength(0);
    await flushFakeCtx();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("guests and missing ctx.waitUntil: no capture", async () => {
    trackMcpResourceRead(
      hostedEnv(),
      ON_FLAGS,
      { ...readInput, userRole: "guest" },
      fakeCtx,
    );
    trackMcpResourceRead(hostedEnv(), ON_FLAGS, readInput, undefined);
    expect(held).toHaveLength(0);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("hosted + flag on: one waitUntil per tracked request (legacy + schema share it)", async () => {
    fireAll(hostedEnv(), ON_FLAGS);
    expect(held).toHaveLength(3);
    await flushFakeCtx();
    expect(legacyEvents().map((b) => b.event)).toEqual([
      "mcp_tool_called",
      "mcp_session_initialized",
    ]);
    expect(
      schemaEvents()
        .map((b) => b.event)
        .sort(),
    ).toEqual(["$mcp_initialize", "$mcp_resource_read", "$mcp_tool_call"]);
  });

  it("EU host: POSTHOG_HOST routes every MCP capture to the EU endpoint (trailing slash trimmed)", async () => {
    fireAll(hostedEnv({ POSTHOG_HOST: "https://eu.i.posthog.com/" }), ON_FLAGS);
    await flushFakeCtx();
    const urls = posthogCalls().map(([url]) => String(url));
    expect(urls).toHaveLength(5);
    for (const url of urls)
      expect(url).toBe("https://eu.i.posthog.com/capture/");
  });

  it("pre-dispatch initialize rejections keep only the legacy event (no $mcp_tool_call for a non-tool method)", async () => {
    trackMcpToolCalled(
      hostedEnv(),
      ON_FLAGS,
      {
        ...toolInput,
        toolName: undefined,
        status: "error",
        errorCode: "forbidden",
        rpcMethod: "initialize",
      },
      fakeCtx,
    );
    await flushFakeCtx();
    expect(posthogBodies().map((b) => b.event)).toEqual(["mcp_tool_called"]);
  });

  it("a failing or slow-to-fail PostHog never throws out of the waitUntil promise", async () => {
    fetchSpy.mockRejectedValue(new TypeError("network down"));
    fireAll(hostedEnv(), ON_FLAGS);
    await expect(Promise.all(held)).resolves.toBeDefined();
    held = [];
    fetchSpy.mockResolvedValue(new Response("nope", { status: 503 }));
    fireAll(hostedEnv(), ON_FLAGS);
    await expect(Promise.all(held)).resolves.toBeDefined();
  });
});

describe("PostHog MCP schema latency and errors via instrumentMcpServer (#4278)", () => {
  it("records exact $mcp_duration_ms and error types for tool calls and resource reads", async () => {
    let clock = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);

    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>([
      [
        "tools/call",
        async () => {
          clock += 1234;
          return {
            isError: true,
            content: [{ type: "text", text: "not_found: Artifact SECRET-ID" }],
          };
        },
      ],
      [
        "resources/read",
        async (req) => {
          clock += 56;
          const uri = (req as { params: { uri: string } }).params.uri;
          if (uri !== RUNTIME_DOC_URI) throw new ResourceNotFoundError(uri);
          return { contents: [{ uri, text: "SECRET RESOURCE BODY" }] };
        },
      ],
    ]);
    const server = fakeServer(handlers, { [RUNTIME_DOC_URI]: {} });
    instrumentMcpServer(server, {
      env: hostedEnv(),
      flags: ON_FLAGS,
      endpoint: MCP_PATH,
      user: { id: "member-latency", role: "member" },
      agent: null,
      exec: fakeCtx,
    });

    const call = handlers.get("tools/call") as (
      ...a: unknown[]
    ) => Promise<unknown>;
    const read = handlers.get("resources/read") as (
      ...a: unknown[]
    ) => Promise<unknown>;
    await call({ params: { name: "get_artifact", arguments: { id: "X" } } });
    await read({ params: { uri: RUNTIME_DOC_URI } });
    await expect(
      read({ params: { uri: "openartifacts://docs/alice-private" } }),
    ).rejects.toBeInstanceOf(ProtocolError);
    // A resource registered after instrumentation is wrapped too.
    const late = vi.fn(async () => {
      clock += 7;
      return { contents: [] };
    });
    handlers.set("resources/read", late);
    await (
      handlers.get("resources/read") as (...a: unknown[]) => Promise<unknown>
    )({ params: { uri: RUNTIME_DOC_URI } });
    expect(late).toHaveBeenCalledTimes(1);

    expect(held).toHaveLength(4);
    await flushFakeCtx();

    const [tool, readOk, readErr, readLate] = schemaEvents();
    expect(tool.event).toBe("$mcp_tool_call");
    expect(tool.properties).toMatchObject({
      $mcp_tool_name: "get_artifact",
      $mcp_duration_ms: 1234,
      $mcp_is_error: true,
      $mcp_error_type: "not_found",
      $mcp_protocol_version: "2025-11-25",
      $mcp_client_name: "claude_code",
      mcp_surface: "mcp",
    });
    expect(legacyEvents()[0].properties).toMatchObject({
      duration_ms: 1234,
      status: "error",
      error_code: "not_found",
    });

    expect(readOk.event).toBe("$mcp_resource_read");
    expect(readOk.properties).toMatchObject({
      $mcp_resource_name: RUNTIME_DOC_URI,
      $mcp_duration_ms: 56,
      $mcp_is_error: false,
    });
    expect("$mcp_error_type" in readOk.properties).toBe(false);

    expect(readErr.properties).toMatchObject({
      $mcp_resource_name: "unknown",
      $mcp_duration_ms: 56,
      $mcp_is_error: true,
      $mcp_error_type: "not_found",
    });
    expect(readLate.properties).toMatchObject({
      $mcp_resource_name: RUNTIME_DOC_URI,
      $mcp_duration_ms: 7,
    });

    const raw = allRaw();
    for (const forbidden of [
      "SECRET-ID",
      "SECRET RESOURCE BODY",
      "alice-private",
      "member-latency",
    ])
      expect(raw).not.toContain(forbidden);
  });
});

describe("PostHog MCP schema end-to-end on /mcp and /memory/mcp (#4278)", () => {
  it("flag off on a hosted instance: zero PostHog calls for initialize, tools/call and resources/read on both endpoints", async () => {
    const u = await login(`mcp4278-off-${tag}@x.com`);
    const pat = (await createPat(env, u.userId, "pat-off")).token;
    const e = hostedEnv({ FLAG_OVERRIDES: `${MEMORY_FLAG}=1` });
    for (const step of ["agent_connected", "memory_connected"]) {
      await env.DB.prepare(
        "insert into settings (key, value) values (?1, ?2) on conflict (key) do nothing",
      )
        .bind(`analytics:first:${step}:${u.userId}`, String(Date.now()))
        .run();
    }
    for (const url of [MCP_URL, MEMORY_URL]) {
      expect(
        (await callMcpRpc(rpcReq(url, pat, initialize("claude-code")), e))
          .status,
      ).toBe(200);
      expect(
        (
          await callMcpRpc(
            rpcReq(url, pat, {
              method: "tools/call",
              params: {
                name: url === MCP_URL ? "list_artifacts" : "load_memory",
                arguments: {},
              },
            }),
            e,
          )
        ).status,
      ).toBe(200);
    }
    expect(
      (
        await callMcpRpc(
          rpcReq(MCP_URL, pat, {
            method: "resources/read",
            params: { uri: RUNTIME_DOC_URI },
          }),
          e,
        )
      ).status,
    ).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("self-hosted (billingOn false) with the flag on: zero PostHog calls on both endpoints", async () => {
    const u = await login(`mcp4278-self-${tag}@x.com`);
    const pat = (await createPat(env, u.userId, "pat-self")).token;
    const e = trackedEnv({ HOSTED: undefined });
    for (const url of [MCP_URL, MEMORY_URL]) {
      await callMcpRpc(rpcReq(url, pat, initialize("cursor")), e);
      await callMcpRpc(
        rpcReq(url, pat, {
          method: "tools/call",
          params: {
            name: url === MCP_URL ? "list_artifacts" : "load_memory",
            arguments: {},
          },
        }),
        e,
      );
    }
    await callMcpRpc(
      rpcReq(MCP_URL, pat, {
        method: "resources/read",
        params: { uri: RUNTIME_DOC_URI },
      }),
      e,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("hosted + flag on, /mcp: $mcp_initialize, $mcp_tool_call (ok/error) and $mcp_resource_read (ok/error) with exact keys and zero PII", async () => {
    const email = `mcp4278-main-${tag}@secretcorp.test`;
    const u = await login(email);
    await env.DB.prepare(
      "update users set name = 'Alice TopSecret' where id = ?1",
    )
      .bind(u.userId)
      .run();
    const pat = (await createPat(env, u.userId, "Alice Secret PAT Label"))
      .token;
    const e = trackedEnv();
    const distinctId = await memberDistinctId(e, u.userId);
    // A stateless HTTP client names itself per request only in its User-Agent
    // (classified to a bucket, never sent) and repeats the negotiated version
    // in MCP-Protocol-Version after initialize, as the spec requires.
    const ua = {
      "user-agent": "claude-code/2.1.0 (alice-laptop.secretcorp.test)",
      "mcp-protocol-version": "2025-06-18",
    };

    const init = await callMcpRpc(
      rpcReq(MCP_URL, pat, initialize("claude-code", "2.1.0"), ua),
      e,
    );
    expect(init.status).toBe(200);
    expect(init.text).toContain(`"name":"${MCP_SERVER_NAMES.mcp}"`);

    const secretTitle = "CONFIDENTIAL-4278-ACQUISITION";
    const secretContent = "# merger numbers $777M";
    const pub = await callMcpRpc(
      rpcReq(
        MCP_URL,
        pat,
        {
          method: "tools/call",
          params: {
            name: "publish_artifact",
            arguments: {
              title: secretTitle,
              format: "markdown",
              content: secretContent,
            },
          },
        },
        ua,
      ),
      e,
    );
    expect(pub.status).toBe(200);
    const publishedId = /"id":"([A-Za-z0-9_-]+)"/.exec(pub.text)?.[1] ?? "NONE";

    const missingId = newId();
    const miss = await callMcpRpc(
      rpcReq(
        MCP_URL,
        pat,
        {
          method: "tools/call",
          params: { name: "get_artifact", arguments: { id: missingId } },
        },
        ua,
      ),
      e,
    );
    expect(miss.status).toBe(200);

    const doc = await callMcpRpc(
      rpcReq(
        MCP_URL,
        pat,
        {
          method: "resources/read",
          params: { uri: RUNTIME_DOC_URI },
        },
        ua,
      ),
      e,
    );
    expect(doc.status).toBe(200);
    expect(doc.text).toContain(RUNTIME_DOC_URI);

    const secretUri = `openartifacts://docs/${publishedId}-private`;
    const badDoc = await callMcpRpc(
      rpcReq(
        MCP_URL,
        pat,
        {
          method: "resources/read",
          params: { uri: secretUri },
        },
        ua,
      ),
      e,
    );
    expect(badDoc.status).toBe(200);
    expect(badDoc.text).toContain('"error"');

    const events = schemaEvents();
    expect(events.map((b) => b.event)).toEqual([
      "$mcp_initialize",
      "$mcp_tool_call",
      "$mcp_tool_call",
      "$mcp_resource_read",
      "$mcp_resource_read",
    ]);
    // The #4251 events are still sent, unchanged, next to the schema events.
    expect(legacyEvents().map((b) => b.event)).toEqual([
      "mcp_session_initialized",
      "mcp_tool_called",
      "mcp_tool_called",
    ]);

    for (const ev of events) {
      expect(ev.api_key).toBe("phc_test_mcp_4278");
      expect(ev.distinct_id).toBe(distinctId);
      expect(ev.properties).toMatchObject({
        instance_id: "inst-mcp-4278",
        $groups: { instance: "inst-mcp-4278" },
        $geoip_disable: true,
        $mcp_source: "posthog_mcp_analytics",
        $mcp_interface: "mcp",
        $mcp_server_name: "open-artifacts",
        $mcp_client_name: "claude_code",
        mcp_surface: "mcp",
        auth_kind: "pat",
      });
      for (const p of FORBIDDEN_PROPS) expect(p in ev.properties).toBe(false);
    }

    const [initEv, pubEv, missEv, docEv, badDocEv] = events;
    expect(Object.keys(initEv.properties).sort()).toEqual(
      keys(BASE_KEYS, SCHEMA_KEYS, [
        "$mcp_client_version",
        "$mcp_protocol_version",
      ]),
    );
    expect(initEv.properties).toMatchObject({
      $mcp_client_version: "2.1.0",
      $mcp_protocol_version: "2025-06-18",
    });

    expect(Object.keys(pubEv.properties).sort()).toEqual(
      keys(BASE_KEYS, SCHEMA_KEYS, [
        "$mcp_duration_ms",
        "$mcp_is_error",
        "$mcp_protocol_version",
        "$mcp_tool_name",
      ]),
    );
    expect(pubEv.properties).toMatchObject({
      $mcp_tool_name: "publish_artifact",
      $mcp_is_error: false,
      $mcp_protocol_version: "2025-06-18",
    });
    expect(Number.isInteger(pubEv.properties.$mcp_duration_ms)).toBe(true);
    expect(pubEv.properties.$mcp_duration_ms as number).toBeGreaterThanOrEqual(
      0,
    );

    expect(Object.keys(missEv.properties).sort()).toEqual(
      keys(BASE_KEYS, SCHEMA_KEYS, [
        "$mcp_duration_ms",
        "$mcp_error_type",
        "$mcp_is_error",
        "$mcp_protocol_version",
        "$mcp_tool_name",
      ]),
    );
    expect(missEv.properties).toMatchObject({
      $mcp_tool_name: "get_artifact",
      $mcp_is_error: true,
      $mcp_error_type: "not_found",
    });

    expect(docEv.properties).toMatchObject({
      $mcp_resource_name: RUNTIME_DOC_URI,
      $mcp_is_error: false,
    });
    expect(badDocEv.properties).toMatchObject({
      $mcp_resource_name: "unknown",
      $mcp_is_error: true,
      $mcp_error_type: "not_found",
    });

    const raw = allRaw();
    for (const forbidden of [
      u.userId,
      email,
      "secretcorp",
      "alice-laptop",
      "Alice TopSecret",
      "Alice Secret PAT Label",
      secretTitle,
      secretContent,
      "$777M",
      publishedId,
      missingId,
      secretUri,
      "Not found",
      "Formats, multi-file publishing",
      "https://",
    ])
      expect(raw).not.toContain(forbidden);
    expect(raw).not.toMatch(/\$set|"\$ip"|user_agent|user-agent/i);
  });

  it("hosted + flag on, /memory/mcp (PAT + OAuth): $mcp_initialize and $mcp_tool_call with memory_mcp surface and zero memory content", async () => {
    const email = `mcp4278-mem-${tag}@secretmem.test`;
    const u = await login(email);
    const pat = (await createPat(env, u.userId, "pat-mem-4278")).token;
    const e = trackedEnv({ PLAN: "paid", FEATURES: "spaces" });
    const distinctId = await memberDistinctId(e, u.userId);

    const init = await callMcpRpc(
      rpcReq(MEMORY_URL, pat, initialize("opencode", "0.5.0")),
      e,
    );
    expect(init.status).toBe(200);
    expect(init.text).toContain(`"name":"${MCP_SERVER_NAMES.memory_mcp}"`);

    const secretMemTitle = "PRIVATE-4278-SALARY";
    const secretMemBody = "bonus details for carol@secretmem.test";
    const save = await callMcpRpc(
      rpcReq(MEMORY_URL, pat, {
        method: "tools/call",
        params: {
          name: "save_memory",
          arguments: {
            title: secretMemTitle,
            summary: "Confidential summary",
            body: secretMemBody,
          },
        },
      }),
      e,
    );
    expect(save.status).toBe(200);

    const missingMemId = newId();
    const forget = await callMcpRpc(
      rpcReq(MEMORY_URL, pat, {
        method: "tools/call",
        params: {
          name: "forget_memory",
          arguments: { id: missingMemId, expectedVersion: 1 },
        },
      }),
      e,
    );
    expect(forget.status).toBe(200);

    const { accessToken } = await memoryToken(email, "Cursor", u, e);
    const load = await callMcpRpc(
      rpcReq(MEMORY_URL, accessToken, {
        method: "tools/call",
        params: { name: "load_memory", arguments: {} },
      }),
      e,
    );
    expect(load.status).toBe(200);

    const events = schemaEvents();
    expect(events.map((b) => b.event)).toEqual([
      "$mcp_initialize",
      "$mcp_tool_call",
      "$mcp_tool_call",
      "$mcp_tool_call",
    ]);
    for (const ev of events) {
      expect(ev.distinct_id).toBe(distinctId);
      expect(ev.properties).toMatchObject({
        $geoip_disable: true,
        $mcp_source: "posthog_mcp_analytics",
        $mcp_server_name: "open-artifacts-memory",
        mcp_surface: "memory_mcp",
      });
      for (const p of FORBIDDEN_PROPS) expect(p in ev.properties).toBe(false);
    }
    expect(events[0].properties).toMatchObject({
      $mcp_client_name: "opencode",
      $mcp_client_version: "0.5.0",
      auth_kind: "pat",
    });
    expect(events[1].properties).toMatchObject({
      $mcp_tool_name: "save_memory",
      $mcp_is_error: false,
      auth_kind: "pat",
    });
    expect(events[2].properties).toMatchObject({
      $mcp_tool_name: "forget_memory",
      $mcp_is_error: true,
      $mcp_error_type: "not_found",
    });
    expect(events[3].properties).toMatchObject({
      $mcp_tool_name: "load_memory",
      $mcp_is_error: false,
      $mcp_client_name: "cursor",
      auth_kind: "oauth",
    });

    const raw = allRaw();
    for (const forbidden of [
      u.userId,
      email,
      secretMemTitle,
      secretMemBody,
      "Confidential summary",
      "carol@secretmem.test",
      missingMemId,
    ])
      expect(raw).not.toContain(forbidden);
  });

  it("read-only PAT pre-dispatch 403 on tools/call emits $mcp_tool_call with error type forbidden", async () => {
    const u = await login(`mcp4278-ro-${tag}@x.com`);
    const roPat = (await createPat(env, u.userId, "ro-4278", "read")).token;
    const e = trackedEnv();
    const r = await callMcpRpc(
      rpcReq(MCP_URL, roPat, {
        method: "tools/call",
        params: {
          name: "publish_artifact",
          arguments: { title: "ro-secret", format: "markdown", content: "x" },
        },
      }),
      e,
    );
    expect(r.status).toBe(403);
    const events = schemaEvents();
    expect(events).toHaveLength(1);
    expect(events[0].event).toBe("$mcp_tool_call");
    expect(events[0].properties).toMatchObject({
      $mcp_tool_name: "publish_artifact",
      $mcp_is_error: true,
      $mcp_error_type: "forbidden",
      mcp_surface: "mcp",
      auth_kind: "pat",
    });
    expect(allRaw()).not.toContain("ro-secret");
  });

  it("PostHog down: MCP responses are unchanged and never fail", async () => {
    const u = await login(`mcp4278-down-${tag}@x.com`);
    const pat = (await createPat(env, u.userId, "pat-down")).token;
    const e = trackedEnv();
    fetchSpy.mockImplementation(async (url: unknown) => {
      if (String(url).includes("/capture/"))
        throw new TypeError("posthog unreachable");
      return new Response("{}", { status: 200 });
    });
    const call = await callMcpRpc(
      rpcReq(MCP_URL, pat, {
        method: "tools/call",
        params: { name: "list_artifacts", arguments: {} },
      }),
      e,
    );
    expect(call.status).toBe(200);
    expect(call.text).toContain('"result"');
    const doc = await callMcpRpc(
      rpcReq(MCP_URL, pat, {
        method: "resources/read",
        params: { uri: RUNTIME_DOC_URI },
      }),
      e,
    );
    expect(doc.status).toBe(200);
    expect(doc.text).toContain(RUNTIME_DOC_URI);
    // Both captures were attempted (legacy + schema), and both failed quietly.
    expect(posthogCalls().length).toBeGreaterThanOrEqual(3);
  });
});
