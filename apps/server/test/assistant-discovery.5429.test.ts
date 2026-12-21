import { env } from "cloudflare:workers";
import { HOSTED_AI_DEFAULT_MODEL, newId } from "@oa/shared";
import { expect, it } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import {
  HOSTED_EXCLUDED_DISK_TOOLS,
  isInline,
  oaInventory,
} from "../src/ai/tool-catalog.js";
import { routeTool, turnCatalog } from "../src/ai/tool-routing.js";
import type { HostedAiToolContext } from "../src/ai/tools.js";
import { runtimeFlags } from "../src/flags/index.js";
import { mintHostedAiJobCaller } from "../src/page-reads/index.js";
import { login } from "./helpers.js";

const enabled = [
  "agents.hosted_ai",
  "ai.tool_search",
  "ai.workspace_reads",
  "ai.guarded_authoring",
  "ai.assistant_watches",
  "ai.connectors",
  "mcp.instance_config",
  "asks.system",
  "artifacts.streams",
  "artifacts.esigning",
  "docs.enabled",
  "design.enabled",
  "folders.enabled",
  "memory.enabled",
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
    FLAG_OVERRIDES: enabled,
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

// Inventory coverage alone misses tools filtered out before the model sees
// them. Track unfinished #5429 adapters here, never in the disk exclusions.
// Remove each entry when its guarded route lands. New gaps fail this test.
const pending = new Set([
  "design_undo",
  "attach_artifact",
  "detach_artifact",
  "request_signatures",
  "withdraw_signature_request",
  "trash_folder",
  "restore_folder",
  "move_artifact_folder",
  "move_artifacts_folder",
  "move_folder",
  "share_artifact",
  "unshare_artifact",
  "set_visibility",
  "delete_artifact",
  "undelete_artifact",
  "artifact_data_set",
  "artifact_data_delete",
  "withdraw_ask",
  "remove_ask_slot",
  "bus_role_propose",
  "fetch",
  "follow",
  "unfollow",
  "propose_reach",
]);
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
    // GitHub reads require the self-hosted app grant. Watches require hosted billing.
    const missing = registry
      .filter((t) => !catalog.allowed.has(t.name))
      .map((t) => t.name);
    expect([...pending].filter((name) => catalog.allowed.has(name))).toEqual(
      [],
    );
    expect(missing.filter((name) => !pending.has(name)).sort()).toEqual(
      hosted ? [...github].sort() : ["following"],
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
