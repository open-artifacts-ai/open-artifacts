import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { DaemonSilentError } from "@oa/bus-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import { machineSlot, saveMachine } from "../src/main/bus-profile.ts";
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
      inspect.mockResolvedValueOnce({ ...reply, label: "Another CLI" });
      expect(await start()).toBe("error");
      inspect.mockResolvedValueOnce({ ...reply, machine_id: "C".repeat(16) });
      expect(await start()).toBe("error");
      inspect.mockRejectedValueOnce(new DaemonSilentError("busy pipe"));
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
      const log = readFileSync(join(home, "logs", "desktop.log"), "utf8");
      expect(log).toContain("bus starting");
      expect(log).toContain("bus running restarts=0 hub=connected");
      expect(log).toContain("bus error");
      expect(log).toContain("bus stopped");
      expect(log).not.toMatch(/team\.example|oa_machine|Local CLI/);
      expect(
        readFileSync(join(home, "logs", "desktop-bus.log"), "utf8"),
      ).toContain("Attached to existing helper.");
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

  it.each([
    "unavailable",
    "persistent silence",
    "wrong machine",
    "wrong pid",
    "stopped before probe",
    "stopped during probe",
  ])(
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
        inspect.mockRejectedValueOnce(new DaemonSilentError("busy pipe"));
        await bus.recheck?.();
        expect(bus.getStatus()).toMatchObject({
          state: "running",
          hubConnected: true,
          pid: 101,
        });
        expect(supervisor.stop).not.toHaveBeenCalled();
        inspect.mockClear();
        if (failure === "unavailable")
          inspect.mockRejectedValueOnce(new Error("lost IPC"));
        else if (failure === "persistent silence")
          for (let i = 0; i < 3; i++)
            inspect.mockRejectedValueOnce(new DaemonSilentError("stalled"));
        else if (failure === "wrong machine" || failure === "wrong pid")
          inspect.mockResolvedValueOnce({
            pid: failure === "wrong pid" ? 102 : 101,
            machine_id:
              failure === "wrong machine" ? "C".repeat(16) : machine.machine_id,
            hub: "connected",
          });
        else if (failure === "stopped before probe") running = false;
        else
          inspect.mockImplementationOnce(async () => {
            running = false;
            return null;
          });
        await bus.recheck?.();
        expect(bus.getStatus().state).toBe(
          failure.startsWith("stopped") ? "stopped" : "error",
        );
        expect(inspect).toHaveBeenCalledTimes(
          failure === "persistent silence"
            ? 3
            : failure === "stopped before probe"
              ? 0
              : 1,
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
    const multi = running();
    bus.start(origin, machine, machine.machine_id);
    await multi;
    expect(bus.getStatus()).toMatchObject({
      state: "running",
      hubConnected: false,
    });
    expect(supervisor.start).toHaveBeenCalledOnce();
    expect(bus.primaryOrigin?.()).toBe(other.hub);
    const second = join(home, "instances", "team.json");
    expect(JSON.parse(readFileSync(second, "utf8"))).toEqual({
      ...machine,
      name: "team",
    });
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(other));
    await bus.stop(true);
    expect(existsSync(second)).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(JSON.stringify(other));
  });

  it("supersedes a legacy revocation only after a new enrollment, preserving any later marker", () => {
    const home = join(makeRuntimeDir().resourcesDir, ".oa-bus");
    mkdirSync(home, { mode: 0o700 });
    const hub = "https://hq.example";
    const machine = {
      hub,
      label: "Desktop",
      machine_id: "A".repeat(16),
      machine_token: `oa_machine_${"B".repeat(32)}`,
    };
    const marker = join(home, "revoked");
    writeFileSync(marker, "{}", { mode: 0o600 });
    const slot = machineSlot(home, hub);
    expect(existsSync(marker)).toBe(true);
    expect(saveMachine(home, machine, slot).id).toBe(machine.machine_id);
    expect(existsSync(marker)).toBe(false);
    writeFileSync(marker, "{}", { mode: 0o600 });
    const rejected = machineSlot(home, hub);
    expect(rejected.current).toBeUndefined();
    const replacement = {
      ...machine,
      machine_id: "C".repeat(16),
      machine_token: `oa_machine_${"D".repeat(32)}`,
    };
    const later = JSON.stringify({
      token_sha256: createHash("sha256")
        .update(replacement.machine_token)
        .digest("hex"),
    });
    writeFileSync(marker, later);
    expect(() => saveMachine(home, replacement, rejected)).toThrow();
    expect(readFileSync(marker, "utf8")).toBe(later);
  });

  it("shares one enrollment, refreshes the rejected slot and never waits on the daemon", async () => {
    const home = join(makeRuntimeDir().resourcesDir, ".oa-bus");
    mkdirSync(home);
    if (process.platform !== "win32") chmodSync(home, 0o775);
    const origin = "https://hq.open-artifacts.app";
    const machine = {
      hub: origin,
      machine_id: "A".repeat(16),
      machine_token: `oa_machine_${"B".repeat(32)}`,
      label: "Desktop",
    };
    const secondary = {
      ...machine,
      hub: "https://artifacts.leourbina.com",
      machine_id: "C".repeat(16),
      machine_token: `oa_machine_${"C".repeat(32)}`,
    };
    const primary = join(home, "machine.json");
    writeFileSync(primary, JSON.stringify(secondary), { mode: 0o600 });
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
    const bus = createWorkspaceBus(
      home,
      supervisor,
      () => new Promise(() => {}),
    );
    const hash = createHash("sha256")
      .update(machine.machine_token)
      .digest("hex");
    const enroll = vi
      .fn()
      .mockResolvedValueOnce({ bus_machine: machine })
      .mockResolvedValueOnce({
        current: true,
        hub: origin,
        machine_id: machine.machine_id,
        owned: true,
      })
      .mockResolvedValueOnce({
        bus_machine: {
          ...machine,
          machine_id: "D".repeat(16),
          machine_token: `oa_machine_${"D".repeat(32)}`,
        },
      });
    bus.setEnrollmentHandler?.(enroll);
    bus.start(origin);
    await Promise.all([
      bus.ensureEnrollment?.(origin),
      bus.ensureEnrollment?.(origin),
    ]);
    expect(enroll).toHaveBeenCalledTimes(1);
    expect(bus.getStatus().state).toBe("starting");
    const file = join(home, "instances", "hq.json");
    const read = () => JSON.parse(readFileSync(file, "utf8"));
    expect(read()).toMatchObject({ ...machine, name: "hq" });
    if (process.platform !== "win32") {
      for (const dir of [home, join(home, "instances")])
        expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
    await bus.ensureEnrollment?.(origin);
    expect(enroll).toHaveBeenLastCalledWith(origin, hash);
    writeFileSync(
      join(home, "instances", "hq.revoked"),
      JSON.stringify({ token_sha256: hash }),
    );
    await bus.ensureEnrollment?.(origin);
    expect(enroll).toHaveBeenLastCalledWith(origin, undefined);
    expect(read().machine_id).toBe("D".repeat(16));
    expect(JSON.parse(readFileSync(primary, "utf8"))).toEqual(secondary);
    await bus.stop(true);
    expect(existsSync(file)).toBe(false);
  });

  it("reuses an existing local profile on older servers (404) and explains the update needed when unenrolled", async () => {
    const home = makeRuntimeDir().resourcesDir;
    const origin = "https://legacy.example";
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
    const bus = createWorkspaceBus(home, supervisor, async () => null);
    bus.setEnrollmentHandler?.(async () => ({ unsupported: true }));
    bus.start(origin);
    await expect(bus.ensureEnrollment?.(origin)).rejects.toThrow(
      "This workspace needs an update before Desktop can connect AI apps automatically.",
    );

    const primary = join(home, "machine.json");
    writeFileSync(
      primary,
      JSON.stringify({
        hub: origin,
        machine_id: "E".repeat(16),
        machine_token: `oa_machine_${"F".repeat(32)}`,
        label: "Existing CLI",
      }),
      { mode: 0o600 },
    );
    await expect(bus.ensureEnrollment?.(origin)).resolves.toEqual({
      name: undefined,
    });
    await bus.stop(true);
    expect(existsSync(primary)).toBe(true);
  });

  it("does not follow a linked instance directory or store a late enrollment after sign-out", async () => {
    const home = makeRuntimeDir().resourcesDir;
    const origin = "https://hq.example";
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
    const bus = createWorkspaceBus(home, supervisor, async () => null);
    let resolve!: (value: unknown) => void;
    const pending = new Promise<unknown>((done) => {
      resolve = done;
    });
    bus.setEnrollmentHandler?.(() => pending);
    bus.start(origin);
    const before = bus.ensureEnrollment?.(origin);
    await bus.stop(true);
    resolve({
      bus_machine: {
        hub: origin,
        machine_id: "A".repeat(16),
        machine_token: `oa_machine_${"B".repeat(32)}`,
        label: "Desktop",
      },
    });
    await expect(before).rejects.toThrow("changed");
    expect(existsSync(join(home, "machine.json"))).toBe(false);
    symlinkSync(join(home, "runtime"), join(home, "instances"), "junction");
    bus.start(origin);
    await expect(bus.ensureEnrollment?.(origin)).rejects.toThrow("Unsafe");
    expect(supervisor.start).not.toHaveBeenCalled();
    await bus.stop(true);
  });

  it("captures bounded private daemon stderr and redacts credentials", () => {
    const { resourcesDir } = makeRuntimeDir();
    const busHome = join(resourcesDir, ".oa-bus");
    const child = Object.assign(new FakeChild(88), {
      stderr: new PassThrough(),
    });
    const supervisor = createBusSupervisor({
      execPath: process.execPath,
      resourcesDir,
      busHome,
      spawnFn: () => child,
    });
    supervisor.start();
    const log = join(busHome, "logs", "desktop-bus.log");
    expect(readFileSync(log, "utf8")).toContain("Helper started.");
    child.stderr.write(`${"x".repeat(90000)}\n`);
    child.stderr.write("helper line\n".repeat(8000));
    child.stderr.write("could not connect Bear");
    child.stderr.write("er privatevalue oa_machi");
    child.stderr.write("ne_privatevalue\n");
    child.stderr.write("Autho");
    child.stderr.write(
      "rization: Basic privatevalue\nCookie: a=privatevalue; b=privatevalue\n",
    );
    child.stderr.write("https://example.test/?co");
    child.stderr.write("de=privatevalue\n");
    child.stderr.write("daemon failed oa_machine_secret\n");
    expect(statSync(log).size).toBeLessThanOrEqual(64 * 1024);
    expect(readFileSync(log, "utf8")).toContain("daemon failed [redacted]");
    expect(readFileSync(log, "utf8")).not.toContain("privatevalue");
    if (process.platform !== "win32")
      expect(statSync(log).mode & 0o777).toBe(0o600);
    void supervisor.stop();
    child.emit("exit", 0, null);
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
