import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BusChildHandle,
  createBusSupervisor,
} from "../src/main/bus-supervisor.ts";
import {
  createWorkspaceBus,
  liveClients,
  machineForOrigin,
} from "../src/main/workspace-bus.ts";

class FakeChild extends EventEmitter implements BusChildHandle {
  killedWith: NodeJS.Signals[] = [];
  unreffed = false;
  constructor(readonly pid?: number) {
    super();
  }
  kill(signal?: NodeJS.Signals): boolean {
    this.killedWith.push(signal ?? "SIGTERM");
    return true;
  }
  unref(): void {
    this.unreffed = true;
  }
}

describe("bundled oa-bus supervisor (ELECTRON_RUN_AS_NODE=1)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeRuntimeDir(): { resourcesDir: string; entryRelPath: string } {
    const dir = mkdtempSync(join(tmpdir(), "oa-desktop-bus-sup-"));
    tempDirs.push(dir);
    const resourcesDir = join(dir, "resources");
    const runtimeDir = join(resourcesDir, "runtime");
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(runtimeDir, "oa-bus.mjs"), "// stub\n");
    return { resourcesDir, entryRelPath: "runtime/oa-bus.mjs" };
  }

  it("attaches to a private id-less CLI, refuses a different label or changed credential and never adopts it", async () => {
    const home = makeRuntimeDir().resourcesDir;
    const origin = "https://team.example";
    const path = join(home, "machine.json");
    const legacy = {
      hub: origin,
      label: "Local CLI",
      machine_token: `oa_machine_${"B".repeat(32)}`,
    };
    expect(machineForOrigin(legacy, origin)).toBeUndefined();
    writeFileSync(path, JSON.stringify(legacy), { mode: 0o600 });
    const supervisor = {
      start: vi.fn(),
      stop: vi.fn(),
      getStatus: () => ({
        state: "stopped" as const,
        pid: null,
        restarts: 0,
        lastExitCode: null,
        lastError: null,
      }),
    };
    const reply = {
      v: 1 as const,
      type: "status" as const,
      id: "status",
      pid: 89,
      version: "0.497.0",
      label: legacy.label,
      machine_id: "",
      hub: "connected" as const,
      namespaces: [],
    };
    const inspect = vi.fn().mockResolvedValue(reply);
    const bus = createWorkspaceBus(home, supervisor, inspect);
    const start = () =>
      new Promise<string>((resolve) => {
        bus.subscribe?.(() => {
          const state = bus.getStatus().state;
          if (state !== "starting") resolve(state);
        });
        bus.start(origin);
      });
    vi.useFakeTimers();
    try {
      expect(bus.shouldEnroll?.()).toBe(false);
      inspect.mockResolvedValueOnce({ ...reply, label: "Another CLI" });
      expect(await start()).toBe("error");
      inspect.mockResolvedValueOnce({ ...reply, machine_id: "C".repeat(16) });
      expect(await start()).toBe("error");
      expect(await start()).toBe("running");
      expect(bus.getStatus()).toMatchObject({ pid: 89, hubConnected: true });
      expect(JSON.stringify(bus.getStatus())).not.toContain("oa_machine");
      await vi.advanceTimersByTimeAsync(0);
      inspect.mockResolvedValueOnce({ ...reply, hub: "disconnected" });
      await Promise.all([bus.recheck?.(), bus.recheck?.()]);
      expect(bus.getStatus()).toMatchObject({
        state: "running",
        hubConnected: false,
      });
      await bus.recheck?.();
      expect(bus.getStatus().hubConnected).toBe(true);
      expect(supervisor.stop).not.toHaveBeenCalled();
      await bus.stop(true);
      expect(readFileSync(path, "utf8")).toBe(JSON.stringify(legacy));
      expect(await start()).toBe("running");
      writeFileSync(
        path,
        JSON.stringify({
          ...legacy,
          machine_token: `oa_machine_${"D".repeat(32)}`,
        }),
      );
      await vi.advanceTimersByTimeAsync(5000);
      expect(bus.getStatus().state).toBe("error");
      expect(supervisor.start).not.toHaveBeenCalled();
    } finally {
      await bus.stop();
      vi.useRealTimers();
    }
  });

  it.each(["unavailable", "stopped before probe", "stopped during probe"])(
    "leaves an owned helper retryable after %s without polling a stopped child",
    async (failure) => {
      vi.useFakeTimers();
      const home = makeRuntimeDir().resourcesDir;
      const machine = {
        hub: "https://team.example",
        machine_id: "A".repeat(16),
        label: "Desktop",
        machine_token: `oa_machine_${"B".repeat(32)}`,
      };
      let running = false;
      const supervisor = {
        start: vi.fn(() => {
          running = true;
        }),
        stop: vi.fn(() => {
          running = false;
        }),
        getStatus: () => ({
          state: running ? ("running" as const) : ("stopped" as const),
          pid: running ? 101 : null,
          restarts: 0,
          lastExitCode: null,
          lastError: null,
        }),
      };
      const inspect = vi.fn().mockImplementation(async () =>
        running
          ? {
              pid: 101,
              machine_id: machine.machine_id,
              hub: "connected",
            }
          : null,
      );
      const bus = createWorkspaceBus(home, supervisor, inspect);
      try {
        bus.start(machine.hub, machine);
        await vi.advanceTimersByTimeAsync(0);
        expect(bus.getStatus().state).toBe("running");
        if (failure === "unavailable")
          inspect.mockRejectedValueOnce(new Error("lost IPC"));
        else if (failure === "stopped before probe") running = false;
        else
          inspect.mockImplementationOnce(async () => {
            running = false;
            return null;
          });
        await bus.recheck?.();
        expect(bus.getStatus().state).toBe(
          failure === "unavailable" ? "error" : "stopped",
        );
        expect(running).toBe(false);
        inspect.mockClear();
        await bus.recheck?.();
        await vi.advanceTimersByTimeAsync(5000);
        expect(inspect).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
        await bus.stop();
        bus.start(machine.hub, undefined, machine.machine_id);
        await vi.advanceTimersByTimeAsync(0);
        expect(supervisor.start).toHaveBeenCalledTimes(2);
        expect(bus.getStatus()).toMatchObject({
          state: "running",
          hubConnected: true,
        });
      } finally {
        await bus.stop();
        vi.useRealTimers();
      }
    },
  );

  it("intersects authenticated and local live sessions, rejecting ambiguous machines, away agents and unlinked Claude", () => {
    const agents = ["codex", "antigravity", "claude-code"].map((kind) => ({
      name: kind,
      kind,
      machine: "CLI",
      state: "live" as const,
    }));
    const reply = {
      v: 1 as const,
      type: "status" as const,
      id: "status",
      pid: 89,
      version: "0.497.0",
      label: "CLI",
      machine_id: "",
      hub: "connected" as const,
      namespaces: [{ namespace: "repo", agents }],
      claude_sessions: [{ name: "claude-code", state: "linked", cwd: "/" }],
    };
    const roster = {
      live: true,
      agents: agents.map((a) => ({
        ...a,
        machineId: "M".repeat(16),
        linked: true,
        machineLabel: a.machine,
        namespace: "repo",
      })),
    };
    expect([...liveClients(reply, roster)]).toEqual([
      "codex",
      "antigravity",
      "claude-code",
    ]);
    expect(
      liveClients(reply, {
        ...roster,
        agents: roster.agents.map((a) => ({ ...a, linked: false })),
      }).size,
    ).toBe(0);
    expect(liveClients({ ...reply, hub: "connecting" }, roster).size).toBe(0);
    expect(
      liveClients({ ...reply, machine_id: "N".repeat(16) }, roster).size,
    ).toBe(0);
    expect(
      liveClients({ ...reply, claude_sessions: [] }, roster).has("claude-code"),
    ).toBe(false);
    expect(
      liveClients(reply, {
        ...roster,
        agents: roster.agents.map((a) => ({ ...a, namespace: "other" })),
      }).size,
    ).toBe(0);
    expect(
      liveClients(reply, {
        ...roster,
        agents: roster.agents.map((a) => ({ ...a, state: "away" })),
      }).size,
    ).toBe(0);
    expect(
      liveClients(reply, {
        ...roster,
        agents: [
          ...roster.agents,
          { ...roster.agents[0], machineId: "N".repeat(16) },
        ],
      }).size,
    ).toBe(0);
  });

  it("starts only after enrollment, switches without overlapping children and preserves CLI-owned machines", async () => {
    const home = join(makeRuntimeDir().resourcesDir, ".oa-bus");
    const path = join(home, "machine.json");
    const origin = "https://team.example";
    const machine = {
      hub: origin,
      machine_id: "A".repeat(16),
      label: "Desktop",
      machine_token: `oa_machine_${"B".repeat(32)}`,
    };
    expect(machineForOrigin(machine, "https://other.example")).toBeUndefined();
    const supervisor = {
      start: vi.fn(),
      stop: vi.fn(),
      getStatus: () => ({
        state: "running" as const,
        pid: 101,
        restarts: 0,
        lastExitCode: null,
        lastError: null,
      }),
    };
    const reply = {
      v: 1 as const,
      type: "status" as const,
      pid: 101,
      version: "1",
      label: "Desktop",
      machine_id: machine.machine_id,
      hub: "connected" as const,
      namespaces: [],
    };
    const inspect = vi
      .fn()
      .mockResolvedValue(reply)
      .mockResolvedValueOnce(null);
    const bus = createWorkspaceBus(home, supervisor, inspect);
    expect(bus.getStatus().state).toBe("stopped");
    const running = () =>
      new Promise<void>((resolve) =>
        bus.subscribe?.(() => {
          if (bus.getStatus().state === "running") resolve();
        }),
      );
    const ready = running();
    bus.start(origin, machine, machine.machine_id);
    expect(bus.getStatus().state).toBe("starting");
    await ready;
    expect(supervisor.start).toHaveBeenCalledOnce();
    expect(JSON.stringify(bus.getStatus())).not.toContain("oa_machine");
    expect(JSON.parse(readFileSync(path, "utf8")).hub).toBe(origin);
    await bus.stop(true);
    expect(existsSync(path)).toBe(false);
    const other = { ...machine, hub: "https://other.example" };
    writeFileSync(path, JSON.stringify(other), { mode: 0o600 });
    const attached = running();
    bus.start(other.hub);
    await attached;
    expect(supervisor.start).toHaveBeenCalledOnce();
    await bus.stop(true);
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(other));
    const failed = new Promise<void>((resolve) =>
      bus.subscribe?.(() => {
        if (bus.getStatus().state === "error") resolve();
      }),
    );
    bus.start(origin, machine, machine.machine_id);
    await failed;
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(other));
    await bus.stop();
  });

  it("spawns detached ELECTRON_RUN_AS_NODE=1 child, backs off on crash up to maxRestarts, and resets after stableMs", () => {
    const { resourcesDir, entryRelPath } = makeRuntimeDir();
    const spawned: Array<{
      command: string;
      args: readonly string[];
      env: Record<string, string>;
      child: FakeChild;
    }> = [];
    const timers = new Map<number, { delayMs: number; fn: () => void }>();
    let nextTimerId = 1;
    let nowMs = 1_000_000;

    const sup = createBusSupervisor({
      execPath: process.execPath,
      resourcesDir,
      entryRelPath,
      busHome: join(resourcesDir, "..", ".oa-bus"),
      args: ["daemon"],
      platform: process.platform,
      parentEnv: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: join(resourcesDir, ".."),
        OPENAI_API_KEY: "should-be-stripped",
      },
      maxRestarts: 2,
      stableMs: 30_000,
      now: () => nowMs,
      scheduleTimer: (fn, delayMs) => {
        const id = nextTimerId++;
        timers.set(id, { delayMs, fn });
        return id;
      },
      clearTimer: (id) => {
        timers.delete(id as number);
      },
      spawnFn: (spec) => {
        const child = new FakeChild(1000 + spawned.length);
        spawned.push({
          command: spec.command,
          args: spec.args,
          env: spec.env,
          child,
        });
        return child;
      },
    });

    sup.start();
    expect(sup.getStatus()).toMatchObject({
      state: "running",
      pid: 1000,
      restarts: 0,
    });
    expect(spawned[0]?.env.ELECTRON_RUN_AS_NODE).toBe("1");
    expect(spawned[0]?.env.OPENAI_API_KEY).toBeUndefined();
    expect(spawned[0]?.child.unreffed).toBe(true);

    // Crash #1 -> starting with 1000ms delay.
    spawned[0]?.child.emit("exit", 1, null);
    expect(sup.getStatus()).toMatchObject({
      state: "starting",
      restarts: 1,
      lastExitCode: 1,
    });
    const firstTimer = [...timers.values()][0];
    expect(firstTimer?.delayMs).toBe(1000);
    timers.clear();
    nowMs += 1000;
    firstTimer?.fn();
    expect(sup.getStatus()).toMatchObject({ state: "running", pid: 1001 });

    // Stay healthy for > stableMs -> restart counter resets on next crash!
    nowMs += 31_000;
    spawned[1]?.child.emit("exit", 1, null);
    expect(sup.getStatus()).toMatchObject({
      state: "starting",
      restarts: 1,
    });
    const resetTimer = [...timers.values()][0];
    expect(resetTimer?.delayMs).toBe(1000);
    timers.clear();
    resetTimer?.fn();

    // Crash again quickly (restarts=2), then crash beyond maxRestarts -> failed.
    spawned[2]?.child.emit("exit", 2, null);
    expect(sup.getStatus()).toMatchObject({
      state: "starting",
      restarts: 2,
    });
    const secondTimer = [...timers.values()][0];
    expect(secondTimer?.delayMs).toBe(2000);
    timers.clear();
    secondTimer?.fn();

    spawned[3]?.child.emit("exit", 3, null);
    expect(sup.getStatus()).toMatchObject({
      state: "error",
      lastExitCode: 3,
    });
    expect(timers.size).toBe(0);
  });

  it("stops cleanly with SIGTERM->SIGKILL escalation, clears pending timers, and ignores late exit events", () => {
    const { resourcesDir, entryRelPath } = makeRuntimeDir();
    const children: FakeChild[] = [];
    const timers = new Map<number, { delayMs: number; fn: () => void }>();
    let nextId = 1;

    const sup = createBusSupervisor({
      execPath: process.execPath,
      resourcesDir,
      entryRelPath,
      busHome: join(resourcesDir, "..", ".oa-bus"),
      args: ["daemon"],
      platform: process.platform,
      parentEnv: {
        PATH: process.env.PATH ?? "/usr/bin",
        HOME: join(resourcesDir, ".."),
      },
      stopKillTimeoutMs: 5_000,
      scheduleTimer: (fn, delayMs) => {
        const id = nextId++;
        timers.set(id, { delayMs, fn });
        return id;
      },
      clearTimer: (id) => {
        timers.delete(id as number);
      },
      spawnFn: () => {
        const child = new FakeChild(5000 + children.length);
        children.push(child);
        return child;
      },
    });

    sup.start();
    sup.stop();
    expect(sup.getStatus().state).toBe("stopped");
    expect(children[0]?.killedWith).toEqual(["SIGTERM"]);
    // Escalates to SIGKILL when stopKillTimeoutMs fires before exit.
    expect(timers.size).toBe(1);
    const killTimer = [...timers.values()][0];
    expect(killTimer?.delayMs).toBe(5_000);
    timers.clear();
    killTimer?.fn();
    expect(children[0]?.killedWith).toEqual(["SIGTERM", "SIGKILL"]);

    // Late exit event after stop must NOT trigger restart.
    children[0]?.emit("exit", 1, null);
    expect(sup.getStatus().state).toBe("stopped");
    expect(timers.size).toBe(0);

    // If child exits before stopKillTimeoutMs, escalation timer is cleared and SIGKILL is NOT sent.
    sup.start();
    sup.stop();
    expect(timers.size).toBe(1);
    children[1]?.emit("exit", 0, "SIGTERM");
    expect(timers.size).toBe(0);
    expect(children[1]?.killedWith).toEqual(["SIGTERM"]);

    // stop() -> start() keeps the old exiting child's SIGKILL escalation timer alive without affecting the new child.
    sup.start();
    const oldChild = children[2] as FakeChild;
    sup.stop();
    expect(timers.size).toBe(1);
    sup.start();
    const newChild = children[3] as FakeChild;
    expect(sup.getStatus()).toMatchObject({
      state: "running",
      pid: newChild.pid,
    });
    expect(timers.size).toBe(1);
    const oldKillTimer = [...timers.values()][0];
    timers.clear();
    oldKillTimer?.fn();
    expect(oldChild.killedWith).toEqual(["SIGTERM", "SIGKILL"]);
    expect(newChild.killedWith).toEqual([]);
    expect(sup.getStatus()).toMatchObject({
      state: "running",
      pid: newChild.pid,
    });
  });

  it("handles synchronous launch throws inside backoff timer and avoids double-spawning on error+exit with defined pid", () => {
    const { resourcesDir, entryRelPath } = makeRuntimeDir();
    const children: FakeChild[] = [];
    const timers = new Map<number, { delayMs: number; fn: () => void }>();
    let nextId = 1;
    let spawnCount = 0;

    const sup = createBusSupervisor({
      execPath: process.execPath,
      resourcesDir,
      entryRelPath,
      busHome: join(resourcesDir, "..", ".oa-bus"),
      args: ["daemon"],
      platform: process.platform,
      parentEnv: {
        PATH: process.env.PATH ?? "/usr/bin",
        HOME: join(resourcesDir, ".."),
      },
      scheduleTimer: (fn, delayMs) => {
        const id = nextId++;
        timers.set(id, { delayMs, fn });
        return id;
      },
      clearTimer: (id) => {
        timers.delete(id as number);
      },
      spawnFn: () => {
        spawnCount++;
        if (spawnCount === 2) {
          throw new Error("spawn EACCES");
        }
        const child = new FakeChild(6000 + spawnCount);
        children.push(child);
        return child;
      },
    });

    sup.start();
    expect(sup.getStatus().state).toBe("running");

    // Child emits 'error' while pid is defined -> records lastError without double-spawning until 'exit'.
    children[0]?.emit("error", new Error("transient IPC error"));
    expect(sup.getStatus()).toMatchObject({
      state: "running",
      lastError: "Bus process error.",
    });
    expect(timers.size).toBe(0);

    // Subsequent 'exit' schedules a single backoff restart.
    children[0]?.emit("exit", 1, null);
    expect(sup.getStatus().state).toBe("starting");
    expect(timers.size).toBe(1);

    // Firing backoff timer invokes spawnFn which throws synchronously -> caught cleanly, transitions to failed.
    const retryTimer = [...timers.values()][0];
    timers.clear();
    expect(() => retryTimer?.fn()).not.toThrow();
    expect(sup.getStatus()).toMatchObject({
      state: "error",
      lastError: "Could not launch the bundled bus.",
    });
  });
});
