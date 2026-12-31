import {
  AI_TOOL_SEARCH_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  type EditDocResult,
  HOSTED_AI_FLAG,
  IdSchema,
} from "@oa/shared";
import { capOfCaller } from "../auth/authz.js";
import { memoryTargets } from "../mcp/memory-guard.js";
import { createServer, type DocEditDiagnostic } from "../mcp/server.js";
import { authorizePage, refuseMemoryWrite } from "../page-reads/index.js";
import { docsAvailable } from "../services/docs-available.js";
import { currentAuthor } from "./author-access.js";
import { callRegisteredTool } from "./mcp-handler.js";
import type { HostedAiToolContext, HostedAiToolOutcome } from "./tools.js";

const denied: HostedAiToolOutcome = {
  ok: false,
  output: {
    error: "unavailable",
    message: "Check Doc access and read the current text before editing.",
  },
};

export async function executeDocEdit(
  ctx: HostedAiToolContext,
  args: Record<string, unknown>,
): Promise<HostedAiToolOutcome> {
  try {
    const { env, agent, exec } = ctx;
    const { fresh, flags } = await currentAuthor(ctx);
    if (
      !flags[HOSTED_AI_FLAG] ||
      !flags[AI_TOOL_SEARCH_FLAG] ||
      !docsAvailable(env, flags) ||
      !agent.hosted ||
      capOfCaller(ctx.caller) !== null ||
      capOfCaller(fresh.caller) !== null
    )
      return denied;
    const id = IdSchema.parse(args.id);
    // Keep the original cap as well as today's access. The handler checks
    // editor rights for direct edits and commenter eligibility for suggestions.
    const action = args.suggest === true ? "view" : "publish";
    const original = await authorizePage(env, ctx.caller, id, action);
    if (original.sealed) return denied;
    const current = await authorizePage(env, fresh.caller, id, action);
    if (current.sealed) return denied;
    await refuseMemoryWrite(
      env,
      fresh.user.id,
      memoryTargets("tool", "edit_doc", { input: args }),
    );
    if (
      args.expectedVersion !== undefined &&
      args.expectedVersion !== current.artifact.currentVersion
    )
      return {
        ok: false,
        output: {
          error: "version_conflict",
          message: "Read the current Doc before editing.",
        },
      };
    let docEditError: DocEditDiagnostic | undefined;
    const server = createServer({
      env,
      agent,
      exec,
      user: fresh.user,
      sessionEpoch: fresh.sessionEpoch,
      flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
      onDocEditError: (detail) => {
        docEditError = detail;
      },
    });
    const data = (await callRegisteredTool(server, "edit_doc", args))
      ?.structuredContent as EditDocResult | undefined;
    if (data?.id !== id || typeof data.version !== "number") {
      if (docEditError?.reason === "doc_unreadable") {
        return {
          ok: false,
          output: {
            error: "doc_unreadable",
            message: "Part of the Doc could not be read. No edit was applied.",
          },
        };
      }
      if (docEditError?.reason === "invalid_op") {
        const count = docEditError.tableCount;
        return {
          ok: false,
          output: {
            error: "invalid_op",
            tableCount: count,
            ...(docEditError.opIndex !== undefined
              ? { opIndex: docEditError.opIndex }
              : {}),
            message: `Invalid table operation (the doc has ${count} ${count === 1 ? "table" : "tables"}). Use 0-based tableIndex with direct edits (omit suggest), or read the Doc again.`,
          },
        };
      }
      return denied;
    }
    ctx.effects.editedDocs.push({
      id,
      version: data.version,
      ...(data.suggested ? { suggested: true as const } : {}),
    });
    // A compact receipt keeps document excerpts and SDK notices out of the
    // model's trusted tool output. Read current text through get_artifact.
    const {
      version,
      bytes,
      applied,
      savedVersion,
      suggested,
      suggestionIds,
      threadIds,
    } = data;
    return {
      ok: true,
      output: {
        id,
        version,
        bytes,
        applied,
        savedVersion,
        suggested,
        suggestionIds,
        threadIds,
      },
    };
  } catch {
    return denied;
  }
}
