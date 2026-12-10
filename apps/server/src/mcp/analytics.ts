// #4251: privacy-safe PostHog tracking hooks for `/mcp` and `/memory/mcp`.
// Wraps `initialize` and `tools/call` on the per-request McpServer only when
// BOTH `analyticsOn(env)` and Quonfig `analytics.mcp_tracking` are true.
// When off (the default in prod) or self-hosted, returns immediately with zero
// wrapping, zero D1 work, and zero network calls.

import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import type { Member, RuntimeFlags } from "@oa/shared";
import { isGuestRole } from "../auth/policy.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import type { AgentAttr } from "../services/agent-usage.js";
import {
  type McpAnalyticsEndpoint,
  type McpAnalyticsErrorCode,
  type McpAuthKind,
  type McpClientProduct,
  mcpTrackingOn,
  normalizeMcpClientProduct,
  normalizeMcpErrorCode,
  trackMcpSessionInitialized,
  trackMcpToolCalled,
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
    envelope?: { clientInfo?: { name?: unknown } };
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

/** Maps the request's credential/via to the strict 3-value `auth_kind` enum. */
export function authKindOf(
  credential?: MemoryCredential,
  agent?: AgentAttr | null,
): McpAuthKind {
  if (credential?.kind === "machine" || agent?.via?.kind === "machine")
    return "linked_proxy";
  if (credential?.kind === "pat" || agent?.via?.kind === "token") return "pat";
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
      return "invalid_input";
    }
    if (code === -32601) return "not_found";
    if (code === -32600 || code === -32700) return "invalid_input";
    if (code === -32603) return "internal";
  }
  return "internal";
}

/**
 * Installs non-blocking `initialize` and `tools/call` PostHog tracking on a
 * per-request `McpServer`. No-ops synchronously when `analytics.mcp_tracking`
 * is off, analytics is off, or the caller is not an active member.
 */
export function instrumentMcpServer(
  server: McpServer,
  opts: InstrumentMcpOptions,
): void {
  if (!mcpTrackingOn(opts.env, opts.flags)) return;
  if (!opts.user.id || isGuestRole(opts.user.role)) return;

  const authKind = authKindOf(opts.credential, opts.agent);
  const handlers = (server.server as unknown as ServerInternals)
    ._requestHandlers;
  if (!handlers) return;

  const initHandler = handlers.get("initialize");
  if (initHandler) {
    handlers.set("initialize", async (request, extraCtx) => {
      const res = await initHandler(request, extraCtx);
      const params = asRecord(request.params);
      const clientInfo = asRecord(params?.clientInfo);
      const resRec = asRecord(res);
      const clientProduct = detectMcpClientProduct({
        clientInfoName: asString(clientInfo?.name),
        meta: asRecord(params?._meta) ?? extraCtx?.mcpReq?._meta,
        agent: opts.agent,
        linkKind: opts.linkKind,
        clientVersion: opts.clientVersion,
        userAgent: headerOf(extraCtx, "user-agent"),
      });
      trackMcpSessionInitialized(
        opts.env,
        opts.flags,
        {
          userId: opts.user.id,
          userRole: opts.user.role,
          endpoint: opts.endpoint,
          clientProduct,
          protocolVersion:
            asString(params?.protocolVersion) ??
            asString(resRec?.protocolVersion),
          authKind,
        },
        opts.exec,
      );
      return res;
    });
  }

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
        const durationMs = Date.now() - started;
        const isError = result?.isError === true;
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
          },
          opts.exec,
        );
        return result;
      } catch (e) {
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
          },
          opts.exec,
        );
        throw e;
      }
    });
  }
}
