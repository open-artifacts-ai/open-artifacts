// #3393: fresh Codex sessions are discovered and registered on the bus before
// their first OA write, without requiring a prior oa_bus tool call or /hooks
// trust (and also immediately on SessionStart when /hooks is trusted).
import { EventEmitter } from "node:events";
import {
  appendFileSync,
  closeSync,
  existsSync,
  type FSWatcher,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  symlinkSync,
  watch,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { busHome } from "@oa/bus-adapter-claude-code";
import { daemonHabits, daemonRegisterLaunch, type Hello } from "@oa/bus-ipc";
import { BUS_CAPS, canonicalArgsSha256, PING, PONG } from "@oa/bus-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readCodexAgents } from "../src/codex-agents.ts";
import {
  CODEX_OA_ENTRIES_FILE,
  codexAttestor,
  codexConfigHome,
  devParts,
  lsofDirHolders,
  type Proc,
  parseCodexConfigHome,
} from "../src/codex-attest.ts";
import { NO_INSTANCE, readFolders, writeFolders } from "../src/folders.ts";
import { DEFAULT_WATCH_POLL_MS } from "../src/fs-watch.ts";
import { daemonHarness, hello, stopAll, wsServer } from "./helpers.ts";

const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};

const busHomeWas = process.env.OA_BUS_HOME;
afterEach(async () => {
  vi.useRealTimers();
  await stopAll();
  if (busHomeWas === undefined) delete process.env.OA_BUS_HOME;
  else process.env.OA_BUS_HOME = busHomeWas;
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
    const file = join(day, `rollout-2026-11-29T01-00-00-${id}.jsonl`);
    if (opts.call && existsSync(file)) {
      appendFileSync(file, oaBusCall(opts.call));
      return;
    }
    writeFileSync(
      file,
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

function makeWorld({ fresh = false } = {}) {
  const codexDir = tmp("ob-cx3393-");
  if (!fresh) mkdirSync(join(codexDir, "thread-writer-locks"));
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

  it("handles full TOML syntax: multi-line strings, bracketed table keys, inline/dotted tables, and enabled=false", () => {
    // Fake [mcp_servers.oa_bus] inside a triple-quoted multi-line string must be ignored.
    expect(
      parseCodexConfigHome(
        `developer_instructions = """\n[mcp_servers.oa_bus]\ncommand = "oa-bus"\n"""\n`,
      ),
    ).toBeNull();

    // Fake [mcp_servers.oa_bus.env] inside a literal multi-line string must not override the real home.
    expect(
      parseCodexConfigHome(
        `[mcp_servers.oa_bus]\ncommand = "oa-bus"\nenv = { OA_BUS_HOME = "/tmp/real-home" }\n\n[other]\nnote = '''\n[mcp_servers.oa_bus.env]\nOA_BUS_HOME = "/tmp/fake-home"\n'''\n`,
      ),
    ).toBe(busHome({ OA_BUS_HOME: "/tmp/real-home" }));

    // A quoted table key containing `]` starts a new table and does not leak into [mcp_servers.oa_bus].
    expect(
      parseCodexConfigHome(
        `[mcp_servers.oa_bus]\ncommand = "oa-bus"\n\n[projects."/Users/me/dir[1]"]\nenv = { OA_BUS_HOME = "/tmp/wrong-home" }\n`,
      ),
    ).toBe(busHome({}));

    // Inline table under [mcp_servers] and top-level dotted keys.
    expect(
      parseCodexConfigHome(
        `[mcp_servers]\noa_bus = { command = "oa-bus", env = { OA_BUS_HOME = "/tmp/inline-bus" } }\n`,
      ),
    ).toBe(busHome({ OA_BUS_HOME: "/tmp/inline-bus" }));
    expect(
      parseCodexConfigHome(
        `mcp_servers.oa_bus.command = "oa-bus"\nmcp_servers.oa_bus.env.OA_BUS_HOME = "/tmp/dotted-top"\n`,
      ),
    ).toBe(busHome({ OA_BUS_HOME: "/tmp/dotted-top" }));

    // Disabled oa_bus entry does not route discovery here; invalid TOML fails closed.
    expect(
      parseCodexConfigHome(
        `[mcp_servers.oa_bus]\ncommand = "oa-bus"\nenabled = false\n`,
      ),
    ).toBeNull();
    expect(parseCodexConfigHome(`[mcp_servers.oa_bus\ncommand =`)).toBeNull();
  });
});

describe("codexAttestor.discover (#3393)", () => {
  it("does not discover or restore a second agent for T3 Code's Codex provider (#4991)", () => {
    const w = makeWorld();
    const meta = { originator: "T3 Code", source: "vscode" };
    writeThread(w.codexDir, THREAD, { meta, call: "call_t3" });
    writeThread(w.codexDir, THREAD2, { meta: { source: "vscode" } });
    w.state.locks.set(THREAD, [P]);
    w.state.locks.set(THREAD2, [P]);
    let managed = true;
    const attestor = codexAttestor({
      home: w.codexDir,
      procs: w.procs,
      holding: w.holding,
      holdersOf: w.holdersOf,
      underT3Code: (pid, start) => managed && pid === P && start === START,
      retryMs: 0,
    });
    const holder = { pid: P, start: START };
    expect(attestor.discover(new Set())).toEqual([
      { thread: THREAD2, ...holder, cwd: CWD },
    ]);
    expect(attestor.restore({ thread: THREAD, ...holder })).toEqual({
      dropped: "t3code",
    });

    // T3's MCP hello still has to prove the underlying Codex tool call.
    const h = hello({
      kind: "codex",
      agent_ref: THREAD,
      pid: ADAPTER,
      cwd: CWD,
      proposed_name: "codex",
      codex: { thread_id: THREAD, call_id: "call_t3", ppid: P },
    });
    expect(attestor.attestNow(h)).toEqual({ ok: true, cwd: CWD, pid: P });

    // The rollout retains its originator if the user later resumes it outside T3.
    managed = false;
    expect(attestor.discover(new Set([THREAD2]))).toEqual([
      { thread: THREAD, ...holder, cwd: CWD },
    ]);
    expect(attestor.restore({ thread: THREAD, ...holder })).toEqual({
      cwd: CWD,
    });
  });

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

    // With an eligible user thread present, transient lsof/ps failure returns undefined.
    writeThread(w.codexDir, SUBAGENT);
    w.state.locks.set(SUBAGENT, [P]);
    w.state.lsofUnknown = true;
    expect(attestor.discover(new Set())).toBeUndefined();
    w.state.lsofUnknown = false;
    w.state.psUnknown = true;
    expect(attestor.discover(new Set())).toBeUndefined();
  });

  it("discovers via real Linux lockHoldersLinux (/proc/locks + fdinfo) without mocked holdersOf", () => {
    const w = makeWorld();
    writeThread(w.codexDir, THREAD);
    writeThread(w.codexDir, THREAD2);
    const lock1 = join(w.codexDir, "thread-writer-locks", `${THREAD}.lock`);
    const lock2 = join(w.codexDir, "thread-writer-locks", `${THREAD2}.lock`);
    const st1 = statSync(lock1, { bigint: true });
    const { major, minor } = devParts(st1.dev);
    const devHex = `${major.toString(16).padStart(2, "0")}:${minor.toString(16).padStart(2, "0")}`;

    const proc = tmp("ob-cx3393-proc-");
    writeFileSync(
      join(proc, "locks"),
      `1: FLOCK  ADVISORY  WRITE ${P} ${devHex}:${st1.ino} 0 EOF\n`,
    );
    mkdirSync(join(proc, String(P), "fd"), { recursive: true });
    mkdirSync(join(proc, String(P), "fdinfo"), { recursive: true });
    symlinkSync(lock1, join(proc, String(P), "fd", "7"));
    writeFileSync(
      join(proc, String(P), "fdinfo", "7"),
      `pos:\t0\nflags:\t0100002\nlock:\t1: FLOCK  ADVISORY  WRITE ${P} ${devHex}:${st1.ino} 0 EOF\n`,
    );
    // THREAD2 is open on fd 8 without a lock -> must NOT be discovered.
    symlinkSync(lock2, join(proc, String(P), "fd", "8"));
    writeFileSync(join(proc, String(P), "fdinfo", "8"), "pos:\t0\n");

    const attestor = codexAttestor({
      home: w.codexDir,
      platform: "linux",
      procRoot: proc,
      procs: w.procs,
      retryMs: 0,
    });
    expect(attestor.discover(new Set())).toEqual([
      { thread: THREAD, pid: P, start: START, cwd: CWD },
    ]);

    // Unreadable procRoot fails closed with undefined.
    const broken = codexAttestor({
      home: w.codexDir,
      platform: "linux",
      procRoot: join(proc, "missing"),
      procs: w.procs,
      retryMs: 0,
    });
    expect(broken.discover(new Set())).toBeUndefined();
  });

  it.skipIf(process.platform !== "darwin")(
    "lsofDirHolders inspects real open lock files on macOS and returns empty lists when unlocked",
    () => {
      const dir = tmp("ob-cx3393-lsof-");
      const openLock = join(dir, `${THREAD}.lock`);
      const idleLock = join(dir, `${THREAD2}.lock`);
      writeFileSync(openLock, "");
      writeFileSync(idleLock, "");

      expect(lsofDirHolders(dir, [openLock, idleLock])).toEqual(
        new Map([
          [openLock, []],
          [idleLock, []],
        ]),
      );

      const fd = openSync(openLock, "r+");
      try {
        const res = lsofDirHolders(dir, [openLock, idleLock]);
        expect(res?.get(openLock)).toContain(process.pid);
        expect(res?.get(idleLock)).toEqual([]);
      } finally {
        closeSync(fd);
      }
    },
  );
});

describe("Codex /new pane handover (#3927)", () => {
  async function paneHarness(paneGraceMs?: number, routed = true) {
    const w = makeWorld();
    const myBusHome = tmp("ob-bh3927-");
    const starts = new Map<string, { pane: string; order: number }>();
    let port: number | undefined;
    const open = async (target: { namespace?: string; newHub?: true } = {}) => {
      const h = await daemonHarness(
        {
          announcedFile: join(myBusHome, "announced.json"),
          restoreFile: join(myBusHome, "restore-sessions.json"),
          attest: undefined,
          resolveNamespace: () => ({
            namespace: target.namespace ?? "ns",
            global: false,
            source: "cwd",
          }),
          codex: {
            home: w.codexDir,
            agentsFile: join(myBusHome, "codex-agents.json"),
            busHome: myBusHome,
            discover: routed,
            configHome: () => myBusHome,
            watchLocks: false,
            procs: w.procs,
            holding: w.holding,
            holdersOf: w.holdersOf,
            ...(paneGraceMs === undefined ? {} : { paneGraceMs }),
            paneStarts: (_home, refs, pid) =>
              new Map(
                [...starts].filter(([ref]) => pid === P && refs.includes(ref)),
              ),
            retryMs: 0,
            relockEvery: 1,
          },
        },
        { ...(port !== undefined && !target.newHub ? { port } : {}) },
      );
      const address = h.wss.address();
      if (address && typeof address !== "string") port = address.port;
      h.toDaemon({
        type: "hello_ok",
        id: "welcome",
        machine_id: "1".repeat(16),
        machine_label: "laptop",
        server_version: "1",
        caps: [BUS_CAPS.ids, BUS_CAPS.mailbox, BUS_CAPS.nameChosen],
      });
      await h.barrier();
      return h;
    };
    const h = await open();
    writeFileSync(
      join(w.codexDir, "session_index.jsonl"),
      [
        { id: THREAD, thread_name: "Initial title" },
        { id: THREAD, thread_name: "Platform" },
      ]
        .map((row) => `${JSON.stringify(row)}\n`)
        .join(""),
    );
    const discover = async (
      thread: string,
      pane: string | undefined,
      order: number,
      cwd = CWD,
    ) => {
      if (pane !== undefined) starts.set(thread, { pane, order });
      writeThread(w.codexDir, thread, { meta: { cwd, source: "cli" } });
      // The shared app server keeps earlier writer locks after /new.
      w.state.locks.set(thread, [P]);
      h.daemon.syncNow();
      await h.barrier();
    };
    let callSequence = 0;
    const connect = (thread: string) => {
      const call = `call_${++callSequence}`;
      writeThread(w.codexDir, thread, { call });
      w.state.locks.set(thread, [P]);
      return h.adapter(thread, {
        kind: "codex",
        pid: ADAPTER,
        cwd: CWD,
        proposed_name: "codex",
        codex: {
          thread_id: thread,
          call_id: call,
          ppid: P,
          thread_source: "user",
        },
      });
    };
    const registerReplacement = async (replacesRef: string) => {
      expect(
        await daemonRegisterLaunch({
          path: h.socketPath,
          mode: "replace",
          kind: "codex",
          roleName: "Release",
          cwd: CWD,
          replacesRef,
        }),
      ).toMatchObject({ ok: true });
    };
    return { h, discover, starts, open, w, connect, registerReplacement };
  }

  it.each(["retired", "previously unseen"])(
    "a pending replacement survives discovery and hello from a %s stale chat",
    async (stale) => {
      const { h, discover, connect, registerReplacement } = await paneHarness();
      if (stale === "retired") await discover(THREAD, "%1", 1);
      await discover(THREAD2, "%1", 2);
      await registerReplacement(THREAD2);
      await discover(THREAD, "%1", 1);
      expect(h.daemon.agents.byRef(THREAD)?.live).not.toBe(true);
      await expect(connect(THREAD)).rejects.toThrow("replaced in its pane");
      await discover(SUBAGENT, "%1", 3);
      expect(h.of("agent_up").at(-1)).toMatchObject({
        agent_ref: SUBAGENT,
        proposed_name: "Release",
        replaces: THREAD2,
      });
    },
  );

  it("a new chat in an explicitly replaced holder's pane joins independently", async () => {
    const { h, discover, registerReplacement } = await paneHarness();
    await discover(THREAD, "%1", 1);
    await registerReplacement(THREAD);
    await discover(THREAD2, "%2", 2);
    expect(h.of("agent_up").at(-1)).toMatchObject({
      agent_ref: THREAD2,
      proposed_name: "Release",
      replaces: THREAD,
    });
    await discover(SUBAGENT, "%1", 3);
    const up = h.of("agent_up").at(-1);
    expect(up).toMatchObject({ agent_ref: SUBAGENT, proposed_name: "codex" });
    expect(up).not.toHaveProperty("replaces");
  });

  it.each(["lock removed", "deadline expired"])(
    "prunes an abandoned hello wait on a second home (%s)",
    async (reason) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { h, starts, connect, w } = await paneHarness(1000, false);
      starts.set(THREAD, { pane: "%1", order: 1 });
      await connect(THREAD);
      await expect(connect(THREAD2)).rejects.toThrow("Waiting for Codex");
      if (reason === "lock removed") {
        rmSync(join(w.codexDir, "thread-writer-locks", `${THREAD2}.lock`));
        w.state.locks.delete(THREAD2);
      }
      vi.setSystemTime(
        Date.now() + (reason === "lock removed" ? 2000 : 62_000),
      );
      h.daemon.syncNow();
      await expect(connect(THREAD2)).rejects.toThrow("Waiting for Codex");
      starts.set(THREAD2, { pane: "%1", order: 2 });
      await connect(THREAD2);
      await h.barrier();
      expect(h.of("agent_up").at(-1)).toMatchObject({
        agent_ref: THREAD2,
        replaces: THREAD,
      });
    },
  );

  it("resumes a known chat immediately when its creation trace is missing", async () => {
    const { h, discover, starts, connect, w } = await paneHarness();
    await discover(THREAD, "%1", 1);
    await discover(THREAD2, "%2", 2);
    w.state.locks.delete(THREAD2);
    h.daemon.syncNow();
    expect(h.daemon.agents.byRef(THREAD2)?.live).toBe(false);
    starts.delete(THREAD2);
    await connect(THREAD2);
    expect(h.daemon.agents.byRef(THREAD2)?.live).toBe(true);
    expect(h.daemon.agents.byRef(THREAD)?.live).toBe(true);
  });

  it("moves the assigned name to /new while both locks stay held; a late hook and sweep leave the old chat closed", async () => {
    const { h, discover } = await paneHarness();
    await discover(THREAD, "%1", 1);
    const old = h.of("agent_up").find((f) => f.agent_ref === THREAD);
    if (!old) throw new Error("Missing first registration");
    expect(old).toMatchObject({ proposed_name: "Platform", name_chosen: true });
    h.toDaemon({
      id: old.id,
      type: "agent_ok",
      agent_ref: THREAD,
      bus_name: "Platform West",
    });
    await h.barrier();

    await discover(THREAD2, "%1", 2);
    expect(
      h.of("agent_up").filter((f) => f.agent_ref === THREAD2),
    ).toMatchObject([{ proposed_name: "Platform West", replaces: THREAD }]);
    expect(h.daemon.agents.byRef(THREAD)?.live).not.toBe(true);
    expect(h.daemon.agents.byRef(THREAD2)?.live).toBe(true);
    const before = h.of("agent_up").length;
    await daemonHabits({ path: h.socketPath, codexThread: THREAD });
    h.daemon.syncNow();
    await h.barrier();
    expect(h.of("agent_up").slice(before)).toEqual([]);
    expect(h.daemon.agents.byRef(THREAD)?.live).not.toBe(true);
  });

  it("keeps a replaced chat closed across daemon restart and lets a new Codex process resume it independently", async () => {
    const { h, discover, starts, open, w } = await paneHarness();
    await discover(THREAD, "%1", 1);
    await discover(THREAD2, "%1", 2);
    const replacement = h.of("agent_up").find((f) => f.replaces === THREAD);
    if (!replacement) throw new Error("Missing replacement");
    h.toDaemon({
      id: replacement.id,
      type: "agent_ok",
      agent_ref: THREAD2,
      bus_name: "Platform",
    });
    await h.barrier();
    await stopAll();
    starts.clear(); // The creation logs rotated, but both locks are still held.
    const restarted = await open();
    restarted.daemon.syncNow();
    await restarted.barrier();
    expect(restarted.daemon.agents.byRef(THREAD)?.live).not.toBe(true);
    expect(restarted.of("agent_up").some((f) => f.agent_ref === THREAD)).toBe(
      false,
    );
    expect(restarted.daemon.agents.byRef(THREAD2)?.live).toBe(true);

    const otherPid = P + 1;
    w.state.procs.set(otherPid, {
      ppid: 1,
      start: START,
      comm: "/opt/codex/bin/codex",
    });
    w.state.locks.set(THREAD, [otherPid]);
    await daemonHabits({ path: restarted.socketPath, codexThread: THREAD });
    await restarted.barrier();
    expect(restarted.daemon.agents.byRef(THREAD)).toMatchObject({
      live: true,
      pid: otherPid,
    });
    const up = restarted.of("agent_up").filter((f) => f.agent_ref === THREAD);
    expect(up).toHaveLength(1);
    expect(up[0]).not.toHaveProperty("replaces");
    expect(restarted.daemon.agents.byRef(THREAD2)?.live).toBe(true);
  });

  it("replays an unacknowledged handover across a restart, clears it on ack, and preserves the name through the new automatic title", async () => {
    const { h, discover, open, w } = await paneHarness();
    const index = join(w.codexDir, "session_index.jsonl");
    // The old chat's name is its automatic title, so name_chosen must remain false.
    writeFileSync(
      index,
      JSON.stringify({ id: THREAD, thread_name: "Release work" }),
    );
    await discover(THREAD, "%1", 1);
    expect(h.of("agent_up")[0]).not.toHaveProperty("name_chosen");
    await discover(THREAD2, "%1", 2);
    expect(h.of("agent_up").at(-1)).toMatchObject({
      replaces: THREAD,
      proposed_name: "Release work",
    });
    await stopAll();

    const pending = await open();
    const replay = pending.of("agent_up").find((f) => f.agent_ref === THREAD2);
    if (!replay) throw new Error("Missing restored registration");
    expect(replay).toMatchObject({
      replaces: THREAD,
      proposed_name: "Release work",
    });
    expect(replay).not.toHaveProperty("name_chosen");
    pending.toDaemon({
      id: replay.id,
      type: "agent_ok",
      agent_ref: THREAD2,
      bus_name: "Release work",
    });
    await pending.barrier();
    await stopAll();

    writeFileSync(
      index,
      JSON.stringify({ id: THREAD2, thread_name: "New automatic title" }),
    );
    const settled = await open();
    settled.daemon.syncNow();
    await settled.barrier();
    const up = settled.of("agent_up").find((f) => f.agent_ref === THREAD2);
    expect(up).toMatchObject({ proposed_name: "Release work" });
    expect(up).not.toHaveProperty("replaces");
    expect(settled.of("rename")).toEqual([]);
    writeFileSync(
      index,
      [
        { id: THREAD2, thread_name: "New automatic title" },
        { id: THREAD2, thread_name: "Explicit rename" },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n"),
    );
    settled.daemon.syncNow();
    await settled.barrier();
    expect(settled.of("rename")).toMatchObject([
      {
        agent_ref: THREAD2,
        proposed_name: "Explicit rename",
        name_chosen: true,
      },
    ]);
  });

  it.each([{ namespace: "other" }, { newHub: true as const }])(
    "never replays a pending handover after its target changes (%j)",
    async (target) => {
      const { h, open, discover } = await paneHarness();
      await discover(THREAD, "%1", 1);
      await discover(THREAD2, "%1", 2);
      expect(h.of("agent_up").at(-1)).toHaveProperty("replaces", THREAD);
      await stopAll();
      const moved = await open(target);
      const up = moved.of("agent_up").find((f) => f.agent_ref === THREAD2);
      expect(up).toMatchObject({ proposed_name: "codex" });
      expect(up).not.toHaveProperty("replaces");
    },
  );

  it("waits for pane evidence that arrives after the new thread's writer lock", async () => {
    const { h, discover, starts } = await paneHarness();
    await discover(THREAD, "%1", 1);
    const first = h.of("agent_up").find((f) => f.agent_ref === THREAD);
    if (!first) throw new Error("Missing first registration");
    h.toDaemon({
      id: first.id,
      type: "agent_ok",
      agent_ref: THREAD,
      bus_name: "Platform",
    });
    await h.barrier();
    await discover(THREAD2, undefined, 2);
    expect(h.of("agent_up").some((f) => f.agent_ref === THREAD2)).toBe(false);
    expect(h.daemon.agents.byRef(THREAD)?.live).toBe(true);
    starts.set(THREAD2, { pane: "%1", order: 2 });
    h.daemon.syncNow();
    await h.barrier();
    expect(
      h.of("agent_up").filter((f) => f.agent_ref === THREAD2),
    ).toMatchObject([{ proposed_name: "Platform", replaces: THREAD }]);
    expect(h.daemon.agents.byRef(THREAD)?.live).not.toBe(true);
  });

  it.each([
    { why: "another pane", pane: "%2", cwd: CWD },
    { why: "another working folder", pane: "%1", cwd: "/work/other" },
    { why: "no pane evidence", pane: undefined, cwd: CWD },
  ])(
    "keeps the existing chat when the new thread has $why",
    async ({ pane, cwd }) => {
      const { h, discover } = await paneHarness(
        pane === undefined ? 0 : undefined,
      );
      await discover(THREAD, "%1", 1);
      await discover(THREAD2, pane, 2, cwd);
      const up = h.of("agent_up").find((f) => f.agent_ref === THREAD2);
      expect(up).toMatchObject({ proposed_name: "codex" });
      expect(up).not.toHaveProperty("replaces");
      expect(h.daemon.agents.byRef(THREAD)?.live).toBe(true);
    },
  );

  it.each([1, 2])(
    "a lock discovered late (order %i) cannot replace the already visible chat (order 2)",
    async (order) => {
      const { h, discover } = await paneHarness();
      await discover(THREAD2, "%1", 2);
      await discover(THREAD, "%1", order);
      expect(h.of("agent_up").some((f) => f.replaces === THREAD2)).toBe(false);
      expect(h.daemon.agents.byRef(THREAD2)?.live).toBe(true);
    },
  );
});

describe("daemon Codex first-write registration (#3393)", () => {
  it("only suppresses a T3-origin rollout while its writer runs under T3 (#4991)", async () => {
    const w = makeWorld();
    const myBusHome = tmp("ob-bh4991-");
    const t3codeHome = tmp("ob-t34991-");
    const server = 7777;
    mkdirSync(join(t3codeHome, "userdata"));
    writeFileSync(
      join(t3codeHome, "userdata", "server-runtime.json"),
      JSON.stringify({
        version: 1,
        pid: server,
        port: 3838,
        origin: "http://127.0.0.1:3838",
        startedAt: "2026-12-17T10:00:00Z",
      }),
      { mode: 0o600 },
    );
    let parents = [P, 123, server];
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
        relockEvery: 1,
      },
      t3code: {
        t3codeHome,
        isRunning: (pid) => pid === server,
        isListeningOnPort: (pid, port) => pid === server && port === 3838,
        procStart: () => "Thu Dec 17 10:00:00 2026",
        procUid: () => process.getuid?.() ?? 1000,
        ancestors: () => parents,
      },
    });
    writeThread(w.codexDir, THREAD, { meta: { originator: "T3 Code" } });
    w.state.locks.set(THREAD, [P]);
    h.daemon.syncNow();
    await h.barrier();
    expect(h.daemon.agents.byRef(THREAD)).toBeUndefined();

    // A standalone Codex process can reuse the PID and resume the same rollout.
    parents = [P, 456];
    w.state.procs.set(P, { ppid: 456, start: "later", comm: "codex" });
    h.daemon.syncNow();
    await h.barrier();
    expect(h.daemon.agents.byRef(THREAD)?.live).toBe(true);
  });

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

  it("retries startup discovery on the next sync tick after a transient lsof/ps failure without waiting for relockEvery", async () => {
    const w = makeWorld();
    const myBusHome = tmp("ob-bh3393-");
    writeThread(w.codexDir, THREAD);
    w.state.locks.set(THREAD, [P]);
    w.state.lsofUnknown = true;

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
    expect(h.daemon.agents.byRef(THREAD)).toBeUndefined();

    // lsof recovers before the second sync tick (not a relockTick!).
    w.state.lsofUnknown = false;
    h.daemon.syncNow();
    await h.barrier();
    expect(h.daemon.agents.byRef(THREAD)).toMatchObject({
      ref: THREAD,
      live: true,
      pid: P,
    });
  });

  it("immediately re-discovers a resumed Codex thread on a new PID without waiting for relockEvery or /hooks", async () => {
    const w = makeWorld();
    const myBusHome = tmp("ob-bh3393-");
    writeThread(w.codexDir, THREAD);
    w.state.locks.set(THREAD, [P]);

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
    expect(h.daemon.agents.byRef(THREAD)).toMatchObject({
      ref: THREAD,
      live: true,
      pid: P,
    });

    // Old Codex process exits and `codex resume` immediately acquires the EXISTING lock under P2.
    const P2 = 4301;
    const START2 = "Sat Nov 28 03:00:00 2026";
    w.state.procs.delete(P);
    w.state.procs.set(P2, {
      ppid: 1,
      start: START2,
      comm: "/opt/codex/bin/codex",
    });
    w.state.locks.set(THREAD, [P2]);

    // A regular non-relock sync sweeps dead P and immediately re-discovers P2.
    h.daemon.syncNow();
    await h.barrier();
    expect(h.daemon.agents.byRef(THREAD)).toMatchObject({
      ref: THREAD,
      live: true,
      pid: P2,
      procStart: START2,
    });
  });

  it("moves a live resumed thread on lock sweep and on hello, and leaves the hub for an unapproved folder", async () => {
    const w = makeWorld();
    const myBusHome = tmp("ob-resume-");
    const { wss, url } = await wsServer();
    const otherFrames: { type: string; namespace?: string; open?: string[] }[] =
      [];
    wss.on("connection", (ws) =>
      ws.on("message", (raw) => {
        if (String(raw) === PING) return ws.send(PONG);
        const frame = JSON.parse(String(raw));
        otherFrames.push(frame);
        if (frame.type === "hello")
          ws.send(
            JSON.stringify({
              v: 1,
              type: "hello_ok",
              id: frame.id,
              machine_id: "2".repeat(16),
              machine_label: "other",
              server_version: "1",
              caps: ["ids"],
            }),
          );
      }),
    );
    writeFileSync(
      join(myBusHome, "machine.json"),
      JSON.stringify({
        hub: "https://m.example.com",
        machine_token: `oa_machine_${"a".repeat(28)}7f3a`,
      }),
      { mode: 0o600 },
    );
    const folders = {
      map: {
        "/mapped": "main",
        "/other": "other",
        "/unmapped": NO_INSTANCE,
        "/unapproved": NO_INSTANCE,
      },
      no: {},
      seen: {},
    };
    writeFolders(folders, myBusHome);
    mkdirSync(join(myBusHome, "instances"), { mode: 0o700 });
    writeFileSync(
      join(myBusHome, "instances", "other.json"),
      JSON.stringify({
        name: "other",
        hub: url.replace(/\/hub$/, ""),
        label: "other",
        machine_id: "",
        machine_token: `oa_machine_${"b".repeat(28)}7f3a`,
      }),
      { mode: 0o600 },
    );
    writeThread(w.codexDir, THREAD, {
      meta: { cwd: "/unmapped" },
      call: "call_first_bus",
    });
    w.state.locks.set(THREAD, [P]);
    const db = new DatabaseSync(join(w.codexDir, "state_5.sqlite"));
    try {
      db.exec(
        "CREATE TABLE threads (id TEXT PRIMARY KEY, source TEXT, rollout_path TEXT, cwd TEXT)",
      );
      db.prepare(
        "INSERT INTO threads VALUES (?, 'exec', NULL, '/unmapped')",
      ).run(THREAD);
      const move = db.prepare("UPDATE threads SET cwd=?");
      const resolveNamespace = vi.fn((cwd: string) => ({
        namespace: basename(cwd),
        source: "cwd" as const,
        global: false,
      }));
      const h = await daemonHarness({
        attest: undefined,
        instancesHome: myBusHome,
        resolveNamespace,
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
          relockEvery: 1,
        },
      });
      h.toDaemon({
        id: "h1",
        type: "hello_ok",
        machine_id: "1".repeat(16),
        machine_label: "laptop",
        server_version: "1",
        caps: ["ids"],
      });
      await h.barrier();
      const session = h.daemon.agents.byRef(THREAD);
      expect(session).toMatchObject({
        live: true,
        cwd: "/unmapped",
        namespace: "unmapped",
      });
      expect(session?.instance).toBeUndefined();
      const connect = (call_id: string) =>
        h.adapter(
          THREAD,
          hello({
            kind: "codex",
            agent_ref: THREAD,
            pid: ADAPTER,
            cwd: "/mapped/guess",
            proposed_name: "codex",
            codex: {
              thread_id: THREAD,
              call_id,
              ppid: P,
              thread_source: "user",
            },
          }),
        );
      move.run("/mapped/project");
      h.daemon.syncNow();
      await h.barrier();
      expect(session).toMatchObject({
        live: true,
        pid: P,
        cwd: "/mapped/project",
        instance: "main",
        namespace: "project",
      });
      expect(resolveNamespace).toHaveBeenCalledWith("/mapped/project");
      expect((await connect("call_first_bus")).welcome.namespace).toBe(
        "project",
      );
      move.run("/mapped/second");
      writeThread(w.codexDir, THREAD, { call: "call_again" });
      expect((await connect("call_again")).welcome.namespace).toBe("second");
      await h.barrier();
      expect(h.of("agent_up").map((f) => f.namespace)).toEqual([
        "project",
        "second",
      ]);
      if (!session) throw new Error("missing Codex session");
      session.linkHashes = ["a".repeat(64)];
      move.run("/other/third");
      h.daemon.syncNow();
      await h.barrier();
      await vi.waitFor(() =>
        expect(otherFrames.find((f) => f.type === "agent_up")).toMatchObject({
          namespace: "third",
        }),
      );
      expect(h.of("sessions").at(-1)?.open).toEqual([]);
      expect(session.instance).toBe("other");
      expect(session.linkHashes).toBeUndefined();
      expect(otherFrames.some((f) => f.type === "link_bind")).toBe(false);
      otherFrames.length = 0;
      move.run("/unapproved");
      h.daemon.syncNow();
      await h.barrier();
      expect(h.daemon.agents.byRef(THREAD)).toBe(session);
      expect(session).toMatchObject({
        live: true,
        cwd: "/unapproved",
        namespace: "unapproved",
      });
      expect(session?.instance).toBeUndefined();
      await vi.waitFor(() =>
        expect(otherFrames.find((f) => f.type === "sessions")?.open).toEqual(
          [],
        ),
      );
      expect(h.of("agent_up")).toHaveLength(2);
      expect(readFolders(myBusHome).map).toEqual(folders.map);
    } finally {
      db.close();
    }
  });

  it("rehomes a discovered Codex thread once its untied folder is bound to an instance (#3073)", async () => {
    const w = makeWorld();
    const myBusHome = tmp("ob-bh3393-");
    writeThread(w.codexDir, THREAD);
    w.state.locks.set(THREAD, [P]);
    let mapped = false;

    const h = await daemonHarness({
      attest: undefined,
      homeLookup: () => (mapped ? { instance: "main" } : { unmapped: true }),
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
    h.toDaemon({
      id: "h1",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "1",
      caps: ["ids"],
    });
    await h.barrier();
    expect(h.daemon.agents.byRef(THREAD)).toMatchObject({
      ref: THREAD,
      live: true,
    });
    expect(h.daemon.agents.byRef(THREAD)?.instance).toBeUndefined();
    expect(ups).toEqual([]);

    // User runs `oa-bus use`: next sync rehomes the live Codex thread onto `main`.
    mapped = true;
    h.daemon.syncNow();
    await h.barrier();
    expect(h.daemon.agents.byRef(THREAD)).toMatchObject({
      ref: THREAD,
      live: true,
      instance: "main",
    });
    expect(ups).toEqual([THREAD]);
  });

  it("discovers an unregistered fresh Codex thread on demand when codex_call_check arrives first", async () => {
    const w = makeWorld();
    const myBusHome = tmp("ob-bh3393-");
    process.env.OA_BUS_HOME = myBusHome;
    const callId = "call_5e7f7a8c9c46411dbfd830e0a0f962ee";
    const args = { body: "first write race" };
    const argsSha = await canonicalArgsSha256(args);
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
    const port = (h.wss.address() as { port: number }).port;
    writeFileSync(
      join(myBusHome, CODEX_OA_ENTRIES_FILE),
      JSON.stringify({
        instances: [
          { origin: `http://127.0.0.1:${port}`, names: ["open_artifacts"] },
        ],
      }),
    );
    const order: string[] = [];
    h.onFrame((f) => {
      if (f.type === "agent_up" || f.type === "codex_call_checked")
        order.push(f.type);
    });
    h.toDaemon({
      id: "h1",
      type: "hello_ok",
      machine_id: "1".repeat(16),
      machine_label: "laptop",
      server_version: "1",
      caps: [BUS_CAPS.ids, BUS_CAPS.codexCheck],
    });
    await h.barrier();

    // Fresh thread writes lock + rollout with an open OA call AFTER daemon startup, before any syncNow.
    const day = join(w.codexDir, "sessions", "2026", "11", "29");
    mkdirSync(day, { recursive: true });
    writeFileSync(
      join(w.codexDir, "thread-writer-locks", `${THREAD}.lock`),
      "",
    );
    writeFileSync(
      join(day, `rollout-2026-11-29T01-00-00-${THREAD}.jsonl`),
      metaOf(THREAD) +
        line("response_item", {
          type: "function_call",
          id: "fc_oa",
          name: "add_comment",
          namespace: "mcp__open_artifacts",
          arguments: JSON.stringify(args),
          call_id: callId,
        }),
    );
    w.state.locks.set(THREAD, [P]);

    h.toDaemon({
      id: "chk1",
      type: "codex_call_check",
      thread_id: THREAD,
      tool: "add_comment",
      mode: { kind: "direct", call_id: callId, args_sha256: argsSha },
    });
    const checked = await h.next("codex_call_checked");
    expect(checked).toMatchObject({ re: "chk1", ok: true });
    // agent_up must precede codex_call_checked so the hub has the live row when it resolves identity.
    expect(order).toEqual(["agent_up", "codex_call_checked"]);
  });

  it("keeps habits rules working even if configHome throws during onCodexHookThread", async () => {
    const w = makeWorld();
    const myBusHome = tmp("ob-bh3393-");
    const h = await daemonHarness({
      attest: undefined,
      codex: {
        home: w.codexDir,
        busHome: myBusHome,
        discover: true,
        configHome: () => {
          throw new Error("boom");
        },
        watchLocks: false,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        retryMs: 0,
      },
    });
    const rules = await daemonHabits({
      path: h.socketPath,
      codexThread: THREAD,
    });
    expect(typeof rules).toBe("string");
    expect(rules?.length).toBeGreaterThan(0);
  });

  it("retries shortly after a lock watch event when rollout flushes after the first probe without burning lsof early", async () => {
    const w = makeWorld();
    const myBusHome = tmp("ob-bh3393-");
    let seenUp!: () => void;
    const upReady = new Promise<void>((r) => {
      seenUp = r;
    });
    let lockCreated = false;
    let rolloutFlushed = false;
    let lsofCalls = 0;
    const holdersOf = (files: string[]) => {
      lsofCalls++;
      return w.holdersOf(files);
    };
    const configHome = () => {
      // Flush rollout right after the first watch probe sees the lock without rollout.
      if (lockCreated && !rolloutFlushed) {
        rolloutFlushed = true;
        queueMicrotask(() => {
          writeThread(w.codexDir, THREAD, { skipLock: true });
        });
      }
      return myBusHome;
    };
    const h = await daemonHarness({
      attest: undefined,
      claude: { syncMs: 60_000 },
      codex: {
        home: w.codexDir,
        busHome: myBusHome,
        discover: true,
        configHome,
        watchLocks: true,
        discoverDebounceMs: 10,
        procs: w.procs,
        holding: w.holding,
        holdersOf,
        retryMs: 0,
        relockEvery: 15,
      },
    });
    h.onFrame((f) => {
      if (f.type === "agent_up" && f.agent_ref === THREAD) seenUp();
    });

    // Real Codex order: lock file created FIRST, rollout flushed after initial probe.
    w.state.locks.set(THREAD, [P]);
    lockCreated = true;
    writeThread(w.codexDir, THREAD, { skipRollout: true });

    await upReady;
    // Rollout check runs before lsof so the pre-rollout probe burns zero lsof calls.
    expect(lsofCalls).toBe(1);
    expect(h.daemon.agents.byRef(THREAD)?.live).toBe(true);
  });

  it("skips lsof/ps in discover() when rollout is absent or thread is a subagent (#3393)", () => {
    const w = makeWorld();
    // Lock exists without rollout yet, plus a subagent lock+rollout.
    writeThread(w.codexDir, THREAD, { skipRollout: true });
    writeThread(w.codexDir, SUBAGENT, {
      meta: { source: { subagent: "review" }, thread_source: "subagent" },
    });
    w.state.locks.set(THREAD, [P]);
    w.state.locks.set(SUBAGENT, [P]);
    let lsofCalls = 0;
    const attestor = codexAttestor({
      home: w.codexDir,
      procs: w.procs,
      holding: w.holding,
      holdersOf: (files) => {
        lsofCalls++;
        return w.holdersOf(files);
      },
    });

    expect(attestor.discover(new Set())).toEqual([]);
    expect(lsofCalls).toBe(0);

    // Once the user thread's rollout flushes, discover runs lsof once and admits only the user thread.
    writeThread(w.codexDir, THREAD, { skipLock: true });
    const found = attestor.discover(new Set());
    expect(found).toEqual([{ thread: THREAD, pid: P, start: START, cwd: CWD }]);
    expect(lsofCalls).toBe(1);
  });

  const stubWatcher = (): FSWatcher =>
    Object.assign(new EventEmitter(), {
      close: () => {},
      ref: () => {},
      unref: () => {},
    }) as unknown as FSWatcher;

  async function freshProfile(controlParent = false) {
    const w = makeWorld({ fresh: true });
    const myBusHome = tmp("ob-bh3393-");
    let notifyParent: (() => void) | undefined;
    let watchingLocks = false;
    const h = await daemonHarness({
      attest: undefined,
      // The periodic sync must not be what discovers the first lock.
      claude: { syncMs: 60_000 },
      fsWatch: (path, opts, listener) => {
        if (controlParent) {
          if (!existsSync(path)) {
            const err = new Error(
              `ENOENT: no such file or directory, watch '${path}'`,
            ) as NodeJS.ErrnoException;
            err.code = "ENOENT";
            throw err;
          }
          if (path === w.codexDir) {
            notifyParent = () => listener("rename", "thread-writer-locks");
            return stubWatcher();
          }
          if (path === join(w.codexDir, "thread-writer-locks"))
            watchingLocks = true;
          return stubWatcher();
        }
        const handle = watch(path, opts, listener);
        if (path === join(w.codexDir, "thread-writer-locks"))
          watchingLocks = true;
        return handle;
      },
      codex: {
        home: w.codexDir,
        busHome: myBusHome,
        discover: true,
        configHome: () => myBusHome,
        watchLocks: true,
        discoverDebounceMs: 10,
        procs: w.procs,
        holding: w.holding,
        holdersOf: w.holdersOf,
        retryMs: 0,
        relockEvery: 15,
      },
    });
    return { h, w, notifyParent, watchingLocks: () => watchingLocks };
  }

  it("discovers a fresh Codex thread immediately when thread-writer-locks did not exist at daemon start (#3393)", async () => {
    const { h, w } = await freshProfile();
    // Codex creates thread-writer-locks/ and its first lock + rollout AFTER daemon start.
    w.state.locks.set(THREAD, [P]);
    writeThread(w.codexDir, THREAD);

    expect(await h.next("agent_up")).toMatchObject({ agent_ref: THREAD });
    expect(h.daemon.agents.byRef(THREAD)?.live).toBe(true);
  });

  it.each(["delivered", "lost"])(
    "attaches and scans when the first lock directory event is %s (#4969)",
    async (event) => {
      vi.useFakeTimers({
        toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
      });
      const { h, w, notifyParent, watchingLocks } = await freshProfile(true);
      expect(notifyParent).toBeDefined();
      expect(watchingLocks()).toBe(false);
      w.state.locks.set(THREAD, [P]);
      writeThread(w.codexDir, THREAD);
      // The event path must work before the first fallback check.
      if (event === "delivered") notifyParent?.();
      await vi.advanceTimersByTimeAsync(
        event === "delivered" ? 0 : DEFAULT_WATCH_POLL_MS + 1,
      );
      await h.barrier();
      expect(watchingLocks()).toBe(true);
      expect(h.of("agent_up").map((f) => f.agent_ref)).toEqual([THREAD]);
      expect(h.daemon.agents.byRef(THREAD)?.live).toBe(true);
    },
  );

  it.each(["delivered", "lost"])(
    "discovers a newly created lock file when the lock watch event is %s (#5079)",
    async (event) => {
      vi.useFakeTimers({
        toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
      });
      const w = makeWorld();
      const myBusHome = tmp("ob-bh5079-");
      const locksDir = join(w.codexDir, "thread-writer-locks");
      let notifyLock: ((name: string) => void) | undefined;
      const h = await daemonHarness({
        attest: undefined,
        claude: { syncMs: 60_000 },
        fsWatch: (path, _opts, listener) => {
          if (path === locksDir) {
            notifyLock = (name) => listener("rename", name);
          }
          return stubWatcher();
        },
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
      expect(notifyLock).toBeDefined();

      writeThread(w.codexDir, THREAD, { skipLock: true });
      w.state.locks.set(THREAD, [P]);
      writeThread(w.codexDir, THREAD, { skipRollout: true });

      if (event === "delivered") notifyLock?.(`${THREAD}.lock`);
      await vi.advanceTimersByTimeAsync(
        event === "delivered" ? 0 : DEFAULT_WATCH_POLL_MS + 1,
      );
      await h.barrier();
      expect(h.of("agent_up").map((f) => f.agent_ref)).toEqual([THREAD]);
      expect(h.daemon.agents.byRef(THREAD)?.live).toBe(true);

      // A late duplicate watch notification must not re-announce the live agent.
      notifyLock?.(`${THREAD}.lock`);
      await vi.advanceTimersByTimeAsync(DEFAULT_WATCH_POLL_MS + 1);
      await h.barrier();
      expect(h.of("agent_up").map((f) => f.agent_ref)).toEqual([THREAD]);
    },
  );

  it.each(["delivered", "lost"])(
    "retries after a %s lock watch event when rollout flushes after the first probe without burning lsof early (#5018)",
    async (event) => {
      vi.useFakeTimers({
        toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
      });
      const w = makeWorld();
      const myBusHome = tmp("ob-bh5018-");
      const locksDir = join(w.codexDir, "thread-writer-locks");
      let notifyLock: ((name: string) => void) | undefined;
      let lsofCalls = 0;
      const h = await daemonHarness({
        attest: undefined,
        claude: { syncMs: 60_000 },
        fsWatch: (path, _opts, listener) => {
          if (path === locksDir) {
            notifyLock = (name) => listener("rename", name);
          }
          return stubWatcher();
        },
        codex: {
          home: w.codexDir,
          busHome: myBusHome,
          discover: true,
          configHome: () => myBusHome,
          watchLocks: true,
          discoverDebounceMs: 10,
          procs: w.procs,
          holding: w.holding,
          holdersOf: (files) => {
            lsofCalls++;
            return w.holdersOf(files);
          },
          retryMs: 0,
          relockEvery: 15,
        },
      });
      expect(notifyLock).toBeDefined();

      // Lock exists first without a rollout file.
      w.state.locks.set(THREAD, [P]);
      writeThread(w.codexDir, THREAD, { skipRollout: true });

      if (event === "delivered") notifyLock?.(`${THREAD}.lock`);
      await vi.advanceTimersByTimeAsync(
        event === "delivered" ? 10 : DEFAULT_WATCH_POLL_MS + 10,
      );
      // First probe sees the lock without rollout and burns zero lsof calls.
      expect(lsofCalls).toBe(0);
      expect(h.daemon.agents.byRef(THREAD)).toBeUndefined();

      // Rollout flushes after the first probe; backoff retry discovers it with 1 lsof call.
      writeThread(w.codexDir, THREAD, { skipLock: true });
      await vi.advanceTimersByTimeAsync(20);
      await h.barrier();
      expect(lsofCalls).toBe(1);
      expect(h.of("agent_up").map((f) => f.agent_ref)).toEqual([THREAD]);
      expect(h.daemon.agents.byRef(THREAD)?.live).toBe(true);
    },
  );
});
