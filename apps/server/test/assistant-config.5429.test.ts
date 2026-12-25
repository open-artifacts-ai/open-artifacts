import { env } from "cloudflare:workers";
import {
  CONFIG_OP,
  HOSTED_AI_DEFAULT_MODEL,
  newId,
  OPERATION_SECTION,
  TIER3_EXCLUDED_OPERATIONS,
} from "@oa/shared";
import { expect, it, vi } from "vitest";
import { hostedAiAgentAttr } from "../src/ai/identity.js";
import { TurnImages } from "../src/ai/images.js";
import { executeInstanceConfigTool as execute } from "../src/ai/instance-config-tools.js";
import * as sdk from "../src/ai/mcp-handler.js";
import { routeTool, turnCatalog } from "../src/ai/tool-routing.js";
import {
  type HostedAiToolContext,
  serializeToolResult,
} from "../src/ai/tools.js";
import { capOfCaller } from "../src/auth/authz.js";
import { offlineFlags } from "../src/flags/index.js";
import { createServer } from "../src/mcp/server.js";
import { mintHostedAiJobCaller } from "../src/page-reads/index.js";
import { patchMember, SYSTEM_ACTOR } from "../src/services/members.js";

import { login } from "./helpers.js";

const on =
  "agents.hosted_ai=true,mcp.instance_config=true,asks.system=true,ai.connectors=true";
async function fixture(hosted = false): Promise<HostedAiToolContext> {
  const { userId } = await login(`cfg-${newId()}@x.com`, "admin");
  const local = {
    ...env,
    FLAG_OVERRIDES: on,
    HOSTED: hosted ? "1" : undefined,
    TIER: "team" as const,
  };
  const auth = await mintHostedAiJobCaller(local, userId);
  if (!auth) throw new Error("Missing test user");
  expect(capOfCaller(auth.caller)).toBeNull();
  return {
    env: local,
    user: auth.user,
    caller: auth.caller,
    agent: hostedAiAgentAttr(),
    images: new TurnImages(HOSTED_AI_DEFAULT_MODEL),
    effects: {
      postedComments: [],
      published: [],
      editedDocs: [],
      savedMemories: 0,
    },
  };
}
const inspect = "inspect_instance_config";
const options = { afterRead: false, search: false };

it.each([false, true])(
  "rechecks the current member for admin reads (hosted %s)",
  async (hosted) => {
    const ctx = await fixture(hosted);
    const members = { section: "members" };
    expect((await execute(ctx, inspect, members, options)).ok).toBe(true);
    await patchMember(ctx.env, ctx.user.id, { role: "member" }, SYSTEM_ACTOR);
    expect((await execute(ctx, inspect, members, options)).ok).toBe(false);
    expect(ctx.effects.workspaceWrites).toBeUndefined();
  },
);

it.each([
  "epoch",
  "mcp.instance_config",
  "agents.hosted_ai",
  "ai.connectors",
  "ai.tool_search",
])(
  "withholds the result when %s changes after SDK dispatch",
  async (change) => {
    const ctx = await fixture();
    const call = sdk.callRegisteredTool;
    let received = false;
    const spy = vi
      .spyOn(sdk, "callRegisteredTool")
      .mockImplementationOnce(async (...args) => {
        const result = await call(...args);
        received = !!result?.structuredContent;
        if (change === "epoch")
          await env.DB.prepare(
            "update users set session_epoch=session_epoch+1 where id=?",
          )
            .bind(ctx.user.id)
            .run();
        else
          ctx.env.FLAG_OVERRIDES =
            change === "ai.tool_search"
              ? `${on},ai.tool_search=true`
              : on.replace(`${change}=true`, `${change}=false`);
        return result;
      });
    try {
      const result =
        change === "ai.connectors"
          ? await execute(ctx, "manage_connectors", { action: "list" }, options)
          : await execute(ctx, inspect, { section: "profile" }, options);
      expect(received).toBe(true);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result.output)).not.toContain(ctx.user.email);
    } finally {
      spy.mockRestore();
    }
  },
);

it("keeps the original actor, flags and tool allowlist even for direct calls", async () => {
  const ctx = await fixture();
  const profile = { section: "profile" };
  const other = await fixture();
  expect(
    (await execute({ ...ctx, caller: other.caller }, inspect, profile, options))
      .ok,
  ).toBe(false);
  expect((await execute(ctx, "list_artifacts", {}, options)).ok).toBe(false);
  expect(
    (await execute(ctx, inspect, { ...profile, bearerToken: "test" }, options))
      .ok,
  ).toBe(false);
  ctx.env.FLAG_OVERRIDES = on.replace(
    "agents.hosted_ai=true",
    "agents.hosted_ai=false",
  );
  expect((await execute(ctx, inspect, profile, options)).ok).toBe(false);
});

it("keeps config progressive and forwards only framed data through the registered handler", async () => {
  const ctx = await fixture();
  ctx.env.FLAG_OVERRIDES = `${on},ai.tool_search=true`;
  const flags = offlineFlags(ctx.env);
  const catalog = turnCatalog(ctx, flags, []);
  expect(catalog.allowed.has(inspect)).toBe(true);
  expect(catalog.inline.has(inspect)).toBe(false);
  const route = await routeTool(ctx, catalog, null, {
    id: "1",
    name: "call_tool",
    arguments: { source: "oa", name: inspect, args: { section: "profile" } },
  });
  expect(route.kind).toBe("local");
  if (route.kind !== "local") throw new Error("Missing local route");
  const res = await execute(ctx, route.name, route.args, {
    ...options,
    search: true,
  });
  expect(res.ok).toBe(true);
  expect(res.output.content).toContain(
    '<untrusted_content source="inspect_instance_config">',
  );
  expect(res.output.content).toContain(ctx.user.email);
  expect(res.output.content).toMatch(/<\/untrusted_content>$/);
});

it("discovers how to address a personal change without guessing targets", async () => {
  const ctx = await fixture();
  ctx.env.FLAG_OVERRIDES = `${on},ai.tool_search=true`;
  const catalog = turnCatalog(ctx, offlineFlags(ctx.env), []);
  const name = "propose_instance_change";
  expect(catalog.inline.has(name)).toBe(false);
  const result = await routeTool(ctx, catalog, null, {
    id: "proposal",
    name: "search_tools",
    arguments: { query: name, source: "oa" },
  });
  if (result.kind !== "reply") throw new Error("Missing search result");
  const { tools } = JSON.parse(
    result.content.slice(
      "<untrusted_content>".length,
      -"</untrusted_content>".length,
    ),
  );
  expect(tools[0].name).toBe(name);
  const { operation, section, patch, targetId, requestId } =
    tools[0].inputSchema.properties;
  for (const op of Object.values(CONFIG_OP)) {
    expect(operation.description).toContain(op);
    expect(OPERATION_SECTION[op]).toBe(op.split(".")[0]);
  }
  for (const op of TIER3_EXCLUDED_OPERATIONS)
    expect(operation.description).not.toContain(op);
  expect(section.description).toContain("profile.update");
  expect(patch.description).toContain("displayName");
  expect(targetId.description).toContain("Omit for personal settings");
  expect(requestId.description).toContain("fresh ID");
});

it("keeps afterRead in server context and counts the confirmation once", async () => {
  const ctx = await fixture();
  const name = "propose_instance_change";
  const args = {
    section: "assistant",
    operation: "assistant.update",
    patch: { customInstructions: "Keep it short" },
    reason: "Test",
    requestId: newId(),
  };
  const unbound = createServer({
    env: ctx.env,
    user: ctx.user,
    agent: ctx.agent,
    flags: offlineFlags(ctx.env),
    sessionEpoch: 0,
  });
  expect(await sdk.callRegisteredTool(unbound, name, args)).toBeNull();
  const res = await execute(ctx, name, args, {
    afterRead: true,
    search: false,
  });
  expect(res.ok).toBe(true);
  expect(res.output.status).toBe("confirmation_required");
  expect(res.output.confirm).toBe("passkey");
  const replay = await execute(ctx, name, args, {
    afterRead: true,
    search: false,
  });
  expect(replay.ok).toBe(true);
  expect(replay.output).toEqual(res.output);
  expect(ctx.effects.workspaceWrites).toBe(1);
});

it("counts a staged change and withholds its details when the receipt is lost", async () => {
  const ctx = await fixture();
  const call = sdk.callRegisteredTool;
  const spy = vi
    .spyOn(sdk, "callRegisteredTool")
    .mockImplementationOnce(async (...args) => {
      await call(...args);
      throw new Error("receipt unavailable");
    });
  try {
    const res = await execute(
      ctx,
      "propose_instance_change",
      {
        section: "assistant",
        operation: "assistant.update",
        patch: { customInstructions: "Fixture instructions" },
        reason: "Test",
        requestId: newId(),
      },
      { afterRead: true, search: false },
    );
    expect(res.ok).toBe(false);
    expect(res.output.error).toBe("receipt_unavailable");
    expect(JSON.stringify(res.output)).not.toContain("Fixture instructions");
    expect(ctx.effects.workspaceWrites).toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
  } finally {
    spy.mockRestore();
  }
});

it.each(["suspended", "lapsed", "solo"])(
  "blocks a hosted %s plan before dispatch and again before result release",
  async (mode) => {
    const ctx = await fixture(true);
    const current = await env.DB.prepare(
      "select value from settings where key='billing.plan'",
    ).first<string>("value");
    const setPlan = async (raw: string) =>
      env.DB.prepare(
        "insert or replace into settings(key,value) values ('billing.plan',?)",
      )
        .bind(raw)
        .run();
    const plan = JSON.stringify({
      tier: mode === "solo" ? "solo" : "team",
      status: mode === "solo" ? "active" : mode,
      version: 2,
      asOf: Date.now(),
      graceUntil: null,
      trialEndsAt: null,
    });
    const call = sdk.callRegisteredTool;
    let received = false;
    const spy = vi
      .spyOn(sdk, "callRegisteredTool")
      .mockImplementationOnce(async (...args) => {
        const result = await call(...args);
        received = !!result?.structuredContent;
        await setPlan(plan);
        return result;
      });
    try {
      const profile = { section: "profile" };
      const result = await execute(ctx, inspect, profile, options);
      expect(received).toBe(true);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result.output)).not.toContain(ctx.user.email);
      const live = await mintHostedAiJobCaller(ctx.env, ctx.user.id);
      if (mode === "solo") {
        expect(live).not.toBeNull();
        if (live) expect(capOfCaller(live.caller)).toBe("plan");
      } else expect(live).toBeNull();
      for (const [name, args] of [
        [inspect, profile],
        ["manage_connectors", { action: "list" }],
        [
          "propose_instance_change",
          {
            section: "assistant",
            operation: "assistant.update",
            patch: { customInstructions: "Fixture" },
            reason: "Test",
            requestId: newId(),
          },
        ],
      ] as const) {
        expect((await execute(ctx, name, args, options)).ok).toBe(false);
      }
      expect(spy).toHaveBeenCalledTimes(1);
      expect(ctx.effects.workspaceWrites).toBeUndefined();
    } finally {
      spy.mockRestore();
      if (current === null)
        await env.DB.prepare(
          "delete from settings where key='billing.plan'",
        ).run();
      else await setPlan(current);
    }
  },
);

it("rejects a search mode change between routing and dispatch", async () => {
  const ctx = await fixture();
  expect(
    (
      await execute(
        ctx,
        inspect,
        { section: "profile" },
        { ...options, search: true },
      )
    ).ok,
  ).toBe(false);
  ctx.env.FLAG_OVERRIDES = `${on},ai.tool_search=true`;
  expect(
    (await execute(ctx, inspect, { section: "profile" }, options)).ok,
  ).toBe(false);
});

it("bounds the encoded configuration preview and keeps its closing tag", async () => {
  const ctx = await fixture();
  const call = sdk.callRegisteredTool;
  const spy = vi
    .spyOn(sdk, "callRegisteredTool")
    .mockImplementationOnce(async (...args) => {
      const result = await call(...args);
      if (!result) return null;
      return {
        ...result,
        structuredContent: {
          section: "members",
          data: [{ name: '" \\'.repeat(6500) }],
        },
      };
    });
  try {
    const result = await execute(ctx, inspect, { section: "members" }, options);
    expect(result.ok).toBe(true);
    const message = serializeToolResult(result);
    expect(message.length).toBeLessThanOrEqual(24000);
    expect(JSON.parse(message).output.content).toMatch(
      /\[truncated\]\n<\/untrusted_content>$/,
    );
  } finally {
    spy.mockRestore();
  }
});
