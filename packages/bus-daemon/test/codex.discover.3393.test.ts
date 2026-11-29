// #3393: fresh Codex sessions are discovered and registered on the bus before
// their first OA write, without requiring a prior oa_bus tool call or /hooks
// trust (and also immediately on SessionStart when /hooks is trusted).
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { busHome } from "@oa/bus-adapter-claude-code";
import { daemonHabits, type Hello } from "@oa/bus-ipc";
import { afterEach, describe, expect, it } from "vitest";
import { readCodexAgents } from "../src/codex-agents.ts";
import {
  codexAttestor,
  codexConfigHome,
  type Proc,
  parseCodexConfigHome,
} from "../src/codex-attest.ts";
import { daemonHarness, hello, stopAll } from "./helpers.ts";

const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};

afterEach(async () => {
  await stopAll();
  while (dirs.length > 0) {
    const d = dirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

const THREAD = "01a224c5-5dca-7683-b529-1b005a61a2a8";
const THREAD2 = "01a224c5-5dca-7683-b529-1b005a61a2a9";
const SUBAGENT = "01a224c5-5dca-7683-b529-1b005a61a2aa";
const CWD = "/work/project";
const START = "Sat Nov 28 01:00:00 2026";
const P = 4100;
const ADAPTER = 4200;

const line = (type: string, payload: object) =>
  `${JSON.stringify({ timestamp: new Date().toISOString(), type, payload })}\n`;

const metaOf = (id: string, over: object = {}) =>
  line("session_meta", {
    id,
    session_id: id,
    cwd: CWD,
    originator: "codex_exec",
    cli_version: "0.172.0",
    source: "exec",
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

function writeThread(
  codexDir: string,
  id: string,
  opts: {
    meta?: object;
    call?: string;
    skipRollout?: boolean;
    skipLock?: boolean;
  } = {},
) {
  const locksDir = join(codexDir, "thread-writer-locks");
  mkdirSync(locksDir, { recursive: true });
  if (!opts.skipLock) writeFileSync(join(locksDir, `${id}.lock`), "");
  if (!opts.skipRollout) {
    const day = join(codexDir, "sessions", "2026", "11", "29");
    mkdirSync(day, { recursive: true });
    writeFileSync(
      join(day, `rollout-2026-11-29T01-00-00-${id}.jsonl`),
      metaOf(id, opts.meta) + (opts.call ? oaBusCall(opts.call) : ""),
    );
  }
}

function writeCodexConfig(codexDir: string, busDir?: string) {
  const envLine = busDir
    ? `env = { OA_BUS_HOME = ${JSON.stringify(busDir)} }\n`
    : "";
  writeFileSync(
    join(codexDir, "config.toml"),
    `[mcp_servers.oa_bus]\ncommand = "/opt/node"\nargs = ["/oa-bus.js", "mcp", "codex"]\n${envLine}default_tools_approval_mode = "approve"\n`,
  );
}

function makeWorld() {
  const codexDir = tmp("ob-cx3393-");
  mkdirSync(join(codexDir, "thread-writer-locks"), { recursive: true });
  const state = {
    locks: new Map<string, number[]>(),
    procs: new Map<number, Proc>([
      [P, { ppid: 1, start: START, comm: "/opt/codex/bin/codex" }],
      [ADAPTER, { ppid: P, start: START, comm: "node" }],
    ]),
    psUnknown: false,
    lsofUnknown: false,
  };
  const fileOf = (f: string) => f.split("/").pop()?.replace(".lock", "") ?? "";
  const procs = (pids: number[]) => {
    if (state.psUnknown) return undefined;
    const out = new Map<number, Proc>();
    for (const pid of pids) {
      const p = state.procs.get(pid);
      if (p) out.set(pid, p);
    }
    return out;
  };
  const holding = (pairs: { pid: number; file: string }[]) => {
    if (state.lsofUnknown) return undefined;
    return pairs.map(
      (p) => state.locks.get(fileOf(p.file))?.includes(p.pid) ?? false,
    );
  };
  const holdersOf = (files: string[]) => {
    if (state.lsofUnknown) return undefined;
    return new Map(files.map((f) => [f, state.locks.get(fileOf(f)) ?? []]));
  };
  return { codexDir, state, procs, holding, holdersOf };
}

describe("parseCodexConfigHome / codexConfigHome (#3393)", () => {
  it("resolves default and moved OA_BUS_HOME from [mcp_servers.oa_bus]", () => {
    expect(
      parseCodexConfigHome(
        `[mcp_servers.oa_bus]\ncommand = "oa-bus"\nargs = ["mcp", "codex"]\n`,
      ),
    ).toBe(busHome({}));

    expect(
      parseCodexConfigHome(
        `\uFEFF# comment\n[mcp_servers."oa_bus"]\ncommand = "oa-bus"\nenv = { FOO = "1", OA_BUS_HOME = "/tmp/my-bus" }\n`,
      ),
    ).toBe(busHome({ OA_BUS_HOME: "/tmp/my-bus" }));

    expect(
      parseCodexConfigHome(
        `[mcp_servers.'oa_bus']\ncommand = "oa-bus"\n\n[mcp_servers.oa_bus.env]\nOA_BUS_HOME = '/tmp/sub-bus'\n`,
      ),
    ).toBe(busHome({ OA_BUS_HOME: "/tmp/sub-bus" }));

    expect(
      parseCodexConfigHome(
        `[mcp_servers.oa_bus]\nenv.OA_BUS_HOME = "/tmp/dotted-bus"\n`,
      ),
    ).toBe(busHome({ OA_BUS_HOME: "/tmp/dotted-bus" }));

    expect(
      parseCodexConfigHome(
        `[mcp_servers.oa_bus]\nenv = { OTHER = "x, OA_BUS_HOME = '/fake'", OA_BUS_HOME = "/tmp/real-bus" }\n`,
      ),
    ).toBe(busHome({ OA_BUS_HOME: "/tmp/real-bus" }));
  });

  it("returns null when oa_bus is absent, only a prefix-similar key exists, or config.toml is a symlink", () => {
    expect(parseCodexConfigHome("")).toBeNull();
    expect(
      parseCodexConfigHome(
        `[mcp_servers.oa_bus_other]\ncommand = "x"\n[mcp_servers.other]\ncommand = "y"\n`,
      ),
    ).toBeNull();

    const dir = tmp("ob-cx-cfg-");
    expect(codexConfigHome(dir)).toBeNull();
    const real = join(dir, "real.toml");
    writeFileSync(real, `[mcp_servers.oa_bus]\ncommand = "oa-bus"\n`);
    symlinkSync(real, join(dir, "config.toml"));
    expect(codexConfigHome(dir)).toBeNull();
  });
});

describe("codexAttestor.discover (#3393)", () => {
  it("discovers a live user thread, pins it for sweep/attest, and skips known, non-codex, subagent, and unsafe entries", () => {
    const w = makeWorld();
    writeThread(w.codexDir, THREAD, { call: "call_later" });
    writeThread(w.codexDir, SUBAGENT, {
      meta: {
        source: { subagent: { parent: THREAD } },
        thread_source: "subagent",
      },
    });
    // Non-UUID lock file and symlinked lock file must be ignored.
    writeFileSync(
      join(w.codexDir, "thread-writer-locks", ".coordination.lock"),
      "",
    );
    const target = join(w.codexDir, "target.lock");
    writeFileSync(target, "");
    symlinkSync(
      target,
      join(w.codexDir, "thread-writer-locks", `${THREAD2}.lock`),
    );
    // Non-codex holder on a separate thread.
    const OTHER_THREAD = "01a224c5-5dca-7683-b529-1b005a61a2ab";
    writeThread(w.codexDir, OTHER_THREAD);
    w.state.procs.set(5000, { ppid: 1, start: START, comm: "node" });
    w.state.locks.set(THREAD, [P]);
    w.state.locks.set(SUBAGENT, [P]);
    w.state.locks.set(THREAD2, [P]);
    w.state.locks.set(OTHER_THREAD, [5000]);

    const attestor = codexAttestor({
      home: w.codexDir,
      procs: w.procs,
      holding: w.holding,
      holdersOf: w.holdersOf,
      retryMs: 0,
    });

    const found = attestor.discover(new Set());
    expect(found).toEqual([{ thread: THREAD, pid: P, start: START, cwd: CWD }]);
    expect(attestor.startOf(P)).toBe(START);
    expect(attestor.sweep([{ thread: THREAD, pid: P }], true)).toEqual(
      new Set([THREAD]),
    );
    // Already known threads are skipped.
    expect(attestor.discover(new Set([THREAD]))).toEqual([]);
    // Subsequent oa_bus hello on the discovered thread works seamlessly.
    const h: Hello = hello({
      kind: "codex",
      agent_ref: THREAD,
      pid: ADAPTER,
      cwd: "/guess",
      proposed_name: "codex",
      codex: {
        thread_id: THREAD,
        call_id: "call_later",
        ppid: P,
        thread_source: "user",
      },
    });
    expect(attestor.attestNow(h)).toEqual({ ok: true, cwd: CWD, pid: P });
  });

  it("refuses guardian_review and memory_consolidation spawned threads and returns undefined on ps/lsof failure", () => {
    const w = makeWorld();
    writeThread(w.codexDir, THREAD, {
      meta: { thread_source: "guardian_review" },
    });
    writeThread(w.codexDir, THREAD2, {
      meta: { thread_source: "memory_consolidation" },
    });
    w.state.locks.set(THREAD, [P]);
    w.state.locks.set(THREAD2, [P]);

    const attestor = codexAttestor({
      home: w.codexDir,
      procs: w.procs,
      holding: w.holding,
      holdersOf: w.holdersOf,
      retryMs: 0,
    });
    expect(attestor.discover(new Set())).toEqual([]);

    w.state.lsofUnknown = true;
    expect(attestor.discover(new Set())).toBeUndefined();
    w.state.lsofUnknown = false;
    w.state.psUnknown = true;
    expect(attestor.discover(new Set())).toBeUndefined();
  });
});

describe("daemon Codex first-write registration (#3393)", () => {
  it("registers a fresh Codex thread automatically (no oa_bus call, no /hooks), persists it, and reuses it on later hello", async () => {
    const w = makeWorld();
    const myBusHome = tmp("ob-bh3393-");
    const agentsFile = join(myBusHome, "codex-agents.json");
    const h = await daemonHarness({
      attest: undefined,
      codex: {
        home: w.codexDir,
        busHome: myBusHome,
        agentsFile,
        discover: true,
        configHome: () => myBusHome,
        watchLocks: false,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        retryMs: 0,
        relockEvery: 1,
      },
    });
    const ups: { agent_ref: string; kind: string; proposed_name: string }[] =
      [];
    h.onFrame((f) => {
      if (f.type === "agent_up") {
        ups.push({
          agent_ref: f.agent_ref,
          kind: f.kind,
          proposed_name: f.proposed_name,
        });
        h.toDaemon({
          id: f.id,
          type: "agent_ok",
          agent_ref: f.agent_ref,
          bus_name: f.proposed_name,
        });
      }
    });

    // Fresh thread starts (lock + rollout written), plus a subagent lock on the same Codex pid.
    writeThread(w.codexDir, THREAD, { call: "call_first_bus" });
    writeThread(w.codexDir, SUBAGENT, {
      meta: { source: "subagent", thread_source: "subagent" },
    });
    w.state.locks.set(THREAD, [P]);
    w.state.locks.set(SUBAGENT, [P]);

    // No oa_bus call and no SessionStart hook ran; sync discovers the fresh thread immediately.
    h.daemon.syncNow();
    await h.barrier();

    expect(ups).toEqual([
      { agent_ref: THREAD, kind: "codex", proposed_name: "codex" },
    ]);
    expect(h.daemon.agents.byRef(THREAD)).toMatchObject({
      ref: THREAD,
      kind: "codex",
      live: true,
      pid: P,
      cwd: CWD,
    });
    expect(h.daemon.agents.byRef(SUBAGENT)).toBeUndefined();
    expect(readCodexAgents(agentsFile)).toMatchObject([
      { ref: THREAD, pid: P, procStart: START },
    ]);

    // Later, when the same thread actually calls an oa_bus tool, it reuses the same session.
    const a = await h.adapter(
      THREAD,
      hello({
        kind: "codex",
        agent_ref: THREAD,
        pid: ADAPTER,
        cwd: "/guess",
        proposed_name: "codex",
        codex: {
          thread_id: THREAD,
          call_id: "call_first_bus",
          ppid: P,
          thread_source: "user",
        },
      }),
    );
    expect(a.welcome.bus_name).toBe("codex");
    // No second agent_up for the same live thread.
    expect(ups).toHaveLength(1);

    // When the Codex process drops the lock, sweep marks it not live.
    w.state.locks.delete(THREAD);
    h.daemon.syncNow();
    await h.barrier();
    expect(h.daemon.agents.byRef(THREAD)?.live).toBe(false);
  });

  it("registers a fresh Codex thread synchronously on SessionStart habits request and retries if rollout flushes later", async () => {
    const w = makeWorld();
    const myBusHome = tmp("ob-bh3393-");
    const h = await daemonHarness({
      attest: undefined,
      codex: {
        home: w.codexDir,
        busHome: myBusHome,
        discover: true,
        configHome: () => myBusHome,
        watchLocks: false,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        retryMs: 0,
        relockEvery: 15,
      },
    });
    const ups: string[] = [];
    h.onFrame((f) => {
      if (f.type === "agent_up") ups.push(f.agent_ref);
    });

    // Case 1: lock + rollout already present at SessionStart -> registered synchronously.
    writeThread(w.codexDir, THREAD);
    w.state.locks.set(THREAD, [P]);
    const rules = await daemonHabits({
      path: h.socketPath,
      codexThread: THREAD,
    });
    expect(typeof rules).toBe("string");
    expect(rules?.length).toBeGreaterThan(0);
    await h.barrier();
    expect(ups).toEqual([THREAD]);
    expect(h.daemon.agents.byRef(THREAD)?.live).toBe(true);

    // Case 2: rollout not yet flushed at SessionStart -> queued and registered once rollout appears.
    writeThread(w.codexDir, THREAD2, { skipRollout: true });
    w.state.locks.set(THREAD2, [P]);
    await daemonHabits({ path: h.socketPath, codexThread: THREAD2 });
    expect(h.daemon.agents.byRef(THREAD2)).toBeUndefined();

    writeThread(w.codexDir, THREAD2, { skipLock: true });
    h.daemon.syncNow();
    await h.barrier();
    expect(ups).toEqual([THREAD, THREAD2]);
    expect(h.daemon.agents.byRef(THREAD2)?.live).toBe(true);

    // Case 3: Codex closes P and resumes THREAD under a new pid P2 before syncNow sweeps P.
    const P2 = 4300;
    const START2 = "Sat Nov 28 02:00:00 2026";
    w.state.procs.delete(P);
    w.state.procs.set(P2, {
      ppid: 1,
      start: START2,
      comm: "/opt/codex/bin/codex",
    });
    w.state.locks.set(THREAD, [P2]);
    await daemonHabits({ path: h.socketPath, codexThread: THREAD });
    await h.barrier();
    expect(h.daemon.agents.byRef(THREAD)).toMatchObject({
      ref: THREAD,
      live: true,
      pid: P2,
    });
  });

  it("discovers an already-running Codex thread on daemon startup using config.toml and announces it on hub open", async () => {
    const w = makeWorld();
    const myBusHome = tmp("ob-bh3393-");
    writeCodexConfig(w.codexDir, myBusHome);
    writeThread(w.codexDir, THREAD);
    w.state.locks.set(THREAD, [P]);

    const h = await daemonHarness({
      attest: undefined,
      codex: {
        home: w.codexDir,
        busHome: myBusHome,
        discover: true,
        watchLocks: false,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        retryMs: 0,
      },
    });
    expect(codexConfigHome(w.codexDir)).toBe(myBusHome);
    expect(h.daemon.agents.byRef(THREAD)?.live).toBe(true);
    // Simulate hello_ok so the hub announces all live agents on connect.
    h.toDaemon({
      id: "h1",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "1",
      caps: ["ids"],
    });
    await h.next("agent_up");
    expect(h.of("agent_up").map((f) => f.agent_ref)).toEqual([THREAD]);
  });

  it("does not discover threads when CODEX_HOME/config.toml routes oa_bus to a different bus home", async () => {
    const w = makeWorld();
    const myBusHome = tmp("ob-bh3393-");
    const otherHome = tmp("ob-other-home-");
    writeCodexConfig(w.codexDir, otherHome);
    writeThread(w.codexDir, THREAD);
    w.state.locks.set(THREAD, [P]);

    const h = await daemonHarness({
      attest: undefined,
      codex: {
        home: w.codexDir,
        busHome: myBusHome,
        discover: true,
        watchLocks: false,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        retryMs: 0,
        relockEvery: 1,
      },
    });
    const ups: string[] = [];
    h.onFrame((f) => {
      if (f.type === "agent_up") ups.push(f.agent_ref);
    });

    h.daemon.syncNow();
    await daemonHabits({ path: h.socketPath, codexThread: THREAD });
    await h.barrier();
    expect(ups).toEqual([]);
    expect(h.daemon.agents.byRef(THREAD)).toBeUndefined();
  });

  it("watches thread-writer-locks and registers a newly created lock file without waiting for syncNow", async () => {
    const w = makeWorld();
    const myBusHome = tmp("ob-bh3393-");
    let seenUp!: () => void;
    const upReady = new Promise<void>((r) => {
      seenUp = r;
    });
    const h = await daemonHarness({
      attest: undefined,
      claude: { syncMs: 60_000 },
      codex: {
        home: w.codexDir,
        busHome: myBusHome,
        discover: true,
        configHome: () => myBusHome,
        watchLocks: true,
        discoverDebounceMs: 0,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        retryMs: 0,
        relockEvery: 15,
      },
    });
    const ups: string[] = [];
    h.onFrame((f) => {
      if (f.type === "agent_up") {
        ups.push(f.agent_ref);
        seenUp();
      }
    });

    // Write rollout first, then create the lock file (fs.watch wakes immediately).
    writeThread(w.codexDir, THREAD, { skipLock: true });
    w.state.locks.set(THREAD, [P]);
    writeThread(w.codexDir, THREAD, { skipRollout: true });

    await upReady;
    expect(ups).toEqual([THREAD]);
    expect(h.daemon.agents.byRef(THREAD)?.live).toBe(true);
  });
});
