// #5276: restoring historical offline Codex records from announced.json
// (pid: 0, live: false) alongside live Codex threads must never pass pid <= 0
// to `ps -p` on relockTick, must not drop live threads, and must emit zero
// `codex_liveness state=not_live` events.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hello } from "@oa/bus-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeAnnounced } from "../src/announced.ts";
import { codexAttestor, type Proc } from "../src/codex-attest.ts";
import { windowsProbes } from "../src/process-inspection.ts";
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

const LIVE_THREAD = "01a1c9a0-5276-7c2e-9c0d-4b6e1f2a3b4c";
const OFFLINE_THREAD = "01a1c9a0-0000-7c2e-9c0d-4b6e1f2a3b4c";
const START = "Wed Dec 02 22:40:10 2026";
const P = 100;
const ADAPTER = 200;
const SYNC_MS = 2000;

const line = (type: string, payload: object) =>
  `${JSON.stringify({ timestamp: new Date().toISOString(), type, payload })}\n`;

const rollout =
  line("session_meta", {
    id: LIVE_THREAD,
    session_id: LIVE_THREAD,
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

function codexFixture() {
  const home = mkdtempSync(join(tmpdir(), "ob-5276-"));
  mkdirSync(join(home, "thread-writer-locks"));
  writeFileSync(join(home, "thread-writer-locks", `${LIVE_THREAD}.lock`), "");
  const day = join(home, "sessions", "2026", "12", "02");
  mkdirSync(day, { recursive: true });
  writeFileSync(
    join(day, `rollout-2026-12-02T22-40-11-${LIVE_THREAD}.jsonl`),
    rollout,
  );
  return home;
}

const codexHello = (): Hello =>
  hello({
    kind: "codex",
    agent_ref: LIVE_THREAD,
    pid: ADAPTER,
    cwd: "/adapter/guess",
    proposed_name: "live-5276",
    codex: {
      thread_id: LIVE_THREAD,
      call_id: "call_1",
      ppid: P,
      thread_source: "user",
    },
  });

describe("Codex relockTick with offline announced.json records (#5276)", () => {
  it("does not pass pid <= 0 to sweepProcs or drop live Codex threads on relockTick", async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const home = codexFixture();
    const announcedFile = join(home, "announced.json");
    // Seed a historical offline Codex record that loads with pid: 0, live: false.
    writeAnnounced(announcedFile, [{ ref: OFFLINE_THREAD, kind: "codex" }]);

    const liveRows = (pids: number[]) =>
      new Map(
        pids.flatMap((pid): [number, Proc][] =>
          pid === P
            ? [[P, { ppid: 1, start: START, comm: "/opt/codex/bin/codex" }]]
            : pid === ADAPTER
              ? [[ADAPTER, { ppid: P, start: START, comm: "node" }]]
              : [],
        ),
      );

    // Emulate Linux procps: passing any pid <= 0 would fail ps; assert we never receive one.
    const seenSweepPids: number[][] = [];
    const sweepProcs = vi.fn(async (pids: number[]) => {
      seenSweepPids.push([...pids]);
      if (pids.some((pid) => !Number.isInteger(pid) || pid <= 0)) {
        return new Map<number, Proc>();
      }
      return liveRows(pids);
    });

    const events: { event: string; fields?: Record<string, unknown> }[] = [];
    let wakePasses = 0;
    const d = await daemonHarness({
      attest: undefined,
      announcedFile,
      events: (event, fields) => {
        events.push({ event, fields });
      },
      claude: { syncMs: SYNC_MS },
      codex: {
        home,
        agentsFile: join(home, "codex-agents.json"),
        procs: liveRows,
        sweepProcs,
        holding: (pairs) => pairs.map(({ pid }) => pid === P),
        onWakePass: () => {
          wakePasses++;
        },
        platform: "linux",
        lockEvery: 1,
        relockEvery: 15,
        retryMs: 0,
        resolveBin: () => undefined,
      },
    });

    // Confirm the offline record was restored with pid: 0, live: false.
    expect(d.daemon.agents.byRef(OFFLINE_THREAD)).toMatchObject({
      kind: "codex",
      pid: 0,
      live: false,
    });

    await d.adapter(LIVE_THREAD, codexHello());
    expect(d.daemon.agents.byRef(LIVE_THREAD)).toMatchObject({
      kind: "codex",
      pid: P,
      live: true,
    });

    // Advance across two full relockTick cycles (30 syncs = 60s).
    for (let i = 0; i < 30; i++) {
      await vi.advanceTimersByTimeAsync(SYNC_MS);
      await d.quiet();
      expect(d.daemon.agents.byRef(LIVE_THREAD)?.live).toBe(true);
    }

    expect(wakePasses).toBe(2);
    expect(seenSweepPids.length).toBeGreaterThan(0);
    for (const pids of seenSweepPids) {
      expect(pids.every((pid) => Number.isInteger(pid) && pid > 0)).toBe(true);
    }
    const notLiveEvents = events.filter(
      (e) => e.event === "codex_liveness" && e.fields?.state === "not_live",
    );
    expect(notLiveEvents).toEqual([]);
  });

  it("preserves live Codex threads when sweepProcs returns undefined (inconclusive ps error)", async () => {
    vi.useFakeTimers({ toFake: [...FAKE_TIMERS] });
    const home = codexFixture();
    const announcedFile = join(home, "announced.json");
    writeAnnounced(announcedFile, [{ ref: OFFLINE_THREAD, kind: "codex" }]);

    const liveRows = (pids: number[]) =>
      new Map(
        pids.flatMap((pid): [number, Proc][] =>
          pid === P
            ? [[P, { ppid: 1, start: START, comm: "/opt/codex/bin/codex" }]]
            : pid === ADAPTER
              ? [[ADAPTER, { ppid: P, start: START, comm: "node" }]]
              : [],
        ),
      );

    const sweepProcs = vi.fn(async () => undefined);
    const events: { event: string; fields?: Record<string, unknown> }[] = [];
    let wakePasses = 0;
    const d = await daemonHarness({
      attest: undefined,
      announcedFile,
      events: (event, fields) => {
        events.push({ event, fields });
      },
      claude: { syncMs: SYNC_MS },
      codex: {
        home,
        agentsFile: join(home, "codex-agents.json"),
        procs: liveRows,
        sweepProcs,
        holding: (pairs) => pairs.map(({ pid }) => pid === P),
        onWakePass: () => {
          wakePasses++;
        },
        platform: "linux",
        lockEvery: 1,
        relockEvery: 15,
        retryMs: 0,
        resolveBin: () => undefined,
      },
    });

    await d.adapter(LIVE_THREAD, codexHello());
    expect(d.daemon.agents.byRef(LIVE_THREAD)?.live).toBe(true);

    for (let i = 0; i < 16; i++) {
      await vi.advanceTimersByTimeAsync(SYNC_MS);
      await d.quiet();
      expect(d.daemon.agents.byRef(LIVE_THREAD)?.live).toBe(true);
    }

    expect(wakePasses).toBe(1);
    expect(sweepProcs).toHaveBeenCalled();
    const notLiveEvents = events.filter(
      (e) => e.event === "codex_liveness" && e.fields?.state === "not_live",
    );
    expect(notLiveEvents).toEqual([]);
  });

  it("sweep() filters invalid PIDs directly before calling inspect", async () => {
    const home = codexFixture();
    const liveRows = (pids: number[]) =>
      new Map(
        pids.flatMap((pid): [number, Proc][] =>
          pid === P
            ? [[P, { ppid: 1, start: START, comm: "/opt/codex/bin/codex" }]]
            : pid === ADAPTER
              ? [[ADAPTER, { ppid: P, start: START, comm: "node" }]]
              : [],
        ),
      );
    const attestor = codexAttestor({
      home,
      procs: liveRows,
      holding: (pairs) => pairs.map(({ pid }) => pid === P),
      platform: "linux",
      retryMs: 0,
    });
    expect((await attestor.attest(codexHello())).ok).toBe(true);

    const inspect = vi.fn((pids: number[]) => liveRows(pids));
    const still = attestor.sweep(
      [
        { thread: LIVE_THREAD, pid: P, live: true },
        { thread: OFFLINE_THREAD, pid: 0, live: false },
        {
          thread: "01a1c9a0-ffff-7c2e-9c0d-4b6e1f2a3b4c",
          pid: -5,
          live: false,
        },
      ],
      true,
      inspect,
    );
    expect(inspect).toHaveBeenCalledExactlyOnceWith([P]);
    expect(still.has(LIVE_THREAD)).toBe(true);
    expect(still.has(OFFLINE_THREAD)).toBe(false);
  });

  it("inspectWindows() filters invalid explicit and writer PIDs before calling reader.processes()", async () => {
    const home = codexFixture();
    const lockPath = join(home, "thread-writer-locks", `${LIVE_THREAD}.lock`);
    const processes = vi.fn(
      async (pids: number[]) =>
        new Map(
          pids.map((pid) => [
            pid,
            { ppid: 1, start: START, comm: "C:\\codex\\codex.exe" },
          ]),
        ),
    );
    const writers = vi.fn(
      async () =>
        new Map<string, number[]>([
          [lockPath, [P, 0, -2, Number.NaN, Number.POSITIVE_INFINITY, 4.5]],
        ]),
    );
    const attestor = codexAttestor({
      home,
      platform: "win32",
      windows: { processes, writers },
      retryMs: 0,
    });
    expect(attestor.inspectWindows).toBeDefined();
    await attestor.inspectWindows?.(
      [LIVE_THREAD],
      [0, -1, 1.5, Number.NaN, Number.NEGATIVE_INFINITY, ADAPTER, P],
    );
    expect(processes).toHaveBeenCalledExactlyOnceWith([ADAPTER, P]);

    processes.mockClear();
    writers.mockResolvedValueOnce(new Map([[lockPath, [0, -3]]]));
    await attestor.inspectWindows?.([LIVE_THREAD], [0, -1, Number.NaN]);
    expect(processes).not.toHaveBeenCalled();
  });

  it("inspectWindows() filters Windows-oversized PIDs (> 0xffffffff) so valid PIDs still observe processes", async () => {
    const home = codexFixture();
    const lockPath = join(home, "thread-writer-locks", `${LIVE_THREAD}.lock`);
    const processes = vi.fn(
      async (pids: number[]) =>
        new Map(
          pids.map((pid) => [
            pid,
            { ppid: 1, start: START, comm: "C:\\codex\\codex.exe" },
          ]),
        ),
    );
    const writers = vi.fn(
      async () => new Map<string, number[]>([[lockPath, [P, 4294967296]]]),
    );
    // Use real windowsProbes() so process-inspection.ts's isValidPid gate runs.
    const attestor = codexAttestor({
      home,
      platform: "win32",
      windows: windowsProbes({ processes, writers }),
      retryMs: 0,
    });
    const io = await attestor.inspectWindows?.([LIVE_THREAD], [P, 4294967296]);
    expect(processes).toHaveBeenCalledExactlyOnceWith([P]);
    expect(io?.procs([P])?.get(P)).toEqual({
      ppid: 1,
      start: START,
      comm: "C:\\codex\\codex.exe",
    });
  });
});
