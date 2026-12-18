import { ADAPTER_CAPS, daemonHabits, daemonStatus } from "@oa/bus-ipc";
import { BUS_CAPS } from "@oa/bus-protocol";
import { expect, it, vi } from "vitest";
import {
  CODEX_REFUSALS,
  codexAttestor,
  type Proc,
} from "../src/codex-attest.ts";
import { windowsProbes } from "../src/process-inspection.ts";
import { daemonHarness, eventCounter } from "./helpers.ts";
import {
  codex,
  identity,
  start,
  thread,
  windowsFixture,
} from "./windows-fixture.ts";

it("uses a single fresh executable and start for OpenCode admission, binding and reconnect", async () => {
  const { path, rows } = windowsFixture();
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
  const { home, lock, rows } = windowsFixture();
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
  const { home, lock, rows, path } = windowsFixture();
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
  const { home, lock, rows } = windowsFixture();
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
  const { home, lock, rows } = windowsFixture();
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
