import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import {
  MCP_PATH,
  MCP_UNIFIED_MEMORY_FLAG,
  MemorySearchScopeSchema,
  PAT_SCOPES,
} from "@oa/shared";
import { offlineFlags } from "../../flags/index.js";
import { ApiError } from "../../http/errors.js";
import {
  forgetMemory,
  loadMemory,
  memoryRead,
  memorySearch,
  saveMemory,
} from "../../services/memory.js";
import { stageMemoryProposals } from "../../services/memory-proposals.js";
import { spacesOn } from "../../services/spaces.js";
import { emitMemoryRecallTelemetry } from "../analytics.js";
import {
  memoryCredentialGuardSql,
  verifyMemoryWriteCredential,
} from "../memory-auth.js";
import { errorResult, guard, ok, type ToolEnv } from "../server.js";
import { STAGE_MEMORY_PROPOSALS_TOOL, toolConfig } from "../tool-defs.js";

const DEFAULT_WORKSPACE_SCOPES = MemorySearchScopeSchema.options;
const [, READ_PAGES] = PAT_SCOPES;

/** Preserves ApiError.details as structuredContent (e.g. similar_exists, memory_full, version_conflict). */
async function guardMemory(
  fn: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  return await guard(async () => {
    try {
      return await fn();
    } catch (e) {
      if (
        e instanceof ApiError &&
        e.details &&
        typeof e.details === "object" &&
        !Array.isArray(e.details)
      ) {
        const base = errorResult(e);
        return {
          ...base,
          structuredContent: e.details as Record<string, unknown>,
        };
      }
      throw e;
    }
  });
}

/**
 * #1218 / #6135: Unified Private Memory + Workspace L2 memory tools on main `/mcp`.
 * Every authorized `/mcp` OAuth grant, gateway grant, machine token, or appropriately
 * scoped PAT reaches `load_memory`, `save_memory`, `forget_memory`,
 * `stage_memory_proposals` (flag-gated), `memory_search`, and `memory_read`
 * directly on `/mcp` with live fail-closed revocation and disable checks.
 */
export function registerMemoryTools(server: McpServer, t: ToolEnv): void {
  const sp = spacesOn(t.env);
  const resolvedFlags = t.flags ?? offlineFlags(t.env);
  // #5782: a scoped PAT with only `memory:read` (no `artifacts:read`) can
  // only search/read sealed memory notes, never workspace artifacts/threads.
  const allowWorkspace =
    t.tokenScopes == null || t.tokenScopes.includes(READ_PAGES);
  const busNamespace = t.agent?.identity?.namespace;
  const requireUnifiedMemory = () => {
    if (resolvedFlags[MCP_UNIFIED_MEMORY_FLAG] !== true) {
      throw new ApiError("not_found", "This tool is not enabled on /mcp");
    }
  };

  server.registerTool(
    "load_memory",
    toolConfig("load_memory", sp),
    (input, extra) =>
      guardMemory(async () => {
        requireUnifiedMemory();
        const started = Date.now();
        try {
          const res = await loadMemory(t.env, t.user, input, t.exec, {
            credential: t.credential,
            busNamespace,
            allowWorkspace: true,
          });
          const projCount = res.project?.items.length ?? 0;
          emitMemoryRecallTelemetry(server, extra, {
            env: t.env,
            flags: resolvedFlags,
            endpoint: MCP_PATH,
            user: t.user,
            agent: t.agent,
            credential: t.credential,
            linkKind: t.linkKind,
            clientVersion: t.clientVersion,
            exec: t.exec,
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
          return ok(
            `${summary} Ask memory_search a natural-language question for older notes, pages, and past decisions.`,
            res as unknown as Record<string, unknown>,
          );
        } catch (e) {
          emitMemoryRecallTelemetry(server, extra, {
            env: t.env,
            flags: resolvedFlags,
            endpoint: MCP_PATH,
            user: t.user,
            agent: t.agent,
            credential: t.credential,
            linkKind: t.linkKind,
            clientVersion: t.clientVersion,
            exec: t.exec,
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
    toolConfig("save_memory", sp),
    (input, extra) =>
      guardMemory(async () => {
        requireUnifiedMemory();
        const intent = {
          operation: "save_memory" as const,
          target: input.id ?? null,
        };
        const liveUser = t.credential
          ? await verifyMemoryWriteCredential(
              t.env,
              t.user.id,
              t.credential,
              intent,
              { allowWorkspace: true },
            )
          : t.user;
        const writeGuard = t.credential
          ? memoryCredentialGuardSql(t.env, liveUser.id, t.credential, intent, {
              allowWorkspace: true,
            })
          : undefined;
        const started = Date.now();
        try {
          const res = await saveMemory(
            t.env,
            liveUser,
            input,
            t.agentNow(),
            t.exec,
            {
              caller: t.caller,
              credential: t.credential,
              writeGuard,
              busNamespace,
              allowWorkspace: true,
            },
          );
          emitMemoryRecallTelemetry(server, extra, {
            env: t.env,
            flags: resolvedFlags,
            endpoint: MCP_PATH,
            user: t.user,
            agent: t.agent,
            credential: t.credential,
            linkKind: t.linkKind,
            clientVersion: t.clientVersion,
            exec: t.exec,
            tool: "save_memory",
            recall: "none",
            scopes: res.scope === "global" ? ["global"] : ["project"],
            hitCount: 1,
            latencyMs: Date.now() - started,
          });
          const summary = res.alwaysOnProposal
            ? `Saved memory ${res.id} v${res.version} (${res.scope}). Always-on stays off until confirmed on the Ask card: ${res.alwaysOnProposal.url}`
            : `Saved memory ${res.id} v${res.version} (${res.scope}).`;
          return ok(summary, res as unknown as Record<string, unknown>);
        } catch (e) {
          emitMemoryRecallTelemetry(server, extra, {
            env: t.env,
            flags: resolvedFlags,
            endpoint: MCP_PATH,
            user: t.user,
            agent: t.agent,
            credential: t.credential,
            linkKind: t.linkKind,
            clientVersion: t.clientVersion,
            exec: t.exec,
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
    toolConfig("forget_memory", sp),
    (input) =>
      guardMemory(async () => {
        requireUnifiedMemory();
        const intent = {
          operation: "forget_memory" as const,
          target: input.id,
          version: input.expectedVersion,
        };
        const liveUser = t.credential
          ? await verifyMemoryWriteCredential(
              t.env,
              t.user.id,
              t.credential,
              intent,
              { allowWorkspace: true },
            )
          : t.user;
        const writeGuard = t.credential
          ? memoryCredentialGuardSql(t.env, liveUser.id, t.credential, intent, {
              allowWorkspace: true,
            })
          : undefined;
        const res = await forgetMemory(t.env, liveUser, input, t.exec, {
          writeGuard,
        });
        return ok(
          `Forgot memory ${res.id}.`,
          res as unknown as Record<string, unknown>,
        );
      }),
  );

  server.registerTool(
    STAGE_MEMORY_PROPOSALS_TOOL,
    toolConfig(STAGE_MEMORY_PROPOSALS_TOOL, sp),
    (input) =>
      guardMemory(async () => {
        requireUnifiedMemory();
        const liveUser = t.credential
          ? await verifyMemoryWriteCredential(
              t.env,
              t.user.id,
              t.credential,
              undefined,
              { allowWorkspace: true },
            )
          : t.user;
        const writeGuard = t.credential
          ? memoryCredentialGuardSql(
              t.env,
              liveUser.id,
              t.credential,
              undefined,
              { allowWorkspace: true },
            )
          : undefined;
        const res = await stageMemoryProposals(
          t.env,
          liveUser,
          input.proposals,
          {
            source: "agent",
            writeGuard,
          },
        );
        return ok(
          `Staged ${res.staged.length} proposal(s) for your owner to review, skipped ${res.skipped.length}. Nothing is saved until they approve it.`,
          res as unknown as Record<string, unknown>,
        );
      }),
  );

  server.registerTool(
    "memory_search",
    toolConfig("memory_search", sp),
    (input, extra) =>
      guardMemory(async () => {
        const started = Date.now();
        const requestedScopes = input.scopes ?? DEFAULT_WORKSPACE_SCOPES;
        try {
          const res = await memorySearch(t.env, t.caller, input, {
            credential: t.credential,
            allowWorkspace,
          });
          emitMemoryRecallTelemetry(server, extra, {
            env: t.env,
            flags: resolvedFlags,
            endpoint: MCP_PATH,
            user: t.user,
            agent: t.agent,
            credential: t.credential,
            linkKind: t.linkKind,
            clientVersion: t.clientVersion,
            exec: t.exec,
            tool: "memory_search",
            recall: res.recall,
            scopes: requestedScopes,
            hitCount: res.hits.length,
            latencyMs: Date.now() - started,
          });
          return ok(
            `Found ${res.hits.length} result(s) for "${res.query}".`,
            res as unknown as Record<string, unknown>,
          );
        } catch (e) {
          emitMemoryRecallTelemetry(server, extra, {
            env: t.env,
            flags: resolvedFlags,
            endpoint: MCP_PATH,
            user: t.user,
            agent: t.agent,
            credential: t.credential,
            linkKind: t.linkKind,
            clientVersion: t.clientVersion,
            exec: t.exec,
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

  server.registerTool("memory_read", toolConfig("memory_read", sp), (input) =>
    guardMemory(async () => {
      const res = await memoryRead(t.env, t.caller, input, t.exec, {
        agent: t.agentNow(),
        credential: t.credential,
        allowWorkspace,
      });
      const summary =
        res.kind === "memory"
          ? `Read memory ${res.id} v${res.version} (${res.scope}, lines ${res.fromLine}-${res.toLine}/${res.totalLines}).`
          : res.kind === "artifact"
            ? `Read artifact ${res.id} v${res.version} (lines ${res.fromLine}-${res.toLine}/${res.totalLines}).`
            : `Read ${res.kind} thread ${res.threadId} on ${res.artifactId} (${res.comments.length} comment(s)).`;
      return ok(summary, res as unknown as Record<string, unknown>);
    }),
  );
}
