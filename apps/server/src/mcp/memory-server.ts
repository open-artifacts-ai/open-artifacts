import { type CallToolResult, McpServer } from "@modelcontextprotocol/server";
import {
  ForgetMemoryInputSchema,
  LoadMemoryInputSchema,
  MEMORY_ALWAYS_ON_LIMIT_BOUNDS,
  MEMORY_MCP_PATH,
  type Member,
  MemoryOnlySearchInputSchema,
  MemoryReadInputSchema,
  QUOTA_MESSAGE,
  type RuntimeFlags,
  SaveMemoryInputSchema,
  type TokenScope,
} from "@oa/shared";
import { withAccessCache } from "../auth/authz.js";
import type { Env } from "../env.js";
import { offlineFlags } from "../flags/index.js";
import { memoryAlwaysOnCeiling } from "../flags/memory-limit.js";
import { ApiError, isD1QuotaError, isStorageFailure } from "../http/errors.js";
import { logError } from "../log.js";
import type { RequestCaller } from "../page-reads/index.js";
import { toRuntimeApiError } from "../runtime/do.js";
import { type AgentAttr, clientVersionOf } from "../services/agent-usage.js";
import {
  forgetMemory,
  loadAlwaysOnForInstructions,
  loadMemory,
  memoryRead,
  memorySearch,
  saveMemory,
} from "../services/memory.js";
import { VERSION } from "../version.gen.js";
import {
  emitMemoryRecallTelemetry,
  instrumentMcpServer,
  type McpTrackingState,
} from "./analytics.js";
import {
  type MemoryCredential,
  memoryCredentialGuardSql,
  verifyMemoryWriteCredential,
} from "./memory-auth.js";
import {
  type AlwaysOnItem,
  memoryInstructions,
  renderAlwaysOn,
  selectHotAlwaysOn,
} from "./memory-instructions.js";
import { isMemoryEnabled } from "./oauth-api.js";
import { MEMORY_READONLY_TOOLS, notLinkedWriteRefusal, ok } from "./server.js";
import { MEMORY_TOOL_NAMES } from "./tool-defs.js";
import { MEMORY_WRITE_TOOLS } from "./write-tools.js";

export { MEMORY_TOOL_NAMES };

export type MemoryMcpContext = {
  env: Env;
  user: Member;
  caller: RequestCaller;
  agent: AgentAttr | null;
  credential: MemoryCredential;
  exec?: Pick<ExecutionContext, "waitUntil">;
  clientVersion?: boolean;
  tokenScope?: TokenScope;
  /** Validated harness kind from X-OA-Agent-Link-Kind (if present on linked proxy calls). */
  linkKind?: string;
  /** Pre-evaluated Quonfig runtime flags for this user/request (falls back to offlineFlags when omitted). */
  flags?: RuntimeFlags;
  /** Per-request always-on rules loaded strictly for this user; never cached across users. */
  alwaysOn?: readonly (AlwaysOnItem & { project?: string })[];
  /** Shared per-request tracking state so pre-dispatch rejection hooks never double-emit. */
  analyticsState?: McpTrackingState;
};

/**
 * True when a buffered `/memory/mcp` POST body is an `initialize` or
 * `server/discover` JSON-RPC call (the only requests that return server
 * instructions, avoiding a D1 always-on read on ordinary `tools/call` calls).
 */
export async function wantsMemoryInstructions(req: Request): Promise<boolean> {
  if (req.method !== "POST") return false;
  let parsed: unknown;
  try {
    parsed = await req.clone().json();
  } catch {
    return false;
  }
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  return messages.some(
    (m) =>
      m &&
      typeof m === "object" &&
      ((m as { method?: unknown }).method === "initialize" ||
        (m as { method?: unknown }).method === "server/discover"),
  );
}

/**
 * Loads per-user always-on L0 rules for `initialize` / `server/discover`
 * requests on `/memory/mcp`. Checks `isMemoryEnabled` (allowStale: false) for
 * the authenticated user before reading or returning L0 rules. Never cached at
 * module level or across users.
 */
export async function loadPerUserAlwaysOn(
  env: Env,
  req: Request,
  user: Pick<Member, "id" | "role" | "email">,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  credential?: MemoryCredential,
  /** #4446: the caller's verified bus namespace; its project's Always-on rules load too. */
  busNamespace?: string,
): Promise<(AlwaysOnItem & { project?: string })[]> {
  if (!(await wantsMemoryInstructions(req))) return [];
  if (!(await isMemoryEnabled(env, ctx, user))) return [];
  // #4336: budget at the install ceiling, never a workspace override lowered
  // below usage, so lowering the limit never stops an existing rule loading.
  const maxChars = await memoryAlwaysOnCeiling(env, user, ctx);
  return await loadAlwaysOnForInstructions(env, user.id, ctx, {
    credential,
    maxChars,
    busNamespace,
  });
}

function memoryErrorResult(e: unknown): CallToolResult {
  const api = e instanceof ApiError ? e : toRuntimeApiError(e);
  if (api) {
    if (api.code === "quota_exceeded") {
      return {
        isError: true,
        content: [{ type: "text", text: `quota_exceeded: ${QUOTA_MESSAGE}` }],
      };
    }
    const details =
      api.details &&
      typeof api.details === "object" &&
      !Array.isArray(api.details)
        ? (api.details as Record<string, unknown>)
        : undefined;
    return {
      isError: true,
      content: [{ type: "text", text: `${api.code}: ${api.message}` }],
      ...(details ? { structuredContent: details } : {}),
    };
  }
  if (isD1QuotaError(e)) {
    return {
      isError: true,
      content: [{ type: "text", text: `quota_exceeded: ${QUOTA_MESSAGE}` }],
    };
  }
  logError("memory_mcp_tool_error", e);
  if (isStorageFailure(e)) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: "storage_unavailable: Temporarily unavailable. Try again shortly.",
        },
      ],
    };
  }
  return {
    isError: true,
    content: [{ type: "text", text: "internal: Internal error" }],
  };
}

function memoryResult(
  summary: string,
  payload: Record<string, unknown>,
): CallToolResult {
  const base = ok(summary, payload);
  // Mirror JSON in text for clients that ignore structuredContent, keeping structuredContent intact.
  const first = base.content[0];
  const json = JSON.stringify(payload);
  return {
    ...base,
    content: [
      {
        type: "text",
        text:
          first?.type === "text" && first.text
            ? `${first.text}\n${json}`
            : json,
      },
    ],
  };
}

/**
 * The memory connection's MCP server (#1217, #1218, #3895): a fresh server per
 * request with per-user L0 always-on instructions (never cached across users)
 * and the 5 shared-memory tools (`load_memory`, `save_memory`, `forget_memory`,
 * `memory_search`, `memory_read`) gated behind Quonfig `memory.enabled`.
 */
export function createMemoryServer(ctx: MemoryMcpContext): McpServer {
  // #4336: `ctx.alwaysOn` was budgeted at the install ceiling when loaded
  // (loadPerUserAlwaysOn); the hard max here only keeps a bad value bounded.
  const maxChars = MEMORY_ALWAYS_ON_LIMIT_BOUNDS.hardMax;
  const loaded = ctx.alwaysOn ?? [];
  const projectKey = loaded.find((i) => i.project !== undefined)?.project;
  const hotAlwaysOn = selectHotAlwaysOn(
    loaded.filter((i) => i.project === undefined),
    maxChars,
  );
  const hotProject =
    projectKey === undefined
      ? undefined
      : {
          key: projectKey,
          // One budget per session: the project fits in what Global left.
          alwaysOn: selectHotAlwaysOn(
            loaded.filter((i) => i.project === projectKey),
            Math.max(
              0,
              maxChars -
                renderAlwaysOn(hotAlwaysOn, maxChars).length -
                (hotAlwaysOn.length > 0 ? 1 : 0),
            ),
          ),
        };
  const instructions = memoryInstructions({
    alwaysOn: hotAlwaysOn,
    ...(hotProject ? { project: hotProject } : {}),
    maxChars,
  });
  const server = new McpServer(
    { name: "open-artifacts-memory", version: VERSION },
    {
      instructions,
      capabilities: { tools: { listChanged: false } },
    },
  );

  const agentNow = (): AgentAttr | null => {
    if (!ctx.agent || !ctx.clientVersion) return ctx.agent;
    return {
      ...ctx.agent,
      version: clientVersionOf(server.server.getClientVersion()?.version),
    };
  };

  const runTool = async (
    toolName: string,
    fn: () => Promise<CallToolResult>,
  ): Promise<CallToolResult> => {
    try {
      if (ctx.tokenScope === "read" && !MEMORY_READONLY_TOOLS.has(toolName)) {
        throw new ApiError(
          "insufficient_scope",
          "This API key is read-only and does not allow this tool",
        );
      }
      if (!(await isMemoryEnabled(ctx.env, ctx.exec, ctx.user))) {
        throw new ApiError(
          "not_found",
          "Shared memory is not enabled on this instance.",
        );
      }
      return await withAccessCache(fn);
    } catch (e) {
      return memoryErrorResult(e);
    }
  };

  // #4447: the caller's verified bus session namespace (auto-default for project key).
  const busNamespace = ctx.agent?.identity?.namespace;
  const resolvedFlags = ctx.flags ?? offlineFlags(ctx.env);

  server.registerTool(
    "load_memory",
    {
      title: "Load Memory",
      description:
        "At session start, call once for the active project. Load your owner's private sealed notes on /memory/mcp: L0 always-on global rules, L1 global index (titles, summaries, provenance sources), and full project memory (including the project's own always-on rules, which also load into session instructions when your verified bus namespace exactly matches the project key). When `project` is omitted and the caller has a verified bus session, `project` defaults to the session's namespace (e.g. `github.com/org/repo`). Pass `project` explicitly to override or to query a different project. A short name like `open-artifacts` resolves to the full key when unambiguous.",
      inputSchema: LoadMemoryInputSchema,
      annotations: {
        title: "Load Memory",
        // #4216: usage counters are read-path telemetry; keep readOnlyHint true so MCP clients auto-allow reads without nagging.
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input, extra) =>
      runTool("load_memory", async () => {
        const started = Date.now();
        try {
          const res = await loadMemory(ctx.env, ctx.user, input, ctx.exec, {
            credential: ctx.credential,
            busNamespace,
          });
          const projCount = res.project?.items.length ?? 0;
          emitMemoryRecallTelemetry(server, extra, {
            env: ctx.env,
            flags: resolvedFlags,
            endpoint: MEMORY_MCP_PATH,
            user: ctx.user,
            agent: ctx.agent,
            credential: ctx.credential,
            linkKind: ctx.linkKind,
            clientVersion: ctx.clientVersion,
            exec: ctx.exec,
            tool: "load_memory",
            recall: "none",
            scopes: res.project ? ["global", "project"] : ["global"],
            hitCount:
              res.global.alwaysOn.length + res.global.index.length + projCount,
            latencyMs: Date.now() - started,
          });
          const summary = res.project
            ? `Loaded ${res.global.alwaysOn.length} always-on, ${res.global.index.length} global index, and ${projCount} project memory item(s) for ${res.project.key}.`
            : `Loaded ${res.global.alwaysOn.length} always-on and ${res.global.index.length} global index memory item(s).${res.note ? ` ${res.note}` : ""}`;
          return memoryResult(
            `${summary} Ask memory_search a natural-language question for older notes (/memory/mcp) or pages and past decisions (/mcp).`,
            res as unknown as Record<string, unknown>,
          );
        } catch (e) {
          emitMemoryRecallTelemetry(server, extra, {
            env: ctx.env,
            flags: resolvedFlags,
            endpoint: MEMORY_MCP_PATH,
            user: ctx.user,
            agent: ctx.agent,
            credential: ctx.credential,
            linkKind: ctx.linkKind,
            clientVersion: ctx.clientVersion,
            exec: ctx.exec,
            tool: "load_memory",
            recall: "none",
            scopes:
              input.project || busNamespace
                ? ["global", "project"]
                : ["global"],
            hitCount: 0,
            latencyMs: Date.now() - started,
          });
          throw e;
        }
      }),
  );

  server.registerTool(
    "save_memory",
    {
      title: "Save Memory",
      description:
        "From the first durable decision, preference or convention, offer to save a concise private sealed markdown note on /memory/mcp. On `similar_exists`, update the matching note instead of duplicating it. Save in global or project scope. When `project` is omitted and the caller has a verified bus session, `project` defaults to the session's namespace; pass `project` explicitly to override. A short name like `open-artifacts` resolves to the full key when unambiguous. Supports optional `sources` provenance pointers and optional `ttl` (seconds). Setting `alwaysOn: true` (disables project auto-default: pass `project` to put the rule in a project, where it loads only in that project's sessions) creates a pending tap-confirm Ask card for the owner rather than silently activating the rule. Enforces `expectedVersion` (`version_conflict`), close-match detection (`similar_exists`), and hard size caps (`too_large`, `memory_full`).",
      inputSchema: SaveMemoryInputSchema,
      annotations: {
        title: "Save Memory",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    (input, extra) =>
      runTool("save_memory", async () => {
        // #3895: verify the caller's grant/token and canConnect are still live
        // BEFORE any side effect, AND pass an atomic SQL writeGuard into the D1 batch.
        const liveUser = await verifyMemoryWriteCredential(
          ctx.env,
          ctx.user.id,
          ctx.credential,
        );
        // #3593: enforce bus mustLink / linkUnknown / invalid proof on writes.
        const agent = agentNow();
        if (MEMORY_WRITE_TOOLS.has("save_memory")) {
          const refused = notLinkedWriteRefusal(agent);
          if (refused) return refused;
        }
        const writeGuard = memoryCredentialGuardSql(
          ctx.env,
          liveUser.id,
          ctx.credential,
        );
        const started = Date.now();
        try {
          const res = await saveMemory(
            ctx.env,
            liveUser,
            input,
            agent,
            ctx.exec,
            {
              caller: ctx.caller,
              credential: ctx.credential,
              writeGuard,
              busNamespace,
            },
          );
          emitMemoryRecallTelemetry(server, extra, {
            env: ctx.env,
            flags: resolvedFlags,
            endpoint: MEMORY_MCP_PATH,
            user: ctx.user,
            agent: ctx.agent,
            credential: ctx.credential,
            linkKind: ctx.linkKind,
            clientVersion: ctx.clientVersion,
            exec: ctx.exec,
            tool: "save_memory",
            recall: "none",
            scopes: res.scope === "global" ? ["global"] : ["project"],
            hitCount: 1,
            latencyMs: Date.now() - started,
          });
          const summary = res.alwaysOnProposal
            ? `Saved memory ${res.id} v${res.version} (${res.scope}). Always-on stays off until confirmed on the Ask card: ${res.alwaysOnProposal.url}`
            : `Saved memory ${res.id} v${res.version} (${res.scope}).`;
          return memoryResult(
            summary,
            res as unknown as Record<string, unknown>,
          );
        } catch (e) {
          emitMemoryRecallTelemetry(server, extra, {
            env: ctx.env,
            flags: resolvedFlags,
            endpoint: MEMORY_MCP_PATH,
            user: ctx.user,
            agent: ctx.agent,
            credential: ctx.credential,
            linkKind: ctx.linkKind,
            clientVersion: ctx.clientVersion,
            exec: ctx.exec,
            tool: "save_memory",
            recall: "none",
            scopes:
              input.project || (!input.alwaysOn && busNamespace)
                ? ["project"]
                : ["global"],
            hitCount: 0,
            latencyMs: Date.now() - started,
          });
          throw e;
        }
      }),
  );

  server.registerTool(
    "forget_memory",
    {
      title: "Forget Memory",
      description:
        "Move a memory item to Trash (restorable for 30 days). Requires `expectedVersion` to prevent deleting an item updated elsewhere.",
      inputSchema: ForgetMemoryInputSchema,
      annotations: {
        title: "Forget Memory",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    (input) =>
      runTool("forget_memory", async () => {
        // #3895: verify the caller's grant/token and canConnect are still live
        // BEFORE any side effect, AND pass an atomic SQL writeGuard into the D1 batch.
        const liveUser = await verifyMemoryWriteCredential(
          ctx.env,
          ctx.user.id,
          ctx.credential,
        );
        // #3593: enforce bus mustLink / linkUnknown / invalid proof on writes.
        if (MEMORY_WRITE_TOOLS.has("forget_memory")) {
          const refused = notLinkedWriteRefusal(agentNow());
          if (refused) return refused;
        }
        const writeGuard = memoryCredentialGuardSql(
          ctx.env,
          liveUser.id,
          ctx.credential,
        );
        const res = await forgetMemory(ctx.env, liveUser, input, ctx.exec, {
          writeGuard,
        });
        return memoryResult(
          `Forgot memory ${res.id}.`,
          res as unknown as Record<string, unknown>,
        );
      }),
  );

  server.registerTool(
    "memory_search",
    {
      title: "Search Memory",
      description:
        "Before asking the user, starting work or creating resources, ask a natural-language question. /memory/mcp searches only your owner's private sealed Memory folder (global and project memory notes) by meaning and keywords. Only the `memory` scope is available on this connection; it never reaches shared pages, team workspaces, threads or decisions (use /mcp for those, even without /memory/mcp). `recall` is `hybrid` when meaning search worked and `keyword` when it fell back to keywords. Returns ranked snippets and exact pointers to pass to `memory_read`.",
      inputSchema: MemoryOnlySearchInputSchema,
      annotations: {
        title: "Search Memory",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input, extra) =>
      runTool("memory_search", async () => {
        const started = Date.now();
        const requestedScopes = input.scopes ?? ["memory"];
        try {
          const res = await memorySearch(ctx.env, ctx.caller, input, {
            credential: ctx.credential,
            allowWorkspace: false,
          });
          emitMemoryRecallTelemetry(server, extra, {
            env: ctx.env,
            flags: resolvedFlags,
            endpoint: MEMORY_MCP_PATH,
            user: ctx.user,
            agent: ctx.agent,
            credential: ctx.credential,
            linkKind: ctx.linkKind,
            clientVersion: ctx.clientVersion,
            exec: ctx.exec,
            tool: "memory_search",
            recall: res.recall,
            scopes: requestedScopes,
            hitCount: res.hits.length,
            latencyMs: Date.now() - started,
          });
          return memoryResult(
            `Found ${res.hits.length} result(s) for "${res.query}".`,
            res as unknown as Record<string, unknown>,
          );
        } catch (e) {
          emitMemoryRecallTelemetry(server, extra, {
            env: ctx.env,
            flags: resolvedFlags,
            endpoint: MEMORY_MCP_PATH,
            user: ctx.user,
            agent: ctx.agent,
            credential: ctx.credential,
            linkKind: ctx.linkKind,
            clientVersion: ctx.clientVersion,
            exec: ctx.exec,
            tool: "memory_search",
            recall: "none",
            scopes: requestedScopes,
            hitCount: 0,
            latencyMs: Date.now() - started,
          });
          throw e;
        }
      }),
  );

  server.registerTool(
    "memory_read",
    {
      title: "Read Memory",
      description:
        "Read verbatim content of a private memory item from your owner's sealed Memory folder (global or project scope). Strictly private to Memory; never reaches shared pages or team workspaces.",
      inputSchema: MemoryReadInputSchema,
      annotations: {
        title: "Read Memory",
        // #4216: usage counters are read-path telemetry; keep readOnlyHint true so MCP clients auto-allow reads without nagging.
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    (input) =>
      runTool("memory_read", async () => {
        const res = await memoryRead(ctx.env, ctx.caller, input, ctx.exec, {
          agent: agentNow(),
          credential: ctx.credential,
          allowWorkspace: false,
        });
        const summary =
          res.kind === "memory"
            ? `Read memory ${res.id} v${res.version} (${res.scope}, lines ${res.fromLine}-${res.toLine}/${res.totalLines}).`
            : res.kind === "artifact"
              ? `Read artifact ${res.id} v${res.version} (lines ${res.fromLine}-${res.toLine}/${res.totalLines}).`
              : `Read ${res.kind} thread ${res.threadId} on ${res.artifactId} (${res.comments.length} comment(s)).`;
        return memoryResult(summary, res as unknown as Record<string, unknown>);
      }),
  );

  // #3997: omit write tools from tools/list for read-only PATs.
  if (ctx.tokenScope === "read") {
    const registered = (
      server as unknown as {
        _registeredTools: Record<string, { disable: () => void }>;
      }
    )._registeredTools;
    for (const [name, tool] of Object.entries(registered)) {
      if (!MEMORY_READONLY_TOOLS.has(name)) tool.disable();
    }
  }

  instrumentMcpServer(server, {
    env: ctx.env,
    flags: resolvedFlags,
    endpoint: MEMORY_MCP_PATH,
    user: ctx.user,
    agent: ctx.agent,
    credential: ctx.credential,
    linkKind: ctx.linkKind,
    clientVersion: ctx.clientVersion,
    exec: ctx.exec,
    state: ctx.analyticsState,
  });

  return server;
}
