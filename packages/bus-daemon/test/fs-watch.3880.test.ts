import { EventEmitter } from "node:events";
import {
  type FSWatcher,
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonStatus } from "@oa/bus-ipc";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  currentVersion,
  installVersion,
  isWatchLimitError,
  probeFsWatch,
  readPolicy,
  readReports,
  setPending,
  WatchFallbackTracker,
  type WatchFn,
  watchWithFallback,
  writeState,
} from "../src/index.ts";
import { daemonHarness, stopAll } from "./helpers.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function errnoError(code: string, path: string): NodeJS.ErrnoException {
  const err = new Error(
    `${code}: watch limit reached, watch '${path}'`,
  ) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

function throwingWatch(code: "EMFILE" | "ENOSPC"): WatchFn {
  return (filename) => {
    throw errnoError(code, filename);
  };
}

function switchedHome() {
  const home = makeTempDir("oa-3880-");
  process.env.OA_BUS_HOME = home;
  const fill = (v: string) => (dir: string) => {
    mkdirSync(join(dir, "dist"));
    writeFileSync(join(dir, "dist/index.js"), `// ${v}\n`);
  };
  installVersion(home, "1.0.0", fill("1.0.0"));
  installVersion(home, "1.1.0", fill("1.1.0"));
  writeState(home, { armed: true, current: "1.0.0", previous: "1.0.0" });
  setPending(home, { from: "1.0.0", to: "1.1.0", startedAt: Date.now() });
  return { home, entry: join(home, "bin/dist/index.js") };
}

afterEach(async () => {
  await stopAll();
  delete process.env.OA_BUS_HOME;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("fs.watch EMFILE/ENOSPC polling fallback (#3880)", () => {
  it.each(["EMFILE", "ENOSPC"] as const)(
    "falls back to polling when fs.watch throws %s synchronously and detects directory changes",
    (code) => {
      const dir = makeTempDir("oa-watch-sync-");
      const events: Array<{ ev: string; name: string | null }> = [];
      const fallbacks: Array<{ code: string; path: string }> = [];
      let pollTick: (() => void) | undefined;

      const handle = watchWithFallback(
        dir,
        (ev, name) => events.push({ ev, name }),
        {
          persistent: false,
          watchImpl: throwingWatch(code),
          every: (fn) => {
            pollTick = fn;
            return () => {
              pollTick = undefined;
            };
          },
          onFallback: (info) => fallbacks.push(info),
        },
      );

      expect(handle.isPolling()).toBe(true);
      expect(fallbacks).toEqual([{ code, path: dir }]);
      expect(pollTick).toBeDefined();

      // Create a file -> detected on poll tick
      const file = join(dir, "hello.txt");
      writeFileSync(file, "v1");
      pollTick?.();
      expect(events).toEqual([{ ev: "rename", name: "hello.txt" }]);

      // Modify the file -> detected on poll tick
      events.length = 0;
      writeFileSync(file, "v2-longer");
      pollTick?.();
      expect(events).toEqual([{ ev: "change", name: "hello.txt" }]);

      // Remove the file -> detected on poll tick
      events.length = 0;
      unlinkSync(file);
      pollTick?.();
      expect(events).toEqual([{ ev: "rename", name: "hello.txt" }]);

      handle.close();
      expect(pollTick).toBeUndefined();
    },
  );

  it.each(["EMFILE", "ENOSPC"] as const)(
    "falls back to polling when fs.watch emits an async %s error event",
    (code) => {
      const dir = makeTempDir("oa-watch-async-");
      const events: Array<{ ev: string; name: string | null }> = [];
      const fallbacks: Array<{ code: string; path: string }> = [];
      let pollTick: (() => void) | undefined;

      const fakeWatcher = Object.assign(new EventEmitter(), {
        close: vi.fn(),
        ref: vi.fn(),
        unref: vi.fn(),
      }) as unknown as FSWatcher;

      const handle = watchWithFallback(
        dir,
        (ev, name) => events.push({ ev, name }),
        {
          persistent: false,
          watchImpl: () => fakeWatcher,
          every: (fn) => {
            pollTick = fn;
            return () => {
              pollTick = undefined;
            };
          },
          onFallback: (info) => fallbacks.push(info),
        },
      );

      expect(handle.isPolling()).toBe(false);
      expect(fallbacks).toEqual([]);

      fakeWatcher.emit("error", errnoError(code, dir));

      expect(handle.isPolling()).toBe(true);
      expect(fakeWatcher.close).toHaveBeenCalledTimes(1);
      expect(fallbacks).toEqual([{ code, path: dir }]);

      writeFileSync(join(dir, "after-async.txt"), "hi");
      pollTick?.();
      expect(events).toEqual([{ ev: "rename", name: "after-async.txt" }]);

      handle.close();
    },
  );

  it("re-throws non-limit sync errors like ENOENT", () => {
    expect(() =>
      watchWithFallback("/nonexistent-3880", () => {}, {
        watchImpl: (p) => {
          throw errnoError("ENOENT", p);
        },
      }),
    ).toThrow(/ENOENT/);
    expect(isWatchLimitError(errnoError("EMFILE", "/tmp"))).toBe(true);
    expect(isWatchLimitError(errnoError("ENOSPC", "/tmp"))).toBe(true);
    expect(isWatchLimitError(errnoError("ENOENT", "/tmp"))).toBe(false);
  });

  it("WatchFallbackTracker logs once even when multiple watchers fall back", () => {
    const logs: string[] = [];
    const tracker = new WatchFallbackTracker((msg) => logs.push(msg));
    tracker.record({ code: "EMFILE", path: "/home/user/.oa-bus" });
    tracker.record({
      code: "EMFILE",
      path: "/home/user/.oa-bus/claude-pending",
    });
    tracker.record({ code: "ENOSPC", path: "/home/user/.codex" });

    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("EMFILE");
    expect(logs[0]).toContain("falling back to polling");
    expect(logs[0]).toContain("sudo sysctl fs.inotify.max_user_instances=1024");
    expect(tracker.state).toEqual({
      code: "EMFILE",
      path: "/home/user/.oa-bus",
    });
  });

  it("probeFsWatch reports EMFILE/ENOSPC and returns undefined otherwise", () => {
    const dir = makeTempDir("oa-probe-");
    expect(probeFsWatch(dir, throwingWatch("EMFILE"))).toBe("EMFILE");
    expect(probeFsWatch(dir, throwingWatch("ENOSPC"))).toBe("ENOSPC");
    expect(
      probeFsWatch(dir, (p) => {
        throw errnoError("ENOENT", p);
      }),
    ).toBeUndefined();
    expect(probeFsWatch(dir)).toBeUndefined();
  });

  it.each(["EMFILE", "ENOSPC"] as const)(
    "daemon starts cleanly, stays healthy in auto-updater self-check, delivers messages, and reports watch_fallback on %s",
    async (code) => {
      const w = switchedHome();
      const pendingDir = join(w.home, "claude-pending");
      mkdirSync(pendingDir, { recursive: true });

      const exit = vi.fn();
      const logs: string[] = [];
      let clock = 1_700_000_000_000;
      const ticks: (() => void)[] = [];
      const tick = () => {
        for (const fn of ticks) fn();
      };
      let drainCount = 0;

      const h = await daemonHarness({
        log: (msg) => logs.push(msg),
        fsWatch: throwingWatch(code),
        watchPollMs: 25,
        deliveredWaitMs: 5_000,
        claude: {
          pendingDir,
          onPendingDrain: () => {
            drainCount++;
          },
        },
        update: {
          defaultHome: true,
          entryFile: w.entry,
          exit,
          every: (fn) => {
            ticks.push(fn);
            return () => {};
          },
          now: () => clock,
          deadlineMs: 60_000,
        },
      });

      // Single clear warning logged once even though both updater and pendingDir fell back.
      const fallbackLogs = logs.filter((m) =>
        m.includes("falling back to polling"),
      );
      expect(fallbackLogs).toHaveLength(1);
      expect(fallbackLogs[0]).toContain(code);
      expect(fallbackLogs[0]).toContain(
        "sudo sysctl fs.inotify.max_user_instances=1024",
      );

      // Complete hub handshake -> auto-updater self-check MUST succeed (not step back).
      h.toDaemon({
        id: "w",
        type: "hello_ok",
        machine_id: "1".repeat(16),
        machine_label: "laptop",
        server_version: "1.1.0",
      });
      await h.quiet();

      clock += 1000;
      tick();

      expect(readPolicy(w.home).pending).toBeUndefined();
      expect(currentVersion(w.home)).toBe("1.1.0");
      expect(readReports(w.home)).toMatchObject([{ event: "updated" }]);
      expect(exit).not.toHaveBeenCalled();

      // IPC status reports watch_fallback for `oa-bus doctor`.
      const st = await daemonStatus({ path: h.socketPath });
      expect(st.watch_fallback).toEqual({
        code,
        path: expect.any(String),
      });

      // Pending directory watcher triggers its callback via polling when a file is created.
      const drainsBefore = drainCount;
      writeFileSync(join(pendingDir, "test-spool.json"), "{}");
      await vi.waitFor(() => expect(drainCount).toBeGreaterThan(drainsBefore));

      // Agents can still connect and send/receive messages while in polling fallback mode.
      const alice = await h.adapter("alice-ref");
      const upA = await h.next("agent_up");
      h.toDaemon({
        id: upA.id,
        type: "agent_ok",
        agent_ref: upA.agent_ref,
        bus_name: "alice",
      });
      await h.quiet();

      const sendPromise = alice.request({
        type: "send",
        to: "bob",
        body: "hello over polling daemon",
      });
      const sentFrame = await h.next("send");
      expect(sentFrame.body).toBe("hello over polling daemon");
      h.toDaemon({
        id: sentFrame.id,
        type: "receipt",
        msg_id: "mmmmmmmmmmmmmmm1",
        state: "pending",
      });
      await h.quiet();
      h.toDaemon({
        id: "u-mmmmmmmmmmmmmmm1",
        type: "receipt_update",
        msg_id: "mmmmmmmmmmmmmmm1",
        state: "delivered",
      });
      const receipt = await sendPromise;
      expect(receipt).toEqual({
        v: 1,
        id: expect.any(String),
        type: "receipt",
        msg_id: "mmmmmmmmmmmmmmm1",
        state: "delivered",
      });
    },
  );
});
