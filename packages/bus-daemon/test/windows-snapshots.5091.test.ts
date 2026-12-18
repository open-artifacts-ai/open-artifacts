import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonSocketPath } from "@oa/bus-adapter-claude-code";
import {
  ADAPTER_CAPS,
  connectDaemon,
  daemonHabits,
  daemonStatus,
  helloTimeoutMs,
  rotatePipeSecret,
} from "@oa/bus-ipc";
import { BUS_CAPS } from "@oa/bus-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { createWorkspaceBus } from "../../../apps/desktop/src/main/workspace-bus.ts";
import {
  CODEX_REFUSALS,
  codexAttestor,
  type Proc,
} from "../src/codex-attest.ts";
import { windowsProbes } from "../src/process-inspection.ts";
import { daemonHarness, eventCounter, hello, stopAll } from "./helpers.ts";

const thread = "01a18536-7f07-7680-b17c-199e3dadf886";
const start = "2026-10-29T01:11:42.9876540Z";
const identity = {
  ppid: 100,
  thread_id: thread,
  call_id: "call_1",
  thread_source: "user",
} as const;
const codex = hello({
  kind: "codex",
  agent_ref: thread,
  pid: 200,
  codex: identity,
});
const homes: string[] = [];
function fixture() {
  const home = mkdtempSync(join(tmpdir(), "ob-win-"));
  homes.push(home);
  const locks = join(home, "thread-writer-locks");
  mkdirSync(locks);
  const lock = join(locks, `${thread}.lock`);
  writeFileSync(lock, "");
  const day = join(home, "sessions", "2026", "10", "29");
  mkdirSync(day, { recursive: true });
  writeFileSync(
    join(day, `rollout-test-${thread}.jsonl`),
    readFileSync(
      join(import.meta.dirname, "fixtures", "codex-rollout-at-call.jsonl"),
      "utf8",
    ).replaceAll('"/work/project"', JSON.stringify(home)),
  );
  const rows = new Map<number, Proc>([
    [100, { ppid: 1, start, comm: "CoDeX.exe" }],
    [200, { ppid: 100, start, comm: "node.exe" }],
    [300, { ppid: 1, start, comm: "opencode.exe" }],
  ]);
  if (process.platform === "win32") rotatePipeSecret(home);
  return { home, lock, rows, path: daemonSocketPath(home) };
}
afterEach(async () => {
  vi.useRealTimers();
  await stopAll();
  for (const home of homes.splice(0))
    rmSync(home, { recursive: true, force: true });
});

it("keeps the owned Desktop helper and unrelated sockets responsive across two slow Windows reads", async () => {
  const { home, lock, rows, path } = fixture();
  vi.useFakeTimers({
    toFake: [
      "Date",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
  });
  const started = eventCounter();
  const release = eventCounter();
  const processes = vi.fn(async (ids: number[]) => {
    if (ids.includes(200)) {
      started.hook();
      await release.reach(1);
    }
    return rows;
  });
  const writers = vi.fn(async () => {
    started.hook();
    await release.reach(2);
    return new Map([[lock, [100]]]);
  });
  const machine = {
    hub: "https://team.example",
    machine_id: "1".repeat(16),
    label: "laptop",
    machine_token: `oa_machine_${"B".repeat(32)}`,
  };
  const h = await daemonHarness(
    {
      socketPath: path,
      attest: undefined,
      windows: { processes, writers },
      codex: { home, retryMs: 0 },
      habitsOff: () => true,
    },
    { machineId: machine.machine_id },
  );
  h.toDaemon({
    id: "w",
    type: "hello_ok",
    machine_id: machine.machine_id,
    machine_label: "laptop",
    server_version: "1",
  });
  await h.quiet();
  h.onFrame((f) => {
    if (f.type === "list") h.toDaemon({ id: f.id, type: "roster", agents: [] });
  });
  let owned = false;
  const supervisor = {
    start: () => {
      owned = true;
    },
    stop: vi.fn(() => {
      owned = false;
    }),
    getStatus: () => ({
      state: owned ? ("running" as const) : ("stopped" as const),
      pid: owned ? process.pid : null,
      restarts: 0,
      lastExitCode: null,
      lastError: null,
    }),
  };
  const inspect = vi.fn(async () =>
    owned ? daemonStatus({ path, timeoutMs: 5000 }) : null,
  );
  const bus = createWorkspaceBus(home, supervisor, inspect);
  const ready = eventCounter();
  bus.subscribe?.(() => {
    if (bus.getStatus().state !== "starting") ready.hook();
  });
  try {
    bus.start(machine.hub, machine);
    await ready.reach(1);
    expect(bus.getStatus().state).toBe("running");
    const client = connectDaemon({
      path,
      hello: codex,
      timeoutMs: helloTimeoutMs("codex", "win32"),
    });
    await started.reach(1);
    // The bad caller receives the refusal while the unrelated CIM read is still pending.
    await expect(
      h.adapter("invalid", {
        kind: "opencode",
        pid: 300,
        attest: { proc_start: "2026-10-29T01:11:42.9876541Z" },
      }),
    ).rejects.toMatchObject({ reason: "opencode process start time moved" });
    inspect.mockClear();
    for (const phase of [1, 2]) {
      await started.reach(phase);
      await vi.advanceTimersByTimeAsync(5000);
      await bus.recheck?.();
      await expect(daemonHabits({ path })).resolves.toBeNull();
      await vi.advanceTimersByTimeAsync(4000);
      await bus.recheck?.();
      expect(bus.getStatus()).toMatchObject({
        state: "running",
        hubConnected: true,
        pid: process.pid,
      });
      expect(supervisor.stop).not.toHaveBeenCalled();
      release.hook();
    }
    (await client).close();
    expect(inspect.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(processes.mock.calls).toEqual([[[200, 100]], [[300]]]);
    expect(writers).toHaveBeenCalledExactlyOnceWith([lock]);
  } finally {
    await bus.stop();
  }
});

it("uses a single fresh executable and start for OpenCode admission, binding and reconnect", async () => {
  const { path, rows } = fixture();
  const processes = vi.fn(async () => rows);
  const h = await daemonHarness({
    socketPath: path,
    attest: undefined,
    windows: { processes },
    claude: {
      isRunning: () => true,
      procStart: () => {
        throw new Error("synchronous start read");
      },
    },
  });
  h.toDaemon({
    id: "w",
    type: "hello_ok",
    machine_id: "1".repeat(16),
    machine_label: "laptop",
    server_version: "1",
    caps: [BUS_CAPS.ids, BUS_CAPS.link, BUS_CAPS.linkArg],
  });
  await h.quiet();
  const plugin = {
    kind: "opencode" as const,
    caps: [ADAPTER_CAPS.link],
    pid: 300,
    attest: { proc_start: start },
  };
  const first = await h.adapter("ses_one", plugin);
  expect(first.welcome.bind_token).toBeTruthy();
  await expect(
    first.request({ type: "link_proof", hash: "a".repeat(64) }),
  ).resolves.toMatchObject({ type: "link_proofed", bound: true });
  await h.barrier();
  expect(processes).toHaveBeenCalledExactlyOnceWith([300]);
  await expect(
    h.adapter("ses_one", { ...plugin, bind_token: undefined }),
  ).rejects.toMatchObject({ reason: expect.stringMatching(/bound/) });
  expect(processes).toHaveBeenCalledTimes(1);
  rows.set(300, { ppid: 1, start, comm: "other.exe" });
  await expect(h.adapter("ses_one", plugin)).rejects.toMatchObject({
    reason: "opencode pid does not run opencode",
  });
  expect(processes).toHaveBeenCalledTimes(2);
});

it("batches simultaneous calls, spends one proof, and refuses a reused PID before a second writer check", async () => {
  const { home, lock, rows } = fixture();
  const processes = vi.fn(async () => rows);
  const writers = vi.fn(async () => new Map([[lock, [100]]]));
  const windows = windowsProbes({ processes, writers });
  const check = codexAttestor({ home, platform: "win32", windows, retryMs: 0 });
  expect(await Promise.all([check.attest(codex), check.attest(codex)])).toEqual(
    [
      expect.objectContaining({ ok: true, pid: 100 }),
      { ok: false, reason: CODEX_REFUSALS.callNotFound },
    ],
  );
  await expect(check.attest(codex)).resolves.toEqual({
    ok: false,
    reason: CODEX_REFUSALS.callNotFound,
  });
  expect(processes).toHaveBeenCalledExactlyOnceWith([200, 100]);
  expect(writers).toHaveBeenCalledExactlyOnceWith([lock]);
  rows.set(100, {
    ppid: 1,
    start: "2026-10-29T01:11:42.9876541Z",
    comm: "codex.exe",
  });
  await expect(
    check.attest({ ...codex, codex: { ...identity, call_id: "call_2" } }),
  ).resolves.toEqual({ ok: false, reason: CODEX_REFUSALS.restarted });
  expect(processes).toHaveBeenCalledTimes(2);
  expect(writers).toHaveBeenCalledTimes(1);
});

it("coalesces repeated background discovery ticks while CIM is busy, without blocking IPC", async () => {
  const { home, lock, rows, path } = fixture();
  const started = eventCounter();
  const release = eventCounter();
  const processes = vi.fn(async () => {
    started.hook();
    await release.reach(1);
    return rows;
  });
  const writers = vi.fn(async () => new Map([[lock, [100]]]));
  const h = await daemonHarness({
    socketPath: path,
    attest: undefined,
    windows: { processes, writers },
    habitsOff: () => true,
    claude: { syncMs: 60_000 },
    codex: {
      home,
      busHome: home,
      configHome: () => home,
      discover: true,
      watchLocks: false,
      controlThreads: async () => new Map(),
      relockEvery: 1,
    },
  });
  await started.reach(1);
  for (let i = 0; i < 10; i++) h.daemon.syncNow();
  await expect(daemonStatus({ path })).resolves.toMatchObject({
    pid: process.pid,
  });
  await expect(daemonHabits({ path })).resolves.toBeNull();
  expect(h.daemon.agents.byRef(thread)).toBeUndefined();
  release.hook();
  await expect(h.next("agent_up")).resolves.toMatchObject({
    agent_ref: thread,
    kind: "codex",
  });
  expect(h.daemon.agents.byRef(thread)?.live).toBe(true);
  expect(processes).toHaveBeenCalledExactlyOnceWith([100]);
  expect(writers).toHaveBeenCalledExactlyOnceWith([lock]);
});

it("never revokes a new owner's pin using a scan that started before the hello", async () => {
  const { home, lock, rows } = fixture();
  const started = eventCounter();
  const release = eventCounter();
  const windows = windowsProbes({
    processes: async (ids) => {
      if (ids.includes(200)) return rows;
      started.hook();
      await release.reach(1);
      return new Map();
    },
    writers: async () => new Map([[lock, [100]]]),
  });
  const check = codexAttestor({ home, platform: "win32", windows, retryMs: 0 });
  const old = check.inspectWindows?.([thread], [100]);
  await started.reach(1);
  await expect(check.attest(codex)).resolves.toMatchObject({ ok: true });
  release.hook();
  const io = await old;
  expect(check.sweep([{ thread, pid: 100, live: true }], true, io)).toEqual(
    new Set([thread]),
  );
  expect(check.startOf(100)).toBe(start);
});

it("fails closed on unavailable CIM, a false parent, an unknown writer or another writer", async () => {
  const { home, lock, rows } = fixture();
  const processes = vi
    .fn(async () => rows)
    .mockRejectedValueOnce(new Error("CIM timeout"))
    .mockResolvedValueOnce(new Map([[100, rows.get(100) as Proc]]));
  const writers = vi
    .fn(async () => new Map([[lock, [300]]]))
    .mockRejectedValueOnce(new Error("writer timeout"));
  const check = codexAttestor({
    home,
    platform: "win32",
    windows: windowsProbes({ processes, writers }),
    retryMs: 0,
  });
  for (const reason of [
    CODEX_REFUSALS.procUnknown,
    CODEX_REFUSALS.notCodex,
    CODEX_REFUSALS.lockUnknown,
    CODEX_REFUSALS.notLoaded,
  ]) {
    await expect(check.attest(codex)).resolves.toEqual({ ok: false, reason });
    expect(check.startOf(100)).toBeUndefined();
  }
  expect(writers).toHaveBeenCalledTimes(2);
});
