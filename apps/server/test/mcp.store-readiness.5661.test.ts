// #5661: what connector directories check, asserted on the live wire of both
// MCP endpoints, hosted and self-hosted: the schema subset, no flag-off tools,
// neutral descriptions and instructions, and accurate annotations.
import { env } from "cloudflare:workers";
import { newId } from "@oa/shared";
import { describe, expect, it } from "vitest";
import { createPat } from "../src/auth/pat.js";
import { TOOL_POLICY } from "../src/auth/route-policy-table.js";
import { FLAG_LISTED_TOOLS } from "../src/mcp/tool-list.js";
import { toWireSchema } from "../src/mcp/wire-schema.js";
import { login } from "./helpers.js";
import { connect, E, MCP_URL, MEMORY_URL, tool } from "./mcp-helpers.js";

/** Every flag that adds or reshapes a tool or its schema. */
const ALL_ON = [
  "design.enabled",
  "design.html_artboards",
  "docs.enabled",
  "artifacts.react_runtime",
  "artifacts.esigning",
  "artifacts.streams",
  "folders.bulk_mcp_move",
  "mcp.instance_config",
  "mcp.unified_memory",
  "onboarding.context_bootstrap",
  "knowledge.graph",
];
const flags = (on: boolean) =>
  ALL_ON.map((f) => `${f}=${on ? 1 : 0}`).join(",");

const MODES = [
  ["self-hosted", ""],
  ["hosted", "1"],
] as const;

type Listed = Awaited<ReturnType<typeof listAll>>;

async function listAll(url: string, HOSTED: string, on: boolean) {
  const u = await login(`store-${newId().slice(0, 8).toLowerCase()}@x.com`);
  const { token } = await createPat(env, u.userId, "store");
  const c = await connect(token, {
    url,
    env: E({
      HOSTED,
      FEATURES: "spaces,bus",
      PLAN: "paid",
      DOCS_PREVIEW: "1",
      GITHUB_APP_ID: "123",
      GITHUB_APP_PRIVATE_KEY: "fixture",
      FLAG_OVERRIDES: flags(on),
    }),
  });
  const { tools } = await c.listTools();
  const instructions = c.getInstructions() ?? "";
  await c.close();
  return { tools, instructions };
}

const FORBIDDEN_KEYS = [
  "const",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "oneOf",
  "$ref",
  "$defs",
  "propertyNames",
];

/** Forbidden keywords in keyword positions (a property may be named `const`). */
function forbidden(node: unknown, path: string, out: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const [i, v] of node.entries()) forbidden(v, `${path}.${i}`, out);
  } else if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (FORBIDDEN_KEYS.includes(key)) out.push(`${path}.${key}`);
      if (key === "enum" || key === "default") continue;
      if (key === "properties")
        for (const [name, v] of Object.entries(value as object))
          forbidden(v, `${path}.${name}`, out);
      else forbidden(value, `${path}.${key}`, out);
    }
  }
  return out;
}

/** Host-tool overrides, shell recipes and habits a directory rejects. */
const STEERING: readonly RegExp[] = [
  /^Open Artifacts: /,
  /\bcurl\b/i,
  /your harness/i,
  /harness prompt/i,
  /AskUserQuestion|ask_question/,
  /don't use it\b/i,
  /\buse only these tools\b/i,
  /\bat session start\b/i,
  /\bbefore (asking|starting|your first|publishing|waiting)\b/i,
  /(^|\. )Always\b/,
  /without reading (it|them) into your context/i,
  /never passes through you/i,
  /do not (first )?read or print/i,
];

/** Every description string the client receives, with where it is. */
const texts = ({ tools, instructions }: Listed): [string, string][] => {
  const out: [string, string][] = [["instructions", instructions]];
  const walk = (node: unknown, where: string) => {
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node))
      if (key === "description" && typeof value === "string")
        out.push([where, value]);
      else walk(value, `${where}.${key}`);
  };
  for (const t of tools) walk(t, t.name);
  return out;
};

const FIXED: Record<string, Partial<Record<string, boolean>>> = {
  edit_comment: { idempotentHint: true },
  place_ask: { idempotentHint: true },
  set_visibility: { idempotentHint: true },
  artifact_data_set: { idempotentHint: true },
  artifact_data_update: { idempotentHint: true },
  edit_doc: { openWorldHint: false },
  move_artifact_folder: { openWorldHint: false },
  move_artifacts_folder: { openWorldHint: false },
  move_folder: { openWorldHint: false },
  add_comment: { openWorldHint: false },
};

describe.each(MODES)("MCP store readiness, %s (#5661)", (_, HOSTED) => {
  describe.each([
    ["flags on", true],
    ["flags off", false],
  ] as const)("%s", (__, on) => {
    it.each([
      ["/mcp", MCP_URL],
      ["/memory/mcp", MEMORY_URL],
    ])("%s: portable schemas and neutral text", async (___, url) => {
      const listed = await listAll(url, HOSTED, on);
      expect(listed.tools.length).toBeGreaterThan(0);
      expect(
        listed.tools.flatMap((t) => forbidden(t.inputSchema, t.name)),
      ).toEqual([]);
      for (const [where, text] of texts(listed))
        for (const re of STEERING) expect(text, where).not.toMatch(re);
    });

    it("lists a flag-gated tool only while its flag is on", async () => {
      const names = (await listAll(MCP_URL, HOSTED, on)).tools.map(
        (t) => t.name,
      );
      for (const name of Object.keys(FLAG_LISTED_TOOLS)) {
        expect(names.includes(name), name).toBe(on);
      }
      expect(names.includes("memory_search")).toBe(true);
      expect(names.includes("memory_read")).toBe(true);
      expect(names.includes("edit_doc")).toBe(true);
      expect(names.includes("inspect_instance_config")).toBe(on);
    });
  });

  it("annotates the corrected tools", async () => {
    const main = (await listAll(MCP_URL, HOSTED, true)).tools;
    for (const [name, hints] of Object.entries(FIXED))
      expect(
        main.find((t) => t.name === name)?.annotations,
        name,
      ).toMatchObject(hints);
    const memory = (await listAll(MEMORY_URL, HOSTED, true)).tools;
    expect(
      memory.find((t) => t.name === "save_memory")?.annotations,
    ).toMatchObject({ openWorldHint: false });
    for (const name of [
      "move_artifact_folder",
      "move_artifacts_folder",
      "move_folder",
    ])
      expect(main.find((t) => t.name === name)?.description).toMatch(
        /^Request moving .*creates a confirmation ask card; nothing moves until confirmed/,
      );
  });
});

describe("flag-off tools (#5661)", () => {
  it("covers every tool whose policy names a flag", () => {
    const gated = Object.entries(TOOL_POLICY)
      .filter(([, p]) => p.runtimeFlag)
      .map(([name]) => name)
      // Never registered at all while off.
      .filter((n) => !/instance_|manage_connectors/.test(n));
    expect(Object.keys(FLAG_LISTED_TOOLS)).toEqual(
      expect.arrayContaining(gated),
    );
  });

  it("memory tools are always listed on /mcp", async () => {
    const u = await login(
      `store-mem-${newId().slice(0, 8).toLowerCase()}@x.com`,
    );
    const c = await connect((await createPat(env, u.userId, "m")).token, {
      env: E(),
    });
    const names = (await c.listTools()).tools.map((t) => t.name);
    expect(names).toContain("memory_search");
    expect(names).toContain("memory_read");
    await c.close();
  });

  it("an unlisted tool still refuses a call with its own disabled error", async () => {
    const u = await login(
      `store-off-${newId().slice(0, 8).toLowerCase()}@x.com`,
    );
    const c = await connect((await createPat(env, u.userId, "o")).token);
    for (const [name, args, said] of [
      [
        "design_create",
        { title: "x", requestId: crypto.randomUUID() },
        /not enabled/i,
      ],
      [
        "append_upload_chunk",
        { uploadId: newId(), index: 0, data: "aGk=" },
        /disabled|not enabled/i,
      ],
    ] as const) {
      const r = await tool(c, name, args);
      expect(r.isError, name).toBe(true);
      expect(JSON.stringify(r.content), name).toMatch(said);
    }
    await c.close();
  });
});

describe("toWireSchema (#5661)", () => {
  it("rewrites keywords, keeps property names, and says a record's key rule", () => {
    expect(
      toWireSchema({
        type: "object",
        properties: {
          const: { type: "string", const: "a" },
          n: { type: "integer", exclusiveMinimum: 0 },
          m: {
            type: "object",
            propertyNames: { type: "string", pattern: "^a" },
            additionalProperties: { oneOf: [{ const: 1 }] },
          },
          id: { type: "string", format: "uuid", pattern: "x" },
        },
      }),
    ).toEqual({
      type: "object",
      properties: {
        const: { type: "string", enum: ["a"] },
        n: { type: "integer", minimum: 1 },
        m: {
          type: "object",
          description: "Keys match ^a.",
          additionalProperties: { anyOf: [{ enum: [1] }] },
        },
        id: { type: "string", format: "uuid" },
      },
    });
  });

  it("preserves both branches when a schema node combines oneOf and anyOf", () => {
    const out = toWireSchema({
      anyOf: [{ type: "string" }, { type: "number" }],
      oneOf: [{ const: "a" }, { const: 1 }],
      allOf: [{ description: "base" }],
    });
    expect(out).toEqual({
      allOf: [
        { description: "base" },
        { anyOf: [{ type: "string" }, { type: "number" }] },
        { anyOf: [{ enum: ["a"] }, { enum: [1] }] },
      ],
    });
    expect(forbidden(out, "combined")).toEqual([]);
  });
});
