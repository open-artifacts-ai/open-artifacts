// #3192: an exited Codex TUI must read away within a minute. The daemon's
// share of that delay is the gap until the next lock check: a thread whose
// process is gone but whose lock a shared app-server still holds. On Linux the
// check spawns nothing, so it runs every sync; elsewhere it is one lsof per
// thread, so it keeps the 15-sync (30 s) cadence.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hello } from "@oa/bus-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import { lockEveryFor, type Proc } from "../src/codex-attest.ts";
import { daemonHarness, hello, stopAll } from "./helpers.ts";

const FAKE_TIMERS = [
  "setTimeout",
  "clearTimeout",
  "setInterval",
  "clearInterval",
] as const;

afterEach(async () => {
  vi.useRealTimers();
  await stopAll();
});

const THREAD = "01a1c9a0-1111-7c2e-9c0d-4b6e1f2a3b4c";
const START = "Wed Dec 02 22:40:10 2026";
const P = 100;
const ADAPTER = 200;
/** The daemon's sync period (claude.syncMs default). */
const SYNC_MS = 2000;

const line = (type: string, payload: object) =>
  `${JSON.stringify({ timestamp: new Date().toISOString(), type, payload })}\n`;
const rollout =
  line("session_meta", {
    id: THREAD,
    session_id: THREAD,
    cwd: "/work/project",
    originator: "codex_exec",
    cli_version: "0.173.0",
    source: "exec",
    thread_source: "user",
  }) +
  line("response_item", {
    type: "function_call",
    id: "fc",
    name: "send_message",
    namespace: "mcp__oa_bus",
    arguments: "{}",
    call_id: "call_1",
  });

function world() {
  const home = mkdtempSync(join(tmpdir(), "ob-3192-"));
  mkdirSync(join(home, "thread-writer-locks"));
  writeFileSync(join(home, "thread-writer-locks", `${THREAD}.lock`), "");
  const day = join(home, "sessions", "2026", "12", "02");
  mkdirSync(day, { recursive: true });
  writeFileSync(
    join(day, `rollout-2026-12-02T22-40-11-${THREAD}.jsonl`),
    rollout,
  );
  /** Whose lock `/proc/locks` would show: the pinned TUI, the shared app-server, or nobody. */
  const state = { holder: P as number | undefined };
  const procs = (pids: number[]) =>
    new Map(
      pids.flatMap((pid): [number, Proc][] =>
        pid === P
          ? [[P, { ppid: 1, start: START, comm: "/opt/codex/bin/codex" }]]
          : pid === ADAPTER
            ? [[ADAPTER, { ppid: P, start: START, comm: "node" }]]
            : [],
      ),
    );
  const holding = (pairs: { pid: number }[]) =>
    pairs.map(({ pid }) => pid === state.holder);
  return { home, state, procs, holding };
}

const codexHello = (): Hello =>
  hello({
    kind: "codex",
    agent_ref: THREAD,
    pid: ADAPTER,
    cwd: "/adapter/guess",
    proposed_name: "exit-3192",
    codex: {
      thread_id: THREAD,
      call_id: "call_1",
      ppid: P,
      thread_source: "user",
    },
  });

describe("Codex lock-check cadence (#3192)", () => {
  it("every sync where the check spawns nothing, 15 syncs where it is lsof", () => {
    expect(lockEveryFor("linux")).toBe(1);
    expect(lockEveryFor("darwin")).toBe(15);
    expect(lockEveryFor("win32")).toBe(15);
  });

  /**
   * Admits the thread, then drops its lock the way an exited TUI does: the
   * pinned process is gone from the lock but the app-server still lists it.
   * Returns the harness, driven by hand on fake timers.
   */
  async function harness(
    platform: NodeJS.Platform,
    ticks: { lockEvery?: number; relockEvery?: number } = {},
  ) {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const w = world();
    const d = await daemonHarness({
      attest: undefined,
      claude: { syncMs: SYNC_MS },
      codex: {
        home: w.home,
        agentsFile: join(w.home, "codex-agents.json"),
        procs: w.procs,
        holding: w.holding,
        platform,
        retryMs: 0,
        ...(ticks.lockEvery === undefined
          ? {}
          : { lockEvery: ticks.lockEvery }),
        ...(ticks.relockEvery === undefined
          ? {}
          : { relockEvery: ticks.relockEvery }),
        resolveBin: () => undefined,
      },
    });
    await d.adapter(THREAD, codexHello());
    expect(d.daemon.agents.byRef(THREAD)?.live).toBe(true);
    w.state.holder = undefined;
    return { d, w };
  }

  it("on Linux an exited TUI is away at the next sync, not 30 s later", async () => {
    const { d } = await harness("linux");
    await vi.advanceTimersByTimeAsync(SYNC_MS);
    await d.quiet();
    expect(d.daemon.agents.byRef(THREAD)?.live).toBe(false);
  });

  it("elsewhere it is away at the 15th sync, as before", async () => {
    const { d } = await harness("darwin");
    await vi.advanceTimersByTimeAsync(SYNC_MS);
    await d.quiet();
    expect(d.daemon.agents.byRef(THREAD)?.live).toBe(true);
    await vi.advanceTimersByTimeAsync(SYNC_MS * 14);
    await d.quiet();
    expect(d.daemon.agents.byRef(THREAD)?.live).toBe(false);
  });

  it("an explicit lockEvery still wins, so an operator can slow it down", async () => {
    const { d } = await harness("linux", { lockEvery: 15 });
    await vi.advanceTimersByTimeAsync(SYNC_MS);
    await d.quiet();
    expect(d.daemon.agents.byRef(THREAD)?.live).toBe(true);
    await vi.advanceTimersByTimeAsync(SYNC_MS * 14);
    await d.quiet();
    expect(d.daemon.agents.byRef(THREAD)?.live).toBe(false);
  });

  it("a faster liveness check does not also speed up reviving a dropped thread", async () => {
    const { d, w } = await harness("linux", { lockEvery: 1, relockEvery: 15 });
    // Away on the first sync: that is the liveness cadence.
    await vi.advanceTimersByTimeAsync(SYNC_MS);
    await d.quiet();
    expect(d.daemon.agents.byRef(THREAD)?.live).toBe(false);
    // The lock is held again, but a dropped thread rejoins on a relock tick:
    // discovery and wakeAway keep their 15-sync cadence (#3192 review).
    w.state.holder = P;
    await vi.advanceTimersByTimeAsync(SYNC_MS);
    await d.quiet();
    expect(d.daemon.agents.byRef(THREAD)?.live).toBe(false);
    await vi.advanceTimersByTimeAsync(SYNC_MS * 13);
    await d.quiet();
    expect(d.daemon.agents.byRef(THREAD)?.live).toBe(true);
  });

  it("an existing relockEvery override still gates the lock check, on any platform", async () => {
    // The one tick it used to be: a test or operator that set relockEvery
    // expects it to decide liveness too, not be outranked on Darwin.
    const { d } = await harness("darwin", { relockEvery: 1 });
    await vi.advanceTimersByTimeAsync(SYNC_MS);
    await d.quiet();
    expect(d.daemon.agents.byRef(THREAD)?.live).toBe(false);
  });

  it("a lock still held keeps the thread live across every sync", async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const w = world();
    const d = await daemonHarness({
      attest: undefined,
      claude: { syncMs: SYNC_MS },
      codex: {
        home: w.home,
        agentsFile: join(w.home, "codex-agents.json"),
        procs: w.procs,
        holding: w.holding,
        platform: "linux",
        retryMs: 0,
        resolveBin: () => undefined,
      },
    });
    await d.adapter(THREAD, codexHello());
    for (let sync = 0; sync < 5; sync++) {
      await vi.advanceTimersByTimeAsync(SYNC_MS);
      await d.quiet();
    }
    expect(d.daemon.agents.byRef(THREAD)?.live).toBe(true);
    expect(d.of("agent_up")).toHaveLength(1);
  });
});
