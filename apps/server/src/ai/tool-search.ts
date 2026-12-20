import { z } from "zod";
import { type CatalogTool, reservedNames } from "./tool-catalog.js";
import type { AiToolDefinition } from "./workers-ai.js";

export const SEARCH_TOOLS = "search_tools";
export const CALL_TOOL = "call_tool";
const source = z.string().min(1).max(256).optional();
export const SearchInput = z.strictObject({
  query: z.string().trim().min(1).max(160),
  source,
  offset: z.int().min(0).optional(),
  schemaOffset: z.int().min(0).optional(),
});
export const CallInput = z.strictObject({
  name: z.string().min(1).max(128),
  source,
  // Zod silently drops this own key during object parsing. Reject the
  // request instead of passing different arguments to the target.
  args: z.preprocess(
    (v) =>
      v && typeof v === "object" && Object.hasOwn(v, "__proto__") ? null : v,
    z.object({}).catchall(z.unknown()),
  ),
});

export const discoveryTools: AiToolDefinition[] = [
  {
    type: "function",
    function: {
      name: SEARCH_TOOLS,
      description:
        "Find tools by name, category or keywords. Use source oa for this workspace, a connected server name, or omit for all. Repeat with the returned offset or schemaOffset for more.",
      parameters: parameters(SearchInput),
    },
  },
  {
    type: "function",
    function: {
      name: CALL_TOOL,
      description:
        "Run a discovered tool. Copy its exact name and source and supply its arguments in args. A pending decision is not a completed action.",
      parameters: parameters(CallInput),
    },
  },
];
function parameters(schema: z.ZodType) {
  const { $schema: _, ...input } = z.toJSONSchema(schema, {
    target: "draft-7",
    io: "input",
  });
  return input;
}

type Search = z.infer<typeof SearchInput>;
const MAX_BYTES = 15950;
const encoder = new TextEncoder();
const size = (s: string) => encoder.encode(s).byteLength;
const words = (s: string) =>
  s
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
const text = (value: unknown) =>
  JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");

function score(tool: CatalogTool, query: string, terms: string[]) {
  if (tool.name === query) return 10000;
  if (tool.name.toLowerCase() === query.toLowerCase()) return 9000;
  if (tool.source === query.toLowerCase()) return 8000;
  const name = words(tool.name);
  const description = new Set(words(`${tool.description} ${tool.summary}`));
  let result = 0;
  for (const term of terms) {
    if (name.includes(term)) result += 10;
    else if (tool.category === term || tool.source === term) result += 6;
    else if (name.some((w) => w.startsWith(term))) result += 4;
    else if (description.has(term)) result += 1;
  }
  return result;
}

// Never slice serialized JSON or untrusted_content boundaries. Some exact
// Design schemas alone exceed a tool result. Return lossless chunks of the
// schema string on that path, with an explicit continuation for the same hit.
function schemaPage(
  meta: { name: string; source: string; summary: string },
  schema: Record<string, unknown>,
  index: number,
  more: boolean,
  start: number,
) {
  const json = JSON.stringify(schema);
  if (start >= json.length) return text({ error: "Invalid schema offset." });
  let end = Math.min(json.length, start + 12000);
  for (;;) {
    if (end < json.length && /[\uD800-\uDBFF]/.test(json[end - 1])) end--;
    if (end <= start) return text({ error: "Schema unavailable." });
    const page = text({
      tools: [{ ...meta, schemaPart: json.slice(start, end) }],
      ...(end < json.length
        ? { offset: index, schemaOffset: end }
        : more
          ? { offset: index + 1 }
          : {}),
    });
    if (size(page) <= MAX_BYTES) return page;
    end = start + Math.floor((end - start) / 2);
  }
}

// Stable continuation order across locales and deployments.
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function searchTools(inventory: readonly CatalogTool[], input: Search) {
  const terms = [...new Set(words(input.query))];
  const ranked = inventory
    .filter((t) => !input.source || t.source === input.source)
    .map((tool) => ({ tool, score: score(tool, input.query, terms) }))
    .filter((x) => x.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(a.tool.registry === "connector") -
          Number(b.tool.registry === "connector") ||
        compare(a.tool.source, b.tool.source) ||
        compare(a.tool.name, b.tool.name),
    );
  const tools = [];
  let i = input.offset ?? 0;
  for (; i < ranked.length && tools.length < 6; i++) {
    const tool = ranked[i].tool;
    const meta = {
      name: tool.name,
      source: tool.source,
      summary: tool.summary,
    };
    const inputSchema = tool.schema();
    const item = { ...meta, inputSchema };
    if (
      (input.schemaOffset !== undefined && !tools.length) ||
      size(text({ tools: [...tools, item], offset: i + 1 })) > MAX_BYTES
    ) {
      if (tools.length) break;
      return wrap(
        schemaPage(
          meta,
          inputSchema,
          i,
          i + 1 < ranked.length,
          input.schemaOffset ?? 0,
        ),
      );
    }
    tools.push(item);
  }
  return wrap(text({ tools, ...(i < ranked.length ? { offset: i } : {}) }));
}

const wrap = (json: string) => `<untrusted_content>${json}</untrusted_content>`;

// Never fall through to a connector when a named OA tool disappears.
export function resolveTool(
  tools: readonly CatalogTool[],
  name: string,
  source?: string,
) {
  const matches = tools.filter(
    (t) => t.name === name && (source === undefined || t.source === source),
  );
  if (matches.length !== 1) return undefined;
  const tool = matches[0];
  if (
    source === undefined &&
    tool.registry === "connector" &&
    reservedNames.has(name)
  )
    return undefined;
  return tool;
}
