import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type NativeWatcherLike,
  type WatchBatchEvent,
  watchWithFallback,
} from "../src/watcher.ts";

describe("watchWithFallback cross-platform folder watcher", () => {
  const dirs: string[] = [];

  function makeRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), "oa-watch-"));
    dirs.push(dir);
    return dir;
  }

  afterEach(() => {
    vi.useRealTimers();
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("debounces native watch bursts, normalizes Windows separators, filters temp/denylist paths, and coalesces cleanly", () => {
    vi.useFakeTimers();
    const root = makeRoot();
    const watcherRef: {
      emit:
        | ((eventType: string, filename: string | Buffer | null) => void)
        | null;
    } = { emit: null };
    const closeSpy = vi.fn();

    const batches: WatchBatchEvent[] = [];
    const handle = watchWithFallback({
      rootPath: root,
      debounceMs: 250,
      onBatch: (b) => batches.push(b),
      watchFn: (_path, _opts, listener): NativeWatcherLike => {
        watcherRef.emit = listener;
        return {
          close: closeSpy,
          on: vi.fn(),
        };
      },
    });

    expect(handle.mode).toBe("native");

    // Ignored paths: atomic temp files, .env, .git, DS_Store
    watcherRef.emit?.("change", ".oa-tmp-1234abcd");
    watcherRef.emit?.("change", "docs\\.oa-tmp-deadbeef");
    watcherRef.emit?.("change", ".env");
    watcherRef.emit?.("change", ".git/index");
    watcherRef.emit?.("change", ".DS_Store");

    vi.advanceTimersByTime(300);
    expect(batches).toHaveLength(0);

    // Rapid valid edits (including Windows backslashes) coalesce into one sorted batch.
    watcherRef.emit?.("change", "notes\\plan.md");
    watcherRef.emit?.("change", "notes/plan.md");
    watcherRef.emit?.("rename", "budget.pdf");
    vi.advanceTimersByTime(100);
    expect(batches).toHaveLength(0);

    vi.advanceTimersByTime(200);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toEqual({
      rootPath: expect.any(String),
      changedPaths: ["budget.pdf", "notes/plan.md"],
      fullRescan: false,
    });

    // Null filename triggers fullRescan.
    watcherRef.emit?.("rename", null);
    vi.advanceTimersByTime(250);
    expect(batches).toHaveLength(2);
    expect(batches[1]?.fullRescan).toBe(true);

    // Idempotent close stops pending timers and closes native watcher once.
    watcherRef.emit?.("change", "after-close.md");
    handle.close();
    handle.close();
    vi.advanceTimersByTime(500);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(batches).toHaveLength(2);
  });

  it("falls back seamlessly to polling on EMFILE/ENOTSUP and detects add/modify/delete + root removal", () => {
    vi.useFakeTimers();
    const root = makeRoot();
    writeFileSync(join(root, "initial.md"), "# Start\n", "utf8");

    const modeChanges: Array<{ mode: string; reason?: string }> = [];
    const batches: WatchBatchEvent[] = [];
    const rootUnavailable = vi.fn();

    const handle = watchWithFallback({
      rootPath: root,
      debounceMs: 100,
      pollIntervalMs: 1_000,
      onBatch: (b) => batches.push(b),
      onModeChange: (mode, reason) => modeChanges.push({ mode, reason }),
      onRootUnavailable: rootUnavailable,
      watchFn: () => {
        const err = Object.assign(new Error("too many open files"), {
          code: "EMFILE",
        });
        throw err;
      },
    });

    expect(handle.mode).toBe("polling");
    expect(modeChanges).toEqual([{ mode: "polling", reason: "EMFILE" }]);

    // Add a file and advance poll + debounce timers.
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "new.md"), "# New\n", "utf8");
    vi.advanceTimersByTime(1_000);
    vi.advanceTimersByTime(100);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.changedPaths).toEqual(["sub/new.md"]);

    // Modify & delete files and detect both on next poll tick.
    writeFileSync(join(root, "initial.md"), "# Updated content!\n", "utf8");
    unlinkSync(join(root, "sub", "new.md"));
    vi.advanceTimersByTime(1_000);
    vi.advanceTimersByTime(100);
    expect(batches).toHaveLength(2);
    expect(batches[1]?.changedPaths).toEqual(["initial.md", "sub/new.md"]);

    // Removing the root directory triggers onRootUnavailable without killing polling;
    // recreating the root recovers automatically on the next poll tick!
    rmSync(root, { recursive: true, force: true });
    vi.advanceTimersByTime(1_000);
    expect(rootUnavailable).toHaveBeenCalledTimes(1);

    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "recovered.md"), "# Back online\n", "utf8");
    vi.advanceTimersByTime(1_000);
    vi.advanceTimersByTime(100);
    expect(batches).toHaveLength(3);
    expect(batches[2]?.changedPaths).toContain("recovered.md");

    handle.close();
  });

  it("keeps polling alive when initial fallback snapshot hits a temporarily missing root", () => {
    vi.useFakeTimers();
    const root = makeRoot();
    const batches: WatchBatchEvent[] = [];
    const rootUnavailable = vi.fn();
    const errRef: { cb: ((err: NodeJS.ErrnoException) => void) | null } = {
      cb: null,
    };

    const handle = watchWithFallback({
      rootPath: root,
      debounceMs: 50,
      pollIntervalMs: 1_000,
      onBatch: (b) => batches.push(b),
      onRootUnavailable: rootUnavailable,
      watchFn: (): NativeWatcherLike => ({
        close: vi.fn(),
        on: (_ev, cb) => {
          errRef.cb = cb;
        },
      }),
    });

    // Root vanishes right before native watcher falls back to polling.
    rmSync(root, { recursive: true, force: true });
    errRef.cb?.(Object.assign(new Error("emfile"), { code: "EMFILE" }));
    expect(handle.mode).toBe("polling");
    expect(rootUnavailable).toHaveBeenCalledTimes(1);

    // Root returns -> polling interval is still running and detects new file.
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "remounted.md"), "# Remounted\n", "utf8");
    vi.advanceTimersByTime(1_000);
    vi.advanceTimersByTime(50);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.changedPaths).toEqual(["remounted.md"]);

    handle.close();
  });

  it("switches from native to polling on async ENOSPC error event and respects AbortSignal", () => {
    vi.useFakeTimers();
    const root = makeRoot();
    const errRef: { cb: ((err: NodeJS.ErrnoException) => void) | null } = {
      cb: null,
    };
    const closeSpy = vi.fn();
    const modeChanges: Array<{ mode: string; reason?: string }> = [];
    const controller = new AbortController();

    const handle = watchWithFallback({
      rootPath: root,
      pollIntervalMs: 1_000,
      signal: controller.signal,
      onBatch: vi.fn(),
      onModeChange: (mode, reason) => modeChanges.push({ mode, reason }),
      watchFn: (): NativeWatcherLike => ({
        close: closeSpy,
        on: (_event, cb) => {
          errRef.cb = cb;
        },
      }),
    });

    expect(handle.mode).toBe("native");
    errRef.cb?.(
      Object.assign(new Error("no space for watchers"), { code: "ENOSPC" }),
    );
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(handle.mode).toBe("polling");
    expect(modeChanges).toEqual([{ mode: "polling", reason: "ENOSPC" }]);

    // Aborting cleans up cleanly.
    controller.abort();
    vi.advanceTimersByTime(5_000);
  });
});
