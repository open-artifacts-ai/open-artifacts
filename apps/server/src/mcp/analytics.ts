// #4251: privacy-safe PostHog tracking hooks for `/mcp` and `/memory/mcp`.
// Wraps `initialize`, `server/discover`, `tools/call`, and (#4278)
// `resources/read` on the per-request McpServer (plus authenticated
// pre-dispatch 400/403 rejections) only when
// BOTH `analyticsOn(env)` and Quonfig `analytics.mcp_tracking` are true.
// When off (the default in prod) or self-hosted, returns immediately with zero
// wrapping, zero D1 work, and zero network calls.

import {
  type CallToolResult,
  CLIENT_INFO_META_KEY,
  type McpServer,
  PROTOCOL_VERSION_META_KEY,
  type ServerContext,
} from "@modelcontextprotocol/server";
import {
  ANALYTICS_ONBOARDING_FLAG,
  MEMORY_MCP_PATH,
  type Member,
  type RuntimeFlags,
} from "@oa/shared";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import type { AgentAttr } from "../services/agent-usage.js";
import {
  analyticsOn,
  isTrackableMember,
  type McpAnalyticsEndpoint,
  type McpAnalyticsErrorCode,
  type McpAuthKind,
  type McpClientProduct,
  type MemoryRecallMode,
  type MemoryRecallTool,
  mcpTrackingOn,
  normalizeAgentClientKind,
  normalizeMcpClientProduct,
  normalizeMcpErrorCode,
  noteMemberFirst,
  trackMcpResourceRead,
  trackMcpSessionInitialized,
  trackMcpToolCalled,
  trackMemoryRecallTelemetry,
} from "../services/analytics.js";
import type { MemoryCredential } from "./memory-auth.js";

const AGY_META_PREFIX = "antigravity.google/";
const OPENCODE_META_SESSION = "ai.opencode/sessionID";
const ERROR_PREFIX_RE = /^([a-z][a-z0-9_]*):/;

type RpcRequest = {
  method?: unknown;
  params?: unknown;
};

type RpcExtraCtx = {
  mcpReq?: {
    _meta?: Record<string, unknown>;
    envelope?: { clientInfo?: { name?: unknown; version?: unknown } };
  };
  http?: { req?: Request };
};

type ReqHandler = (
  request: RpcRequest,
  extraCtx?: RpcExtraCtx,
) => Promise<unknown>;

type ServerInternals = {
  _requestHandlers: Map<string, ReqHandler>;
};

export type McpTrackingState = {
  handled: boolean;
};

export type InstrumentMcpOptions = {
  env: Env;
  flags: RuntimeFlags;
  endpoint: McpAnalyticsEndpoint;
  user: Pick<Member, "id" | "role">;
  agent: AgentAttr | null;
  credential?: MemoryCredential;
  linkKind?: string;
  clientVersion?: boolean;
  exec?: Pick<ExecutionContext, "waitUntil">;
  state?: McpTrackingState;
};

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

const asString = (v: unknown): string | undefined =>
  typeof v === "string" ? v : undefined;

const headerOf = (
  extraCtx: RpcExtraCtx | undefined,
  name: string,
): string | undefined => extraCtx?.http?.req?.headers.get(name) ?? undefined;

const envelopeClientNameOf = (
  extraCtx: RpcExtraCtx | undefined,
): string | undefined => asString(extraCtx?.mcpReq?.envelope?.clientInfo?.name);

/** The request's negotiated protocol version (header first), when known. */
const protocolVersionOf = (
  server: McpServer,
  extraCtx: RpcExtraCtx | undefined,
): string | undefined =>
  headerOf(extraCtx, "mcp-protocol-version") ??
  server.server.getNegotiatedProtocolVersion() ??
  undefined;

/** Maps the request's credential/via to the strict 3-value `auth_kind` enum. */
export function authKindOf(
  credential?: MemoryCredential,
  agent?: AgentAttr | null,
): McpAuthKind {
  if (credential?.kind === "machine" || agent?.via?.kind === "machine")
    return "linked_proxy";
  if (credential?.kind === "pat" || agent?.via?.kind === "token") return "pat";
  // A gateway grant is an OAuth grant held by the MCP gateway: "oauth".
  return "oauth";
}

/**
 * Classifies an MCP caller into the strict `client_product` allowlist bucket.
 * Inspects `_meta`, `clientInfo.name`, bus link identity/kind, OAuth registered
 * `clientName` (never user-chosen PAT or machine labels), and `User-Agent`.
 */
export function detectMcpClientProduct(opts: {
  clientInfoName?: string;
  meta?: Record<string, unknown>;
  agent?: AgentAttr | null;
  linkKind?: string;
  clientVersion?: boolean;
  userAgent?: string;
}): McpClientProduct {
  if (opts.meta) {
    for (const key of Object.keys(opts.meta)) {
      if (key.startsWith(AGY_META_PREFIX)) return "antigravity";
      if (key === OPENCODE_META_SESSION) return "opencode";
    }
  }
  const candidates: Array<string | undefined> = [
    opts.clientInfoName,
    opts.agent?.identity?.kind,
    opts.linkKind,
  ];
  if (
    opts.agent &&
    opts.agent.via?.kind !== "token" &&
    opts.agent.via?.kind !== "machine" &&
    (opts.agent.via?.kind === "grant" || opts.clientVersion === true)
  ) {
    candidates.push(opts.agent.name);
  }
  candidates.push(opts.userAgent);
  for (const raw of candidates) {
    const product = normalizeMcpClientProduct(raw);
    if (product !== "other") return product;
  }
  return "other";
}

/** A successful authenticated POST to one resource never connects the other.
 * The activation funnel is independent of per-tool usage tracking. */
export function noteMcpConnection(
  env: Env,
  userId: string,
  endpoint: McpAnalyticsEndpoint,
  credential: MemoryCredential,
  ctx: Pick<ExecutionContext, "waitUntil">,
  client: Parameters<typeof detectMcpClientProduct>[0] & {
    flags: RuntimeFlags;
  },
): void {
  if (!analyticsOn(env)) return;
  const via =
    credential.kind === "pat"
      ? "token"
      : credential.kind === "oauth_grant" && credential.desktopTokenId
        ? "desktop"
        : "oauth";
  if (endpoint === MEMORY_MCP_PATH) {
    // This path runs for every Memory tool. Don't schedule a D1 lookup
    // for a disabled milestone when dispatch already evaluated the flag.
    if (!client.flags[ANALYTICS_ONBOARDING_FLAG]) return;
    void noteMemberFirst(env, userId, { event: "memory_connected", via }, ctx);
    return;
  }
  const product = detectMcpClientProduct(client);
  void noteMemberFirst(
    env,
    userId,
    {
      event: "agent_connected",
      via,
      clientKind:
        product === "other"
          ? normalizeAgentClientKind(client.clientInfoName)
          : product,
    },
    ctx,
  );
}

/** Extracts a fixed-enum error code from a failed `CallToolResult`; never returns raw text. */
export function errorCodeFromToolResult(
  result: CallToolResult | undefined,
): McpAnalyticsErrorCode {
  const firstText = result?.content?.find((c) => c.type === "text");
  const text =
    firstText && "text" in firstText && typeof firstText.text === "string"
      ? firstText.text.trim()
      : "";
  if (!text) return "unknown";
  if (
    text.startsWith("Input validation error:") ||
    text.startsWith("Invalid arguments for tool ")
  )
    return "invalid_input";
  if (text.startsWith("Output validation error:")) return "internal";
  const prefix = ERROR_PREFIX_RE.exec(text);
  if (prefix?.[1]) return normalizeMcpErrorCode(prefix[1]);
  if (
    text.includes("not enabled on this instance") ||
    text.includes("turned off")
  )
    return "not_found";
  return "unknown";
}

/** Maps a thrown MCP SDK / ApiError to a fixed-enum error code; never returns raw text. */
export function errorCodeFromThrown(e: unknown): McpAnalyticsErrorCode {
  if (e instanceof ApiError) return normalizeMcpErrorCode(e.code);
  if (e && typeof e === "object" && "code" in e) {
    const code = (e as { code?: unknown }).code;
    const message =
      "message" in e && typeof (e as { message?: unknown }).message === "string"
        ? (e as { message: string }).message
        : "";
    if (code === -32602) {
      if (/^Tool .+ not found$/.test(message)) return "not_found";
      if (/^Tool .+ disabled$/.test(message)) return "forbidden";
      // #4278: the SDK's ResourceNotFoundError (`resources/read`).
      if (/^Resource not found: /.test(message)) return "not_found";
      if (/^Resource (?:template )?.+ disabled$/.test(message))
        return "forbidden";
      return "invalid_input";
    }
    if (code === -32601 || code === -32002) return "not_found";
    if (code === -32600 || code === -32700) return "invalid_input";
    if (code === -32603) return "internal";
  }
  return "internal";
}

/**
 * Installs non-blocking `initialize`, `server/discover`, and `tools/call`
 * PostHog tracking on a per-request `McpServer`. No-ops synchronously when
 * `analytics.mcp_tracking` is off, analytics is off, `exec.waitUntil` is
 * absent, or the caller is not an active non-guest member.
 */
export function instrumentMcpServer(
  server: McpServer,
  opts: InstrumentMcpOptions,
): void {
  if (!mcpTrackingOn(opts.env, opts.flags)) return;
  if (!opts.exec || typeof opts.exec.waitUntil !== "function") return;
  if (!isTrackableMember(opts.user.id, opts.user.role)) return;

  const authKind = authKindOf(opts.credential, opts.agent);
  const handlers = (server.server as unknown as ServerInternals)
    ._requestHandlers;
  if (!handlers) return;

  const wrappedSessionHandlers = new WeakSet<ReqHandler>();
  const wrapSessionInitHandler = (handler: ReqHandler): ReqHandler => {
    if (wrappedSessionHandlers.has(handler)) return handler;
    const wrapped: ReqHandler = async (request, extraCtx) => {
      const res = await handler(request, extraCtx);
      if (opts.state) opts.state.handled = true;
      const params = asRecord(request.params);
      const meta = asRecord(params?._meta) ?? extraCtx?.mcpReq?._meta;
      const clientInfo =
        asRecord(params?.clientInfo) ?? asRecord(meta?.[CLIENT_INFO_META_KEY]);
      const resRec = asRecord(res);
      const clientVersion =
        asString(clientInfo?.version) ??
        asString(extraCtx?.mcpReq?.envelope?.clientInfo?.version) ??
        server.server.getClientVersion()?.version;
      const clientProduct = detectMcpClientProduct({
        clientInfoName:
          asString(clientInfo?.name) ??
          envelopeClientNameOf(extraCtx) ??
          server.server.getClientVersion()?.name,
        meta,
        agent: opts.agent,
        linkKind: opts.linkKind,
        clientVersion: opts.clientVersion,
        userAgent: headerOf(extraCtx, "user-agent"),
      });
      const protocolVersion =
        asString(params?.protocolVersion) ??
        headerOf(extraCtx, "mcp-protocol-version") ??
        asString(meta?.[PROTOCOL_VERSION_META_KEY]) ??
        server.server.getNegotiatedProtocolVersion() ??
        asString(resRec?.protocolVersion);
      trackMcpSessionInitialized(
        opts.env,
        opts.flags,
        {
          userId: opts.user.id,
          userRole: opts.user.role,
          endpoint: opts.endpoint,
          clientProduct,
          protocolVersion,
          authKind,
          clientVersion,
        },
        opts.exec,
      );
      return res;
    };
    wrappedSessionHandlers.add(wrapped);
    return wrapped;
  };

  // #4278: `$mcp_resource_read`. Only the URI of a resource this server
  // registered (a fixed doc URI) is passed on, and the services layer
  // allowlists it again; the resource body is never read.
  const registeredResources = (
    server as unknown as { _registeredResources?: Record<string, unknown> }
  )._registeredResources;
  const wrappedReadHandlers = new WeakSet<ReqHandler>();
  const wrapResourceReadHandler = (handler: ReqHandler): ReqHandler => {
    if (wrappedReadHandlers.has(handler)) return handler;
    const wrapped: ReqHandler = async (request, extraCtx) => {
      const started = Date.now();
      const params = asRecord(request.params);
      const rawUri = asString(params?.uri);
      const resourceUri =
        rawUri !== undefined &&
        registeredResources &&
        Object.hasOwn(registeredResources, rawUri)
          ? rawUri
          : undefined;
      const clientProduct = detectMcpClientProduct({
        clientInfoName:
          envelopeClientNameOf(extraCtx) ??
          server.server.getClientVersion()?.name,
        meta: asRecord(params?._meta) ?? extraCtx?.mcpReq?._meta,
        agent: opts.agent,
        linkKind: opts.linkKind,
        clientVersion: opts.clientVersion,
        userAgent: headerOf(extraCtx, "user-agent"),
      });
      const track = (status: "ok" | "error", errorCode?: string) =>
        trackMcpResourceRead(
          opts.env,
          opts.flags,
          {
            userId: opts.user.id,
            userRole: opts.user.role,
            endpoint: opts.endpoint,
            resourceUri,
            status,
            ...(errorCode ? { errorCode } : {}),
            durationMs: Date.now() - started,
            clientProduct,
            authKind,
            protocolVersion: protocolVersionOf(server, extraCtx),
          },
          opts.exec,
        );
      try {
        const res = await handler(request, extraCtx);
        if (opts.state) opts.state.handled = true;
        track("ok");
        return res;
      } catch (e) {
        if (opts.state) opts.state.handled = true;
        track("error", errorCodeFromThrown(e));
        throw e;
      }
    };
    wrappedReadHandlers.add(wrapped);
    return wrapped;
  };

  for (const method of ["initialize", "server/discover"] as const) {
    const existing = handlers.get(method);
    if (existing) handlers.set(method, wrapSessionInitHandler(existing));
  }

  // `serveModern` installs the `server/discover` handler after the server
  // factory returns (`installModernOnlyHandlers`), so intercept late handler
  // registrations to wrap `server/discover` (and `initialize`) automatically.
  // A resource registered after instrumentation installs `resources/read`
  // late too (#4278).
  const origSet = handlers.set.bind(handlers);
  handlers.set = (method: string, handler: ReqHandler) => {
    if (method === "initialize" || method === "server/discover") {
      return origSet(method, wrapSessionInitHandler(handler));
    }
    if (method === "resources/read") {
      return origSet(method, wrapResourceReadHandler(handler));
    }
    return origSet(method, handler);
  };

  const readHandler = handlers.get("resources/read");
  if (readHandler)
    origSet("resources/read", wrapResourceReadHandler(readHandler));

  const callHandler = handlers.get("tools/call");
  if (callHandler) {
    handlers.set("tools/call", async (request, extraCtx) => {
      const started = Date.now();
      const params = asRecord(request.params);
      const rawToolName = asString(params?.name);
      const clientProduct = detectMcpClientProduct({
        clientInfoName:
          envelopeClientNameOf(extraCtx) ??
          server.server.getClientVersion()?.name,
        meta: asRecord(params?._meta) ?? extraCtx?.mcpReq?._meta,
        agent: opts.agent,
        linkKind: opts.linkKind,
        clientVersion: opts.clientVersion,
        userAgent: headerOf(extraCtx, "user-agent"),
      });
      try {
        const result = (await callHandler(request, extraCtx)) as
          | CallToolResult
          | undefined;
        if (opts.state) opts.state.handled = true;
        const durationMs = Date.now() - started;
        const isError = result?.isError === true;
        const found = asRecord(result?.structuredContent);
        trackMcpToolCalled(
          opts.env,
          opts.flags,
          {
            userId: opts.user.id,
            userRole: opts.user.role,
            endpoint: opts.endpoint,
            toolName: rawToolName,
            status: isError ? "error" : "ok",
            ...(isError ? { errorCode: errorCodeFromToolResult(result) } : {}),
            durationMs,
            clientProduct,
            authKind,
            protocolVersion: protocolVersionOf(server, extraCtx),
            recall: asString(found?.recall),
            hitCount: Array.isArray(found?.hits)
              ? found.hits.length
              : undefined,
          },
          opts.exec,
        );
        return result;
      } catch (e) {
        if (opts.state) opts.state.handled = true;
        const durationMs = Date.now() - started;
        trackMcpToolCalled(
          opts.env,
          opts.flags,
          {
            userId: opts.user.id,
            userRole: opts.user.role,
            endpoint: opts.endpoint,
            toolName: rawToolName,
            status: "error",
            errorCode: errorCodeFromThrown(e),
            durationMs,
            clientProduct,
            authKind,
            protocolVersion: protocolVersionOf(server, extraCtx),
          },
          opts.exec,
        );
        throw e;
      }
    });
  }
}

export type MemoryRecallEmitOptions = {
  env: Env;
  flags?: RuntimeFlags;
  endpoint: McpAnalyticsEndpoint;
  user: Pick<Member, "id" | "role">;
  agent: AgentAttr | null;
  credential?: MemoryCredential;
  linkKind?: string;
  clientVersion?: boolean;
  exec?: Pick<ExecutionContext, "waitUntil">;
  tool: MemoryRecallTool;
  recall: MemoryRecallMode;
  scopes: readonly string[];
  hitCount: number;
  latencyMs: number;
};

/**
 * Emits privacy-safe recall adoption telemetry (#5166) from an MCP tool
 * handler (`load_memory`, `memory_search`, `save_memory`). Resolves the
 * allowlisted `clientProduct` from request metadata/clientInfo/agent/UA
 * without ever reading or forwarding tool query text or memory content.
 */
export function emitMemoryRecallTelemetry(
  server: McpServer,
  extraCtx: ServerContext | RpcExtraCtx | undefined,
  opts: MemoryRecallEmitOptions,
): void {
  const ctx = extraCtx as RpcExtraCtx | undefined;
  const clientProduct = detectMcpClientProduct({
    clientInfoName:
      envelopeClientNameOf(ctx) ?? server.server.getClientVersion()?.name,
    meta: ctx?.mcpReq?._meta,
    agent: opts.agent,
    linkKind: opts.linkKind,
    clientVersion: opts.clientVersion,
    userAgent: headerOf(ctx, "user-agent"),
  });
  trackMemoryRecallTelemetry(
    opts.env,
    opts.flags,
    {
      userId: opts.user.id,
      userRole: opts.user.role,
      tool: opts.tool,
      endpoint: opts.endpoint,
      recall: opts.recall,
      scopes: opts.scopes,
      hitCount: opts.hitCount,
      latencyMs: opts.latencyMs,
      clientProduct,
      authKind: authKindOf(opts.credential, opts.agent),
    },
    opts.exec,
  );
}

/**
 * Emits `mcp_tool_called` with `status: "error"` and fixed enum `error_code`
 * (`"forbidden"` for 403, `"invalid_input"` for 400) via `ctx.waitUntil(...)`
 * when an authenticated member's `tools/call` (single or batch), `initialize`,
 * or `server/discover` request is rejected before reaching the MCP server
 * handler. Never double-emits if `opts.state?.handled` is already true.
 */
export async function trackPreDispatchMcpRejection(
  req: {
    method: string;
    headers: Headers;
    clone: () => { json: () => Promise<unknown> };
  },
  status: number,
  opts: InstrumentMcpOptions & { startedAt?: number },
): Promise<void> {
  if (status !== 400 && status !== 403) return;
  if (opts.state?.handled) return;
  if (!mcpTrackingOn(opts.env, opts.flags)) return;
  if (!opts.exec || typeof opts.exec.waitUntil !== "function") return;
  if (!isTrackableMember(opts.user.id, opts.user.role)) return;
  if (req.method.toUpperCase() !== "POST") return;
  let parsed: unknown;
  try {
    parsed = await req.clone().json();
  } catch {
    return;
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  const errorCode: McpAnalyticsErrorCode =
    status === 403 ? "forbidden" : "invalid_input";
  const authKind = authKindOf(opts.credential, opts.agent);
  const durationMs =
    opts.startedAt !== undefined ? Date.now() - opts.startedAt : 0;
  const userAgent = req.headers.get("user-agent") ?? undefined;
  for (const rawMsg of messages) {
    const msg = asRecord(rawMsg);
    const method = asString(msg?.method);
    if (
      method !== "tools/call" &&
      method !== "initialize" &&
      method !== "server/discover"
    ) {
      continue;
    }
    const params = asRecord(msg?.params);
    const meta = asRecord(params?._meta);
    const clientInfo =
      asRecord(params?.clientInfo) ?? asRecord(meta?.[CLIENT_INFO_META_KEY]);
    const clientProduct = detectMcpClientProduct({
      clientInfoName: asString(clientInfo?.name),
      meta,
      agent: opts.agent,
      linkKind: opts.linkKind,
      clientVersion: opts.clientVersion,
      userAgent,
    });
    trackMcpToolCalled(
      opts.env,
      opts.flags,
      {
        userId: opts.user.id,
        userRole: opts.user.role,
        endpoint: opts.endpoint,
        toolName: method === "tools/call" ? asString(params?.name) : undefined,
        status: "error",
        errorCode,
        durationMs,
        clientProduct,
        authKind,
        rpcMethod: method,
        protocolVersion: req.headers.get("mcp-protocol-version") ?? undefined,
      },
      opts.exec,
    );
  }
}
