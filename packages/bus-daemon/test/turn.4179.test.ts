// #4179: set_turn, from a harness hook through the daemon to a stub hub.
import { daemonSetTurn } from "@oa/bus-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonHarness, stopAll } from "./helpers.ts";

afterEach(async () => {
  await stopAll();
});

const GATE = "0.106.0";

async function bus(caps?: string[]) {
  let now = 1_000_000;
  const h = await daemonHarness({
    version: GATE,
    statusRosterMs: 10,
    status: { now: () => now },
  });
  h.toDaemon({
    id: "w",
    type: "hello_ok",
    machine_id: "1".repeat(16),
    machine_label: "laptop",
    server_version: GATE,
    ...(caps ? { caps } : {}),
  });
  const a = await h.adapter("A", { client_version: GATE });
  await vi.waitFor(() => expect(h.of("agent_up")).toHaveLength(1));
  const turn = (state: "working" | "idle", atMs: number) =>
    daemonSetTurn({
      path: h.socketPath,
      agentRef: a.welcome.agent_ref,
      state,
      atMs,
    });
  return {
    h,
    turn,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("set_turn", () => {
  it("forwards changes, throttles repeats and drops a late working", async () => {
    const { h, turn, advance } = await bus(["turn_state"]);
    expect(await turn("working", 10)).toBe(true);
    // A repeat within the heartbeat window is taken but not sent.
    expect(await turn("working", 20)).toBe(true);
    advance(60_000);
    expect(await turn("working", 30)).toBe(true);
    expect(await turn("idle", 50)).toBe(true);
    // A PostToolUse hook that started before Stop, or on the same tick.
    expect(await turn("working", 40)).toBe(false);
    expect(await turn("working", 50)).toBe(false);
    await vi.waitFor(() =>
      expect(h.of("agent_turn").map((f) => f.state)).toEqual([
        "working",
        "working",
        "idle",
      ]),
    );
  });

  it("sends nothing to a hub without turn_state", async () => {
    const { h, turn } = await bus();
    expect(await turn("working", 10)).toBe(false);
    await h.quiet();
    expect(h.of("agent_turn")).toHaveLength(0);
  });
});
