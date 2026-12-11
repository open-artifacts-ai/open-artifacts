import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type BusChildHandle,
  createBusSupervisor,
} from "../src/main/bus-supervisor.ts";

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
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(join(runtimeDir, "oa-bus.mjs"), "// stub\n");
    return { resourcesDir, entryRelPath: "runtime/oa-bus.mjs" };
  }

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

    // Crash #1 -> backing-off with 1000ms delay.
    spawned[0]?.child.emit("exit", 1, null);
    expect(sup.getStatus()).toMatchObject({
      state: "backing-off",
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
      state: "backing-off",
      restarts: 1,
    });
    const resetTimer = [...timers.values()][0];
    expect(resetTimer?.delayMs).toBe(1000);
    timers.clear();
    resetTimer?.fn();

    // Crash again quickly (restarts=2), then crash beyond maxRestarts -> failed.
    spawned[2]?.child.emit("exit", 2, null);
    expect(sup.getStatus()).toMatchObject({
      state: "backing-off",
      restarts: 2,
    });
    const secondTimer = [...timers.values()][0];
    expect(secondTimer?.delayMs).toBe(2000);
    timers.clear();
    secondTimer?.fn();

    spawned[3]?.child.emit("exit", 3, null);
    expect(sup.getStatus()).toMatchObject({
      state: "failed",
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
      lastError: "transient IPC error",
    });
    expect(timers.size).toBe(0);

    // Subsequent 'exit' schedules a single backoff restart.
    children[0]?.emit("exit", 1, null);
    expect(sup.getStatus().state).toBe("backing-off");
    expect(timers.size).toBe(1);

    // Firing backoff timer invokes spawnFn which throws synchronously -> caught cleanly, transitions to failed.
    const retryTimer = [...timers.values()][0];
    timers.clear();
    expect(() => retryTimer?.fn()).not.toThrow();
    expect(sup.getStatus()).toMatchObject({
      state: "failed",
      lastError: "spawn EACCES",
    });
  });
});
