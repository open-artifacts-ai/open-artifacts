import { lstatSync, readdirSync, realpathSync, watch } from "node:fs";
import { join } from "node:path";
import { ATOMIC_TEMP_PREFIX } from "./atomic-write.ts";
import { isStrictlyInside } from "./path-utils.ts";
import {
  classifyLocalPath,
  DEFAULT_MAX_SCAN_DEPTH,
  DEFAULT_MAX_SCAN_ENTRIES,
  LocalSafetyError,
  parseSafeRelativeSegments,
} from "./safety.ts";

export type WatcherMode = "native" | "polling";

export interface WatchBatchEvent {
  readonly rootPath: string;
  readonly changedPaths: readonly string[];
  readonly fullRescan: boolean;
}

export interface NativeWatcherLike {
  close(): void;
  on(event: "error", cb: (err: NodeJS.ErrnoException) => void): void;
}

export type WatchFn = (
  path: string,
  opts: { recursive: boolean; persistent: boolean },
  listener: (eventType: string, filename: string | Buffer | null) => void,
) => NativeWatcherLike;

export interface WatchFolderOptions {
  readonly rootPath: string;
  readonly debounceMs?: number;
  readonly pollIntervalMs?: number;
  readonly platform?: NodeJS.Platform;
  readonly onBatch: (event: WatchBatchEvent) => void;
  readonly onModeChange?: (mode: WatcherMode, reason?: string) => void;
  readonly onRootUnavailable?: (error: Error) => void;
  readonly signal?: AbortSignal;
  readonly watchFn?: WatchFn;
  readonly scheduleTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
  readonly scheduleInterval?: (fn: () => void, ms: number) => unknown;
  readonly clearIntervalFn?: (handle: unknown) => void;
}

export interface FolderWatchHandle {
  readonly mode: WatcherMode;
  close(): void;
}

export const DEFAULT_WATCH_DEBOUNCE_MS = 250;
export const DEFAULT_WATCH_POLL_INTERVAL_MS = 3_000;
const MAX_COALESCED_PATHS = 200;

const FALLBACK_ERROR_CODES = new Set([
  "EMFILE",
  "ENOSPC",
  "ENOTSUP",
  "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
  "EPERM",
]);

function isFallbackError(err: unknown): string | null {
  if (!err || typeof err !== "object") return null;
  const code = (err as NodeJS.ErrnoException).code;
  if (typeof code === "string" && FALLBACK_ERROR_CODES.has(code)) {
    return code;
  }
  return null;
}

function isAtomicTempPath(relPath: string): boolean {
  const parts = relPath.split("/");
  const base = parts[parts.length - 1] ?? "";
  return base.startsWith(ATOMIC_TEMP_PREFIX);
}

/**
 * Fast stat-only recursive fingerprint walker for polling mode (`size:mtimeMs` without
 * reading or hashing every file on every 3-second tick).
 */
function takeFastStatFingerprints(
  rootReal: string,
  platform?: NodeJS.Platform,
): Map<string, string> {
  const rootStat = lstatSync(rootReal);
  if (!rootStat.isDirectory()) {
    throw new LocalSafetyError(
      "non_regular_file",
      `Synced folder root is unavailable: ${rootReal}`,
    );
  }
  const map = new Map<string, string>();
  let visited = 0;

  const walk = (dirPath: string, prefix: string, depth: number): void => {
    if (depth > DEFAULT_MAX_SCAN_DEPTH || visited >= DEFAULT_MAX_SCAN_ENTRIES) {
      return;
    }
    const entries = readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (visited >= DEFAULT_MAX_SCAN_ENTRIES) return;
      visited += 1;
      const name = entry.name;
      if (name.startsWith(ATOMIC_TEMP_PREFIX)) continue;
      const relPath = prefix ? `${prefix}/${name}` : name;
      const fullPath = join(dirPath, name);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (name.startsWith(".") || name === "node_modules") continue;
        let realChild: string;
        try {
          realChild = realpathSync.native(fullPath);
        } catch {
          continue;
        }
        if (!isStrictlyInside(rootReal, realChild)) continue;
        walk(realChild, relPath, depth + 1);
        continue;
      }
      if (!st.isFile()) continue;
      const classified = classifyLocalPath(relPath, { platform });
      if (!classified.allowed) continue;
      map.set(relPath, `${st.size}:${st.mtimeMs}:${st.ino}`);
    }
  };

  walk(rootReal, "", 0);
  return map;
}

/**
 * Watches a synced local folder recursively with native `fs.watch` and seamless
 * automatic fallback to stat-only polling on `EMFILE`/`ENOSPC`/`ENOTSUP`/`EPERM`.
 */
export function watchWithFallback(opts: WatchFolderOptions): FolderWatchHandle {
  const debounceMs = opts.debounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS;
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_WATCH_POLL_INTERVAL_MS;
  const scheduleTimer = opts.scheduleTimer ?? setTimeout;
  const clearTimer =
    opts.clearTimer ??
    ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const scheduleInterval = opts.scheduleInterval ?? setInterval;
  const clearIntervalFn =
    opts.clearIntervalFn ??
    ((h: unknown) => clearInterval(h as ReturnType<typeof setInterval>));
  const watchFn: WatchFn =
    opts.watchFn ??
    ((p, o, listener) =>
      watch(p, o, listener as (ev: string, fn: string | null) => void));

  let rootReal: string;
  try {
    const st = lstatSync(opts.rootPath);
    if (!st.isDirectory()) {
      throw new LocalSafetyError(
        "non_regular_file",
        `Synced root is not a directory: ${opts.rootPath}`,
      );
    }
    rootReal = realpathSync.native(opts.rootPath);
  } catch (err) {
    if (err instanceof LocalSafetyError) throw err;
    throw new LocalSafetyError(
      "non_regular_file",
      `Synced folder root is unavailable: ${opts.rootPath}`,
    );
  }

  let closed = false;
  let currentMode: WatcherMode = "native";
  let nativeWatcher: NativeWatcherLike | null = null;
  let pollHandle: unknown;
  let debounceHandle: unknown;
  let pendingFullRescan = false;
  const pendingPaths = new Set<string>();
  let lastPollSnapshot: Map<string, string> | null = null;

  const flushBatch = (): void => {
    debounceHandle = undefined;
    if (closed) return;
    if (!pendingFullRescan && pendingPaths.size === 0) return;
    const changedPaths = [...pendingPaths].sort();
    const fullRescan = pendingFullRescan;
    pendingPaths.clear();
    pendingFullRescan = false;
    opts.onBatch({
      rootPath: rootReal,
      changedPaths,
      fullRescan,
    });
  };

  const scheduleFlush = (): void => {
    if (closed) return;
    if (debounceHandle !== undefined) {
      clearTimer(debounceHandle);
    }
    debounceHandle = scheduleTimer(flushBatch, debounceMs);
  };

  const queueRelativePath = (raw: string | Buffer | null): void => {
    if (closed) return;
    if (raw === null) {
      pendingFullRescan = true;
      scheduleFlush();
      return;
    }
    const text = (typeof raw === "string" ? raw : raw.toString("utf8"))
      .replace(/\\/g, "/")
      .replace(/^\/+/, "");
    if (!text) {
      pendingFullRescan = true;
      scheduleFlush();
      return;
    }
    if (isAtomicTempPath(text)) return;

    const segments = parseSafeRelativeSegments(text, {
      platform: opts.platform,
    });
    if (!segments) return;
    const normalized = segments.join("/");
    if (isAtomicTempPath(normalized)) return;

    const classified = classifyLocalPath(normalized, {
      platform: opts.platform,
    });
    if (!classified.allowed) return;

    if (pendingPaths.size >= MAX_COALESCED_PATHS) {
      pendingFullRescan = true;
    } else {
      pendingPaths.add(normalized);
    }
    scheduleFlush();
  };

  const startPolling = (reason?: string): void => {
    if (closed) return;
    if (nativeWatcher) {
      try {
        nativeWatcher.close();
      } catch {
        // Ignore close errors while falling back.
      }
      nativeWatcher = null;
    }
    currentMode = "polling";
    opts.onModeChange?.("polling", reason);

    try {
      lastPollSnapshot = takeFastStatFingerprints(rootReal, opts.platform);
    } catch (err) {
      // Do NOT bail out: keep polling interval alive so volume remounts recover automatically.
      lastPollSnapshot = new Map();
      opts.onRootUnavailable?.(
        err instanceof Error ? err : new Error(String(err)),
      );
    }

    if (pollHandle !== undefined) {
      clearIntervalFn(pollHandle);
    }
    pollHandle = scheduleInterval(() => {
      if (closed) return;
      let next: Map<string, string>;
      try {
        next = takeFastStatFingerprints(rootReal, opts.platform);
      } catch (err) {
        opts.onRootUnavailable?.(
          err instanceof Error ? err : new Error(String(err)),
        );
        return;
      }

      const prev = lastPollSnapshot ?? new Map<string, string>();
      for (const [relPath, fp] of next.entries()) {
        if (prev.get(relPath) !== fp) {
          queueRelativePath(relPath);
        }
      }
      for (const relPath of prev.keys()) {
        if (!next.has(relPath)) {
          queueRelativePath(relPath);
        }
      }
      lastPollSnapshot = next;
    }, pollIntervalMs);
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (debounceHandle !== undefined) {
      clearTimer(debounceHandle);
      debounceHandle = undefined;
    }
    if (pollHandle !== undefined) {
      clearIntervalFn(pollHandle);
      pollHandle = undefined;
    }
    if (nativeWatcher) {
      try {
        nativeWatcher.close();
      } catch {
        // Ignore close errors.
      }
      nativeWatcher = null;
    }
    pendingPaths.clear();
    pendingFullRescan = false;
    opts.signal?.removeEventListener("abort", close);
  };

  if (opts.signal?.aborted) {
    closed = true;
    return {
      get mode() {
        return currentMode;
      },
      close,
    };
  }
  opts.signal?.addEventListener("abort", close, { once: true });

  try {
    const watcher = watchFn(
      rootReal,
      { recursive: true, persistent: false },
      (_eventType, filename) => {
        queueRelativePath(filename);
      },
    );
    nativeWatcher = watcher;
    watcher.on("error", (err) => {
      if (closed) return;
      const code = isFallbackError(err);
      if (code) {
        startPolling(code);
        return;
      }
      opts.onRootUnavailable?.(err);
    });
  } catch (err) {
    const code = isFallbackError(err);
    if (code) {
      startPolling(code);
    } else {
      close();
      throw err;
    }
  }

  return {
    get mode() {
      return currentMode;
    },
    close,
  };
}
