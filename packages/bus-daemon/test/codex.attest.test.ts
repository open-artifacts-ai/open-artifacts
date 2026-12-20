// C26c: a codex hello is admitted only when its parent is a codex process
// pinned by start time, that process holds the thread's writer lock, the
// rollout has this call id as an unanswered oa_bus call, and the thread is
// not a subagent. The rollout fixtures are a live Codex 0.165 capture,
// redacted and abridged (docs/probes/codex.md §2).
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import type { Hello } from "@oa/bus-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attest } from "../src/attest.ts";
import {
  CODEX_PROXY_ENTRY_FILE,
  CODEX_REFUSALS,
  type CodexAttestDeps,
  callOpen,
  codexAttestor,
  codexProxyNamespaces,
  darwinWriters,
  devParts,
  holdingFiles,
  holdingLinux,
  holdsFileLinux,
  type Proc,
  parseLsofLockedHolders,
  psRows,
  threadRow,
} from "../src/codex-attest.ts";
import { sameDarwinProcesses } from "../src/darwin-procs.ts";
import {
  daemonHarness,
  eventCounter,
  hello,
  ipcBarrier,
  stopAll,
} from "./helpers.ts";

/** The live capture's thread; its cwd is redacted to CWD. */
const THREAD = "01a18536-7f07-7680-b17c-199e3dadf886";
const CWD = "/work/project";
const fixture = (name: string) =>
  readFileSync(join(import.meta.dirname, "fixtures", name), "utf8");
/** Codex's rollout at the instant the MCP server got tools/call for call_1. */
const AT_CALL = fixture("codex-rollout-at-call.jsonl");
/** What Codex wrote after the call returned: item_completed, then the output. */
const AFTER = fixture("codex-rollout-after.jsonl");

const procs: ChildProcess[] = [];
afterEach(async () => {
  // EOF releases the adapter. Its parent reaps it and drops the writer lock.
  await Promise.all(
    procs.splice(0).map(async (p) => {
      if (p.exitCode !== null || p.signalCode !== null) return;
      const exited = once(p, "exit");
      p.stdin?.end();
      await exited;
    }),
  );
  await stopAll();
});

/** Stamped now: a call must be written after its codex process started. */
const line = (
  type: string,
  payload: object,
  timestamp = new Date().toISOString(),
) => `${JSON.stringify({ timestamp, type, payload })}\n`;
const meta = (over: object = {}) =>
  line("session_meta", {
    id: THREAD,
    session_id: THREAD,
    cwd: CWD,
    originator: "codex_exec",
    cli_version: "0.165.0",
    source: "exec",
    thread_source: "user",
    ...over,
  });
/** The capture's function_call shape. */
const call = (
  call_id: string,
  namespace = "mcp__oa_bus",
  turn?: string,
  timestamp?: string,
  name = "send_message",
) =>
  line(
    "response_item",
    {
      type: "function_call",
      id: "fc_2",
      name,
      namespace,
      arguments: '{"to":"peer","text":"hi"}',
      call_id,
      ...(turn
        ? { internal_chat_message_metadata_passthrough: { turn_id: turn } }
        : {}),
    },
    timestamp,
  );
const output = (call_id: string) =>
  line("response_item", {
    type: "function_call_output",
    id: "fco_2",
    call_id,
    output: [{ type: "input_text", text: "sent" }],
  });

type Home = { home: string; rollout: string; lock: string };
/** A temp CODEX_HOME: the lock file, a rollout, and optionally a state_5 row. */
function codexHome(
  opts: {
    rollout?: string;
    db?: false | { source?: string; path?: string };
    thread?: string;
  } = {},
): Home {
  const thread = opts.thread ?? THREAD;
  const home = mkdtempSync(join(tmpdir(), "ob-codex-"));
  mkdirSync(join(home, "thread-writer-locks"));
  const lock = join(home, "thread-writer-locks", `${thread}.lock`);
  writeFileSync(lock, "");
  const day = join(home, "sessions", "2026", "10", "29");
  mkdirSync(day, { recursive: true });
  const rollout = join(day, `rollout-2026-10-29T02-11-43-${thread}.jsonl`);
  writeFileSync(rollout, opts.rollout ?? AT_CALL);
  if (opts.db !== false) {
    const db = new DatabaseSync(join(home, "state_5.sqlite"));
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(
      "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, source TEXT, originator TEXT, cwd TEXT, archived INTEGER, agent_path TEXT)",
    );
    db.prepare(
      "INSERT INTO threads VALUES (?, ?, ?, 'codex_exec', ?, 0, NULL)",
    ).run(thread, opts.db?.path ?? rollout, opts.db?.source ?? "exec", CWD);
    db.close();
  }
  return { home, rollout, lock };
}

const codexHello = (
  over: Partial<NonNullable<Hello["codex"]>> = {},
  h: Partial<Hello> = {},
) =>
  hello({
    kind: "codex",
    agent_ref: THREAD,
    pid: 200,
    cwd: "/adapter/guess",
    codex: {
      thread_id: THREAD,
      call_id: "call_1",
      ppid: 100,
      thread_source: "user",
      ...over,
    },
    ...h,
  });

/** A second before the capture's call (01:11:43.878Z): lstart counts from the next second. */
const START = "Thu Oct 29 01:11:42 2026";
/** P = 100 and P2 = 300 run codex; the adapters 200 and 201 are their children. */
const table = (
  start = () => START,
  start2 = () => START,
): Record<number, () => Proc> => ({
  100: () => ({ ppid: 1, start: start(), comm: "/opt/codex/bin/codex" }),
  300: () => ({ ppid: 1, start: start2(), comm: "/opt/codex/bin/codex" }),
  200: () => ({ ppid: 100, start: START, comm: "node" }),
  201: () => ({ ppid: 300, start: START, comm: "node" }),
  400: () => ({ ppid: 1, start: START, comm: "/bin/zsh" }),
  401: () => ({ ppid: 400, start: START, comm: "node" }),
});
const fakeProcs = ({
  holds = (pid) => pid === 100,
  ...over
}: Partial<CodexAttestDeps> & {
  holds?: (pid: number, file: string) => boolean;
} = {}): CodexAttestDeps => {
  const t = table();
  return {
    procs: (pids) =>
      new Map(pids.flatMap((p) => (t[p] ? [[p, t[p]()] as const] : []))),
    holding: (pairs) => pairs.map(({ pid, file }) => holds(pid, file)),
    retryMs: 0,
    ...over,
  };
};

describe("native Windows Codex attestation (#5049)", () => {
  // Get-CimInstance CreationDate.ToUniversalTime().ToString("o"), including
  // sub-millisecond digits. The capture's call is in the next UTC second.
  const start = "2026-10-29T01:11:42.9876540Z";
  const setup = (comm = "codex.exe", over: Partial<CodexAttestDeps> = {}) => {
    const { home, lock, rollout } = codexHome({ db: false });
    const parent = { ppid: 1, start, comm };
    const child = { ppid: 100, start, comm: "node.exe" };
    const rows = new Map([
      [100, parent],
      [200, child],
    ]);
    const deps = {
      home,
      platform: "win32" as const,
      procs: () => rows,
      holding: vi.fn(() => [true]),
      holdersOf: () => new Map([[lock, [100]]]),
      retryMs: 0,
      ...over,
    };
    return { check: codexAttestor(deps), parent, child, rollout, deps };
  };
  const live = { thread: THREAD, pid: 100, start };

  it.each([
    "codex.exe",
    "CoDeX.ExE",
    "C:\\Program Files\\OpenAI\\Codex.EXE",
    "C:/users/ana/bin/CODEX.exe",
    "C:\\bin/mixed\\codex.exe",
    "\\\\?\\C:\\Users\\ana\\.local\\bin\\codex.exe",
  ])("admits %s only once for the captured open call", async (comm) => {
    const { check } = setup(comm);
    expect(await check.attest(codexHello())).toEqual({
      ok: true,
      cwd: CWD,
      pid: 100,
    });
    expect(check.startOf(100)).toBe(start);
    expect(check.attestNow(codexHello())).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.callNotFound,
    });
  });

  it.each([
    "node.exe",
    "not-codex.exe",
    "codex.exe.bak",
    "codex.cmd",
    "C:\\codex\\evil.exe",
    "C:/codex.exe/not-codex.exe",
    "C:\\bin\\codex.exe --help",
  ])("refuses %s on every path to a session", (comm) => {
    const { check, deps } = setup(comm);
    expect(check.attestNow(codexHello())).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.notCodex,
    });
    expect(check.holders([THREAD])).toEqual(new Map());
    expect(check.heldLocks([THREAD])).toEqual(new Set());
    expect(check.discover(new Set())).toEqual([]);
    expect(check.restore(live)).toEqual({ dropped: "other_process" });
    expect(deps.holding).not.toHaveBeenCalled();
  });

  it("checks actual parentage and the full pinned CIM start even after discovery", () => {
    const { check, child, parent, deps } = setup("C:\\bin\\CoDeX.ExE");
    expect(check.holders([THREAD])?.get(THREAD)).toEqual({ pid: 100, start });
    expect(check.heldLocks([THREAD])).toEqual(new Set([THREAD]));
    expect(check.discover(new Set())).toEqual([{ ...live, cwd: CWD }]);
    expect(check.sweep([live], true)).toEqual(new Set([THREAD]));
    expect(codexAttestor(deps).restore(live)).toEqual({ cwd: CWD });
    child.ppid = 101;
    expect(check.attestNow(codexHello())).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.notCodex,
    });
    child.ppid = 100;
    parent.start = "2026-10-29T01:11:42.9876550Z";
    expect(check.attestNow(codexHello())).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.restarted,
    });
  });

  it("refuses calls before or within the start second, malformed starts and answered calls", () => {
    for (const stamp of [
      "2026-10-29T01:11:44.0000000Z",
      "2026-10-29T01:11:43.0010000Z",
      "invalid",
      start,
    ]) {
      const { check, parent, rollout } = setup();
      parent.start = stamp;
      if (stamp === start) appendFileSync(rollout, AFTER);
      expect(check.attestNow(codexHello())).toEqual({
        ok: false,
        reason: CODEX_REFUSALS.callNotFound,
      });
    }
  });

  it.each([
    [false, CODEX_REFUSALS.notLoaded],
    [undefined, CODEX_REFUSALS.lockUnknown],
  ] as const)(
    "requires writer proof on hello and restore (held = %s)",
    (held, reason) => {
      const { check } = setup("codex.exe", {
        holding: () => (held === undefined ? undefined : [held]),
      });
      expect(check.attestNow(codexHello())).toEqual({ ok: false, reason });
      expect(check.restore(live)).toEqual({ dropped: "no_lock" });
      expect(check.startOf(100)).toBeUndefined();
      expect(check.discover(new Set())).toHaveLength(1);
      expect(check.attestNow(codexHello())).toEqual({ ok: false, reason });
    },
  );

  it.each(["darwin", "linux"] as const)(
    "keeps %s executable matching exact",
    (platform) => {
      for (const comm of ["/bin/codex.exe", "/bin/CODEX", "bin\\codex"]) {
        const { check } = setup(comm, { platform });
        expect(check.attestNow(codexHello())).toEqual({
          ok: false,
          reason: CODEX_REFUSALS.notCodex,
        });
      }
    },
  );
});

describe("codex attestation (C26c)", () => {
  it("accepts the live capture's open call, with the rollout's cwd and the codex pid", async () => {
    const { home } = codexHome();
    const check = codexAttestor({ home, ...fakeProcs() });
    expect(check.attestNow(codexHello())).toEqual({
      ok: true,
      cwd: CWD,
      pid: 100,
    });
  });

  it("uses the current WAL cwd in discovery, restore, and a cached hello without permitting replay", () => {
    const { home, lock } = codexHome({
      rollout: meta({ cwd: "/unmapped" }) + call("call_1") + call("call_2"),
    });
    const db = new DatabaseSync(join(home, "state_5.sqlite"));
    try {
      const move = db.prepare("UPDATE threads SET cwd=?");
      move.run("/mapped/project");
      const deps = {
        home,
        ...fakeProcs(),
        holdersOf: () => new Map([[lock, [100]]]),
      };
      const check = codexAttestor(deps);
      expect(check.discover(new Set())).toEqual([
        { thread: THREAD, pid: 100, start: START, cwd: "/mapped/project" },
      ]);
      expect(
        codexAttestor(deps).restore({ thread: THREAD, pid: 100, start: START }),
      ).toEqual({ cwd: "/mapped/project" });
      expect(check.attestNow(codexHello())).toMatchObject({
        ok: true,
        cwd: "/mapped/project",
      });
      move.run("/other/project");
      expect(check.attestNow(codexHello())).toEqual({
        ok: false,
        reason: CODEX_REFUSALS.callNotFound,
      });
      expect(check.attestNow(codexHello({ call_id: "call_2" }))).toEqual({
        ok: true,
        pid: 100,
        cwd: "/other/project",
      });
    } finally {
      db.close();
    }
  });

  it.each([
    "absent",
    "empty",
    "legacy",
    null,
    "",
    "relative",
    "/bad\0path",
    "/a\nb",
  ])(
    "falls back to session_meta for an unusable database cwd (%j)",
    (value) => {
      const { home, lock, rollout } = codexHome({
        db: value === "absent" ? false : {},
      });
      if (value !== "absent") {
        const db = new DatabaseSync(join(home, "state_5.sqlite"));
        if (value === "legacy") db.exec("ALTER TABLE threads DROP COLUMN cwd");
        else if (value === "empty") db.exec("DROP TABLE threads");
        else db.prepare("UPDATE threads SET cwd=?").run(value);
        db.close();
      }
      if (value === "legacy")
        expect(threadRow(home, THREAD)).toMatchObject({
          source: "exec",
          rollout_path: rollout,
        });
      const deps = {
        home,
        ...fakeProcs(),
        holdersOf: () => new Map([[lock, [100]]]),
      };
      expect(codexAttestor(deps).discover(new Set())?.[0]?.cwd).toBe(CWD);
      expect(
        codexAttestor(deps).restore({ thread: THREAD, pid: 100, start: START }),
      ).toEqual({ cwd: CWD });
      expect(
        codexAttestor(deps).attestNow(codexHello({}, { cwd: "/guess" })),
      ).toMatchObject({ ok: true, cwd: CWD });
    },
  );

  it("does not lose an older schema's subagent veto", () => {
    const { home } = codexHome({ db: { source: '{"subagent":"worker"}' } });
    const db = new DatabaseSync(join(home, "state_5.sqlite"));
    db.exec("ALTER TABLE threads DROP COLUMN cwd");
    db.close();
    expect(
      codexAttestor({ home, ...fakeProcs() }).attestNow(codexHello()),
    ).toEqual({ ok: false, reason: CODEX_REFUSALS.subagent });
  });

  it("distinguishes missing writer files, unavailable probes and negative lock evidence", () => {
    const { home, lock } = codexHome();
    const check = codexAttestor({
      home,
      ...fakeProcs(),
      holding: () => undefined,
    });
    expect(check.attestNow(codexHello())).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.lockUnknown,
    });
    expect(
      codexAttestor({ home, ...fakeProcs({ holds: () => false }) }).attestNow(
        codexHello(),
      ),
    ).toEqual({ ok: false, reason: CODEX_REFUSALS.notLoaded });
    rmSync(lock);
    expect(check.attestNow(codexHello())).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.lockMissing,
    });
  });

  it("requires contention for Darwin discovery with historical LCK, and rejects bare fds and ambiguous PIDs", () => {
    const { lock } = codexHome();
    const fd = (pid: number, flags: string) =>
      `p${pid}\nf4\n${flags}\nn${realpathSync(lock)}\n`;
    const lck = fd(100, "l \nGR,W,LCK;CX");
    expect(darwinWriters(fd(100, "lW"), [lock], () => false).get(lock)).toEqual(
      [100],
    );
    expect(darwinWriters(fd(100, "l \nGR,W;CX"), [lock], () => true).size).toBe(
      0,
    );
    expect(darwinWriters(lck, [lock], () => false).size).toBe(0);
    expect(darwinWriters(lck, [lock], () => true).get(lock)).toEqual([100]);
    expect(
      darwinWriters(lck + fd(300, "l \nGR,W,LCK;CX"), [lock], () => true).size,
    ).toBe(0);
  });

  it("re-proves rotated rollouts only for an uninterrupted pinned writer, preserving replay history", () => {
    const { home, lock } = codexHome();
    const held = vi.fn((_: unknown, continuing?: string[]) => [
      continuing?.includes(lock) ?? false,
    ]);
    const check = codexAttestor({
      home,
      ...fakeProcs(),
      platform: "darwin",
      holdersOf: () => new Map([[lock, [100]]]),
      holding: held,
    });
    expect(check.discover(new Set())).toHaveLength(1);
    expect(check.attestNow(codexHello()).ok).toBe(true);
    const db = new DatabaseSync(join(home, "state_5.sqlite"));
    const next = join(home, "new.jsonl");
    db.prepare("UPDATE threads SET rollout_path=?").run(next);
    db.close();
    const second = codexHello({ call_id: "call_2" });
    expect(check.attestNow(second)).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.callNotFound,
    });
    writeFileSync(
      next,
      meta() + call("call_1") + call("call_2") + call("call_3"),
    );
    expect(check.attestNow(second).ok).toBe(true);
    expect(check.attestNow(codexHello()).ok).toBe(false);
    held.mockReturnValueOnce([false]);
    expect(
      check.sweep([{ thread: THREAD, pid: 100, live: true }], true).size,
    ).toBe(0);
    const third = codexHello({ call_id: "call_3" });
    expect(check.attestNow(third)).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.notLoaded,
    });
    expect(held.mock.lastCall?.[1]).toEqual([]);
    expect(check.discover(new Set())).toHaveLength(1);
    expect(check.attestNow(third).ok).toBe(true);
  });

  it("closes the call on the capture's item_completed and output lines", async () => {
    const { rollout } = codexHome();
    expect(callOpen(rollout, "call_1")).toBe(true);
    // item_completed alone (the line Codex writes first) closes it.
    appendFileSync(rollout, AFTER.split("\n")[0] as string);
    appendFileSync(rollout, "\n");
    expect(callOpen(rollout, "call_1")).toBe(false);
  });

  it("closes a call on an *_end event", async () => {
    const { rollout } = codexHome({
      rollout:
        meta() +
        call("call_9") +
        line("event_msg", { type: "mcp_tool_call_end", call_id: "call_9" }),
    });
    expect(callOpen(rollout, "call_9")).toBe(false);
  });

  it("refuses a forged parent: the ppid is not the adapter's, or not codex", async () => {
    const { home } = codexHome();
    const check = codexAttestor({ home, ...fakeProcs() });
    expect(check.attestNow(codexHello({ ppid: 300 }))).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.notCodex,
    });
    expect(check.attestNow(codexHello({ ppid: 400 }, { pid: 401 }))).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.notCodex,
    });
  });

  it("batches concurrent process checks but spends each call exactly once", async () => {
    const { home } = codexHome({ rollout: AT_CALL + call("call_2") });
    const base = fakeProcs();
    const read = vi.fn(async (ids: number[]) => base.procs?.(ids));
    const check = codexAttestor({ home, ...base, helloProcs: read });
    const calls = await Promise.all([
      check.attest(codexHello()),
      check.attest(codexHello()),
      check.attest(codexHello({ call_id: "call_2" })),
      check.attest(codexHello({ ppid: 300 })),
    ]);
    expect(read).toHaveBeenCalledExactlyOnceWith([200, 100, 300]);
    expect(calls.map((r) => (r.ok ? "ok" : r.reason))).toEqual([
      "ok",
      CODEX_REFUSALS.callNotFound,
      "ok",
      CODEX_REFUSALS.notCodex,
    ]);
    read.mockResolvedValueOnce(undefined);
    expect(await check.attest(codexHello())).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.procUnknown,
    });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("reuses only a fully attested, live Darwin pair for five seconds and never caches failed probes", async () => {
    const { home } = codexHome({
      rollout: AT_CALL + call("call_2") + call("call_3") + call("call_4"),
    });
    const base = fakeProcs();
    const read = vi.fn(async (ids: number[]) => base.procs?.(ids));
    const sameProcesses = vi.fn(async () => true);
    const check = codexAttestor({
      home,
      ...base,
      platform: "darwin",
      helloProcs: read,
      sameProcesses,
    });
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      read
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("ps failed"));
      for (let i = 0; i < 2; i++)
        expect(await check.attest(codexHello())).toEqual({
          ok: false,
          reason: CODEX_REFUSALS.procUnknown,
        });
      expect((await check.attest(codexHello())).ok).toBe(true);
      now.mockReturnValue(4999);
      expect((await check.attest(codexHello({ call_id: "call_2" }))).ok).toBe(
        true,
      );
      expect((await check.attest(codexHello({ call_id: "call_2" }))).ok).toBe(
        false,
      );
      expect(kill).toHaveBeenCalledWith(100, 0);
      expect(kill).toHaveBeenCalledWith(200, 0);
      expect(read).toHaveBeenCalledTimes(3);
      now.mockReturnValue(5000);
      expect((await check.attest(codexHello({ call_id: "call_3" }))).ok).toBe(
        true,
      );
      expect(read).toHaveBeenCalledTimes(4);
      kill.mockImplementationOnce(() => {
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      });
      read.mockResolvedValueOnce(new Map());
      const fourth = codexHello({ call_id: "call_4" });
      expect(await check.attest(fourth)).toEqual({
        ok: false,
        reason: CODEX_REFUSALS.notCodex,
      });
      expect((await check.attest(fourth)).ok).toBe(true);
      expect(read).toHaveBeenCalledTimes(6);
    } finally {
      kill.mockRestore();
      now.mockRestore();
    }
  });

  it("re-reads ps on reuse despite successful kill(0) and evicts the restarted parent", async () => {
    const { home } = codexHome({ rollout: AT_CALL + call("call_2") });
    let start = START;
    const t = table(() => start);
    const read = vi.fn(
      async (ids: number[]) =>
        new Map(ids.flatMap((p) => (t[p] ? [[p, t[p]()] as const] : []))),
    );
    const sameProcesses = vi.fn(async () => false);
    const check = codexAttestor({
      home,
      ...fakeProcs(),
      platform: "darwin",
      helloProcs: read,
      sameProcesses,
    });
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    try {
      expect((await check.attest(codexHello())).ok).toBe(true);
      start = "Sun Nov  1 01:00:00 2026";
      expect(await check.attest(codexHello({ call_id: "call_2" }))).toEqual({
        ok: false,
        reason: CODEX_REFUSALS.restarted,
      });
      expect(sameProcesses).toHaveBeenCalledOnce();
      expect(check.startOf(100)).toBeUndefined();
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      kill.mockRestore();
    }
  });

  it.skipIf(process.platform !== "darwin")(
    "checks live Darwin identity against ps and detects a different start",
    async () => {
      const rows = psRows([process.pid]);
      if (!rows) throw new Error("ps unavailable");
      expect(await sameDarwinProcesses(rows)).toBe(true);
      const self = rows.get(process.pid);
      if (!self) throw new Error("missing self");
      self.start = START;
      expect(await sameDarwinProcesses(rows)).toBe(false);
    },
  );

  it("serves other sockets during ps and gives arrivals during the scan a new snapshot", async () => {
    const { home } = codexHome({ rollout: AT_CALL + call("call_2") });
    const base = fakeProcs();
    const started = eventCounter();
    const finish = eventCounter();
    const read = vi.fn(async (ids: number[]) => {
      started.hook();
      await finish.reach(1);
      return base.procs?.(ids);
    });
    const h = await daemonHarness({
      attest: undefined,
      codex: { home, ...base, helloProcs: read },
    });
    const first = h.adapter(THREAD, codexHello());
    await started.reach(1);
    const second = h.adapter(THREAD, codexHello({ call_id: "call_2" }));
    await ipcBarrier(h.socketPath);
    expect(read).toHaveBeenCalledTimes(1);
    finish.hook();
    await Promise.all([first, second]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("coalesces slow ticks and never drops a new owner from an old snapshot", async () => {
    const { home } = codexHome({ rollout: AT_CALL + call("call_2") });
    let holder = 100;
    const finish = eventCounter();
    const sweepProcs = vi.fn(async () => {
      await finish.reach(1);
      return new Map<number, Proc>();
    });
    const h = await daemonHarness({
      attest: undefined,
      claude: { syncMs: 60_000 },
      codex: {
        home,
        ...fakeProcs({ holds: (pid) => pid === holder }),
        sweepProcs,
      },
    });
    await h.adapter(THREAD, codexHello());
    h.daemon.syncNow();
    h.daemon.syncNow();
    expect(sweepProcs).toHaveBeenCalledExactlyOnceWith([100]);
    holder = 300;
    await h.adapter(
      THREAD,
      codexHello({ call_id: "call_2", ppid: 300 }, { pid: 201 }),
    );
    finish.hook();
    await ipcBarrier(h.socketPath);
    expect(h.daemon.agents.byRef(THREAD)).toMatchObject({
      live: true,
      pid: 300,
    });
    h.daemon.syncNow();
    await ipcBarrier(h.socketPath);
    expect(h.daemon.agents.byRef(THREAD)?.live).toBe(false);
  });

  it("parses Darwin LCK candidates only for explicitly requested files", () => {
    const out = [
      "p100",
      "f45",
      "l ",
      "GR,W,LCK;CX",
      "n/held",
      "f46",
      "l ",
      "GR,W;CX",
      "n/open",
      "f47",
      "l ",
      "GR,W,LCK;CX",
      "n/new",
      "p200",
      "f45",
      "l ",
      "GR,W;CX",
      "n/held",
      "f46",
      "lW",
      "n/other",
    ].join("\n");
    expect(parseLsofLockedHolders(out)).toEqual(
      new Map([["/other", new Set([200])]]),
    );
    expect(parseLsofLockedHolders(out, new Set(["/held", "/open"]))).toEqual(
      new Map([
        ["/held", new Set([100])],
        ["/other", new Set([200])],
      ]),
    );
  });

  it("a ps that cannot answer is a retryable refusal, never notCodex or admitted", async () => {
    const { home } = codexHome();
    const base = fakeProcs();
    let down = true;
    const check = codexAttestor({
      home,
      ...base,
      procs: (pids) => (down ? undefined : base.procs?.(pids)),
    });
    expect(check.attestNow(codexHello())).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.procUnknown,
    });
    down = false;
    expect(check.attestNow(codexHello()).ok).toBe(true);
  });

  it("refuses a parent whose start time moved since it was pinned", async () => {
    const { home, rollout } = codexHome();
    let start = START;
    const t = table(() => start);
    const check = codexAttestor({
      home,
      ...fakeProcs({
        procs: (pids) =>
          new Map(pids.flatMap((p) => (t[p] ? [[p, t[p]()] as const] : []))),
      }),
    });
    expect(check.attestNow(codexHello()).ok).toBe(true);
    appendFileSync(rollout, call("call_2"));
    start = "Thu Oct 29 09:00:00 2026";
    expect(check.attestNow(codexHello({ call_id: "call_2" }))).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.restarted,
    });
  });

  it("refuses when another process holds the thread's lock", async () => {
    const { home } = codexHome();
    const check = codexAttestor({
      home,
      ...fakeProcs({ holds: (pid) => pid === 555 }),
    });
    expect(check.attestNow(codexHello())).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.notLoaded,
    });
  });

  it("refuses an unknown, answered, replayed or foreign-namespace call id", async () => {
    const { home, rollout } = codexHome({
      rollout:
        meta() +
        call("call_old") +
        output("call_old") +
        call("call_probe", "mcp__probe") +
        call("call_1"),
    });
    const check = codexAttestor({ home, ...fakeProcs() });
    const no = { ok: false, reason: CODEX_REFUSALS.callNotFound };
    expect(check.attestNow(codexHello({ call_id: "call_nope" }))).toEqual(no);
    expect(check.attestNow(codexHello({ call_id: "call_old" }))).toEqual(no);
    expect(check.attestNow(codexHello({ call_id: "call_probe" }))).toEqual(no);
    expect(check.attestNow(codexHello()).ok).toBe(true);
    // Replayed while still unanswered, then answered.
    expect(check.attestNow(codexHello())).toEqual(no);
    appendFileSync(rollout, output("call_1"));
    expect(check.attestNow(codexHello())).toEqual(no);
    // A call appended later is read from where the last scan stopped.
    appendFileSync(rollout, call("call_3"));
    expect(check.attestNow(codexHello({ call_id: "call_3" })).ok).toBe(true);
  });

  it("refuses a subagent thread by the db, whatever the hello says", async () => {
    const { home } = codexHome({
      db: {
        source: JSON.stringify({
          subagent: { thread_spawn: { parent_thread_id: "p" } },
        }),
      },
    });
    expect(
      codexAttestor({ home, ...fakeProcs() }).attestNow(codexHello()),
    ).toEqual({ ok: false, reason: CODEX_REFUSALS.subagent });
  });

  it("decides a hello with no thread_source from the db, else the rollout (C26j)", async () => {
    const bare = codexHello({ thread_source: undefined });
    const byDb = codexHome({
      db: { source: JSON.stringify({ subagent: { thread_spawn: {} } }) },
    });
    expect(
      codexAttestor({ home: byDb.home, ...fakeProcs() }).attestNow(bare),
    ).toEqual({ ok: false, reason: CODEX_REFUSALS.subagent });
    const byRollout = codexHome({
      db: false,
      rollout:
        meta({ source: { subagent: { thread_spawn: {} } } }) + call("call_1"),
    });
    expect(
      codexAttestor({ home: byRollout.home, ...fakeProcs() }).attestNow(bare),
    ).toEqual({ ok: false, reason: CODEX_REFUSALS.subagent });
    for (const db of [undefined, false] as const) {
      const main = codexHome(db === false ? { db } : {});
      expect(
        codexAttestor({ home: main.home, ...fakeProcs() }).attestNow(bare),
      ).toEqual({ ok: true, cwd: CWD, pid: 100 });
    }
  });

  it("falls back to the rollout's session_meta when there is no db", async () => {
    const sub = codexHome({
      db: false,
      rollout:
        meta({ source: { subagent: { thread_spawn: {} } } }) + call("call_1"),
    });
    expect(
      codexAttestor({ home: sub.home, ...fakeProcs() }).attestNow(codexHello()),
    ).toEqual({ ok: false, reason: CODEX_REFUSALS.subagent });
    const main = codexHome({ db: false });
    expect(
      codexAttestor({ home: main.home, ...fakeProcs() }).attestNow(
        codexHello(),
      ),
    ).toEqual({ ok: true, cwd: CWD, pid: 100 });
  });

  it("refuses a hello whose agent_ref is not its thread", async () => {
    const { home } = codexHome();
    expect(
      codexAttestor({ home, ...fakeProcs() }).attestNow(
        codexHello({}, { agent_ref: "01a184e8-0000-7561-aed8-9bffaa2355fb" }),
      ),
    ).toEqual({ ok: false, reason: "codex hello does not name its thread" });
  });

  it("refuses a symlinked lock or rollout", async () => {
    const a = codexHome();
    const other = join(a.home, "other.lock");
    writeFileSync(other, "");
    const lock = codexHome();
    rmSync(lock.lock);
    symlinkSync(other, lock.lock);
    expect(
      codexAttestor({ home: lock.home, ...fakeProcs() }).attestNow(
        codexHello(),
      ),
    ).toEqual({ ok: false, reason: CODEX_REFUSALS.notLoaded });
    const link = join(a.home, "link.jsonl");
    symlinkSync(a.rollout, link);
    const ro = codexHome({ db: { path: link } });
    expect(
      codexAttestor({ home: ro.home, ...fakeProcs() }).attestNow(codexHello()),
    ).toEqual({ ok: false, reason: CODEX_REFUSALS.callNotFound });
  });

  it("reads a session_meta past 1 MB (long instructions)", async () => {
    const { home } = codexHome({
      db: false,
      rollout:
        meta({ base_instructions: { text: "x".repeat(2_000_000) } }) +
        call("call_1"),
    });
    expect(
      codexAttestor({ home, ...fakeProcs() }).attestNow(codexHello()),
    ).toEqual({ ok: true, cwd: CWD, pid: 100 });
  });

  it("refuses an oversized (past 8 MB) or newline-less session_meta", async () => {
    const no = { ok: false, reason: CODEX_REFUSALS.callNotFound };
    const big = codexHome({
      db: false,
      rollout:
        meta({ base_instructions: { text: "x".repeat(8_500_000) } }) +
        call("call_1"),
    });
    expect(
      codexAttestor({ home: big.home, ...fakeProcs() }).attestNow(codexHello()),
    ).toEqual(no);
    const open = codexHome({ db: false, rollout: meta().trimEnd() });
    expect(
      codexAttestor({ home: open.home, ...fakeProcs() }).attestNow(
        codexHello(),
      ),
    ).toEqual(no);
  });

  it("finds the call behind more than one read chunk, past a skipped huge line", async () => {
    const { rollout } = codexHome({
      rollout: `${meta()}${line("event_msg", { type: "exec_command_end", call_id: "x", pad: "y".repeat(1_500_000) })}${call("call_1")}${line("event_msg", { type: "token_count", pad: "x".repeat(300_000) })}`,
    });
    expect(callOpen(rollout, "call_1")).toBe(true);
    appendFileSync(rollout, output("call_1"));
    expect(callOpen(rollout, "call_1")).toBe(false);
  });

  it("closes a call when its own turn completes or aborts, not at another turn's start or end (R3)", async () => {
    const T1 = "01a18536-7fa0-7712-8594-790b986a9971";
    const T2 = "01a18536-9999-7712-8594-790b986a9971";
    const ev = (type: string, turn_id?: string) =>
      line("event_msg", { type, ...(turn_id ? { turn_id } : {}) });
    for (const end of ["task_complete", "turn_aborted"]) {
      const { rollout } = codexHome({
        rollout: meta() + call("call_1", "mcp__oa_bus", T1),
      });
      // A nested turn starting and ending inside T1 leaves T1's call open.
      appendFileSync(rollout, ev("task_started") + ev(end, T2));
      expect(callOpen(rollout, "call_1")).toBe(true);
      appendFileSync(rollout, ev(end, T1));
      expect(callOpen(rollout, "call_1")).toBe(false);
    }
    // An end naming no turn, or a call naming none, closes conservatively.
    const bare = codexHome({
      rollout:
        meta() +
        call("call_1", "mcp__oa_bus", T1) +
        ev("task_complete") +
        call("call_2") +
        ev("turn_aborted", T2),
    });
    expect(callOpen(bare.rollout, "call_1")).toBe(false);
    expect(callOpen(bare.rollout, "call_2")).toBe(false);
  });

  it("the live capture's task_complete closes its call", async () => {
    const { rollout } = codexHome();
    const end = AFTER.split("\n").find((l) => l.includes('"task_complete"'));
    appendFileSync(rollout, `${end}\n`);
    expect(callOpen(rollout, "call_1")).toBe(false);
  });

  it("never admits a call left open by a codex that died, once the thread resumes in another (N1)", async () => {
    // P (100) dies mid-call: call_1 stays open in the rollout, never helloed.
    const { home } = codexHome({
      rollout: meta() + call("call_0") + call("call_1"),
    });
    let alive = true;
    const later = "Thu Dec 31 23:00:00 2099";
    const t = table(
      () => START,
      () => later,
    );
    const check = codexAttestor({
      home,
      ...fakeProcs({
        procs: (pids) =>
          new Map(
            pids.flatMap((p) =>
              t[p] && (alive || p !== 100) ? [[p, t[p]()] as const] : [],
            ),
          ),
        holds: (pid) => (alive ? pid === 100 : pid === 300),
      }),
    });
    expect(check.attestNow(codexHello({ call_id: "call_0" })).ok).toBe(true);
    alive = false;
    expect(check.sweep([{ thread: THREAD, pid: 100 }], true)).toEqual(
      new Set(),
    );
    // Resumed in P2 (300): neither the dangling call nor the admitted one is a token.
    const p2 = (call_id: string) =>
      codexHello({ call_id, ppid: 300 }, { pid: 201 });
    const no = { ok: false, reason: CODEX_REFUSALS.callNotFound };
    expect(check.attestNow(p2("call_1"))).toEqual(no);
    expect(check.attestNow(p2("call_0"))).toEqual(no);
  });

  it("rebuilds a thread's scan for one codex when another codex's is pruned (N2)", async () => {
    const { home } = codexHome({
      rollout: meta() + call("call_1") + call("call_2") + call("call_3"),
    });
    let alive = true;
    const t = table();
    const check = codexAttestor({
      home,
      ...fakeProcs({
        procs: (pids) =>
          new Map(
            pids.flatMap((p) =>
              t[p] && (alive || p !== 100) ? [[p, t[p]()] as const] : [],
            ),
          ),
        holds: (pid) => pid === 100 || pid === 300,
      }),
    });
    const p2 = (call_id: string) =>
      codexHello({ call_id, ppid: 300 }, { pid: 201 });
    expect(check.attestNow(codexHello()).ok).toBe(true);
    expect(check.attestNow(p2("call_2")).ok).toBe(true);
    alive = false;
    check.sweep([{ thread: THREAD, pid: 100 }], false);
    expect(check.attestNow(p2("call_3")).ok).toBe(true);
  });

  it("sweep relocks every live thread with one holding call (N5)", async () => {
    const { home } = codexHome({
      rollout: meta() + call("call_1") + call("call_2"),
    });
    const batches: number[] = [];
    const check = codexAttestor({
      home,
      ...fakeProcs({ holds: (pid) => pid === 100 || pid === 300 }),
    });
    check.attestNow(codexHello());
    check.attestNow(codexHello({ call_id: "call_2", ppid: 300 }, { pid: 201 }));
    const counted = codexAttestor({
      home,
      ...fakeProcs({ holds: (pid) => pid === 100 || pid === 300 }),
      holding: (pairs) => {
        batches.push(pairs.length);
        return pairs.map(() => true);
      },
    });
    counted.attestNow(codexHello());
    counted.attestNow(
      codexHello({ call_id: "call_2", ppid: 300 }, { pid: 201 }),
    );
    batches.length = 0;
    const live = [
      { thread: THREAD, pid: 100 },
      { thread: THREAD, pid: 300 },
    ];
    expect(counted.sweep(live, true)).toEqual(new Set([THREAD]));
    expect(batches).toEqual([2]);
    expect(check.sweep(live, true)).toEqual(new Set([THREAD]));
  });

  it("refuses a dangling call stamped in the claiming codex's first second (R4)", async () => {
    const P2_START = "Thu Oct 29 05:00:00 2026";
    const { home } = codexHome({
      rollout:
        meta() +
        call("call_1", "mcp__oa_bus", undefined, "2026-10-29T04:59:59.900Z") +
        call("call_2", "mcp__oa_bus", undefined, "2026-10-29T05:00:00.900Z") +
        call("call_3", "mcp__oa_bus", undefined, "2026-10-29T05:00:01.000Z"),
    });
    const t = table(
      () => START,
      () => P2_START,
    );
    const check = codexAttestor({
      home,
      ...fakeProcs({
        procs: (pids) =>
          new Map(pids.flatMap((p) => (t[p] ? [[p, t[p]()] as const] : []))),
        holds: (pid) => pid === 300,
      }),
    });
    const p2 = (call_id: string) =>
      codexHello({ call_id, ppid: 300 }, { pid: 201 });
    const no = { ok: false, reason: CODEX_REFUSALS.callNotFound };
    expect(check.attestNow(p2("call_1"))).toEqual(no);
    // Same second as P2's lstart: it may predate P2, so it is refused.
    expect(check.attestNow(p2("call_2"))).toEqual(no);
    expect(check.attestNow(p2("call_3")).ok).toBe(true);
  });

  it("keeps admitted call ids when their codex is forgotten", async () => {
    const { home, rollout } = codexHome({ rollout: meta() + call("call_1") });
    let start = START;
    const t = table(() => start);
    const check = codexAttestor({
      home,
      ...fakeProcs({
        procs: (pids) =>
          new Map(pids.flatMap((p) => (t[p] ? [[p, t[p]()] as const] : []))),
      }),
    });
    expect(check.attestNow(codexHello()).ok).toBe(true);
    // A pid reuse forgets P; the same pid comes back as an earlier-started codex.
    start = "Thu Oct 29 09:00:00 2026";
    expect(check.attestNow(codexHello()).ok).toBe(false);
    start = START;
    appendFileSync(rollout, "");
    expect(check.attestNow(codexHello())).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.callNotFound,
    });
  });

  it("sweep: a stale lock or a moved start drops the proof", async () => {
    const { home } = codexHome({ rollout: AT_CALL + call("call_2") });
    let held = true;
    const check = codexAttestor({
      home,
      ...fakeProcs({ holds: (pid) => held && pid === 100 }),
    });
    expect(check.attestNow(codexHello()).ok).toBe(true);
    const live = [{ thread: THREAD, pid: 100 }];
    expect(check.sweep(live, true)).toEqual(new Set([THREAD]));
    held = false;
    // Without relock only the start is checked.
    expect(check.sweep(live, false)).toEqual(new Set([THREAD]));
    expect(check.sweep(live, true)).toEqual(new Set());
    // The proof is gone: the next call proves the lock again.
    expect(check.attestNow(codexHello({ call_id: "call_2" }))).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.notLoaded,
    });
    expect(check.sweep([{ thread: THREAD, pid: 999 }], false)).toEqual(
      new Set(),
    );
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "admits and discovers a Linux Codex writer with a protected fd directory (#4753)",
    () => {
      const namespace = "mcp__open_artifacts";
      const { home, lock } = codexHome({
        rollout: meta() + call("call_1", namespace),
      });
      const proc = mkdtempSync(join(tmpdir(), "ob-proc-"));
      const fd = join(proc, "100", "fd");
      mkdirSync(fd, { recursive: true });
      writeFileSync(join(proc, "100", "comm"), "codex\n");
      const st = statSync(lock, { bigint: true });
      const { major, minor } = devParts(st.dev);
      const key = `${major.toString(16)}:${minor.toString(16)}:${st.ino}`;
      const writer = `1: FLOCK  ADVISORY  WRITE 100 ${key} 0 EOF\n`;
      const locks = join(proc, "locks");
      const check = () =>
        codexAttestor({
          home,
          platform: "linux",
          procRoot: proc,
          procs: fakeProcs().procs,
          namespaces: () => [namespace],
          holding: (pairs) => holdingLinux(pairs, proc),
        });
      writeFileSync(locks, writer);
      chmodSync(fd, 0);
      try {
        // A first hello must prove the writer without a cached discovery.
        const first = check();
        expect(first.attestNow(codexHello())).toEqual({
          ok: true,
          linkOnly: true,
          cwd: CWD,
          pid: 100,
        });
        expect(first.attestNow(codexHello()).ok).toBe(false);
        const a = check();
        expect(a.heldLocks([THREAD])).toEqual(new Set([THREAD]));
        const live = [{ thread: THREAD, pid: 100, start: START, cwd: CWD }];
        expect(a.discover(new Set())).toEqual(live);
        expect(a.sweep(live, true)).toEqual(new Set([THREAD]));
        for (const row of [
          writer.replace(" 100 ", " 101 "),
          writer.replace(key, `${key}0`),
          writer.replace("WRITE", "READ"),
          writer.replace("FLOCK", "OFDLCK"),
          writer.replace("FLOCK", "POSIX"),
          writer.replace("FLOCK", "LEASE"),
          writer.replace("1:", "1: ->"),
          writer.replace("0 EOF", "0 1"),
          "",
        ]) {
          writeFileSync(locks, row);
          expect(check().attestNow(codexHello())).toEqual({
            ok: false,
            reason: CODEX_REFUSALS.notLoaded,
          });
          expect(check().discover(new Set())).toEqual([]);
          expect(a.sweep(live, true)).toEqual(new Set());
        }
        writeFileSync(locks, writer);
        writeFileSync(join(proc, "100", "comm"), "node\n");
        expect(holdsFileLinux(100, lock, proc)).toBe(false);
        expect(check().discover(new Set())).toEqual([]);
        writeFileSync(join(proc, "100", "comm"), "codex\n");
      } finally {
        chmodSync(fd, 0o700);
      }
      // A readable, empty fd directory contradicts the owner row.
      writeFileSync(locks, writer);
      expect(holdsFileLinux(100, lock, proc)).toBe(false);
      expect(check().discover(new Set())).toEqual([]);
    },
  );

  it("reads a Linux holder from /proc/locks by device, inode, and owner PID, and rejects wrong lock-owner PID", async () => {
    const { lock } = codexHome();
    const proc = mkdtempSync(join(tmpdir(), "ob-proc-"));
    const st = statSync(lock, { bigint: true });
    const { major, minor } = devParts(st.dev);
    const at = (ownerPid: number, maj: bigint) =>
      `1: FLOCK  ADVISORY  WRITE ${ownerPid} ${maj.toString(16).padStart(2, "0")}:${minor.toString(16).padStart(2, "0")}:${st.ino} 0 EOF\n`;
    writeFileSync(join(proc, "locks"), at(100, major));
    mkdirSync(join(proc, "100", "fd"), { recursive: true });
    symlinkSync(lock, join(proc, "100", "fd", "7"));
    mkdirSync(join(proc, "101", "fd"), { recursive: true });
    symlinkSync(lock, join(proc, "101", "fd", "7"));
    expect(holdsFileLinux(100, lock, proc)).toBe(true);
    // PID 101 has the file open, but PID 100 owns the lock (no fdinfo lock on 101).
    expect(holdsFileLinux(101, lock, proc)).toBe(false);
    // Wrong lock-owner PID in /proc/locks is rejected unless fdinfo proves inherited lock.
    writeFileSync(join(proc, "locks"), at(4242, major));
    expect(holdsFileLinux(100, lock, proc)).toBe(false);
    mkdirSync(join(proc, "100", "fdinfo"), { recursive: true });
    writeFileSync(
      join(proc, "100", "fdinfo", "7"),
      `pos:\t0\nflags:\t0100002\nlock:\t${at(4242, major)}`,
    );
    expect(holdsFileLinux(100, lock, proc)).toBe(true);
    // Same inode on another device is another file.
    writeFileSync(join(proc, "locks"), at(100, major + 1n));
    expect(holdsFileLinux(100, lock, proc)).toBe(false);
    writeFileSync(join(proc, "locks"), "");
    expect(holdsFileLinux(100, lock, proc)).toBe(false);
  });

  it("reads pid, ppid, start and comm in one ps, leaving out a gone pid", async () => {
    const gone = spawn("true");
    await new Promise((r) => gone.once("exit", r));
    const rows = psRows([process.pid, gone.pid as number]) as Map<number, Proc>;
    expect(rows.get(process.pid)).toMatchObject({ ppid: process.ppid });
    expect(rows.get(process.pid)?.start.split(" ")).toHaveLength(5);
    expect(rows.has(gone.pid as number)).toBe(false);
  });
});

/**
 * A fake Codex: perl run as `codex` (so its comm is codex), flock-ing `lock`
 * when given. The adapter reports its PID after exec, when it no longer has
 * the fork's copy of the writer descriptor. It stays alive until stdin closes.
 */
async function fakeCodex(
  lock?: string,
  unlock = false,
): Promise<{ p: number; adapter: number }> {
  const dir = mkdtempSync(join(tmpdir(), "ob-fakecodex-"));
  const bin = join(dir, "codex");
  symlinkSync("/usr/bin/perl", bin);
  const script = `
    use Fcntl ":flock";
    my $f;
    if (@ARGV) {
      open($f, "<", $ARGV[0]) or die $!;
      flock($f, LOCK_EX | LOCK_NB) or die $!;
      if ($ARGV[1]) { flock($f, LOCK_UN) or die $!; }
    }
    my $c = fork(); die $! unless defined $c;
    if ($c == 0) {
      close($f) if $f;
      exec($^X, "-e", q{$| = 1; print "$$\\n"; <STDIN>}) or die $!;
    }
    waitpid($c, 0);`;
  const proc = spawn(
    bin,
    ["-e", script, ...(lock ? [lock, unlock ? "1" : "0"] : [])],
    {
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  procs.push(proc);
  await once(proc, "spawn");
  for await (const line of createInterface({ input: proc.stdout })) {
    if (/^[1-9]\d*$/.test(line))
      return { p: proc.pid as number, adapter: Number(line) };
    break;
  }
  throw new Error("fake Codex exited without an adapter PID");
}

/** Synthetic: a code-mode turn whose `exec` (item ctc_synthetic01) is in flight. */
const CODE_MODE = fixture("codex-rollout-code-mode.jsonl");
const TURN = "01a18536-c0de-7000-8000-00000000c0de";
/** Synthetic: no capture's thread. */
const CM_THREAD = "01a18536-c0de-7000-8000-0000000000aa";
const cmHome = (rollout = CODE_MODE) =>
  codexHome({ rollout, thread: CM_THREAD });
const cmMeta = () => meta({ id: CM_THREAD, session_id: CM_THREAD });
const EXEC1 = "exec-0b5c2a8e-3f1d-4c6a-9e2b-7d4f1a3c5e6b";
const EXEC2 = "exec-6a1e9f30-2c4b-4d8e-b7a5-1f0c3e9d2b84";
/** A code-mode exec call, as the probe's custom_tool_call shape. */
const exec = (
  id: string,
  call_id: string,
  turn = TURN,
  timestamp?: string,
  over: object = {},
) =>
  line(
    "response_item",
    {
      type: "custom_tool_call",
      id,
      status: "completed",
      call_id,
      name: "exec",
      input: "await tools.mcp__oa_bus__list_agents({});",
      internal_chat_message_metadata_passthrough: { turn_id: turn },
      ...over,
    },
    timestamp,
  );
const execOutput = (call_id: string) =>
  line("response_item", {
    type: "custom_tool_call_output",
    call_id,
    output: "done",
  });
const turnEv = (type: string, turn_id = TURN) =>
  line("event_msg", { type, turn_id });
const codeHello = (over: Partial<NonNullable<Hello["codex"]>> = {}) =>
  codexHello(
    {
      thread_id: CM_THREAD,
      call_id: EXEC1,
      item_id: "ctc_synthetic01",
      turn_id: TURN,
      ...over,
    },
    { agent_ref: CM_THREAD },
  );

describe("codex code-mode attestation (C27)", () => {
  const ok = { ok: true, cwd: CWD, pid: 100 };
  const no = { ok: false, reason: CODEX_REFUSALS.callNotFound };
  const once = { ok: false, reason: CODEX_REFUSALS.oneExec };

  it("accepts a call from an open exec in the thread's latest turn", async () => {
    const { home } = cmHome();
    const check = codexAttestor({ home, ...fakeProcs() });
    expect(check.attestNow(codeHello())).toEqual(ok);
  });

  const batch = exec("ctc_synthetic01", "call_exec1", TURN, undefined, {
    input:
      "await Promise.all([tools.mcp__oa_bus__self({}), tools.mcp__oa_bus__list_agents({}), tools.mcp__oa_bus__following({})])",
  });
  const start = cmMeta() + turnEv("task_started");
  const reads = [
    codeHello({ read_tool: "self" }),
    codeHello({ read_tool: "list_agents", call_id: EXEC2 }),
    codeHello({
      read_tool: "following",
      call_id: "exec-45b07873-5013-45d2-ac6e-24bff618a48f",
    }),
  ] as const;

  it("serves three concurrent reads on separate connections to one open exec", async () => {
    const { home } = cmHome(start + batch);
    const h = await daemonHarness({
      attest: undefined,
      codex: { home, ...fakeProcs() },
    });
    h.toDaemon({
      id: "w",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "1",
      caps: ["follow"],
    });
    await h.quiet();
    const request = async (
      hello: Hello,
      type: "self" | "list" | "following",
    ) => {
      const client = await h.adapter(CM_THREAD, { ...hello, caps: ["follow"] });
      return client.request({ type });
    };
    const replies = Promise.all([
      request(reads[0], "self"),
      request(reads[1], "list"),
      request(reads[2], "following"),
    ]);
    h.toDaemon({ id: (await h.next("list")).id, type: "roster", agents: [] });
    h.toDaemon({
      id: (await h.next("following")).id,
      type: "follows",
      follows: [],
    });
    expect((await replies).map((r) => r.type)).toEqual([
      "agent",
      "roster",
      "follows",
    ]);
  });

  it("rechecks the exec mode after concurrent flush retries and rejects reused call ids", async () => {
    const { home, rollout } = cmHome(start);
    let release!: () => void;
    const flushed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const check = codexAttestor({
      home,
      ...fakeProcs({ retryMs: 1, sleep: () => flushed }),
    });
    const write = codeHello({
      call_id: "exec-11111111-1111-4111-8111-111111111111",
    });
    const pending = [...reads, write].map((h) => check.attest(h));
    appendFileSync(rollout, batch);
    release();
    expect(await Promise.all(pending)).toEqual([ok, ok, ok, once]);
    for (const read of reads) expect(check.attestNow(read)).toEqual(no);
    expect(
      check.attestNow(
        codeHello({ call_id: "exec-22222222-2222-4222-8222-222222222222" }),
      ),
    ).toEqual(once);
  });

  it("requires the literal read name and an open exec even after a successful read", () => {
    const { home, rollout } = cmHome(
      start + exec("ctc_synthetic01", "call_exec1"),
    );
    const check = codexAttestor({ home, ...fakeProcs() });
    expect(check.attestNow(reads[0])).toEqual(no);
    expect(check.attestNow(reads[1])).toEqual(ok);
    appendFileSync(rollout, execOutput("call_exec1"));
    expect(check.attestNow(codeHello({ read_tool: "list_agents" }))).toEqual(
      no,
    );
  });

  it.each([
    { type: "send", to: "peer", body: "hello" },
    { type: "set_status", state: "working" },
    { type: "follow", artifact: "abc" },
    { type: "unfollow", artifact: "abc" },
    { type: "propose_reach", namespaces: ["ns"] as string[] },
    { type: "fetch", msg_id: "1".repeat(16) },
  ] as const)(
    "blocks $type on a read connection and keeps exclusive calls single use",
    async (frame) => {
      const tool = frame.type === "send" ? "send_message" : frame.type;
      const input = `tools.mcp__oa_bus__${tool}({}); tools.mcp__oa_bus__self({})`;
      const { home } = cmHome(
        start +
          exec("ctc_synthetic01", "call_exec1", TURN, undefined, { input }),
      );
      const check = codexAttestor({ home, ...fakeProcs() });
      expect(check.attestNow(codeHello())).toEqual(ok);
      expect(check.attestNow(codeHello())).toEqual(no);
      expect(
        check.attestNow(codeHello({ call_id: EXEC2, read_tool: "self" })),
      ).toEqual(once);
      expect(check.attestNow(codeHello({ call_id: EXEC2 }))).toEqual(once);

      const h = await daemonHarness({
        attest: undefined,
        codex: { home, ...fakeProcs() },
      });
      const c = await h.adapter(CM_THREAD, reads[0]);
      expect(await c.request(frame)).toMatchObject({
        type: "error",
        code: "unauthorized",
      });
      await expect(
        h.adapter(CM_THREAD, codeHello({ call_id: EXEC2 })),
      ).rejects.toThrow(CODEX_REFUSALS.oneExec);
    },
  );

  function rotateRollout(home: string, rollout: string) {
    const resumed = rollout.replace(".jsonl", "_resumed.jsonl");
    writeFileSync(resumed, CODE_MODE + exec("ctc_new", "call_new"));
    const db = new DatabaseSync(join(home, "state_5.sqlite"));
    try {
      db.prepare("UPDATE threads SET rollout_path = ? WHERE id = ?").run(
        resumed,
        CM_THREAD,
      );
    } finally {
      db.close();
    }
  }

  it("follows a resumed rollout in the same host without replaying its first send", () => {
    const { home, rollout } = cmHome();
    const check = codexAttestor({ home, ...fakeProcs() });
    expect(check.attestNow(codeHello())).toEqual(ok);

    rotateRollout(home, rollout);
    const send = codeHello({ call_id: EXEC2, item_id: "ctc_new" });
    expect(check.attestNow(send)).toEqual(ok);
    expect(check.attestNow(send)).toEqual(no);
    expect(check.attestNow(codeHello())).toEqual(no);
    expect(
      check.attestNow(
        codeHello({ call_id: "exec-45b07873-5013-45d2-ac6e-24bff618a48f" }),
      ),
    ).toEqual(once);
  });

  it("rejects a pending retry on the old transcript after a rotation reprove", async () => {
    const { home, rollout } = cmHome();
    let wake!: () => void;
    const released = new Promise<void>((resolve) => {
      wake = resolve;
    });
    const check = codexAttestor({
      home,
      ...fakeProcs({ retryMs: 1, sleep: () => released }),
    });
    const pending = check.attest(codeHello({ item_id: "ctc_late" }));
    rotateRollout(home, rollout);
    expect(
      check.attestNow(codeHello({ call_id: EXEC2, item_id: "ctc_new" })),
    ).toEqual(ok);
    // The old pending call becomes visible on the retired transcript only.
    appendFileSync(rollout, exec("ctc_late", "call_late"));
    wake();
    expect(await pending).toEqual(no);
  });

  it("refuses a second Open Artifacts bus call from the same exec, telling the agent to use its own", async () => {
    const { home, rollout } = cmHome();
    const check = codexAttestor({ home, ...fakeProcs() });
    expect(check.attestNow(codeHello())).toEqual(ok);
    expect(check.attestNow(codeHello({ call_id: EXEC2 }))).toEqual(once);
    expect(CODEX_REFUSALS.oneExec).toBe(
      "Only self, list_agents and following can share a Codex exec. Run each other bus call, including fetch, in its own exec.",
    );
    // The next exec gets its one call.
    appendFileSync(rollout, exec("ctc_synthetic02", "call_exec2"));
    expect(
      check.attestNow(
        codeHello({ call_id: EXEC2, item_id: "ctc_synthetic02" }),
      ),
    ).toEqual(ok);
  });

  it("refuses a replayed exec call id, even under a fresh exec", async () => {
    const { home, rollout } = cmHome();
    const check = codexAttestor({ home, ...fakeProcs() });
    expect(check.attestNow(codeHello())).toEqual(ok);
    appendFileSync(rollout, exec("ctc_synthetic02", "call_exec2"));
    expect(check.attestNow(codeHello({ item_id: "ctc_synthetic02" }))).toEqual(
      no,
    );
  });

  it("refuses an exec closed by its output, its end, or its turn's end", async () => {
    for (const close of [
      execOutput("call_exec1"),
      line("event_msg", {
        type: "custom_tool_call_end",
        call_id: "call_exec1",
      }),
      turnEv("task_complete"),
      turnEv("turn_aborted"),
      line("event_msg", { type: "task_complete" }),
    ]) {
      const { home } = cmHome(CODE_MODE + close);
      expect(
        codexAttestor({ home, ...fakeProcs() }).attestNow(codeHello()),
      ).toEqual(no);
    }
  });

  it("refuses a call id Codex already reported done", async () => {
    const { home } = codexHome({
      thread: CM_THREAD,
      rollout:
        CODE_MODE +
        line("event_msg", {
          type: "item_completed",
          turn_id: TURN,
          item: { type: "McpToolCall", id: EXEC1, server: "oa_bus" },
        }),
    });
    expect(
      codexAttestor({ home, ...fakeProcs() }).attestNow(codeHello()),
    ).toEqual(no);
  });

  it("refuses an exec of another turn, or of a turn other than the last started", async () => {
    const OTHER = "01a18536-c0de-7000-8000-00000000beef";
    const wrong = cmHome();
    expect(
      codexAttestor({ home: wrong.home, ...fakeProcs() }).attestNow(
        codeHello({ turn_id: OTHER }),
      ),
    ).toEqual(no);
    const later = codexHome({
      thread: CM_THREAD,
      rollout: CODE_MODE + turnEv("task_started", OTHER),
    });
    expect(
      codexAttestor({ home: later.home, ...fakeProcs() }).attestNow(
        codeHello(),
      ),
    ).toEqual(no);
    // The last started turn is the latest, even once it has ended.
    const ended = codexHome({
      thread: CM_THREAD,
      rollout:
        CODE_MODE +
        turnEv("task_started", OTHER) +
        turnEv("task_complete", OTHER),
    });
    expect(
      codexAttestor({ home: ended.home, ...fakeProcs() }).attestNow(
        codeHello(),
      ),
    ).toEqual(no);
    // No task_started in view: no latest turn, so nothing is admitted.
    const unseen = codexHome({
      thread: CM_THREAD,
      rollout: CODE_MODE.split("\n")
        .filter((l) => !l.includes('"task_started"'))
        .join("\n"),
    });
    expect(
      codexAttestor({ home: unseen.home, ...fakeProcs() }).attestNow(
        codeHello(),
      ),
    ).toEqual(no);
  });

  it("refuses an exec whose script names no Open Artifacts bus tool: a shell, a wait, a dynamic lookup", async () => {
    for (const input of [
      'text(await tools.exec_command({ cmd: "ls" }));',
      "await tools.wait({ agent: 'a1' });",
      'const t = ALL_TOOLS.find((x) => x.name.endsWith("list_agents")); await tools[t.name]({});',
    ]) {
      const { home } = cmHome(
        cmMeta() +
          turnEv("task_started") +
          exec("ctc_synthetic01", "call_exec1", TURN, undefined, { input }),
      );
      expect(
        codexAttestor({ home, ...fakeProcs() }).attestNow(codeHello()),
      ).toEqual({ ok: false, reason: CODEX_REFUSALS.dynamicLookup });
    }
  });

  it("refuses an exec written before P started (lstart + 1 s)", async () => {
    const { home } = codexHome({
      thread: CM_THREAD,
      rollout:
        cmMeta() +
        turnEv("task_started") +
        exec("ctc_old", "call_old", TURN, "2026-10-29T01:11:42.900Z"),
    });
    expect(
      codexAttestor({ home, ...fakeProcs() }).attestNow(
        codeHello({ item_id: "ctc_old" }),
      ),
    ).toEqual(no);
  });

  it("refuses a missing item id or turn, an odd call id, or a non-exec item", async () => {
    const { home } = codexHome({
      thread: CM_THREAD,
      rollout:
        CODE_MODE +
        exec("ctc_named", "call_n", TURN, undefined, { name: "other" }) +
        exec("ctc_ns", "call_ns", TURN, undefined, {
          namespace: "mcp__oa_bus",
        }),
    });
    const check = codexAttestor({ home, ...fakeProcs() });
    for (const h of [
      codeHello({ item_id: undefined }),
      codeHello({ turn_id: undefined }),
      codeHello({ call_id: "call_exec1" }),
      codeHello({ call_id: "exec-XYZ" }),
      codeHello({ item_id: "ctc_named" }),
      codeHello({ item_id: "ctc_ns" }),
      codeHello({ item_id: "ctc_nope" }),
    ])
      expect(check.attestNow(h)).toEqual(no);
    // None of those spent the exec.
    expect(check.attestNow(codeHello())).toEqual(ok);
  });

  it("tells a dynamic lookup from a missing call: an open exec in the latest turn that names no bus tool", async () => {
    const lookup = (turn = TURN) =>
      exec("ctc_lookup", EXEC1, turn, undefined, {
        input: "const t = await tools[name]({});",
      });
    const refusal = {
      ok: false,
      reason: CODEX_REFUSALS.dynamicLookup,
    };
    const hello = () => codeHello({ item_id: "ctc_lookup" });
    const homeOf = (rollout: string) =>
      codexAttestor({
        home: codexHome({ thread: CM_THREAD, rollout }).home,
        ...fakeProcs(),
      });
    expect(CODEX_REFUSALS.dynamicLookup).toBe(
      "Call the bus tool by its exact name, for example tools.mcp__oa_bus__self(), not through a dynamic lookup.",
    );
    expect(
      homeOf(cmMeta() + turnEv("task_started") + lookup()).attestNow(hello()),
    ).toEqual(refusal);
    // No such exec, or its turn ended: the ordinary refusal.
    expect(
      homeOf(cmMeta() + turnEv("task_started")).attestNow(hello()),
    ).toEqual(no);
    expect(
      homeOf(
        cmMeta() + turnEv("task_started") + lookup() + turnEv("task_complete"),
      ).attestNow(hello()),
    ).toEqual(no);
    // A call by a proxied entry or a plain miss keeps callNotFound.
    expect(CODEX_REFUSALS.callNotFound).toBe(
      "this call is not an open Open Artifacts bus call in the thread. Call the tool again.",
    );
  });

  it("keeps the function_call rule first: an item id changes nothing there", async () => {
    const { home } = codexHome();
    const check = codexAttestor({ home, ...fakeProcs() });
    expect(
      check.attestNow(codexHello({ item_id: "fc_1", turn_id: "t" })),
    ).toEqual(ok);
    expect(check.attestNow(codexHello({ item_id: "fc_1" }))).toEqual(no);
  });

  it("admits an exec that lands during the wait, once", async () => {
    const { home, rollout } = codexHome({
      thread: CM_THREAD,
      rollout: cmMeta() + turnEv("task_started"),
    });
    const check = codexAttestor({
      home,
      ...fakeProcs(),
      retryMs: 1,
      sleep: async () => {
        appendFileSync(rollout, exec("ctc_synthetic01", "call_exec1"));
      },
    });
    expect(await check.attest(codeHello())).toEqual(ok);
    expect(await check.attest(codeHello({ call_id: EXEC2 }))).toEqual(once);
  });
});

describe("codex attestation against real processes (C26c)", () => {
  it("finds ps and lsof with the launchd service's PATH, or none (C26j)", async () => {
    const a = codexHome();
    const pa = await fakeCodex(a.lock);
    const path = process.env.PATH;
    try {
      for (const p of ["/usr/local/bin:/usr/bin:/bin", ""]) {
        process.env.PATH = p;
        expect(psRows([pa.p])?.get(pa.p)?.comm).toMatch(/codex$/);
        expect(holdingFiles([{ pid: pa.p, file: a.lock }])).toEqual([true]);
      }
    } finally {
      process.env.PATH = path;
    }
  });

  it.skipIf(process.platform !== "darwin")(
    "discovers a real Darwin writer before rollout flush and admits its first self call",
    async () => {
      const { home, lock, rollout } = codexHome({ db: false });
      rmSync(rollout);
      const { p, adapter } = await fakeCodex(lock);
      const check = codexAttestor({ home });
      const control = new Map([
        [
          THREAD,
          {
            id: THREAD,
            cwd: CWD,
            source: "vscode",
            threadSource: "user",
            status: "idle",
            parentThreadId: null,
            attachedToThreadId: null,
            ephemeral: false,
          },
        ],
      ]);
      expect(check.discover(new Set(), [THREAD], control)).toMatchObject([
        { thread: THREAD, pid: p },
      ]);
      writeFileSync(
        rollout,
        meta() +
          call(
            "call_1",
            "mcp__oa_bus",
            undefined,
            new Date(Date.now() + 2000).toISOString(),
            "self",
          ),
      );
      expect(
        await check.attest(codexHello({ ppid: p }, { pid: adapter })),
      ).toMatchObject({ ok: true, pid: p });
    },
    30_000,
  );

  it.skipIf(process.platform !== "darwin")(
    "keeps a pinned macOS flock only for its actual open descriptor",
    async () => {
      const a = codexHome();
      const b = codexHome();
      const pa = await fakeCodex(a.lock);
      expect(
        holdingFiles(
          [
            { pid: pa.p, file: a.lock },
            { pid: pa.p, file: b.lock },
            { pid: process.pid, file: a.lock },
          ],
          [a.lock, b.lock],
        ),
      ).toEqual([true, false, false]);
    },
  );

  it("checks every lock in one batch (N5)", async () => {
    const a = codexHome();
    const b = codexHome();
    const pa = await fakeCodex(a.lock);
    const pb = await fakeCodex(b.lock);
    expect(
      holdingFiles([
        { pid: pa.p, file: a.lock },
        { pid: pb.p, file: b.lock },
        { pid: pa.p, file: b.lock },
        { pid: pb.adapter, file: a.lock },
      ]),
    ).toEqual([true, true, false, false]);
  });

  it("never credits a released descriptor with another process's lock (#4733)", async () => {
    const { lock } = codexHome();
    const former = await fakeCodex(lock, true);
    const claim = [{ pid: former.p, file: lock }];
    expect(holdingFiles(claim)).toEqual([false]);
    // The old fd stays open. Looking up only former.p would miss the real
    // writer and make a historical LCK appear unique on Darwin.
    await fakeCodex(lock);
    expect(holdingFiles(claim)).toEqual([false]);
  });

  it("admits the thread through the daemon's real attest, then refuses a replay", async () => {
    const { home, rollout, lock } = codexHome({ rollout: meta() });
    const { p, adapter } = await fakeCodex(lock);
    // A call counts when stamped after the fake codex's first second (its start
    // has one-second resolution): stamped ahead, as a model turn would be.
    const later = () => new Date(Date.now() + 2000).toISOString();
    appendFileSync(rollout, call("call_1", undefined, undefined, later()));
    const h = await daemonHarness({ attest: undefined, codex: { home } });
    const at = (call_id: string) =>
      codexHello({ call_id, ppid: p }, { pid: adapter });
    await h.adapter(THREAD, at("call_1"));
    expect(h.daemon.agents.byRef(THREAD)).toMatchObject({
      kind: "codex",
      pid: p,
      cwd: CWD,
      live: true,
    });
    appendFileSync(
      rollout,
      AFTER + call("call_2", undefined, undefined, later()),
    );
    await h.adapter(THREAD, at("call_2"));
    await expect(h.adapter(THREAD, at("call_2"))).rejects.toThrow(
      CODEX_REFUSALS.callNotFound,
    );
  });

  it("refuses an adapter whose codex parent does not hold the lock", async () => {
    const { home, lock } = codexHome();
    await fakeCodex(lock);
    const other = await fakeCodex();
    expect(
      attest(codexHello({ ppid: other.p }, { pid: other.adapter }), {
        codex: codexAttestor({ home }),
      }),
    ).toEqual({ ok: false, reason: CODEX_REFUSALS.notLoaded });
  });

  it("refuses a forged ppid: the claimed codex is not the caller's parent", async () => {
    const { home, lock } = codexHome();
    const { p } = await fakeCodex(lock);
    expect(
      attest(codexHello({ ppid: p }, { pid: process.pid }), {
        codex: codexAttestor({ home }),
      }),
    ).toEqual({ ok: false, reason: CODEX_REFUSALS.notCodex });
  });
});

describe("a codex connection serves one call (C26c I1)", () => {
  it("answers one request, then refuses another on the same connection", async () => {
    const h = await daemonHarness();
    const c = await h.adapter(THREAD, codexHello());
    expect((await c.request({ type: "self" })).type).toBe("agent");
    await expect(c.request({ type: "list" })).rejects.toThrow();
    // A fresh connection, with its own call, is served.
    const d = await h.adapter(THREAD, codexHello({ call_id: "call_2" }));
    expect((await d.request({ type: "self" })).type).toBe("agent");
  });
});

describe("codex liveness and moves in the daemon (C26c I2, M4)", () => {
  const twoCalls = () =>
    codexHome({ rollout: AT_CALL + call("call_2") + call("call_3") });

  it("moves a thread to another codex only once the old one no longer holds the lock", async () => {
    const { home } = twoCalls();
    let holder = 100;
    const h = await daemonHarness({
      attest: undefined,
      codex: { home, ...fakeProcs({ holds: (pid) => pid === holder }) },
    });
    await h.adapter(THREAD, codexHello());
    expect(h.daemon.agents.byRef(THREAD)?.pid).toBe(100);
    // P2 claims the thread while P still holds the lock: refused, not moved.
    const p2 = (call_id: string) =>
      codexHello({ call_id, ppid: 300 }, { pid: 201 });
    await expect(h.adapter(THREAD, p2("call_2"))).rejects.toThrow(
      CODEX_REFUSALS.notLoaded,
    );
    holder = 300;
    await h.adapter(THREAD, p2("call_3"));
    expect(h.daemon.agents.byRef(THREAD)?.pid).toBe(300);
  });

  it("admits a codex hello with no cwd at the rollout's cwd; other kinds need one (C26j)", async () => {
    const { home } = twoCalls();
    const h = await daemonHarness({
      attest: undefined,
      codex: { home, ...fakeProcs() },
    });
    await h.adapter(THREAD, codexHello({}, { cwd: undefined }));
    expect(h.daemon.agents.byRef(THREAD)).toMatchObject({ cwd: CWD });
    for (const kind of ["claude-code", "opencode", "pi"] as const)
      await expect(
        h.adapter("cc-1", hello({ kind, agent_ref: "cc-1", cwd: undefined })),
      ).rejects.toThrow("cwd is required");
    expect(h.daemon.agents.byRef("cc-1")).toBeUndefined();
  });

  it("refuses a move while the old process still holds the lock", async () => {
    const { home } = twoCalls();
    const h = await daemonHarness({
      attest: undefined,
      // On macOS lsof sees an open file: both may look like holders.
      codex: {
        home,
        ...fakeProcs({ holds: (pid) => pid === 100 || pid === 300 }),
      },
    });
    await h.adapter(THREAD, codexHello());
    await expect(
      h.adapter(
        THREAD,
        codexHello({ call_id: "call_2", ppid: 300 }, { pid: 201 }),
      ),
    ).rejects.toThrow("agent_ref is in use by another session");
    expect(h.daemon.agents.byRef(THREAD)?.pid).toBe(100);
  });

  it("marks the thread down once its lock is no longer held", async () => {
    const { home } = twoCalls();
    let held = true;
    const h = await daemonHarness({
      attest: undefined,
      claude: { syncMs: 20 },
      codex: {
        home,
        relockEvery: 1,
        ...fakeProcs({ holds: (pid) => held && pid === 100 }),
      },
    });
    await h.adapter(THREAD, codexHello());
    expect(h.daemon.agents.byRef(THREAD)?.live).toBe(true);
    held = false;
    await vi.waitFor(() =>
      expect(h.daemon.agents.byRef(THREAD)?.live).toBe(false),
    );
  });
});

describe("the absent-call retry is asynchronous, once per call (C26c N3)", () => {
  it("admits a call that lands during the wait", async () => {
    const { home, rollout } = codexHome({ rollout: meta() });
    const waits: number[] = [];
    const check = codexAttestor({
      home,
      ...fakeProcs({
        retryMs: 50,
        sleep: async (ms) => {
          waits.push(ms);
          appendFileSync(rollout, call("call_1"));
        },
      }),
    });
    const r = check.attest(codexHello());
    expect(r).toBeInstanceOf(Promise);
    expect(await r).toEqual({ ok: true, cwd: CWD, pid: 100 });
    expect(waits).toEqual([50]);
  });

  it("waits once per call id: a second try is refused at once", async () => {
    const { home } = codexHome({ rollout: meta() });
    let waits = 0;
    const check = codexAttestor({
      home,
      ...fakeProcs({
        retryMs: 50,
        sleep: async () => {
          waits += 1;
        },
      }),
    });
    const no = { ok: false, reason: CODEX_REFUSALS.callNotFound };
    expect(await check.attest(codexHello())).toEqual(no);
    expect(check.attest(codexHello())).toEqual(no);
    expect(waits).toBe(1);
  });

  it("keeps the daemon serving while it waits", async () => {
    const { home, rollout } = codexHome({ rollout: meta() });
    const h = await daemonHarness({
      attest: undefined,
      codex: {
        home,
        ...fakeProcs({
          retryMs: 200,
          // Only a free event loop runs this callback before the retry reads again.
          sleep: () =>
            new Promise<void>((resolve) =>
              setImmediate(() => {
                appendFileSync(rollout, call("call_1"));
                resolve();
              }),
            ),
        }),
      },
    });
    await h.adapter(THREAD, codexHello());
    expect(h.daemon.agents.byRef(THREAD)).toMatchObject({ pid: 100, cwd: CWD });
  });
});

describe("a hello whose connection closes during the wait (C26c R1)", () => {
  it("admits nothing once the socket is gone", async () => {
    const { home, rollout } = codexHome({ rollout: meta() });
    // The daemon's wait for the call is held open until the test lets it end.
    let waiting!: () => void;
    const isWaiting = new Promise<void>((r) => {
      waiting = r;
    });
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const h = await daemonHarness({
      attest: undefined,
      codex: {
        home,
        ...fakeProcs({
          retryMs: 50,
          sleep: async () => {
            waiting();
            await gate;
            // The call lands, so the attestation itself would pass.
            appendFileSync(rollout, call("call_1"));
          },
        }),
      },
    });
    const raw = connect(h.socketPath);
    await new Promise((r) => raw.once("connect", r));
    raw.write(`${JSON.stringify(codexHello())}\n`);
    await isWaiting; // the daemon is inside the wait
    raw.destroy();
    await ipcBarrier(h.socketPath); // the daemon has seen the hang-up
    release();
    await ipcBarrier(h.socketPath); // the wait ended and was answered
    expect(h.daemon.agents.byRef(THREAD)).toBeUndefined();
    expect(h.of("agent_up")).toEqual([]);
  });
});

// #1856: the Open Artifacts proxy's calls carry the instance entry's own tool
// namespace (`mcp__<entry name>`), which the daemon knows only from an allowlist.
describe("codex attestation of the proxy's calls (#1856)", () => {
  const NS = "mcp__open_artifacts";
  const proxied = () => codexHome({ rollout: meta() + call("call_1", NS) });

  it("refuses a call under another server's namespace unless the allowlist names it", async () => {
    const { home } = proxied();
    const refused = codexAttestor({ home, ...fakeProcs() });
    expect(refused.attestNow(codexHello())).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.callNotFound,
    });
    const other = codexAttestor({
      home,
      ...fakeProcs(),
      namespaces: () => ["mcp__elsewhere"],
    });
    expect(other.attestNow(codexHello()).ok).toBe(false);
    const allowed = codexAttestor({
      home,
      ...fakeProcs(),
      namespaces: () => [NS],
    });
    expect(allowed.attestNow(codexHello())).toEqual({
      ok: true,
      cwd: CWD,
      pid: 100,
      linkOnly: true,
    });
  });

  it("keeps the oa_bus namespace working beside the allowlist, and refuses a shell call", async () => {
    const oa = codexHome();
    const check = codexAttestor({
      home: oa.home,
      ...fakeProcs(),
      namespaces: () => [NS],
    });
    // oa_bus is not link-only; a proxied call is.
    expect(check.attestNow(codexHello())).toEqual({
      ok: true,
      cwd: CWD,
      pid: 100,
    });
    // A shell call is not an MCP call under any allowed namespace.
    const shell = codexHome({
      rollout:
        meta() +
        line("response_item", {
          type: "function_call",
          id: "fc_2",
          name: "shell",
          arguments: "{}",
          call_id: "call_1",
        }),
    });
    const s = codexAttestor({
      home: shell.home,
      ...fakeProcs(),
      namespaces: () => [NS],
    });
    expect(s.attestNow(codexHello()).ok).toBe(false);
  });

  it("needs the proxied namespace exactly: a name prefix alone is refused", async () => {
    const { home } = codexHome({
      rollout:
        meta() +
        line("response_item", {
          type: "function_call",
          id: "fc_2",
          name: `${NS}__list_artifacts`,
          arguments: "{}",
          call_id: "call_1",
        }),
    });
    const check = codexAttestor({
      home,
      ...fakeProcs(),
      namespaces: () => [NS],
    });
    expect(check.attestNow(codexHello()).ok).toBe(false);
  });

  it("never admits a code-mode exec for a proxied tool; an oa_bus exec is unaffected", async () => {
    const { home } = cmHome(
      cmMeta() +
        turnEv("task_started") +
        exec("ctc_synthetic01", "call_exec1", TURN, undefined, {
          input: `await tools.${NS}__list_artifacts({});`,
        }),
    );
    const check = codexAttestor({
      home,
      ...fakeProcs(),
      namespaces: () => [NS],
    });
    expect(check.attestNow(codeHello()).ok).toBe(false);
    const bus = cmHome();
    const b = codexAttestor({
      home: bus.home,
      ...fakeProcs(),
      namespaces: () => [NS],
    });
    expect(b.attestNow(codeHello())).toEqual({ ok: true, cwd: CWD, pid: 100 });
  });

  it("still refuses a subagent thread on a proxied call", async () => {
    const { home } = proxied();
    const check = codexAttestor({
      home,
      ...fakeProcs(),
      namespaces: () => [NS],
    });
    expect(check.attestNow(codexHello({ thread_source: "subagent" }))).toEqual({
      ok: false,
      reason: CODEX_REFUSALS.subagent,
    });
  });
});

describe("the proxy's tool namespace from the moved entry (#1856)", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "ob-cxns-"));
  const put = (d: string, v: unknown) =>
    writeFileSync(join(d, CODEX_PROXY_ENTRY_FILE), JSON.stringify(v));

  it("is mcp__ plus the entry's name as Codex shows it: other characters become _", async () => {
    const d = dir();
    put(d, { name: "open-artifacts" });
    expect(codexProxyNamespaces(d)).toEqual(["mcp__open_artifacts"]);
    put(d, { name: "oa.prod v2" });
    expect(codexProxyNamespaces(d)).toEqual(["mcp__oa_prod_v2"]);
  });

  it("is empty for a missing, broken or nameless file, and for oa_bus itself", async () => {
    const d = dir();
    expect(codexProxyNamespaces(d)).toEqual([]);
    writeFileSync(join(d, CODEX_PROXY_ENTRY_FILE), "{nope");
    expect(codexProxyNamespaces(d)).toEqual([]);
    put(d, { name: 7 });
    expect(codexProxyNamespaces(d)).toEqual([]);
    put(d, { name: "" });
    expect(codexProxyNamespaces(d)).toEqual([]);
  });
});
