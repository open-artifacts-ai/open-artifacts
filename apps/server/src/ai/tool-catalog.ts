import { BUS_TOOL_DEFS } from "@oa/bus-protocol";
import { z } from "zod";
import {
  MEMORY_TOOL_DEFS,
  STAGE_MEMORY_PROPOSALS_DEF,
} from "../mcp/memory-tool-defs.js";
import {
  STAGE_MEMORY_PROPOSALS_TOOL,
  TOOL_DEFS,
  type ToolName,
  toolConfig,
} from "../mcp/tool-defs.js";
import type { RemoteTool } from "./remote.js";

// The hosted agent has no client disk or upload transport. Inline files and
// edits still belong to publish_artifact.
export const HOSTED_EXCLUDED_DISK_TOOLS: ReadonlySet<string> = new Set([
  // Reserves a signed PUT for local bytes. Never put this URL into a
  // model result. Reading an uploaded picture remains supported.
  "create_comment_picture",
  "create_upload",
  "append_upload_chunk",
] satisfies ToolName[]);

// Include conditional registrations in inventory even when the current
// user cannot discover them. This also reserves their names for OA.
const memoryTools = {
  ...MEMORY_TOOL_DEFS,
  [STAGE_MEMORY_PROPOSALS_TOOL]: STAGE_MEMORY_PROPOSALS_DEF,
};

// Even a disabled local name requires explicit source selection before
// it may be routed to a third party.
export const reservedNames: ReadonlySet<string> = new Set([
  "search_tools",
  "call_tool",
  ...TOOL_DEFS.map((t) => t.name),
  ...Object.keys(memoryTools),
  ...BUS_TOOL_DEFS.map((t) => t.name),
]);

type Registry = "mcp" | "memory" | "bus" | "connector";
export type CatalogTool = {
  source: string;
  registry: Registry;
  name: string;
  summary: string;
  description: string;
  category: string;
  schema: () => Record<string, unknown>;
};

const frequent: ReadonlySet<string> = new Set([
  "get_artifact",
  "publish_artifact",
  "edit_doc",
  "add_comment",
  "list_comments",
  "react_to_comment",
  "list_artifacts",
  "search_artifacts",
  "memory_search",
  "memory_read",
  "save_memory",
  "list_agents",
  "send_message",
]);

export function isInline(tool: CatalogTool) {
  return tool.registry !== "connector" && frequent.has(tool.name);
}

function category(name: string) {
  if (name.startsWith("artifact_data_") || name.startsWith("stream_"))
    return "data";
  if (name.startsWith("design_")) return "design";
  if (name.startsWith("github_")) return "github";
  if (name.includes("folder") || name.includes("space")) return "folders";
  if (
    name.includes("comment") ||
    name.includes("ask") ||
    name === "list_user_decisions"
  )
    return "comments";
  if (name.includes("memory")) return "memory";
  if (name.startsWith("bus_")) return "bus";
  if (name.includes("instance_")) return "config";
  if (name.includes("sign")) return "signatures";
  if (name.includes("share") || name === "set_visibility") return "sharing";
  return "pages";
}

// Only immutable OA schemas are cached. Never retain a caller, feature
// snapshot, remote catalog or result between requests.
const schemas = new WeakMap<z.ZodType, Record<string, unknown>>();
export function schemaFor(input: z.ZodType) {
  const cached = schemas.get(input);
  if (cached) return cached;
  const { $schema: _, ...schema } = z.toJSONSchema(input, {
    target: "draft-7",
    io: "input",
  });
  schemas.set(input, schema);
  return schema;
}

// Inventory only. The caller filters this list for the current member and
// deployment. A catalog match is never authorization to execute a tool.
export function oaInventory(options: {
  docs: boolean;
  spaces: boolean;
}): CatalogTool[] {
  const tools: CatalogTool[] = [];
  for (const { name } of TOOL_DEFS) {
    if (HOSTED_EXCLUDED_DISK_TOOLS.has(name)) continue;
    if (
      (!options.docs && name === "edit_doc") ||
      (!options.spaces && name === "list_spaces")
    )
      continue;
    const def = toolConfig(name, options.spaces, options.docs);
    tools.push({
      source: "oa",
      registry: "mcp",
      name,
      category: category(name),
      summary: def.title,
      description: def.description,
      schema: () => schemaFor(def.inputSchema),
    });
  }
  for (const [name, def] of Object.entries(memoryTools)) {
    // The ordinary registry includes the workspace-capable superset of
    // memory_search and the same memory_read. Do not mask either one.
    if (name === "memory_search" || name === "memory_read") continue;
    tools.push({
      source: "oa",
      registry: "memory",
      name,
      category: "memory",
      summary: def.title,
      description: def.description,
      schema: () => schemaFor(def.inputSchema),
    });
  }
  for (const { name, description, inputSchema } of BUS_TOOL_DEFS) {
    tools.push({
      source: "oa",
      registry: "bus",
      name,
      category: "bus",
      description,
      summary: description.split(". ")[0],
      schema: () => inputSchema,
    });
  }
  return tools;
}

// Slugs contain only lowercase letters, digits and hyphens. Keep a custom
// server named "oa" addressable without ever aliasing the local registry.
export const connectorSource = (slug: string) =>
  slug === "oa" ? "connector:oa" : slug;

export function connectorInventory(
  slug: string,
  tools: readonly RemoteTool[],
): CatalogTool[] {
  return tools.map((t) => ({
    source: connectorSource(slug),
    registry: "connector",
    name: t.name,
    category: "connector",
    description: t.description ?? "",
    summary: t.description?.replace(/\s+/gu, " ").slice(0, 200) ?? t.name,
    schema: () => t.inputSchema,
  }));
}

// Only for trusted, inline model parameters. Search returns the full
// schema and dispatch still validates against the unchanged registry.
// Providers accept anyOf for our tagged unions, and singleton enums for
// literals. Key constraints stay enforced by the canonical input parser.
export function inlineParameters(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    switch (key) {
      case "propertyNames":
      case "$schema":
        break;
      case "const":
        output.enum = [value];
        break;
      case "properties":
        output.properties = Object.fromEntries(
          Object.entries(value as Record<string, Record<string, unknown>>).map(
            ([k, v]) => [k, inlineParameters(v)],
          ),
        );
        break;
      case "oneOf":
      case "anyOf":
      case "allOf":
        output[key === "oneOf" ? "anyOf" : key] = (
          value as Record<string, unknown>[]
        ).map(inlineParameters);
        break;
      case "items":
      case "additionalProperties":
        output[key] =
          value && typeof value === "object"
            ? inlineParameters(value as Record<string, unknown>)
            : value;
        break;
      default:
        output[key] = value;
    }
  }
  return output;
}
