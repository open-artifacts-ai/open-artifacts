import {
  type FSWatcher,
  lstatSync,
  watch as nodeWatch,
  readdirSync,
  statSync,
  type WatchListener,
} from "node:fs";
import { basename, join } from "node:path";

export type WatchLimitCode = "EMFILE" | "ENOSPC";

export type WatchFallbackInfo = {
  code: WatchLimitCode;
  path: string;
};

export type WatchFn = (
  filename: string,
  options: { persistent?: boolean },
  listener: WatchListener<string>,
) => FSWatcher;

export type WatchHandle = {
  close: () => void;
  unref: () => void;
  /** True once this watcher has fallen back to polling due to EMFILE/ENOSPC. */
  isPolling: () => boolean;
};

export type WatchFallbackOptions = {
  persistent?: boolean;
  /** Poll interval (ms) when falling back to polling. Default 1000 ms. */
  pollMs?: number;
  /** Injectable fs.watch implementation (tests). */
  watchImpl?: WatchFn;
  /** Injectable interval scheduler (tests). */
  every?: (fn: () => void, ms: number) => () => void;
  /** Called if fs.watch fails with EMFILE or ENOSPC (sync throw or async error). */
  onFallback?: (info: WatchFallbackInfo) => void;
  /** Called for non-limit async watcher errors (e.g. ENOENT, EACCES). */
  onError?: (error: Error) => void;
};

export const DEFAULT_WATCH_POLL_MS = 1_000;

/**
 * True when an error indicates exhausted OS file-watch resources (Linux inotify
 * `max_user_instances` -> EMFILE, `max_user_watches` -> ENOSPC).
 */
export function isWatchLimitError(
  err: unknown,
): err is NodeJS.ErrnoException & { code: WatchLimitCode } {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return code === "EMFILE" || code === "ENOSPC";
}

/**
 * Tracks whether any watcher in the daemon has fallen back to polling, logging
 * a single clear warning once per daemon lifetime (#3880).
 */
export class WatchFallbackTracker {
  private first: WatchFallbackInfo | undefined;
  private readonly log: (msg: string) => void;

  constructor(log: (msg: string) => void) {
    this.log = log;
  }

  record(info: WatchFallbackInfo): void {
    if (this.first !== undefined) return;
    this.first = info;
    const hint =
      info.code === "EMFILE"
        ? "inotify instances exhausted (run: sudo sysctl fs.inotify.max_user_instances=1024)"
        : "inotify watch limit reached (run: sudo sysctl fs.inotify.max_user_instances=1024)";
    this.log(
      `fs.watch failed on '${info.path}' (${info.code}: ${hint}); falling back to polling`,
    );
  }

  get state(): WatchFallbackInfo | undefined {
    return this.first;
  }
}

type PollSnapshot =
  | { kind: "missing" }
  | { kind: "file"; sig: string }
  | { kind: "dir"; entries: Map<string, string> };

function entrySig(fullPath: string): string {
  try {
    const st = lstatSync(fullPath);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    return "";
  }
}

function takeSnapshot(target: string): PollSnapshot {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(target);
  } catch {
    return { kind: "missing" };
  }
  if (!st.isDirectory()) {
    return { kind: "file", sig: `${st.mtimeMs}:${st.size}:${st.ino}` };
  }
  const entries = new Map<string, string>();
  try {
    for (const name of readdirSync(target)) {
      entries.set(name, entrySig(join(target, name)));
    }
  } catch {
    return { kind: "missing" };
  }
  return { kind: "dir", entries };
}

function diffSnapshots(
  target: string,
  prev: PollSnapshot,
  next: PollSnapshot,
  listener: (eventType: "rename" | "change", filename: string | null) => void,
): void {
  if (prev.kind === "dir" && next.kind === "dir") {
    for (const [name, sig] of next.entries) {
      const old = prev.entries.get(name);
      if (old === undefined) listener("rename", name);
      else if (old !== sig) listener("change", name);
    }
    for (const name of prev.entries.keys()) {
      if (!next.entries.has(name)) listener("rename", name);
    }
    return;
  }
  if (prev.kind === "file" && next.kind === "file") {
    if (prev.sig !== next.sig) listener("change", basename(target));
    return;
  }
  if (prev.kind !== next.kind) {
    listener("rename", basename(target));
  }
}

const defaultWatch: WatchFn = (filename, options, listener) =>
  nodeWatch(filename, options, listener);

/**
 * Watches a file or directory using `fs.watch`, falling back to periodic
 * polling if `fs.watch` fails with `EMFILE` or `ENOSPC` — either synchronously
 * on attach or asynchronously via an `'error'` event on the watcher (#3880).
 *
 * Non-limit sync errors (such as `ENOENT` or `EACCES`) are re-thrown so callers
 * can handle missing paths as before.
 */
export function watchWithFallback(
  target: string,
  listener: (eventType: "rename" | "change", filename: string | null) => void,
  opts: WatchFallbackOptions = {},
): WatchHandle {
  const watchImpl = opts.watchImpl ?? defaultWatch;
  const persistent = opts.persistent ?? true;
  const pollMs = opts.pollMs ?? DEFAULT_WATCH_POLL_MS;

  let closed = false;
  let unrefed = !persistent;
  let polling = false;
  let watcher: FSWatcher | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let stopPoll: (() => void) | undefined;

  const startPolling = (code: WatchLimitCode): void => {
    if (closed || polling) return;
    polling = true;
    if (watcher) {
      try {
        watcher.close();
      } catch {}
      watcher = undefined;
    }
    opts.onFallback?.({ code, path: target });

    let prev = takeSnapshot(target);
    const tick = () => {
      if (closed) return;
      const next = takeSnapshot(target);
      const before = prev;
      prev = next;
      diffSnapshots(target, before, next, (ev, name) => {
        if (!closed) listener(ev, name);
      });
    };

    if (opts.every) {
      stopPoll = opts.every(tick, pollMs);
    } else {
      pollTimer = setInterval(tick, pollMs);
      if (unrefed) pollTimer.unref?.();
      stopPoll = () => {
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = undefined;
        }
      };
    }
  };

  try {
    const w = watchImpl(target, { persistent }, (ev, name) => {
      if (closed || polling) return;
      listener(
        ev === "rename" ? "rename" : "change",
        typeof name === "string" ? name : null,
      );
    });
    watcher = w;
    w.on("error", (err: Error) => {
      if (closed) return;
      if (isWatchLimitError(err)) {
        startPolling(err.code);
        return;
      }
      opts.onError?.(err);
    });
  } catch (err) {
    if (isWatchLimitError(err)) {
      startPolling(err.code);
    } else {
      throw err;
    }
  }

  return {
    close() {
      if (closed) return;
      closed = true;
      if (watcher) {
        try {
          watcher.close();
        } catch {}
        watcher = undefined;
      }
      if (stopPoll) {
        stopPoll();
        stopPoll = undefined;
      }
    },
    unref() {
      unrefed = true;
      if (
        watcher &&
        "unref" in watcher &&
        typeof watcher.unref === "function"
      ) {
        watcher.unref();
      }
      pollTimer?.unref?.();
    },
    isPolling() {
      return polling;
    },
  };
}

/**
 * Probes whether `fs.watch` can allocate a watcher on `dir` right now.
 * Returns the limit error code (`EMFILE` or `ENOSPC`) if exhausted, else `undefined`.
 */
export function probeFsWatch(
  dir: string,
  watchImpl: WatchFn = defaultWatch,
): WatchLimitCode | undefined {
  let w: FSWatcher | undefined;
  try {
    w = watchImpl(dir, { persistent: false }, () => {});
    w.on("error", () => {});
    return undefined;
  } catch (err) {
    if (isWatchLimitError(err)) return err.code;
    return undefined;
  } finally {
    if (w) {
      try {
        w.close();
      } catch {}
    }
  }
}
