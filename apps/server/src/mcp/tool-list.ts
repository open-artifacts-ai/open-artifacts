import type { McpServer } from "@modelcontextprotocol/server";
import {
  BULK_MCP_MOVE_FLAG,
  CONTEXT_BOOTSTRAP_FLAG,
  ESIGNING_FLAG,
  KNOWLEDGE_GRAPH_FLAG,
  MCP_UNIFIED_MEMORY_FLAG,
  REACT_RUNTIME_FLAG,
  type RuntimeFlagKey,
  type RuntimeFlags,
  STREAMS_FLAG,
} from "@oa/shared";
import type { ToolName } from "./tool-defs.js";
import { toWireSchema } from "./wire-schema.js";

/**
 * #5661: the /mcp tools `tools/list` leaves out while their flag is off.
 * (edit_doc, the bus, GitHub and instance config tools are never registered.)
 */
export const FLAG_LISTED_TOOLS: Readonly<
  Partial<Record<ToolName, RuntimeFlagKey>>
> = {
  design_create: "design.enabled",
  design_inspect: "design.enabled",
  design_apply: "design.enabled",
  design_undo: "design.enabled",
  append_upload_chunk: REACT_RUNTIME_FLAG,
  request_signatures: ESIGNING_FLAG,
  signing_status: ESIGNING_FLAG,
  withdraw_signature_request: ESIGNING_FLAG,
  move_artifacts_folder: BULK_MCP_MOVE_FLAG,
  stream_health: STREAMS_FLAG,
  get_backlinks: KNOWLEDGE_GRAPH_FLAG,
  list_entities: KNOWLEDGE_GRAPH_FLAG,
  get_entity_timeline: KNOWLEDGE_GRAPH_FLAG,
  link_artifacts: KNOWLEDGE_GRAPH_FLAG,
  tag_entity: KNOWLEDGE_GRAPH_FLAG,
  load_memory: MCP_UNIFIED_MEMORY_FLAG,
  save_memory: MCP_UNIFIED_MEMORY_FLAG,
  forget_memory: MCP_UNIFIED_MEMORY_FLAG,
  stage_memory_proposals: CONTEXT_BOOTSTRAP_FLAG,
};

/** The registered tools `tools/list` leaves out under `flags`. */
export function unlistedTools(
  flags: RuntimeFlags,
  env: { STREAM_HUB?: unknown },
): ReadonlySet<string> {
  const off = new Set(
    Object.entries(FLAG_LISTED_TOOLS)
      .filter(([, flag]) => flags[flag] !== true)
      .map(([name]) => name),
  );
  if (flags[MCP_UNIFIED_MEMORY_FLAG] !== true) {
    off.add("stage_memory_proposals");
  }
  if (!env.STREAM_HUB) off.add("stream_health");
  return off;
}

type ListHandler = (
  request: unknown,
  ctx: unknown,
) => unknown | Promise<unknown>;

/**
 * Rewrites what `tools/list` answers: drops `unlisted` tools and exports each
 * input schema through toWireSchema. Calls are untouched: an unlisted tool
 * still answers with its own "disabled" error. Run after every registration.
 */
export function exportToolList(
  server: McpServer,
  unlisted: ReadonlySet<string> = new Set(),
): void {
  const handlers = (
    server.server as unknown as {
      _requestHandlers: Map<string, ListHandler>;
    }
  )._requestHandlers;
  const list = handlers.get("tools/list");
  if (!list) throw new Error("tools/list has no handler to export");
  handlers.set("tools/list", async (request, ctx) => {
    const result = (await list(request, ctx)) as {
      tools: { name: string; inputSchema: unknown }[];
    };
    return {
      ...result,
      tools: result.tools
        .filter((tool) => !unlisted.has(tool.name))
        .map((tool) => ({
          ...tool,
          inputSchema: toWireSchema(tool.inputSchema),
        })),
    };
  });
}
