// #3593 Phase 1: a root's proof survives a transient daemon restart, the same
// value is offered on the new link, and an untaken offer retries on a timer
// (1, 2, 4, 8 s, then 15 s). Timers are injected and fired by hand; no sleeps.
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { PluginApi } from "../src/api.ts";
import { registerBus } from "../src/register.ts";
import { caller, flush, Hub, newBus, online } from "./support.ts";

type Handler = (ev: unknown, ctx: unknown) => unknown;
const ARG = "_oa_agent_proof";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function setup() {
  const hub = new Hub();
  const timers: { ms: number; fn: () => void; cancelled: boolean }[] = [];
  const bus = newBus(hub, {
    schedule: (fn, ms) => {
      const t = { ms, fn, cancelled: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
  });
  const hooks: Record<string, Handler[]> = {};
  registerBus(
    {
      config: {
        mcp: { servers: { "open-artifacts": { url: "https://oa/mcp" } } },
      },
      registerTool: () => {},
      on: (h: string, fn: Handler) => {
        hooks[h] = [...(hooks[h] ?? []), fn];
      },
    } as unknown as PluginApi,
    bus,
  );
  const call = async (runId: string) => {
    const out = (await hooks.before_tool_call?.[0]?.(
      { toolName: "open-artifacts__get_artifact", params: {}, runId },
      {
        toolName: "open-artifacts__get_artifact",
        agentId: "main",
        sessionKey: "agent:main:main",
        runId,
      },
    )) as { params?: Record<string, string> } | undefined;
    return out?.params?.[ARG];
  };
  const live = () => timers.filter((t) => !t.cancelled);
  const fire = async () => {
    const t = live()[0];
    if (!t) throw new Error("no timer");
    t.cancelled = true;
    t.fn();
    await flush();
    return t.ms;
  };
  return { hub, bus, call, live, fire };
}

describe("#3593 openclaw proof durability", () => {
  it("A+B: a dropped link keeps the proof, and the reconnect offers the same value", async () => {
    const s = setup();
    await online(s.bus, caller({ runId: "run-1" }));
    const first = await s.call("run-1");
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    s.hub.clients[0]?.drop();
    // Closed, not yet reconnected: this call still carries the proof, and it starts the reconnect.
    expect(await s.call("run-1")).toBe(first);
    await flush();
    expect(s.hub.proofs).toHaveLength(2);
    expect(s.hub.proofs[1]?.hash).toBe(sha(first as string));
    expect(await s.call("run-1")).toBe(first);
  });

  it("C: an untaken offer retries 1, 2, 4, 8 s then every 15 s, until bound", async () => {
    const s = setup();
    s.hub.proofAnswer = "unbound";
    await online(s.bus, caller({ runId: "run-1" }));
    expect(await s.call("run-1")).toBeUndefined();
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) seen.push(await s.fire());
    expect(seen).toEqual([1000, 2000, 4000, 8000, 15000, 15000]);
    expect(s.hub.proofs).toHaveLength(7);
    expect(new Set(s.hub.proofs.map((p) => p.hash)).size).toBe(1);
    s.hub.proofAnswer = "bound";
    await s.fire();
    expect(s.live()).toHaveLength(0);
    expect(await s.call("run-1")).toBeDefined();
  });

  it("C: a close cancels the pending retry", async () => {
    const s = setup();
    s.hub.proofAnswer = "error";
    await online(s.bus, caller({ runId: "run-1" }));
    expect(s.live()).toHaveLength(1);
    s.hub.down = true;
    s.hub.clients[0]?.drop();
    expect(s.live()).toHaveLength(0);
  });

  for (const how of ["unbound reply", "rejection"] as const) {
    it(`C: an older offer settling late (${how}) leaves the new link's retry armed`, async () => {
      const s = setup();
      s.hub.proofAnswer = "unbound";
      await online(s.bus, caller({ runId: "run-1" }));
      const l1 = s.hub.clients[0];
      if (!l1) throw new Error("no link");
      // Offer on link 1 (its first retry), reply held.
      l1.hold = true;
      await s.fire();
      expect(s.hub.proofs).toHaveLength(2);
      // Link 1 closes; a turn reopens link 2, whose offer is not taken and arms its retry.
      l1.drop();
      s.bus.buildPrompt(caller({ runId: "run-2" }));
      await flush();
      const l2 = s.hub.clients[1];
      expect(s.hub.proofs).toHaveLength(3);
      expect(s.live()).toHaveLength(1);
      const armed = s.live()[0];
      // Now the older offer settles.
      if (how === "rejection") l1.fail();
      else l1.settle(false);
      await flush();
      await flush();
      expect(s.live()).toEqual([armed]);
      // Fired with no new turn or tool call: link 2 gets its link_proof.
      await s.fire();
      expect(s.hub.proofs).toHaveLength(4);
      expect(s.hub.proofs[3]?.client).toBe(l2);
    });
  }
});
