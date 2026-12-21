import { ANALYTICS_MCP_TRACKING_FLAG, type RuntimeFlags } from "@oa/shared";
import { capOfCaller } from "../auth/authz.js";
import { createServer } from "../mcp/server.js";
import { currentAuthor, unavailable } from "./author-access.js";
import { callRegisteredTool } from "./mcp-handler.js";
import { moveEnabled, verifyMoveHost } from "./move-access.js";
import type { CatalogTool } from "./tool-catalog.js";
import type { HostedAiToolContext, HostedAiToolOutcome } from "./tools.js";

const bulk = "move_artifacts_folder";
// Keep the approval complete. The native bulk card names four pages.
const previewLimit = 4;
export const isMove = (name: string) =>
  name === "move_artifact_folder" || name === "move_folder" || name === bulk;
export function movePreviewTool(
  ctx: HostedAiToolContext,
  flags: RuntimeFlags,
  t: CatalogTool,
): CatalogTool[] {
  if (
    !ctx.artifactId ||
    !moveEnabled(flags, t.name === bulk) ||
    capOfCaller(ctx.caller) !== null
  )
    return [];
  const target =
    t.name === bulk
      ? "up to four pages"
      : t.name === "move_folder"
        ? "a folder"
        : "a page";
  const description = `Preview moving ${target}. Only the member can confirm the move and any access changes. The Ask stays on this private page. Omit askArtifactId.`;
  const schema = () => {
    const base = t.schema();
    const properties = {
      ...(base.properties as Record<string, Record<string, unknown>>),
    };
    delete properties.askArtifactId;
    if (t.name === bulk)
      properties.ids = { ...properties.ids, maxItems: previewLimit };
    return { ...base, properties };
  };
  return [{ ...t, description, summary: description, schema }];
}

const attempted = new WeakSet<HostedAiToolContext>();
export async function previewMove(
  ctx: HostedAiToolContext,
  name: string,
  args: Record<string, unknown>,
): Promise<HostedAiToolOutcome> {
  let committed = false;
  try {
    const { fresh, flags } = await currentAuthor(ctx);
    const page = ctx.artifactId;
    if (
      !page ||
      !ctx.agent.hosted ||
      !isMove(name) ||
      !moveEnabled(flags, name === bulk) ||
      capOfCaller(ctx.caller) !== null ||
      capOfCaller(fresh.caller) !== null ||
      (args.askArtifactId !== undefined && args.askArtifactId !== page) ||
      (name === bulk &&
        (!Array.isArray(args.ids) || args.ids.length > previewLimit))
    )
      throw unavailable();
    const server = createServer({
      env: ctx.env,
      user: fresh.user,
      sessionEpoch: fresh.sessionEpoch,
      agent: ctx.agent,
      exec: ctx.exec,
      flags: { ...flags, [ANALYTICS_MCP_TRACKING_FLAG]: false },
      assistantMove: {
        async claim(tool, host) {
          if (attempted.has(ctx) || tool !== name || host !== page)
            throw unavailable();
          attempted.add(ctx);
          await verifyMoveHost(
            ctx.env,
            fresh.user.id,
            page,
            fresh.sessionEpoch,
            name === bulk,
          );
        },
        committed() {
          committed = true;
          ctx.effects.workspaceWrites = (ctx.effects.workspaceWrites ?? 0) + 1;
        },
      },
    });
    const result = await callRegisteredTool(server, name, {
      ...args,
      askArtifactId: page,
    });
    if (result && committed)
      return { ok: true, output: { requested: true, moved: false } };
    if (
      result &&
      (result.structuredContent as { alreadyInFolder?: boolean })
        ?.alreadyInFolder === true
    )
      return { ok: true, output: { alreadyInFolder: true, moved: false } };
  } catch {
    /* Suppress access changes, member details and raw MCP errors. */
  }
  return {
    ok: false,
    output: committed
      ? {
          error: "receipt_unavailable",
          message: "Check the Ask on this page. Do not retry.",
        }
      : { error: "unavailable" },
  };
}
