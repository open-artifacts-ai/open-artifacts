// set_status, from the adapter through the daemon to a stub hub.
import { daemonSetWaiting, daemonStatus } from "@oa/bus-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonDeps } from "../src/index.ts";
import { STATUS_COPY, shouldAcceptWaiting } from "../src/status.ts";
import { daemonHarness, stopAll } from "./helpers.ts";

afterEach(async () => {
  vi.useRealTimers();
  await stopAll();
});

/** Any version: nothing gates on it. */
const GATE = "0.106.0";

/** The hub's hello_ok, once the daemon has read it (status reports its version). */
async function helloOk(
  h: Awaited<ReturnType<typeof daemonHarness>>,
  server_version = GATE,
  caps?: string[],
) {
  h.toDaemon({
    id: "w",
    type: "hello_ok",
    machine_id: "1".repeat(16),
    machine_label: "laptop",
    server_version,
    ...(caps ? { caps } : {}),
  });
  await vi.waitFor(async () =>
    expect(
      (await daemonStatus({ path: h.socketPath, timeoutMs: 3000 })).hub_version,
    ).toBe(server_version),
  );
}

/** A daemon, its hub's hello_ok read, with an adapter for agent A. */
async function bus(over: Partial<DaemonDeps> = {}) {
  // The stub hub answers no list: status must not wait for one.
  const h = await daemonHarness({ version: GATE, statusRosterMs: 10, ...over });
  await helloOk(h);
  const a = await h.adapter("A", { client_version: GATE });
  return { h, a };
}
/** Pacing that queues: one token, refilled slowly, and room for two frames. */
const tight = (rate = 4) => ({ pace: { burst: 1, rate, max: 2 } });
/**
 * The status guard's window and the pacer's refill run on a clock moved by
 * hand: installed before the daemon exists, so its timers are the fake ones.
 */
const fakeClock = () =>
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
/** Startup's frames are out and the bucket holds its one token again (`ms` of fake time). */
const drained = async (h: Awaited<ReturnType<typeof bus>>["h"], ms = 300) => {
  await slow(h, "agent_up");
  await vi.advanceTimersByTimeAsync(ms);
};
/** Waits for the n-th frame of a type on a slow queue. */
const slow = async (
  h: Awaited<ReturnType<typeof bus>>["h"],
  type: "list" | "status" | "agent_up",
  n = 1,
) =>
  vi.waitFor(() => expect(h.of(type).length).toBeGreaterThanOrEqual(n), {
    timeout: 4000,
  });
const list = (a: Awaited<ReturnType<typeof bus>>["a"]) =>
  void a.request({ type: "list" }).catch(() => {});

describe("set_status", () => {
  it("answers at once and sends the hub a status frame from the attested agent", async () => {
    const { h, a } = await bus();
    const reply = await a.request({
      type: "set_status",
      state: "working",
      label: "writing tests",
    });
    expect(reply).toEqual({ v: 1, id: expect.any(String), type: "status_set" });
    expect(await h.next("status")).toMatchObject({
      type: "status",
      from_ref: "A",
      state: "working",
      label: "writing tests",
    });
  });

  it.each(["bad_frame", "not_registered"])(
    "a late %s for that id is logged and told on the next call",
    async (code) => {
      const lines: string[] = [];
      const { h, a } = await bus({
        log: (m) => lines.push(m),
        status: { statusEveryMs: 1 },
      });
      await a.request({ type: "set_status", state: "idle" });
      const sent = await h.next("status");
      h.toDaemon({ id: sent.id, type: "error", code, message: "x" });
      await vi.waitFor(() =>
        expect(lines).toContain(`the hub refused a status from A: ${code}`),
      );
      expect(
        await a.request({ type: "set_status", state: "working" }),
      ).toMatchObject({
        type: "status_set",
        earlier: {
          code,
          message: STATUS_COPY[code as keyof typeof STATUS_COPY],
        },
      });
      // Told once.
      expect(
        await a.request({ type: "set_status", state: "working" }),
      ).not.toHaveProperty("earlier");
    },
  );

  it("refuses an invalid status locally: nothing reaches the hub", async () => {
    const { h, a } = await bus();
    for (const bad of [
      { state: "done" },
      { state: "idle", label: "x".repeat(65) },
      { state: "idle", label: "a\u0007b" },
    ])
      expect(await a.request({ type: "set_status", ...bad })).toMatchObject({
        type: "error",
        code: "bad_frame",
      });
    await h.quiet();
    expect(h.of("status")).toHaveLength(0);
  });

  it("the local guard: one frame per agent per window, the latest kept", async () => {
    fakeClock();
    const { h, a } = await bus({ status: { statusEveryMs: 300 } });
    const states = ["working", "blocked", "idle", "waiting_on_owner"] as const;
    const replies = states.map((state, i) =>
      a.request({ type: "set_status", state, label: `step ${i}` }),
    );
    // Every call is answered, the superseded ones included.
    for (const r of await Promise.all(replies))
      expect(r).toMatchObject({ type: "status_set" });
    await a.request({ type: "self" }); // every set_status above was read: the window is open
    await vi.advanceTimersByTimeAsync(300); // it closes: the latest goes
    await h.next("status", 2);
    expect(h.of("status").map((f) => [f.state, f.label])).toEqual([
      ["working", "step 0"],
      ["waiting_on_owner", "step 3"],
    ]);
    // Nothing else goes once the window closes with nothing queued.
    await vi.advanceTimersByTimeAsync(60_000);
    await h.quiet();
    expect(h.of("status")).toHaveLength(2);
    // Each agent has its own window.
    const b = await h.adapter("B", { client_version: GATE });
    await b.request({ type: "set_status", state: "idle" });
    await vi.waitFor(() =>
      expect(h.of("status").at(-1)).toMatchObject({ from_ref: "B" }),
    );
  });

  it("a status the backed-up queue drops goes again, the latest only", async () => {
    const lines: string[] = [];
    fakeClock();
    const { h, a } = await bus({
      hub: tight(),
      status: { statusEveryMs: 200 },
      log: (m) => lines.push(m),
    });
    await drained(h);
    list(a);
    await slow(h, "list");
    await a.request({ type: "set_status", state: "blocked", label: "dropped" });
    // Two more user frames overflow the queue: the status, oldest, goes.
    list(a);
    list(a);
    await a.request({ type: "self" }); // both lists were read: the queue overflowed
    await vi.advanceTimersByTimeAsync(2_000); // the guard's window, then every refill
    await slow(h, "status");
    expect(lines).toContain(
      "hub queue full: dropped a queued status frame (max 2)",
    );
    expect(h.of("status").map((f) => f.label)).toEqual(["dropped"]);
    // Re-sent from the guard, then nothing more.
    await vi.advanceTimersByTimeAsync(60_000);
    await h.quiet();
    expect(h.of("status")).toHaveLength(1);
  });

  it("a status lost with the link is told on the next call", async () => {
    fakeClock();
    const { h, a } = await bus({ hub: tight(1) });
    await drained(h, 1100);
    list(a);
    await slow(h, "list");
    await a.request({ type: "set_status", state: "blocked" });
    const first = h.hubSock();
    first?.terminate();
    await vi.waitFor(() => expect(h.hubSock()).not.toBe(first));
    await vi.waitFor(() => expect(h.daemon.hub.open).toBe(true));
    await helloOk(h);
    expect(
      await a.request({ type: "set_status", state: "idle" }),
    ).toMatchObject({
      type: "status_set",
      earlier: { code: "hub_unavailable" },
    });
    // The window the dropped status was held in ends: it must not go now.
    await vi.advanceTimersByTimeAsync(60_000);
    await h.quiet();
    expect(h.of("status").every((f) => f.state !== "blocked")).toBe(true);
  });
});

describe("set_status before hello_ok", () => {
  it("open but no hello_ok yet, before or after a drop: hub_unavailable", async () => {
    const h = await daemonHarness({ version: GATE, statusRosterMs: 10 });
    const a = await h.adapter("A", { client_version: GATE });
    const refused = { type: "error", code: "hub_unavailable" };
    expect(
      await a.request({ type: "set_status", state: "idle" }),
    ).toMatchObject(refused);
    await helloOk(h);
    expect(
      await a.request({ type: "set_status", state: "idle" }),
    ).toMatchObject({ type: "status_set" });
    // A reconnect forgets the last hub's version until its hello_ok.
    const first = h.hubSock();
    first?.terminate();
    await vi.waitFor(() => expect(h.hubSock()).not.toBe(first));
    await vi.waitFor(() => expect(h.daemon.hub.open).toBe(true));
    expect(
      await a.request({ type: "set_status", state: "idle" }),
    ).toMatchObject(refused);
  });

  it("refuses waiting_permission via set_status and gates agent_waiting on hub cap (#3363)", async () => {
    const h = await daemonHarness({ version: GATE, statusRosterMs: 10 });
    const a = await h.adapter("A", { client_version: GATE });
    await helloOk(h); // older hub: no waiting_permission cap

    // Agents cannot set waiting_permission via set_status.
    expect(
      await a.request({
        type: "set_status",
        state: "waiting_permission",
        label: "run a command",
      }),
    ).toMatchObject({ type: "error", code: "bad_frame" });

    // Labels outside the fixed set are refused.
    await expect(
      daemonSetWaiting({
        path: h.socketPath,
        agentRef: a.welcome.agent_ref,
        waiting: {
          kind: "permission",
          label: "rm -rf /" as "run a command",
        },
      }),
    ).rejects.toThrow("invalid waiting state");

    // Older hub without cap: daemon ignores cleanly with no errors and no frame sent.
    expect(
      await daemonSetWaiting({
        path: h.socketPath,
        agentRef: a.welcome.agent_ref,
        waiting: { kind: "permission", label: "run a command" },
      }),
    ).toBe(false);
    await h.quiet();
    expect(h.of("agent_waiting")).toHaveLength(0);

    // Reconnect to a hub that lists waiting_permission.
    const first = h.hubSock();
    first?.terminate();
    await vi.waitFor(() => expect(h.hubSock()).not.toBe(first));
    await vi.waitFor(() => expect(h.daemon.hub.open).toBe(true));
    await helloOk(h, GATE, ["waiting_permission"]);
    expect(
      await daemonSetWaiting({
        path: h.socketPath,
        agentRef: a.welcome.agent_ref,
        waiting: { kind: "permission", label: "run a command" },
      }),
    ).toBe(true);
    await vi.waitFor(() =>
      expect(h.of("agent_waiting").at(-1)).toMatchObject({
        from_ref: a.welcome.agent_ref,
        waiting: { kind: "permission", label: "run a command" },
      }),
    );

    // Clearing waiting sends waiting: null.
    expect(
      await daemonSetWaiting({
        path: h.socketPath,
        agentRef: a.welcome.agent_ref,
        waiting: null,
      }),
    ).toBe(true);
    await vi.waitFor(() =>
      expect(h.of("agent_waiting").at(-1)).toMatchObject({
        from_ref: a.welcome.agent_ref,
        waiting: null,
      }),
    );
  });

  it("drops stale async clears and stale waits with shouldAcceptWaiting (#5704)", () => {
    expect(
      shouldAcceptWaiting(undefined, {
        waiting: true,
        atMs: 1000,
        startTicks: 100n,
      }),
    ).toBe(true);

    // Late clear (smaller startTicks) cannot erase a newer permission wait,
    // even if wall clock atMs jumped forward (e.g. NTP skew).
    const active = { waiting: true, atMs: 2000, startTicks: 200n };
    expect(
      shouldAcceptWaiting(active, {
        waiting: false,
        atMs: 9000,
        startTicks: 199n,
      }),
    ).toBe(false);

    // Exact tick tie preserves an active permission wait.
    expect(
      shouldAcceptWaiting(active, {
        waiting: false,
        atMs: 2500,
        startTicks: 200n,
      }),
    ).toBe(false);

    // Strictly newer clear replaces active wait.
    expect(
      shouldAcceptWaiting(active, {
        waiting: false,
        atMs: 2100,
        startTicks: 201n,
      }),
    ).toBe(true);

    // Stale wait cannot resurrect after a newer clear.
    const cleared = { waiting: false, atMs: 3000, startTicks: 300n };
    expect(
      shouldAcceptWaiting(cleared, {
        waiting: true,
        atMs: 9999,
        startTicks: 250n,
      }),
    ).toBe(false);
    expect(
      shouldAcceptWaiting(cleared, {
        waiting: true,
        atMs: 3000,
        startTicks: 300n,
      }),
    ).toBe(true);

    // BigInt precision past Number.MAX_SAFE_INTEGER.
    expect(
      shouldAcceptWaiting(
        { waiting: true, startTicks: 9007199254740993n },
        { waiting: false, startTicks: 9007199254740992n },
      ),
    ).toBe(false);

    // atMs-only fallback (macOS / Windows).
    expect(
      shouldAcceptWaiting(
        { waiting: true, atMs: 5000 },
        { waiting: false, atMs: 4999 },
      ),
    ).toBe(false);
    expect(
      shouldAcceptWaiting(
        { waiting: true, atMs: 5000 },
        { waiting: false, atMs: 5000 },
      ),
    ).toBe(false);
    expect(
      shouldAcceptWaiting(
        { waiting: true, atMs: 5000 },
        { waiting: false, atMs: 5001 },
      ),
    ).toBe(true);

    // Legacy update without order metadata stays compatible.
    expect(shouldAcceptWaiting(active, { waiting: false })).toBe(true);
  });

  it("daemon ignores a late background clear arriving after a newer permission wait (#5704)", async () => {
    const h = await daemonHarness({ version: GATE, statusRosterMs: 10 });
    const a = await h.adapter("A", { client_version: GATE });
    await helloOk(h, GATE, ["waiting_permission"]);

    // Rejects malformed start_ticks cleanly.
    await expect(
      daemonSetWaiting({
        path: h.socketPath,
        agentRef: a.welcome.agent_ref,
        waiting: null,
        startTicks: "not-a-number",
      }),
    ).rejects.toThrow("invalid waiting state");

    // 1. Permission wait raised for tool call T2 (tick 200).
    expect(
      await daemonSetWaiting({
        path: h.socketPath,
        agentRef: a.welcome.agent_ref,
        waiting: { kind: "permission", label: "run a command" },
        atMs: 2000,
        startTicks: "200",
      }),
    ).toBe(true);
    await vi.waitFor(() => expect(h.of("agent_waiting")).toHaveLength(1));
    expect(h.of("agent_waiting")[0]).toMatchObject({
      from_ref: a.welcome.agent_ref,
      waiting: { kind: "permission", label: "run a command" },
    });

    // 2. Late async PostToolUse clear from T1 (tick 100) arrives after T2's wait.
    expect(
      await daemonSetWaiting({
        path: h.socketPath,
        agentRef: a.welcome.agent_ref,
        waiting: null,
        atMs: 1000,
        startTicks: "100",
      }),
    ).toBe(false);
    // 3. Same-tick tie clear (tick 200) also must not erase the active wait.
    expect(
      await daemonSetWaiting({
        path: h.socketPath,
        agentRef: a.welcome.agent_ref,
        waiting: null,
        atMs: 2005,
        startTicks: "200",
      }),
    ).toBe(false);
    await h.quiet();
    expect(h.of("agent_waiting")).toHaveLength(1);

    // 4. Real clear after T2 completes (tick 300) clears the permission wait.
    expect(
      await daemonSetWaiting({
        path: h.socketPath,
        agentRef: a.welcome.agent_ref,
        waiting: null,
        atMs: 3000,
        startTicks: "300",
      }),
    ).toBe(true);
    await vi.waitFor(() => expect(h.of("agent_waiting")).toHaveLength(2));
    expect(h.of("agent_waiting")[1]).toMatchObject({
      from_ref: a.welcome.agent_ref,
      waiting: null,
    });

    // 5. Stale Notification wait (tick 250) arriving after clear does not resurrect wait.
    expect(
      await daemonSetWaiting({
        path: h.socketPath,
        agentRef: a.welcome.agent_ref,
        waiting: { kind: "permission" },
        atMs: 2500,
        startTicks: "250",
      }),
    ).toBe(false);
    await h.quiet();
    expect(h.of("agent_waiting")).toHaveLength(2);

    // 6. atMs-only path (non-Linux): new wait at 5000ms rejects late clear at 4000ms.
    expect(
      await daemonSetWaiting({
        path: h.socketPath,
        agentRef: a.welcome.agent_ref,
        waiting: { kind: "permission", label: "edit a file" },
        atMs: 5000,
      }),
    ).toBe(true);
    expect(
      await daemonSetWaiting({
        path: h.socketPath,
        agentRef: a.welcome.agent_ref,
        waiting: null,
        atMs: 4000,
      }),
    ).toBe(false);
    expect(
      await daemonSetWaiting({
        path: h.socketPath,
        agentRef: a.welcome.agent_ref,
        waiting: null,
        atMs: 6000,
      }),
    ).toBe(true);
    await vi.waitFor(() => expect(h.of("agent_waiting")).toHaveLength(4));
    expect(h.of("agent_waiting")[3]).toMatchObject({
      from_ref: a.welcome.agent_ref,
      waiting: null,
    });
  });
});
