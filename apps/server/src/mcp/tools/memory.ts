import type { McpServer } from "@modelcontextprotocol/server";
import { MCP_PATH, MemorySearchScopeSchema, PAT_SCOPES } from "@oa/shared";
import { offlineFlags } from "../../flags/index.js";
import { ApiError } from "../../http/errors.js";
import { memoryRead, memorySearch } from "../../services/memory.js";
import { spacesOn } from "../../services/spaces.js";
import { emitMemoryRecallTelemetry } from "../analytics.js";
import { isMemoryEnabled } from "../oauth-api.js";
import { guard, ok, type ToolEnv } from "../server.js";
import { toolConfig } from "../tool-defs.js";

const DEFAULT_WORKSPACE_SCOPES = MemorySearchScopeSchema.options;
const [, READ_PAGES] = PAT_SCOPES;

/**
 * #1218: Workspace L2 memory tools (`memory_search`, `memory_read`) on main `/mcp`.
 * Gated fail-closed on Quonfig `memory.enabled` (`allowStale: false`). Unlike
 * `/memory/mcp` (which strictly isolates to the private Memory folder), main
 * `/mcp` callers have approved workspace access so `allowWorkspace: true`
 * permits L2 retrieval across readable decisions, threads, and artifact versions
 * in addition to the caller's own sealed memory notes.
 */
export function registerMemoryTools(server: McpServer, t: ToolEnv): void {
  const sp = spacesOn(t.env);
  const resolvedFlags = t.flags ?? offlineFlags(t.env);
  // #5782: a scoped PAT with only `memory:read` (no `artifacts:read`) can
  // only search/read sealed memory notes, never workspace artifacts/threads.
  const allowWorkspace =
    t.tokenScopes == null || t.tokenScopes.includes(READ_PAGES);
  server.registerTool(
    "memory_search",
    toolConfig("memory_search", sp),
    (input, extra) =>
      guard(async () => {
        if (!(await isMemoryEnabled(t.env, t.exec, t.user))) {
          throw new ApiError(
            "not_found",
            "Shared memory is not enabled on this instance.",
          );
        }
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
    guard(async () => {
      if (!(await isMemoryEnabled(t.env, t.exec, t.user))) {
        throw new ApiError(
          "not_found",
          "Shared memory is not enabled on this instance.",
        );
      }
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
