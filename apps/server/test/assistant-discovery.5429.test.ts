import { env } from "cloudflare:workers";
import { HOSTED_AI_DEFAULT_MODEL, newId } from "@oa/shared";
import { expect, it } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { executeMcpRead } from "../src/ai/mcp-reads.js";
import {
  HOSTED_EXCLUDED_DISK_TOOLS,
  isInline,
  oaInventory,
} from "../src/ai/tool-catalog.js";
import { routeTool, turnCatalog } from "../src/ai/tool-routing.js";
import type { HostedAiToolContext } from "../src/ai/tools.js";
import { runtimeFlags } from "../src/flags/index.js";
import { toWireSchema } from "../src/mcp/wire-schema.js";
import { mintHostedAiJobCaller } from "../src/page-reads/index.js";
import { login } from "./helpers.js";

const enabled = [
  "agents.hosted_ai",
  "ai.tool_search",
  "ai.workspace_reads",
  "knowledge.graph",
  "ai.guarded_authoring",
  "ai.connectors",
  "mcp.instance_config",
  "asks.system",
  "artifacts.streams",
  "artifacts.esigning",
  "docs.enabled",
  "design.enabled",
  "folders.bulk_mcp_move",
  "memory.enabled",
  "onboarding.context_bootstrap",
]
  .map((flag) => `${flag}=true`)
  .join(",");

async function fixture(hosted: boolean): Promise<HostedAiToolContext> {
  const { userId } = await login(`discovery-${newId()}@x.com`, "owner");
  const installation = {
    ...env,
    HOSTED: hosted ? "1" : undefined,
    FEATURES: "spaces,bus",
    TIER: "team" as const,
    PLAN: "paid" as const,
    FLAG_OVERRIDES: `${enabled},design.html_artboards=false`,
    // Catalog only. No provider request, token generation or repository access.
    GITHUB_APP_ID: "123456",
    GITHUB_APP_PRIVATE_KEY: "fixture",
  };
  const auth = await mintHostedAiJobCaller(installation, userId);
  if (!auth) throw Error("missing user");
  return {
    env: installation,
    user: auth.user,
    caller: auth.caller,
    agent: hostedAiAgentAttr(),
    artifactId: newId(),
    threadId: newId(),
    githubGrant: hosted ? undefined : "fixture",
    bus: { attempts: 0, sent: 0, replace: true },
    images: new TurnImages(HOSTED_AI_DEFAULT_MODEL),
    effects: {
      postedComments: [],
      published: [],
      editedDocs: [],
      savedMemories: 0,
    },
  };
}

// #5429: Assistant receives the full peer reply inline (#5577). Only a
// local role holder can request wider project reach. The hosted proposal
// is design only. Fail on any new or stale exception to catalog parity.
const localBus = ["fetch", "follow", "following", "propose_reach", "unfollow"];
// #5718: linking and tagging need a separate private review path.
const graphWrites = ["link_artifacts", "tag_entity"];
const graphReads = ["get_backlinks", "get_entity_timeline", "list_entities"];
const registry = oaInventory({ docs: true, spaces: true });
const github = [
  "github_get_pr",
  "github_get_file",
  "github_get_checks",
  "github_get_diff",
  "github_list_releases",
];

it.each([true, false])(
  "accounts for every post-filter OA route with hosted=%s",
  async (hosted) => {
    const ctx = await fixture(hosted);
    const flags = await runtimeFlags(ctx.env, ctx.user);
    const catalog = turnCatalog(ctx, flags, [
      { slug: "external-test" },
      { slug: "oa" },
    ]);
    // The tier and member stay fixed. Connector names never change tools[].
    const prefix = JSON.stringify(turnCatalog(ctx, flags, []).tools);
    expect(JSON.stringify(catalog.tools)).toBe(prefix);
    expect(catalog.lines.join(" ")).toContain("connector:oa");
    expect(catalog.lines.join(" ")).not.toContain("inputSchema");
    const inline = registry.filter(isInline).map((t) => t.name);
    expect(catalog.tools.map((t) => t.function.name)).toEqual([
      ...inline,
      "search_tools",
      "call_tool",
    ]);
    // GitHub reads require the self-hosted app grant.
    const missing = registry
      .filter((t) => !catalog.allowed.has(t.name))
      .map((t) => t.name);
    // Exact equality also catches a local name that left the registry.
    const unavailable = hosted ? github : [];
    expect(missing.sort()).toEqual(
      [...localBus, ...graphWrites, ...unavailable].sort(),
    );
    const route = (name: string, args: Record<string, unknown>) =>
      routeTool(ctx, catalog, null, { id: newId(), name, arguments: args });
    for (const name of [...missing, ...HOSTED_EXCLUDED_DISK_TOOLS]) {
      expect(
        await route("call_tool", { source: "oa", name, args: {} }),
        name,
      ).toMatchObject({
        kind: "reply",
        content: expect.stringContaining("unavailable"),
      });
    }
    // Resolve only. Handler suites exercise actual writes with authorized fixtures.
    for (const name of catalog.allowed) {
      const result = await route("search_tools", { source: "oa", query: name });
      if (result.kind !== "reply") throw Error(name);
      const first = JSON.parse(
        result.content.slice(
          "<untrusted_content>".length,
          -"</untrusted_content>".length,
        ),
      ).tools[0];
      expect(first, name).toMatchObject({ source: "oa", name });
      expect(first.inputSchema ?? first.schemaPart, name).toBeTruthy();
      const inlineTool = catalog.tools.find((t) => t.function.name === name);
      if (inlineTool)
        expect(first.inputSchema, name).toEqual(inlineTool.function.parameters);
      if (
        name === "design_inspect" ||
        graphReads.includes(name) ||
        name === "save_memory"
      ) {
        const full = registry.find((t) => t.name === name)?.schema();
        expect(first.inputSchema, name).toEqual(toWireSchema(full));
      }
      if (name === "publish_artifact") {
        // Hosted Assistant omits the MCP-only typed aliases (#6131) from both
        // inline and search schemas while preserving them on the full MCP schema.
        const full = registry.find((t) => t.name === name)?.schema() as {
          properties: Record<string, unknown>;
        };
        for (const alias of [
          "fileEntries",
          "uploadId",
          "presenterNotesEntries",
        ]) {
          expect(full.properties).toHaveProperty(alias);
          expect(first.inputSchema.properties).not.toHaveProperty(alias);
          expect(
            (
              inlineTool?.function.parameters.properties as Record<
                string,
                unknown
              >
            )?.[alias],
          ).toBeUndefined();
        }
        const {
          fileEntries: _fe,
          uploadId: _uid,
          presenterNotesEntries: _pne,
          ...projectedProps
        } = full.properties;
        const expected = toWireSchema({ ...full, properties: projectedProps });
        expect(first.inputSchema, name).toEqual(expected);
        expect(inlineTool?.function.parameters, name).toEqual(expected);
        expect(first.summary).not.toMatch(
          /\b(fileEntries|uploadId|presenterNotesEntries)\b/,
        );
        expect(inlineTool?.function.description).not.toMatch(
          /\b(fileEntries|uploadId|presenterNotesEntries)\b/,
        );
        expect(
          first.inputSchema.properties.presenterNotes.description,
        ).toContain("Keys match ^[a-zA-Z0-9][a-zA-Z0-9_-]*$.");
      }
      if (name === "design_apply") {
        // Preserve the Assistant-only preview and apply steps and shrink
        // repeated UUID patterns without exposing the full editor schema.
        expect(first.inputSchema.properties.mode.enum).toEqual([
          "preview",
          "apply",
        ]);
        expect(first.inputSchema.properties.previewId.format).toBe("uuid");
        expect(first.inputSchema.properties.previewId.pattern).toBeUndefined();
        expect(first.inputSchema).toEqual(toWireSchema(first.inputSchema));
      }
      if (name === "design_create") {
        for (const field of [
          "spaceId",
          "folderId",
          "folderPath",
          "autoFile",
          "html",
          "files",
        ])
          expect(first.inputSchema.properties).not.toHaveProperty(field);
      }
      if (name === "add_comment")
        expect(JSON.stringify(first.inputSchema)).not.toContain('"action"');
      const local = { kind: "local", name, args: {} };
      expect(
        await route("call_tool", { name, args: {}, source: "oa" }),
        name,
      ).toEqual(local);
      if (catalog.inline.has(name))
        expect(await route(name, {}), name).toEqual(local);
    }
    expect(JSON.stringify(catalog.tools)).toBe(prefix);
  },
);

it.each([true, false])(
  "keeps private text publishing narrow when guarded authoring is off with hosted=%s",
  async (hosted) => {
    const ctx = await fixture(hosted);
    ctx.env.FLAG_OVERRIDES = enabled.replace(
      "ai.guarded_authoring=true",
      "ai.guarded_authoring=false",
    );
    const flags = await runtimeFlags(ctx.env, ctx.user);
    const catalog = turnCatalog(ctx, flags, []);
    const name = "publish_artifact";
    const inline = catalog.tools.find((t) => t.function.name === name);
    const result = await routeTool(ctx, catalog, null, {
      id: newId(),
      name: "search_tools",
      arguments: { source: "oa", query: name },
    });
    if (result.kind !== "reply") throw Error(name);
    const schema = JSON.parse(
      result.content.slice(
        "<untrusted_content>".length,
        -"</untrusted_content>".length,
      ),
    ).tools[0].inputSchema;
    expect(schema).toEqual(inline?.function.parameters);
    expect(schema.properties.visibility.enum).toEqual(["private"]);
    expect(schema.properties).not.toHaveProperty("presenterNotes");
    expect(schema.properties).not.toHaveProperty("files");
  },
);

it.each([
  "knowledge.graph",
  "ai.workspace_reads",
  "ai.tool_search",
  "agents.hosted_ai",
])("drops graph reads when %s turns off after discovery", async (flag) => {
  const ctx = await fixture(true);
  const catalog = turnCatalog(ctx, await runtimeFlags(ctx.env, ctx.user), []);
  ctx.env.FLAG_OVERRIDES = enabled.replace(`${flag}=true`, `${flag}=false`);
  const disabled = turnCatalog(ctx, await runtimeFlags(ctx.env, ctx.user), []);
  expect((await executeMcpRead(ctx, "list_entities", {})).ok).toBe(false);
  for (const name of graphReads) {
    expect(catalog.allowed.has(name), name).toBe(true);
    expect(disabled.allowed.has(name), name).toBe(false);
    expect(
      await routeTool(ctx, catalog, null, {
        id: newId(),
        name: "call_tool",
        arguments: { source: "oa", name, args: {} },
      }),
    ).toMatchObject({
      kind: "reply",
      content: expect.stringContaining("unavailable"),
    });
  }
});
