import { evictDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vitest";
import { assistant } from "../../src/ai/assistant-agent.js";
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
