import {
  evictDurableObject,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { assistant } from "../../src/ai/assistant-agent.js";
import { SCRATCH_TTL_MS } from "../../src/ai/scratch.js";
import { type SharedEnv, withTenantEnv } from "../../src/multitenant/env.js";
import { tenant } from "./fixture.js";

it("keeps the same member's personal connectors and status separate across hosted workspaces after eviction", async () => {
  const workspace = (id: string) =>
    withTenantEnv(env as unknown as SharedEnv, tenant(id));
  const a = workspace("ia5304aaaaaa");
  const b = workspace("ib5304bbbbbb");
  const first = assistant(a, "same");
  const second = assistant(b, "same");
  expect(first.id.toString()).not.toBe(second.id.toString());
  vi.stubGlobal("fetch", async (_url: URL, init: RequestInit) => {
    if (init.method === "GET") return new Response(null, { status: 405 });
    const rpc = JSON.parse(String(init.body));
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    const result =
      rpc.method === "initialize"
        ? {
            protocolVersion: rpc.params.protocolVersion,
            serverInfo: { name: "Notes", version: "1" },
            capabilities: { tools: {} },
          }
        : { tools: [] };
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  });
  try {
    const result = await first.manage({
      op: "create",
      input: {
        name: "Notes",
        serverUrl: "https://notes.example.org/mcp",
        authType: "none",
      },
    });
    expect(result.error).toBeUndefined();
    await first.report({
      agentKey: "hosted:assistant",
      phase: "thinking",
      label: "Thinking",
      model: "model",
      active: true,
    });
    expect(
      await a.BUS_HUB?.getByName("bus:same").currentAssistantStatus(),
    ).toMatchObject({ active: true });
    expect(
      await b.BUS_HUB?.getByName("bus:same").currentAssistantStatus(),
    ).toBeNull();
    await evictDurableObject(first);
    expect(await assistant(a, "same").servers()).toMatchObject([
      { slug: "notes" },
    ]);
    expect(await second.servers()).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("routes the same member's Assistant to the correct installation's bus", async () => {
  async function setup(install: string, name: string) {
    const workspace = withTenantEnv(
      env as unknown as SharedEnv,
      tenant(install),
    );
    await workspace.DB.prepare(
      "insert into users(id,email,name,role,created_at) values('same',?,'Owner','owner',1)",
    )
      .bind(workspace.OWNER_EMAIL)
      .run();
    const hub = workspace.BUS_HUB?.getByName("bus:same");
    if (!hub) throw new Error("Missing bus");
    await runInDurableObject(hub, (instance, state) => {
      Object.assign((instance as unknown as { env: object }).env, {
        FEATURES: "bus",
        AI: { run: vi.fn() },
        FLAG_OVERRIDES: "agents.hosted_ai=true",
      });
      state.storage.sql.exec(
        "insert into agents(id,org_id,namespace,name,kind,machine_id,native_ref,live,updated_at) values('same','owner','work',?,'codex','m','peer',1,1)",
        name,
      );
    });
    const agent = assistant(workspace, "same");
    await runInDurableObject(agent, (instance) => {
      Object.assign((instance as unknown as { env: object }).env, {
        FEATURES: "bus",
      });
    });
    return agent;
  }
  const a = await setup("ia5362aaaaaa", "Product");
  const b = await setup("ib5362bbbbbb", "Design");
  expect(
    (await a.listBusAgents("same"))?.agents.map((agent) => agent.name),
  ).toEqual(["Product"]);
  expect(
    (await b.listBusAgents("same"))?.agents.map((agent) => agent.name),
  ).toEqual(["Design"]);
  expect(
    await a.sendBusMessage("same", { to: "Design", text: "Review" }),
  ).toMatchObject({ ok: false, error: "unknown_agent" });
});

it("keeps turn scratch inside one installation and sweeps it under its lease (#5664)", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const start = Date.now();
    const at = (id: string) =>
      assistant(withTenantEnv(env as unknown as SharedEnv, tenant(id)), "same");
    const first = at("ia5664aaaaaa");
    const second = at("ib5664bbbbbb");
    const ref = "scratch:r1";
    expect(
      await first.scratchPut("same", "turn", "find", "private"),
    ).toMatchObject({ ref });
    expect(await first.scratchRead("same", "turn", { ref })).toMatchObject({
      slice: { content: "private" },
    });
    expect(await second.scratchRead("same", "turn", { ref })).toMatchObject({
      error: { code: "not_found" },
    });
    vi.setSystemTime(start + SCRATCH_TTL_MS + 1_000);
    expect(await runDurableObjectAlarm(first)).toBe(true);
    expect(await first.scratchRead("same", "turn", { ref })).toMatchObject({
      error: { code: "not_found" },
    });
  } finally {
    vi.useRealTimers();
  }
});
