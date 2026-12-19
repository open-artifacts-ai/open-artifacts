// #3027: fresh untouched Codex 0.172.0 TUIs hold only a thread-writer lock
// under the shared `codex app-server` (no rollout file or state_5.sqlite row
// yet). They must still join the bus at startup, work alongside other fresh or
// resumed TUIs on the same shared PID, and upgrade seamlessly once the rollout
// materializes for tool calls.
import { EventEmitter } from "node:events";
import {
  type FSWatcher,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonHabits } from "@oa/bus-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
  CODEX_REFUSALS,
  type CodexControlThread,
  codexAttestor,
  isSubagent,
  type Proc,
  parseLsofLockedHolders,
} from "../src/codex-attest.ts";
import { MAX_CONTROL_READS } from "../src/codex-control.ts";
import { DEFAULT_WATCH_POLL_MS } from "../src/fs-watch.ts";
import {
  daemonHarness,
  deliverFrame,
  eventCounter,
  hello,
  stopAll,
} from "./helpers.ts";

type Harness = Awaited<ReturnType<typeof daemonHarness>>;

/** Event-driven waiter for a hub frame matching `pred` (no interval polling). */
function waitForFrame(
  h: Harness,
  pred: (f: Harness["frames"][number]) => boolean,
): Promise<void> {
  if (h.frames.some(pred)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const off = h.onFrame((f) => {
      if (!pred(f)) return;
      off();
      resolve();
    });
  });
}

/** Event-driven waiter for an agent becoming live (or its `agent_up` frame). */
function waitForAgentUp(h: Harness, ref: string): Promise<void> {
  if (h.daemon.agents.byRef(ref)?.live) return Promise.resolve();
  return waitForFrame(h, (f) => f.type === "agent_up" && f.agent_ref === ref);
}

const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};

afterEach(async () => {
  vi.useRealTimers();
  await stopAll();
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

const THREAD_FRESH = "01a2286d-4875-73c0-9862-b6556d957833";
const THREAD_FRESH_2 = "01a2286d-4875-73c0-9862-b6556d957834";
const THREAD_RESUMED = "01a2286d-4875-73c0-9862-b6556d957835";
const THREAD_SUB = "01a2286d-4875-73c0-9862-b6556d957836";
const THREAD_ATTACHED = "01a2286d-4875-73c0-9862-b6556d957837";
const THREAD_EPHEMERAL = "01a2286d-4875-73c0-9862-b6556d957838";
const CWD = "/work/project";
const START = "Sat Nov 28 01:00:00 2026";
const APP_PID = 70491;
const ADAPTER_PID = 70520;

const line = (type: string, payload: object) =>
  `${JSON.stringify({ timestamp: new Date().toISOString(), type, payload })}\n`;

const metaOf = (id: string, over: object = {}) =>
  line("session_meta", {
    id,
    session_id: id,
    cwd: CWD,
    originator: "codex-tui",
    cli_version: "0.172.0",
    source: "vscode",
    thread_source: "user",
    ...over,
  });

const oaBusCall = (call_id: string) =>
  line("response_item", {
    type: "function_call",
    id: "fc_1",
    name: "self",
    namespace: "mcp__oa_bus",
    arguments: "{}",
    call_id,
  });

function writeLock(codexDir: string, id: string) {
  const locksDir = join(codexDir, "thread-writer-locks");
  mkdirSync(locksDir, { recursive: true });
  writeFileSync(join(locksDir, `${id}.lock`), "");
}

function writeRollout(
  codexDir: string,
  id: string,
  opts: { meta?: object; call?: string } = {},
) {
  const day = join(codexDir, "sessions", "2026", "11", "29");
  mkdirSync(day, { recursive: true });
  writeFileSync(
    join(day, `rollout-2026-11-29T18-49-40-${id}.jsonl`),
    metaOf(id, opts.meta) + (opts.call ? oaBusCall(opts.call) : ""),
  );
}

function writeCodexConfig(codexDir: string, busDir: string) {
  writeFileSync(
    join(codexDir, "config.toml"),
    `[mcp_servers.oa_bus]\ncommand = "/opt/node"\nargs = ["/oa-bus.js", "mcp", "codex"]\nenv = { OA_BUS_HOME = ${JSON.stringify(busDir)} }\ndefault_tools_approval_mode = "approve"\n`,
  );
}

function makeWorld() {
  const codexDir = tmp("ob-cx3027-");
  mkdirSync(join(codexDir, "thread-writer-locks"), { recursive: true });
  const state = {
    locks: new Map<string, number[]>(),
    procs: new Map<number, Proc>([
      [APP_PID, { ppid: 1, start: START, comm: "/opt/codex/bin/codex" }],
      [ADAPTER_PID, { ppid: APP_PID, start: START, comm: "node" }],
    ]),
    control: new Map<string, CodexControlThread>(),
  };
  const fileOf = (f: string) => f.split("/").pop()?.replace(".lock", "") ?? "";
  const procs = (pids: number[]) => {
    const out = new Map<number, Proc>();
    for (const pid of pids) {
      const p = state.procs.get(pid);
      if (p) out.set(pid, p);
    }
    return out;
  };
  const holding = (pairs: { pid: number; file: string }[]) =>
    pairs.map((p) => state.locks.get(fileOf(p.file))?.includes(p.pid) ?? false);
  const holdersOf = (files: string[]) =>
    new Map(files.map((f) => [f, state.locks.get(fileOf(f)) ?? []]));
  const controlThreads = async (
    _home: string,
    opts?: { known?: ReadonlySet<string>; only?: readonly string[] },
  ) => {
    const out = new Map<string, CodexControlThread>();
    const ids = (opts?.only ?? [...state.control.keys()]).slice(
      0,
      MAX_CONTROL_READS,
    );
    for (const id of ids) {
      if (opts?.known?.has(id)) continue;
      const t = state.control.get(id);
      if (t) out.set(id, t);
    }
    return out;
  };
  return { codexDir, state, procs, holding, holdersOf, controlThreads };
}

describe("codexAttestor fresh unmaterialized TUI discovery (#3027)", () => {
  it("recognizes camelCase v2 app-server subAgent source as well as snake_case rollout subagent", () => {
    expect(isSubagent({ subagent: "review" })).toBe(true);
    expect(isSubagent({ subAgent: "review" })).toBe(true);
    expect(isSubagent('{"subAgent":"review"}')).toBe(true);
    expect(isSubagent("subAgent")).toBe(true);
    expect(isSubagent("vscode")).toBe(false);
    expect(isSubagent("cli")).toBe(false);
  });

  it("discovers an unmaterialized lock-only thread via control metadata, skips subagents/attached/ephemeral/notLoaded, and upgrades proof on first attest()", async () => {
    const w = makeWorld();
    writeLock(w.codexDir, THREAD_FRESH);
    writeLock(w.codexDir, THREAD_SUB);
    writeLock(w.codexDir, THREAD_ATTACHED);
    writeLock(w.codexDir, THREAD_EPHEMERAL);
    w.state.locks.set(THREAD_FRESH, [APP_PID]);
    w.state.locks.set(THREAD_SUB, [APP_PID]);
    w.state.locks.set(THREAD_ATTACHED, [APP_PID]);
    w.state.locks.set(THREAD_EPHEMERAL, [APP_PID]);

    w.state.control.set(THREAD_FRESH, {
      id: THREAD_FRESH,
      cwd: CWD,
      source: "vscode",
      threadSource: "user",
      parentThreadId: null,
      attachedToThreadId: null,
      ephemeral: false,
      status: "idle",
    });
    w.state.control.set(THREAD_SUB, {
      id: THREAD_SUB,
      cwd: CWD,
      source: { subAgent: "worker" },
      threadSource: "user",
      parentThreadId: THREAD_FRESH,
      attachedToThreadId: null,
      ephemeral: false,
      status: "idle",
    });
    w.state.control.set(THREAD_ATTACHED, {
      id: THREAD_ATTACHED,
      cwd: CWD,
      source: "vscode",
      threadSource: "user",
      parentThreadId: null,
      attachedToThreadId: THREAD_FRESH,
      ephemeral: false,
      status: "idle",
    });
    w.state.control.set(THREAD_EPHEMERAL, {
      id: THREAD_EPHEMERAL,
      cwd: CWD,
      source: "vscode",
      threadSource: "user",
      parentThreadId: null,
      attachedToThreadId: null,
      ephemeral: true,
      status: "idle",
    });

    const attestor = codexAttestor({
      home: w.codexDir,
      procs: w.procs,
      holding: w.holding,
      holdersOf: w.holdersOf,
      retryMs: 0,
    });

    // Without control metadata, no rollout exists -> nothing discovered.
    expect(attestor.discover(new Set())).toEqual([]);

    // With control metadata, ONLY the main user thread is discovered.
    const found = attestor.discover(new Set(), undefined, w.state.control);
    expect(found).toEqual([
      { thread: THREAD_FRESH, pid: APP_PID, start: START, cwd: CWD },
    ]);

    // sweep() keeps it live while APP_PID holds the lock, and drops it once lock is released.
    expect(
      attestor.sweep([{ thread: THREAD_FRESH, pid: APP_PID }], true),
    ).toEqual(new Set([THREAD_FRESH]));

    // Before the rollout materializes, an oa_bus tool call cannot pass attest() (no fake rollout bypass).
    const h = hello({
      agent_ref: THREAD_FRESH,
      kind: "codex",
      cwd: CWD,
      pid: ADAPTER_PID,
      codex: {
        thread_id: THREAD_FRESH,
        call_id: "call_fresh_1",
        ppid: APP_PID,
      },
    });
    expect(attestor.attestNow(h).ok).toBe(false);

    // Once Codex materializes the rollout with an open oa_bus call, attest() upgrades cleanly!
    writeRollout(w.codexDir, THREAD_FRESH, { call: "call_fresh_1" });
    expect(attestor.attestNow(h)).toEqual({
      ok: true,
      cwd: CWD,
      pid: APP_PID,
    });

    // Releasing the writer lock drops liveness on relock sweep.
    w.state.locks.delete(THREAD_FRESH);
    expect(
      attestor.sweep([{ thread: THREAD_FRESH, pid: APP_PID }], true),
    ).toEqual(new Set());
  });

  it.each([false, true])(
    "rechecks a fresh Darwin writer with blank l and LCK when the rollout arrives (early hello %s)",
    (early) => {
      const w = makeWorld();
      writeLock(w.codexDir, THREAD_FRESH);
      w.state.locks.set(THREAD_FRESH, [APP_PID]);
      w.state.control.set(THREAD_FRESH, {
        id: THREAD_FRESH,
        cwd: CWD,
        source: "vscode",
        threadSource: "user",
        parentThreadId: null,
        attachedToThreadId: null,
        ephemeral: false,
        status: "idle",
      });
      let flags = "GR,W,LCK;CX";
      const attestor = codexAttestor({
        home: w.codexDir,
        platform: "darwin",
        procs: w.procs,
        holdersOf: w.holdersOf,
        holding: (pairs, continuing = []) =>
          pairs.map(({ pid, file }) => {
            const out = `p${APP_PID}\nf45\nl \n${flags}\nn${file}\n`;
            return (
              parseLsofLockedHolders(out, new Set(continuing))
                .get(file)
                ?.has(pid) ?? false
            );
          }),
      });
      const h = hello({
        agent_ref: THREAD_FRESH,
        kind: "codex",
        pid: ADAPTER_PID,
        codex: { thread_id: THREAD_FRESH, call_id: "call_self", ppid: APP_PID },
      });
      // A cold hello cannot take an uncorroborated LCK for proof.
      expect(attestor.attestNow(h)).toEqual({
        ok: false,
        reason: CODEX_REFUSALS.notLoaded,
      });
      expect(
        attestor.discover(new Set(), undefined, w.state.control),
      ).toHaveLength(1);
      if (early)
        expect(attestor.attestNow(h)).toEqual({
          ok: false,
          reason: CODEX_REFUSALS.callNotFound,
        });
      writeRollout(w.codexDir, THREAD_FRESH, { call: "call_self" });
      expect(attestor.attestNow(h)).toEqual({
        ok: true,
        pid: APP_PID,
        cwd: CWD,
      });
      expect(attestor.attestNow(h).ok).toBe(false);
      const live = [{ thread: THREAD_FRESH, pid: APP_PID, live: true }];
      flags = "GR,W;CX";
      expect(attestor.sweep(live, true).size).toBe(0);
      flags = "GR,W,LCK;CX";
      expect(attestor.sweep(live, true).size).toBe(0);
      expect(attestor.attestNow(h)).toEqual({
        ok: false,
        reason: CODEX_REFUSALS.notLoaded,
      });
    },
  );

  it("refuses a control-reported thread whose writer lock is not held by a live codex process", () => {
    const w = makeWorld();
    writeLock(w.codexDir, THREAD_FRESH);
    // No lock holder!
    w.state.control.set(THREAD_FRESH, {
      id: THREAD_FRESH,
      cwd: CWD,
      source: "vscode",
      threadSource: "user",
      parentThreadId: null,
      attachedToThreadId: null,
      ephemeral: false,
      status: "idle",
    });

    const attestor = codexAttestor({
      home: w.codexDir,
      procs: w.procs,
      holding: w.holding,
      holdersOf: w.holdersOf,
      retryMs: 0,
    });
    expect(attestor.discover(new Set(), undefined, w.state.control)).toEqual(
      [],
    );
  });
});

describe("bus-daemon fresh untouched Codex 0.172.0 TUI registration (#3027)", () => {
  it("registers a fresh untouched TUI and a resumed TUI on the same shared app-server PID at startup", async () => {
    const w = makeWorld();
    const busDir = tmp("ob-bus3027-");
    writeCodexConfig(w.codexDir, busDir);

    // Fresh untouched TUI: lock + control metadata ONLY (no rollout, no state_5.sqlite).
    writeLock(w.codexDir, THREAD_FRESH);
    w.state.locks.set(THREAD_FRESH, [APP_PID]);
    w.state.control.set(THREAD_FRESH, {
      id: THREAD_FRESH,
      cwd: CWD,
      source: "vscode",
      threadSource: "user",
      parentThreadId: null,
      attachedToThreadId: null,
      ephemeral: false,
      status: "idle",
    });

    // Resumed TUI on the exact same shared APP_PID: lock + rollout.
    writeLock(w.codexDir, THREAD_RESUMED);
    writeRollout(w.codexDir, THREAD_RESUMED);
    w.state.locks.set(THREAD_RESUMED, [APP_PID]);
    writeFileSync(
      join(w.codexDir, "session_index.jsonl"),
      `${JSON.stringify({ id: THREAD_RESUMED, thread_name: "Cedar" })}\n`,
    );

    const h = await daemonHarness({
      attest: undefined,
      codex: {
        home: w.codexDir,
        busHome: busDir,
        discover: true,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        controlThreads: w.controlThreads,
        watchLocks: false,
        retryMs: 0,
      },
    });

    await Promise.all([
      waitForAgentUp(h, THREAD_FRESH),
      waitForAgentUp(h, THREAD_RESUMED),
    ]);
    await h.barrier();

    expect(h.daemon.agents.byRef(THREAD_FRESH)).toMatchObject({
      ref: THREAD_FRESH,
      kind: "codex",
      pid: APP_PID,
      cwd: CWD,
      live: true,
    });
    expect(h.daemon.agents.byRef(THREAD_RESUMED)).toMatchObject({
      ref: THREAD_RESUMED,
      kind: "codex",
      pid: APP_PID,
      busName: "Cedar",
      live: true,
    });
  });

  it("discovers two fresh untouched TUIs opened via fs.watch on the same shared PID without any prompt or /rename", async () => {
    const w = makeWorld();
    const busDir = tmp("ob-bus3027-watch-");
    writeCodexConfig(w.codexDir, busDir);

    const h = await daemonHarness({
      attest: undefined,
      claude: { syncMs: 60_000 },
      codex: {
        home: w.codexDir,
        busHome: busDir,
        discover: true,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        controlThreads: w.controlThreads,
        watchLocks: true,
        discoverDebounceMs: 10,
        relockEvery: 1,
        retryMs: 0,
      },
    });
    const up1 = waitForAgentUp(h, THREAD_FRESH);
    const up2 = waitForAgentUp(h, THREAD_FRESH_2);

    // TUI 1 opens fresh (lock + control metadata, no rollout).
    w.state.locks.set(THREAD_FRESH, [APP_PID]);
    w.state.control.set(THREAD_FRESH, {
      id: THREAD_FRESH,
      cwd: CWD,
      source: "vscode",
      threadSource: "user",
      parentThreadId: null,
      attachedToThreadId: null,
      ephemeral: false,
      status: "idle",
    });
    writeLock(w.codexDir, THREAD_FRESH);

    // TUI 2 opens fresh on the SAME shared APP_PID (no rollout).
    w.state.locks.set(THREAD_FRESH_2, [APP_PID]);
    w.state.control.set(THREAD_FRESH_2, {
      id: THREAD_FRESH_2,
      cwd: CWD,
      source: "vscode",
      threadSource: "user",
      parentThreadId: null,
      attachedToThreadId: null,
      ephemeral: false,
      status: "idle",
    });
    writeLock(w.codexDir, THREAD_FRESH_2);

    await Promise.all([up1, up2]);
    expect(h.daemon.agents.byRef(THREAD_FRESH)?.live).toBe(true);
    expect(h.daemon.agents.byRef(THREAD_FRESH_2)?.live).toBe(true);

    // Releasing only TUI 2's lock drops only TUI 2; TUI 1 stays live on APP_PID.
    w.state.locks.delete(THREAD_FRESH_2);
    w.state.control.delete(THREAD_FRESH_2);
    h.daemon.syncNow();
    await h.barrier();
    expect(h.daemon.agents.byRef(THREAD_FRESH)?.live).toBe(true);
    expect(h.daemon.agents.byRef(THREAD_FRESH_2)?.live).toBe(false);

    // A later oa_bus tool call after rollout materialization succeeds seamlessly.
    writeRollout(w.codexDir, THREAD_FRESH, { call: "call_after_fresh" });
    const c = await h.adapter(THREAD_FRESH, {
      kind: "codex",
      cwd: CWD,
      pid: ADAPTER_PID,
      codex: {
        thread_id: THREAD_FRESH,
        call_id: "call_after_fresh",
        ppid: APP_PID,
      },
    });
    expect(c.welcome.type).toBe("welcome");
    c.close();
  });

  it.each(["delivered", "lost"])(
    "discovers two fresh untouched TUIs on the same shared PID when lock watch events are %s",
    async (event) => {
      vi.useFakeTimers({
        toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
      });
      const w = makeWorld();
      const busDir = tmp("ob-bus3027-watch-det-");
      writeCodexConfig(w.codexDir, busDir);
      const locksDir = join(w.codexDir, "thread-writer-locks");
      let notifyLock: ((name: string) => void) | undefined;

      const h = await daemonHarness({
        attest: undefined,
        claude: { syncMs: 60_000 },
        fsWatch: (path, _opts, listener) => {
          if (path === locksDir) {
            notifyLock = (name) => listener("rename", name);
          }
          return Object.assign(new EventEmitter(), {
            close: () => {},
            ref: () => {},
            unref: () => {},
          }) as unknown as FSWatcher;
        },
        codex: {
          home: w.codexDir,
          busHome: busDir,
          discover: true,
          procs: w.procs,
          holding: w.holding,
          holdersOf: w.holdersOf,
          controlThreads: w.controlThreads,
          watchLocks: true,
          discoverDebounceMs: 10,
          relockEvery: 1,
          retryMs: 0,
        },
      });
      expect(notifyLock).toBeDefined();

      const up1 = waitForAgentUp(h, THREAD_FRESH);
      const up2 = waitForAgentUp(h, THREAD_FRESH_2);

      w.state.locks.set(THREAD_FRESH, [APP_PID]);
      w.state.control.set(THREAD_FRESH, {
        id: THREAD_FRESH,
        cwd: CWD,
        source: "vscode",
        threadSource: "user",
        parentThreadId: null,
        attachedToThreadId: null,
        ephemeral: false,
        status: "idle",
      });
      writeLock(w.codexDir, THREAD_FRESH);

      w.state.locks.set(THREAD_FRESH_2, [APP_PID]);
      w.state.control.set(THREAD_FRESH_2, {
        id: THREAD_FRESH_2,
        cwd: CWD,
        source: "vscode",
        threadSource: "user",
        parentThreadId: null,
        attachedToThreadId: null,
        ephemeral: false,
        status: "idle",
      });
      writeLock(w.codexDir, THREAD_FRESH_2);

      if (event === "delivered") {
        notifyLock?.(`${THREAD_FRESH}.lock`);
        notifyLock?.(`${THREAD_FRESH_2}.lock`);
      }
      await vi.advanceTimersByTimeAsync(
        event === "delivered" ? 10 : DEFAULT_WATCH_POLL_MS + 10,
      );

      await Promise.all([up1, up2]);
      await h.barrier();
      expect(h.daemon.agents.byRef(THREAD_FRESH)?.live).toBe(true);
      expect(h.daemon.agents.byRef(THREAD_FRESH_2)?.live).toBe(true);
      expect(
        h
          .of("agent_up")
          .map((f) => f.agent_ref)
          .sort(),
      ).toEqual([THREAD_FRESH, THREAD_FRESH_2].sort());
    },
  );

  it("delivers bus mail to a fresh untouched TUI before any prompt and late-acks once Codex materializes the rollout", async () => {
    const w = makeWorld();
    const busDir = tmp("ob-bus3027-mail-");
    writeCodexConfig(w.codexDir, busDir);

    writeLock(w.codexDir, THREAD_FRESH);
    w.state.locks.set(THREAD_FRESH, [APP_PID]);
    w.state.control.set(THREAD_FRESH, {
      id: THREAD_FRESH,
      cwd: CWD,
      source: "vscode",
      threadSource: "user",
      parentThreadId: null,
      attachedToThreadId: null,
      ephemeral: false,
      status: "idle",
    });

    const queuedCalls: string[][] = [];
    const queued = eventCounter();
    const h = await daemonHarness({
      attest: undefined,
      claude: { syncMs: 60_000 },
      codex: {
        home: w.codexDir,
        busHome: busDir,
        discover: true,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        controlThreads: w.controlThreads,
        watchLocks: false,
        retryMs: 0,
        resolveBin: () => ({ path: "/usr/local/bin/codex", from: "path" }),
        wakes: async () => true,
        run: async (_bin, args) => {
          queuedCalls.push(args);
          const msgArg = args.find((a) => a.startsWith("--message=")) ?? "";
          const text = msgArg.slice("--message=".length);
          // Simulate Codex waking the fresh TUI and materializing its rollout with the user item.
          const day = join(w.codexDir, "sessions", "2026", "11", "29");
          mkdirSync(day, { recursive: true });
          writeFileSync(
            join(day, `rollout-2026-11-29T18-49-40-${THREAD_FRESH}.jsonl`),
            metaOf(THREAD_FRESH) +
              line("event_msg", { type: "user_message", message: text }),
          );
          queued.hook();
          return { code: 0, stderr: "" };
        },
      },
    });

    await waitForAgentUp(h, THREAD_FRESH);
    expect(h.daemon.agents.byRef(THREAD_FRESH)?.live).toBe(true);

    // Hub delivers mail while the TUI has never had a prompt or rollout yet.
    const queueDone = queued.reach(1);
    h.toDaemon(deliverFrame("mmmmmmmmmmmmmmm1", THREAD_FRESH));

    await queueDone;
    expect(queuedCalls).toHaveLength(1);
    expect(queuedCalls[0]).toContain(`--thread=${THREAD_FRESH}`);

    // Next sync scans the newly materialized rollout and sends the late ack.
    const acked = waitForFrame(
      h,
      (f) => f.type === "ack" && f.msg_id === "mmmmmmmmmmmmmmm1",
    );
    h.daemon.syncNow();
    await acked;
    expect(h.of("ack").some((f) => f.msg_id === "mmmmmmmmmmmmmmm1")).toBe(true);
  });

  it("handles SessionStart hook on an unmaterialized fresh TUI and respects multi-home isolation", async () => {
    const w = makeWorld();
    const busDir = tmp("ob-bus3027-hook-");
    const otherBusDir = tmp("ob-bus3027-other-");
    writeCodexConfig(w.codexDir, busDir);

    let controlCallsOnOther = 0;
    const other = await daemonHarness({
      attest: undefined,
      codex: {
        home: w.codexDir,
        busHome: otherBusDir,
        discover: true,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        controlThreads: async () => {
          controlCallsOnOther++;
          return w.state.control;
        },
        watchLocks: false,
        retryMs: 0,
      },
    });

    const h = await daemonHarness({
      attest: undefined,
      codex: {
        home: w.codexDir,
        busHome: busDir,
        discover: true,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        controlThreads: w.controlThreads,
        watchLocks: false,
        retryMs: 0,
      },
    });

    w.state.locks.set(THREAD_FRESH, [APP_PID]);
    w.state.control.set(THREAD_FRESH, {
      id: THREAD_FRESH,
      cwd: CWD,
      source: "vscode",
      threadSource: "user",
      parentThreadId: null,
      attachedToThreadId: null,
      ephemeral: false,
      status: "idle",
    });
    writeLock(w.codexDir, THREAD_FRESH);

    const up = waitForAgentUp(h, THREAD_FRESH);
    await daemonHabits({ path: h.socketPath, codexThread: THREAD_FRESH });

    await up;
    expect(h.daemon.agents.byRef(THREAD_FRESH)?.live).toBe(true);
    expect(controlCallsOnOther).toBe(0);
    expect(other.daemon.agents.byRef(THREAD_FRESH)).toBeUndefined();
  });

  it("ignores late control-socket responses after daemon.stop()", async () => {
    const w = makeWorld();
    const busDir = tmp("ob-bus3027-stop-");
    writeCodexConfig(w.codexDir, busDir);

    writeLock(w.codexDir, THREAD_FRESH);
    w.state.locks.set(THREAD_FRESH, [APP_PID]);
    w.state.control.set(THREAD_FRESH, {
      id: THREAD_FRESH,
      cwd: CWD,
      source: "vscode",
      threadSource: "user",
      parentThreadId: null,
      attachedToThreadId: null,
      ephemeral: false,
      status: "idle",
    });

    let release!: (m: Map<string, CodexControlThread>) => void;
    let started!: () => void;
    const probeStarted = new Promise<void>((r) => {
      started = r;
    });
    const h = await daemonHarness({
      attest: undefined,
      codex: {
        home: w.codexDir,
        busHome: busDir,
        discover: true,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        controlThreads: () => {
          started();
          return new Promise<Map<string, CodexControlThread>>((r) => {
            release = r;
          });
        },
        watchLocks: false,
        retryMs: 0,
      },
    });

    await probeStarted;
    await h.daemon.stop();
    release(w.state.control);
    await Promise.resolve();
    await Promise.resolve();
    expect(h.daemon.agents.byRef(THREAD_FRESH)).toBeUndefined();
  });

  it("makes zero additional control requests across multiple relock cycles and flushCodexPending ticks on a quiet daemon", async () => {
    const w = makeWorld();
    const busDir = tmp("ob-bus3027-quiet-");
    writeCodexConfig(w.codexDir, busDir);

    // One fresh untouched TUI + one resumed TUI sharing the same app-server PID.
    writeLock(w.codexDir, THREAD_FRESH);
    w.state.locks.set(THREAD_FRESH, [APP_PID]);
    w.state.control.set(THREAD_FRESH, {
      id: THREAD_FRESH,
      cwd: CWD,
      source: "vscode",
      threadSource: "user",
      parentThreadId: null,
      attachedToThreadId: null,
      ephemeral: false,
      status: "idle",
    });

    writeLock(w.codexDir, THREAD_RESUMED);
    writeRollout(w.codexDir, THREAD_RESUMED);
    w.state.locks.set(THREAD_RESUMED, [APP_PID]);

    const calls: (readonly string[] | undefined)[] = [];
    const probes = eventCounter();
    const h = await daemonHarness({
      attest: undefined,
      claude: { syncMs: 60_000 },
      codex: {
        home: w.codexDir,
        busHome: busDir,
        discover: true,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        controlThreads: async (home, opts) => {
          calls.push(opts?.only);
          const res = await w.controlThreads(home, opts);
          probes.hook();
          return res;
        },
        watchLocks: false,
        relockEvery: 2,
        retryMs: 0,
      },
    });

    await Promise.all([
      waitForAgentUp(h, THREAD_FRESH),
      waitForAgentUp(h, THREAD_RESUMED),
    ]);
    await probes.reach(1);
    expect(h.daemon.agents.byRef(THREAD_FRESH)?.live).toBe(true);
    expect(h.daemon.agents.byRef(THREAD_RESUMED)?.live).toBe(true);
    // Initial discovery only queried the unmaterialized thread, never the resumed one.
    expect(calls).toEqual([[THREAD_FRESH]]);

    // Drive 6 full relock cycles (12 sync ticks) on a quiet daemon: zero new control calls.
    for (let i = 0; i < 12; i++) h.daemon.syncNow();
    await h.barrier();
    expect(calls).toHaveLength(1);
    expect(h.daemon.agents.byRef(THREAD_FRESH)?.live).toBe(true);
    expect(h.daemon.agents.byRef(THREAD_RESUMED)?.live).toBe(true);

    // A subagent lock is queried once when first seen; subsequent flushCodexPending
    // and relock ticks make zero additional control requests.
    writeLock(w.codexDir, THREAD_SUB);
    w.state.locks.set(THREAD_SUB, [APP_PID]);
    w.state.control.set(THREAD_SUB, {
      id: THREAD_SUB,
      cwd: CWD,
      source: { subAgent: "worker" },
      threadSource: "user",
      parentThreadId: THREAD_FRESH,
      attachedToThreadId: null,
      ephemeral: false,
      status: "idle",
    });
    const subProbe = probes.reach(2);
    h.daemon.syncNow();
    await subProbe;
    await h.barrier();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual([THREAD_SUB]);

    for (let i = 0; i < 12; i++) h.daemon.syncNow();
    await h.barrier();
    expect(calls).toHaveLength(2);
    expect(h.daemon.agents.byRef(THREAD_SUB)).toBeUndefined();

    // A newly appearing resumed TUI (rollout already on disk) on the same shared PID
    // is admitted from disk with zero control requests.
    const THREAD_RESUMED_2 = "01a2286d-4875-73c0-9862-b6556d957839";
    writeLock(w.codexDir, THREAD_RESUMED_2);
    writeRollout(w.codexDir, THREAD_RESUMED_2);
    w.state.locks.set(THREAD_RESUMED_2, [APP_PID]);
    h.daemon.syncNow();
    await h.barrier();
    expect(h.daemon.agents.byRef(THREAD_RESUMED_2)?.live).toBe(true);
    expect(h.daemon.agents.byRef(THREAD_RESUMED_2)?.pid).toBe(APP_PID);
    expect(calls).toHaveLength(2);
  });

  it("retries with bounded exponential backoff only after transient control failures, then goes quiet", async () => {
    const w = makeWorld();
    const busDir = tmp("ob-bus3027-backoff-");
    writeCodexConfig(w.codexDir, busDir);

    let mode: "fail" | "succeed" = "fail";
    let callCount = 0;
    const waiters: (() => void)[] = [];
    const nextCall = () =>
      new Promise<void>((r) => {
        waiters.push(r);
      });

    const h = await daemonHarness({
      attest: undefined,
      claude: { syncMs: 60_000 },
      codex: {
        home: w.codexDir,
        busHome: busDir,
        discover: true,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        controlThreads: async (home, opts) => {
          callCount++;
          const res =
            mode === "fail" ? undefined : await w.controlThreads(home, opts);
          waiters.shift()?.();
          return res;
        },
        controlRetryMs: 150,
        watchLocks: false,
        relockEvery: 2,
        retryMs: 0,
      },
    });
    // Empty startup: zero control requests.
    expect(callCount).toBe(0);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // Case 1: transient failure on attempts 0 and 1, then recovery on attempt 2 (150ms + 300ms).
      writeLock(w.codexDir, THREAD_FRESH);
      w.state.locks.set(THREAD_FRESH, [APP_PID]);
      w.state.control.set(THREAD_FRESH, {
        id: THREAD_FRESH,
        cwd: CWD,
        source: "vscode",
        threadSource: "user",
        parentThreadId: null,
        attachedToThreadId: null,
        ephemeral: false,
        status: "idle",
      });

      const c1 = nextCall();
      h.daemon.syncNow();
      await c1;
      expect(callCount).toBe(1);
      expect(h.daemon.agents.byRef(THREAD_FRESH)).toBeUndefined();

      // Still waiting before 150ms backoff elapses.
      await vi.advanceTimersByTimeAsync(149);
      expect(callCount).toBe(1);

      // First retry fires at 150ms and fails transiently -> schedules 300ms retry.
      const c2 = nextCall();
      await vi.advanceTimersByTimeAsync(1);
      await c2;
      expect(callCount).toBe(2);

      await vi.advanceTimersByTimeAsync(299);
      expect(callCount).toBe(2);

      // Second retry fires at +300ms and succeeds -> thread admitted.
      mode = "succeed";
      const c3 = nextCall();
      await vi.advanceTimersByTimeAsync(1);
      await c3;
      expect(callCount).toBe(3);
      expect(h.daemon.agents.byRef(THREAD_FRESH)?.live).toBe(true);

      // Subsequent ticks and idle time produce zero additional control requests.
      await vi.advanceTimersByTimeAsync(60_000);
      for (let i = 0; i < 6; i++) h.daemon.syncNow();
      expect(callCount).toBe(3);

      // Case 2: persistent transient failure stops after 3 bounded retries (4 attempts total).
      mode = "fail";
      writeLock(w.codexDir, THREAD_FRESH_2);
      w.state.locks.set(THREAD_FRESH_2, [APP_PID]);

      const f1 = nextCall();
      h.daemon.syncNow();
      await f1;
      expect(callCount).toBe(4);

      const f2 = nextCall();
      await vi.advanceTimersByTimeAsync(150);
      await f2;
      expect(callCount).toBe(5);

      const f3 = nextCall();
      await vi.advanceTimersByTimeAsync(300);
      await f3;
      expect(callCount).toBe(6);

      const f4 = nextCall();
      await vi.advanceTimersByTimeAsync(600);
      await f4;
      expect(callCount).toBe(7);

      // Bounded: no 4th retry, and no relock-driven requests after giving up.
      await vi.advanceTimersByTimeAsync(60_000);
      for (let i = 0; i < 6; i++) h.daemon.syncNow();
      expect(callCount).toBe(7);
    } finally {
      vi.useRealTimers();
    }
  });

  it("discovers a fresh untouched TUI behind 64 non-live lock files on startup without querying stale locks, then stays quiet", async () => {
    const w = makeWorld();
    const busDir = tmp("ob-bus3027-stale64-");
    writeCodexConfig(w.codexDir, busDir);

    // 64 non-live stale lock files sorting strictly before THREAD_FRESH (01a2286d-...).
    for (let i = 1; i <= MAX_CONTROL_READS; i++) {
      const stale = `01a22800-0000-7000-8000-${String(i).padStart(12, "0")}`;
      writeLock(w.codexDir, stale);
    }
    // 65th lock: a live fresh untouched TUI with no rollout yet.
    writeLock(w.codexDir, THREAD_FRESH);
    w.state.locks.set(THREAD_FRESH, [APP_PID]);
    w.state.control.set(THREAD_FRESH, {
      id: THREAD_FRESH,
      cwd: CWD,
      source: "vscode",
      threadSource: "user",
      parentThreadId: null,
      attachedToThreadId: null,
      ephemeral: false,
      status: "idle",
    });

    const batches: (readonly string[] | undefined)[] = [];
    const h = await daemonHarness({
      attest: undefined,
      claude: { syncMs: 60_000 },
      codex: {
        home: w.codexDir,
        busHome: busDir,
        discover: true,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        controlThreads: async (home, opts) => {
          batches.push(opts?.only ? [...opts.only] : undefined);
          return w.controlThreads(home, opts);
        },
        controlRetryMs: 25,
        watchLocks: false,
        relockEvery: 2,
        retryMs: 0,
      },
    });

    await waitForAgentUp(h, THREAD_FRESH);
    expect(h.daemon.agents.byRef(THREAD_FRESH)?.live).toBe(true);
    // Stale unheld locks are filtered out by heldLocks() before opening any control socket.
    expect(batches).toEqual([[THREAD_FRESH]]);

    // Quiet relock cycles send zero more control requests.
    for (let i = 0; i < 12; i++) h.daemon.syncNow();
    await h.barrier();
    expect(batches).toHaveLength(1);
    expect(h.daemon.agents.byRef(THREAD_FRESH)?.live).toBe(true);
  });

  it("batches >64 live held startup locks in chunks of MAX_CONTROL_READS, admits the 65th fresh TUI, then stays quiet", async () => {
    const w = makeWorld();
    const busDir = tmp("ob-bus3027-batch-");
    writeCodexConfig(w.codexDir, busDir);

    // 64 live held subagent locks sorting strictly before THREAD_FRESH (01a2286d-...).
    for (let i = 1; i <= MAX_CONTROL_READS; i++) {
      const sub = `01a22800-0000-7000-8000-${String(i).padStart(12, "0")}`;
      writeLock(w.codexDir, sub);
      w.state.locks.set(sub, [APP_PID]);
      w.state.control.set(sub, {
        id: sub,
        cwd: CWD,
        source: { subAgent: "worker" },
        threadSource: "user",
        parentThreadId: THREAD_FRESH,
        attachedToThreadId: null,
        ephemeral: false,
        status: "idle",
      });
    }
    // 65th live held lock: a fresh untouched user TUI with no rollout yet.
    writeLock(w.codexDir, THREAD_FRESH);
    w.state.locks.set(THREAD_FRESH, [APP_PID]);
    w.state.control.set(THREAD_FRESH, {
      id: THREAD_FRESH,
      cwd: CWD,
      source: "vscode",
      threadSource: "user",
      parentThreadId: null,
      attachedToThreadId: null,
      ephemeral: false,
      status: "idle",
    });

    const batches: (readonly string[] | undefined)[] = [];
    const h = await daemonHarness({
      attest: undefined,
      claude: { syncMs: 60_000 },
      codex: {
        home: w.codexDir,
        busHome: busDir,
        discover: true,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        controlThreads: async (home, opts) => {
          batches.push(opts?.only ? [...opts.only] : undefined);
          return w.controlThreads(home, opts);
        },
        controlRetryMs: 25,
        watchLocks: false,
        relockEvery: 2,
        retryMs: 0,
      },
    });

    await waitForAgentUp(h, THREAD_FRESH);
    expect(h.daemon.agents.byRef(THREAD_FRESH)?.live).toBe(true);
    expect(batches).toHaveLength(2);
    expect(batches[0]).toHaveLength(MAX_CONTROL_READS);
    expect(batches[1]).toEqual([THREAD_FRESH]);

    // Quiet relock cycles send zero more control requests.
    for (let i = 0; i < 12; i++) h.daemon.syncNow();
    await h.barrier();
    expect(batches).toHaveLength(2);
    expect(h.daemon.agents.byRef(THREAD_FRESH)?.live).toBe(true);
  });

  it("retries an existing live held lock at startup after a transient per-ID thread/read RPC error without any new event while keeping stale locks quiet", async () => {
    const w = makeWorld();
    const busDir = tmp("ob-bus3027-startup-rpcerr-");
    writeCodexConfig(w.codexDir, busDir);

    // One stale non-live lock (never held) + one existing live held lock already on disk at startup.
    const STALE = "01a22800-0000-7000-8000-000000000001";
    writeLock(w.codexDir, STALE);
    writeLock(w.codexDir, THREAD_FRESH);
    w.state.locks.set(THREAD_FRESH, [APP_PID]);

    // Real trusted Unix-domain control socket using default readCodexControlThreads.
    const ctlDir = join(w.codexDir, "app-server-control");
    mkdirSync(ctlDir, { mode: 0o700 });
    const sockDir = join(w.codexDir, "target");
    mkdirSync(sockDir, { mode: 0o700 });
    const sockPath = join(sockDir, "s");
    symlinkSync(sockPath, join(ctlDir, "app-server-control.sock"));

    let readsForFresh = 0;
    const reads: string[] = [];
    const server = createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          id?: number;
          method?: string;
          params?: { threadId?: string };
        };
        if (msg.method === "initialize") {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        } else if (msg.method === "thread/read") {
          const tid = msg.params?.threadId ?? "";
          reads.push(tid);
          if (tid === THREAD_FRESH) {
            readsForFresh++;
            if (readsForFresh === 1) {
              // Startup first read hits a transient per-ID RPC error.
              ws.send(
                JSON.stringify({
                  id: msg.id,
                  error: {
                    code: -32602,
                    message: "thread temporarily unavailable",
                  },
                }),
              );
            } else {
              ws.send(
                JSON.stringify({
                  id: msg.id,
                  result: {
                    thread: {
                      id: THREAD_FRESH,
                      cwd: CWD,
                      source: "vscode",
                      threadSource: "user",
                      parentThreadId: null,
                      attachedToThreadId: null,
                      ephemeral: false,
                      status: { type: "idle" },
                    },
                  },
                }),
              );
            }
          } else {
            ws.send(
              JSON.stringify({
                id: msg.id,
                error: { code: -32602, message: "thread not found" },
              }),
            );
          }
        }
      });
    });
    await new Promise<void>((r) => server.listen(sockPath, r));

    try {
      const h = await daemonHarness({
        attest: undefined,
        claude: { syncMs: 60_000 },
        codex: {
          home: w.codexDir,
          busHome: busDir,
          discover: true,
          procs: w.procs,
          holding: w.holding,
          holdersOf: w.holdersOf,
          controlRetryMs: 25,
          watchLocks: false,
          relockEvery: 2,
          retryMs: 0,
        },
      });

      // Recovers automatically on startup retry with zero new lock, hook, or prompt.
      await waitForAgentUp(h, THREAD_FRESH);
      expect(h.daemon.agents.byRef(THREAD_FRESH)?.live).toBe(true);
      expect(readsForFresh).toBe(2);
      // Stale unheld lock was never queried or retried.
      expect(reads).toEqual([THREAD_FRESH, THREAD_FRESH]);

      // Quiet relock cycles send zero more thread/read requests.
      for (let i = 0; i < 12; i++) h.daemon.syncNow();
      await h.barrier();
      expect(reads).toEqual([THREAD_FRESH, THREAD_FRESH]);
    } finally {
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("retries a temporary per-ID thread/read RPC error on a new lock without a new lock or prompt, with bounded retries", async () => {
    const w = makeWorld();
    const busDir = tmp("ob-bus3027-rpcerr-");
    writeCodexConfig(w.codexDir, busDir);

    // Real trusted Unix-domain control socket using default readCodexControlThreads.
    const ctlDir = join(w.codexDir, "app-server-control");
    mkdirSync(ctlDir, { mode: 0o700 });
    const sockDir = join(w.codexDir, "target");
    mkdirSync(sockDir, { mode: 0o700 });
    const sockPath = join(sockDir, "s");
    symlinkSync(sockPath, join(ctlDir, "app-server-control.sock"));

    let readsForFresh = 0;
    const reads: string[] = [];
    const server = createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          id?: number;
          method?: string;
          params?: { threadId?: string };
        };
        if (msg.method === "initialize") {
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        } else if (msg.method === "thread/read") {
          const tid = msg.params?.threadId ?? "";
          reads.push(tid);
          if (tid === THREAD_FRESH) {
            readsForFresh++;
            if (readsForFresh === 1) {
              // First read races thread registration: temporary per-ID RPC error.
              ws.send(
                JSON.stringify({
                  id: msg.id,
                  error: { code: -32602, message: "thread not loaded yet" },
                }),
              );
            } else {
              ws.send(
                JSON.stringify({
                  id: msg.id,
                  result: {
                    thread: {
                      id: THREAD_FRESH,
                      cwd: CWD,
                      source: "vscode",
                      threadSource: "user",
                      parentThreadId: null,
                      attachedToThreadId: null,
                      ephemeral: false,
                      status: { type: "idle" },
                    },
                  },
                }),
              );
            }
          } else {
            ws.send(
              JSON.stringify({
                id: msg.id,
                error: { code: -32602, message: "thread not found" },
              }),
            );
          }
        }
      });
    });
    await new Promise<void>((r) => server.listen(sockPath, r));

    try {
      const h = await daemonHarness({
        attest: undefined,
        claude: { syncMs: 60_000 },
        codex: {
          home: w.codexDir,
          busHome: busDir,
          discover: true,
          procs: w.procs,
          holding: w.holding,
          holdersOf: w.holdersOf,
          // Default readCodexControlThreads hits our real Unix-domain control server.
          controlRetryMs: 25,
          watchLocks: false,
          relockEvery: 2,
          retryMs: 0,
        },
      });

      // New lock arrives before Codex finishes exposing it on thread/read.
      const up = waitForAgentUp(h, THREAD_FRESH);
      w.state.locks.set(THREAD_FRESH, [APP_PID]);
      writeLock(w.codexDir, THREAD_FRESH);
      h.daemon.syncNow();

      // Recovers on bounded retry without any new lock, hook, or prompt.
      await up;
      expect(h.daemon.agents.byRef(THREAD_FRESH)?.live).toBe(true);
      expect(readsForFresh).toBe(2);

      // Quiet relock cycles send zero more thread/read requests.
      for (let i = 0; i < 12; i++) h.daemon.syncNow();
      await h.barrier();
      expect(reads).toEqual([THREAD_FRESH, THREAD_FRESH]);
    } finally {
      wss.close();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("caps retries on a permanent per-ID unavailable read on a new lock (fake timers)", async () => {
    const w = makeWorld();
    const busDir = tmp("ob-bus3027-rpcbound-");
    writeCodexConfig(w.codexDir, busDir);

    let callCount = 0;
    const waiters: (() => void)[] = [];
    const nextCall = () =>
      new Promise<void>((r) => {
        waiters.push(r);
      });

    const h = await daemonHarness({
      attest: undefined,
      claude: { syncMs: 60_000 },
      codex: {
        home: w.codexDir,
        busHome: busDir,
        discover: true,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        // Simulates readCodexControlThreads returning an empty Map after per-ID RPC error.
        controlThreads: async () => {
          callCount++;
          waiters.shift()?.();
          return new Map<string, CodexControlThread>();
        },
        controlRetryMs: 150,
        watchLocks: false,
        relockEvery: 2,
        retryMs: 0,
      },
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      w.state.locks.set(THREAD_FRESH_2, [APP_PID]);
      writeLock(w.codexDir, THREAD_FRESH_2);

      const c1 = nextCall();
      h.daemon.syncNow();
      await c1;
      expect(callCount).toBe(1);

      const c2 = nextCall();
      await vi.advanceTimersByTimeAsync(150);
      await c2;
      expect(callCount).toBe(2);

      const c3 = nextCall();
      await vi.advanceTimersByTimeAsync(300);
      await c3;
      expect(callCount).toBe(3);

      const c4 = nextCall();
      await vi.advanceTimersByTimeAsync(600);
      await c4;
      expect(callCount).toBe(4);

      // Strictly bounded: stops after 3 retries (4 total attempts) and stays quiet.
      await vi.advanceTimersByTimeAsync(60_000);
      for (let i = 0; i < 6; i++) h.daemon.syncNow();
      expect(callCount).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays quiet across unchanged locks past the seen-set boundary and still discovers one genuinely new lock", async () => {
    const w = makeWorld();
    const busDir = tmp("ob-bus3027-seen-cap-");
    writeCodexConfig(w.codexDir, busDir);

    // Populate 65 unchanged valid lock files (> seenLocksMax = 32 and > MAX_CONTROL_READS = 64)
    // so both the seen-set boundary and control-read batch size are exceeded without creating
    // thousands of disk files on loaded CI runners.
    const SEEN_CAP = 32;
    const UNCHANGED = 65;
    const locksDir = join(w.codexDir, "thread-writer-locks");
    for (let i = 1; i <= UNCHANGED; i++) {
      const id = `01a22800-0000-7000-8000-${String(i).padStart(12, "0")}`;
      writeFileSync(join(locksDir, `${id}.lock`), "");
    }

    const calls: (readonly string[] | undefined)[] = [];
    const probes = eventCounter();
    const h = await daemonHarness({
      attest: undefined,
      claude: { syncMs: 60_000 },
      codex: {
        home: w.codexDir,
        busHome: busDir,
        discover: true,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        controlThreads: async (home, opts) => {
          calls.push(opts?.only ? [...opts.only] : undefined);
          const res = await w.controlThreads(home, opts);
          probes.hook();
          return res;
        },
        controlRetryMs: 25,
        seenLocksMax: SEEN_CAP,
        watchLocks: false,
        relockEvery: 2,
        retryMs: 0,
      },
    });

    await h.barrier();
    // All 65 unchanged locks are stale/unheld: zero startup control requests.
    expect(calls).toHaveLength(0);

    // Consecutive quiet scans and relock cycles over the exact same 65 locks:
    // zero re-probing and zero additional control requests.
    for (let i = 0; i < 6; i++) h.daemon.syncNow();
    await h.barrier();
    expect(calls).toHaveLength(0);

    // One genuinely new lock arrives -> ONLY that single new lock is probed & admitted.
    const up = waitForAgentUp(h, THREAD_FRESH);
    w.state.locks.set(THREAD_FRESH, [APP_PID]);
    w.state.control.set(THREAD_FRESH, {
      id: THREAD_FRESH,
      cwd: CWD,
      source: "vscode",
      threadSource: "user",
      parentThreadId: null,
      attachedToThreadId: null,
      ephemeral: false,
      status: "idle",
    });
    writeLock(w.codexDir, THREAD_FRESH);

    h.daemon.syncNow();
    await up;
    expect(h.daemon.agents.byRef(THREAD_FRESH)?.live).toBe(true);
    expect(calls).toEqual([[THREAD_FRESH]]);

    // Subsequent quiet scans over all 66 unchanged locks send zero more requests.
    for (let i = 0; i < 6; i++) h.daemon.syncNow();
    await h.barrier();
    expect(calls).toEqual([[THREAD_FRESH]]);
  });

  it("discovers late lock creation after a hook-before-lock exhausts retries and an empty scan reconciles", async () => {
    const w = makeWorld();
    const busDir = tmp("ob-bus3027-late-lock-");
    writeCodexConfig(w.codexDir, busDir);

    const calls: (readonly string[] | undefined)[] = [];
    const probes = eventCounter();
    const h = await daemonHarness({
      attest: undefined,
      claude: { syncMs: 60_000 },
      codex: {
        home: w.codexDir,
        busHome: busDir,
        discover: true,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        controlThreads: async (home, opts) => {
          calls.push(opts?.only ? [...opts.only] : undefined);
          const res = await w.controlThreads(home, opts);
          probes.hook();
          return res;
        },
        controlRetryMs: 150,
        watchLocks: false,
        relockEvery: 2,
        retryMs: 0,
      },
    });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // Sub-case A: SessionStart hook fires BEFORE lock exists, empty scan runs,
      // hook's 3 bounded retries exhaust, then lock is created later.
      const p1 = probes.reach(1);
      await daemonHabits({ path: h.socketPath, codexThread: THREAD_FRESH });
      await p1;
      // Successful empty scan runs while the lock is still absent.
      h.daemon.syncNow();

      const p2 = probes.reach(2);
      await vi.advanceTimersByTimeAsync(150);
      await p2;
      const p3 = probes.reach(3);
      await vi.advanceTimersByTimeAsync(300);
      await p3;
      const p4 = probes.reach(4);
      await vi.advanceTimersByTimeAsync(600);
      await p4;
      await vi.advanceTimersByTimeAsync(60_000);
      h.daemon.syncNow();
      expect(calls).toHaveLength(4);
      expect(h.daemon.agents.byRef(THREAD_FRESH)).toBeUndefined();

      // Now the lock is finally created on disk -> scan must treat it as new and admit it.
      const up1 = waitForAgentUp(h, THREAD_FRESH);
      w.state.locks.set(THREAD_FRESH, [APP_PID]);
      w.state.control.set(THREAD_FRESH, {
        id: THREAD_FRESH,
        cwd: CWD,
        source: "vscode",
        threadSource: "user",
        parentThreadId: null,
        attachedToThreadId: null,
        ephemeral: false,
        status: "idle",
      });
      writeLock(w.codexDir, THREAD_FRESH);
      h.daemon.syncNow();
      await up1;
      expect(h.daemon.agents.byRef(THREAD_FRESH)?.live).toBe(true);
      expect(calls).toHaveLength(5);
      expect(calls[4]).toEqual([THREAD_FRESH]);

      // Sub-case B: lock briefly exists when hook records it in codexEventLocks,
      // vanishes before a successful scan reconciles (clearing codexEventLocks),
      // retries exhaust, and a later creation of the same lock is still discovered.
      writeLock(w.codexDir, THREAD_FRESH_2);
      const q1 = probes.reach(6);
      await daemonHabits({ path: h.socketPath, codexThread: THREAD_FRESH_2 });
      await q1;
      rmSync(join(w.codexDir, "thread-writer-locks", `${THREAD_FRESH_2}.lock`));
      h.daemon.syncNow();

      const q2 = probes.reach(7);
      await vi.advanceTimersByTimeAsync(150);
      await q2;
      const q3 = probes.reach(8);
      await vi.advanceTimersByTimeAsync(300);
      await q3;
      const q4 = probes.reach(9);
      await vi.advanceTimersByTimeAsync(600);
      await q4;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toHaveLength(9);
      expect(h.daemon.agents.byRef(THREAD_FRESH_2)).toBeUndefined();

      const up2 = waitForAgentUp(h, THREAD_FRESH_2);
      w.state.locks.set(THREAD_FRESH_2, [APP_PID]);
      w.state.control.set(THREAD_FRESH_2, {
        id: THREAD_FRESH_2,
        cwd: CWD,
        source: "vscode",
        threadSource: "user",
        parentThreadId: null,
        attachedToThreadId: null,
        ephemeral: false,
        status: "idle",
      });
      writeLock(w.codexDir, THREAD_FRESH_2);
      h.daemon.syncNow();
      await up2;
      expect(h.daemon.agents.byRef(THREAD_FRESH_2)?.live).toBe(true);
      expect(calls).toHaveLength(10);
      expect(calls[9]).toEqual([THREAD_FRESH_2]);
    } finally {
      vi.useRealTimers();
    }
  });
});
