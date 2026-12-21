import {
  AI_GUARDED_AUTHORING_FLAG,
  AI_TOOL_SEARCH_FLAG,
  AI_WORKSPACE_READS_FLAG,
  ANALYTICS_MCP_TRACKING_FLAG,
  DESIGN_HTML_ARTBOARDS_FLAG,
  DesignCommitSchema,
  DesignCreateSchema,
  HOSTED_AI_FLAG,
  type RuntimeFlags,
} from "@oa/shared";
import { capOfCaller, suspendedMember } from "../auth/authz.js";
import { orgCan } from "../auth/policy.js";
import { createServer } from "../mcp/server.js";
import { currentAuthor, unavailable } from "./author-access.js";
import { callRegisteredTool } from "./mcp-handler.js";
import type { CatalogTool } from "./tool-catalog.js";
import type { HostedAiToolContext, HostedAiToolOutcome } from "./tools.js";

function enabled(flags: RuntimeFlags) {
  return (
    flags[HOSTED_AI_FLAG] &&
    flags[AI_TOOL_SEARCH_FLAG] &&
    flags[AI_WORKSPACE_READS_FLAG] &&
    flags[AI_GUARDED_AUTHORING_FLAG] &&
    flags["design.enabled"]
  );
}

const placement = new Set(["spaceId", "folderId", "folderPath", "autoFile"]);
export function designCreationTool(
  t: CatalogTool,
  flags: RuntimeFlags,
): CatalogTool[] {
  if (!enabled(flags)) return [];
  const html = flags[DESIGN_HTML_ARTBOARDS_FLAG];
  const summary =
    "Create a private Design in your personal space. Supply title and a new UUID requestId. Reuse that ID only to retry the same creation. Send pages for native boards and optional styles, or template blank for an empty canvas." +
    (html ? " HTML artboards are enabled." : " Native boards only.");
  return [
    {
      ...t,
      summary,
      description: summary,
      schema: () => {
        const schema = t.schema();
        const properties = {
          ...(schema.properties as Record<string, unknown>),
        };
        for (const key of placement) delete properties[key];
        if (!html) {
          delete properties.html;
          delete properties.files;
        }
        return { ...schema, properties };
      },
    },
  ];
}

const denied: HostedAiToolOutcome = {
  ok: false,
  output: {
    error: "unavailable",
    message:
      "Check the Design input and your access. Reuse the same request ID for a retry.",
  },
};
export async function executeDesignCreate(
  ctx: HostedAiToolContext,
  raw: Record<string, unknown>,
): Promise<HostedAiToolOutcome> {
  try {
    if (
      !ctx.agent.hosted ||
      capOfCaller(ctx.caller) !== null ||
      Object.keys(raw).some((key) => placement.has(key))
    )
      return denied;
    const input = DesignCreateSchema.parse(raw);
    const html =
      input.html !== undefined ||
      input.files !== undefined ||
      input.pages?.some((p) =>
        p.boards.some((b) => b.kind === "html" || b.src !== undefined),
      );
    const verify = async () => {
      const { fresh, flags } = await currentAuthor(ctx);
      if (
        !enabled(flags) ||
        (html && !flags[DESIGN_HTML_ARTBOARDS_FLAG]) ||
        capOfCaller(fresh.caller) !== null ||
        !orgCan(fresh.user, "artifact.create", {
          cap: capOfCaller(fresh.caller),
          suspended: suspendedMember(fresh.user),
        })
      )
        throw unavailable();
      return { fresh, flags };
    };
    const { fresh, flags } = await verify();
    let claimed = false;
    let created = false;
    const server = createServer({
      env: ctx.env,
      user: fresh.user,
      agent: ctx.agent,
      exec: ctx.exec,
      sessionEpoch: fresh.sessionEpoch,
      flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
      assistantCreateDesign: {
        async claim() {
          if (claimed) throw unavailable();
          claimed = true;
          const current = await verify();
          if (
            current.fresh.user.id !== fresh.user.id ||
            current.fresh.sessionEpoch !== fresh.sessionEpoch
          )
            throw unavailable();
          return current.fresh.caller;
        },
        committed({ id, version, url }) {
          created = true;
          ctx.effects.published.push({ id, version, url });
        },
      },
    });
    const result = await callRegisteredTool(server, "design_create", input);
    const page = DesignCommitSchema.parse(result?.structuredContent);
    return { ok: true, output: { ...page, created } };
  } catch {
    return denied;
  }
}
