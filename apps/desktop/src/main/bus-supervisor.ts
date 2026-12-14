import { spawn } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  ftruncateSync,
  openSync,
  readSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { type BusSpawnSpec, buildBusSpawnSpec } from "@oa/desktop-core";
import { checkedFile, privateDirectory } from "./bus-profile.ts";

export type BusSupervisorState = "stopped" | "running" | "starting" | "error";

export interface BusChildHandle {
  readonly pid?: number;
  readonly stderr?: NodeJS.ReadableStream | null;
  on(
    event: "exit",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
  unref(): void;
}

export interface BusSupervisorStatus {
  readonly state: BusSupervisorState;
  readonly pid: number | null;
  readonly restarts: number;
  readonly lastExitCode: number | null;
  readonly lastError: string | null;
}

export interface BusSupervisorOptions {
  execPath: string;
  resourcesDir: string;
  entryRelPath?: string;
  busHome: string;
  args?: readonly string[];
  platform?: NodeJS.Platform;
  parentEnv?: Record<string, string | undefined>;
  maxRestarts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  stableMs?: number;
  stopKillTimeoutMs?: number;
  now?: () => number;
  scheduleTimer?: (fn: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  spawnFn?: (spec: BusSpawnSpec) => BusChildHandle;
}

export interface BusSupervisor {
  start(validateIdentity?: () => boolean): void;
  onUnexpectedExit?(callback: () => void): void;
  stop(): void | Promise<void>;
  getStatus(): BusSupervisorStatus;
}

const DEFAULT_MAX_RESTARTS = 5;
const DEFAULT_BASE_BACKOFF_MS = 1_000;
const DEFAULT_MAX_BACKOFF_MS = 30_000;
const DEFAULT_STABLE_MS = 30_000;
const DEFAULT_STOP_KILL_TIMEOUT_MS = 5_000;

const LOG_LIMIT = 64 * 1024;

export function safeDiagnostic(text: string) {
  return text
    .replace(
      /(?:oa_(?:machine|pat|key|token|oauth|session)_|bearer\s+)[^\s"']*/gi,
      "[redacted]",
    )
    .replace(/(https?:\/\/)[^/\s]+@/g, "$1[redacted]@")
    .replace(
      /([?&](?:access_token|token|secret|code)=)[^&\s"']+/gi,
      "$1[redacted]",
    );
}

// stderr chunks can split a credential anywhere. Redact only complete
// lines and discard the remainder of an oversized, possibly secret line.
function captureStderr(home: string, stream: NodeJS.ReadableStream) {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  let truncated = false;
  const consume = (data: string) => {
    let output = "";
    const lines = data.split("\n");
    for (const [i, line] of lines.entries()) {
      if (!truncated) {
        if (pending.length + line.length > LOG_LIMIT) {
          truncated = true;
          pending = "[oversized diagnostic omitted]";
        } else pending += line;
      }
      if (i !== lines.length - 1) {
        output += `${pending}\n`;
        pending = "";
        truncated = false;
      }
    }
    if (output) logStderr(home, output);
  };
  stream.on("data", (chunk) =>
    consume(typeof chunk === "string" ? chunk : decoder.write(chunk)),
  );
  stream.on("end", () => {
    consume(decoder.end());
    if (pending) logStderr(home, `${pending}\n`);
  });
  stream.on("error", () =>
    logStderr(home, "Daemon diagnostics unavailable.\n"),
  );
}

// Keep the last 64 KiB in one private, non-linked file. Failures to log
// must not bring down the supervisor or stop draining the child's pipe.
function logStderr(home: string, data: Buffer | string) {
  try {
    privateDirectory(home);
    const dir = join(home, "logs");
    privateDirectory(dir);
    const path = join(dir, "desktop-bus.log");
    const old = checkedFile(path);
    const fd = openSync(
      path,
      constants.O_RDWR |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0) |
        (old ? 0 : constants.O_CREAT | constants.O_EXCL),
      0o600,
    );
    try {
      const file = fstatSync(fd);
      if (
        !file.isFile() ||
        file.nlink !== 1 ||
        (old && (old.ino !== file.ino || old.dev !== file.dev))
      )
        return;
      const bytes = Buffer.from(safeDiagnostic(String(data))).subarray(
        -LOG_LIMIT,
      );
      if (file.size + bytes.length <= LOG_LIMIT) {
        writeSync(fd, bytes, 0, bytes.length, file.size);
      } else {
        const keep = Math.min(LOG_LIMIT >> 1, LOG_LIMIT - bytes.length);
        const tail = Buffer.alloc(keep);
        readSync(fd, tail, 0, keep, file.size - keep);
        ftruncateSync(fd);
        writeSync(fd, tail);
        writeSync(fd, bytes);
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    /* Do not expose local paths or server diagnostics in chrome. */
  }
}

function defaultSpawn(spec: BusSpawnSpec): BusChildHandle {
  return spawn(spec.command, [...spec.args], {
    env: spec.env,
    detached: spec.detached,
    stdio: spec.stdio,
    windowsHide: spec.windowsHide,
  });
}

/**
 * Supervises the detached bundled `oa-bus` daemon launched via `ELECTRON_RUN_AS_NODE=1`.
 * Re-validates binary containment and sanitized environment on every start, applies capped
 * exponential backoff on unexpected exits, and signals only its owned child on stop.
 */
export function createBusSupervisor(opts: BusSupervisorOptions): BusSupervisor {
  const maxRestarts = opts.maxRestarts ?? DEFAULT_MAX_RESTARTS;
  const baseBackoffMs = opts.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const maxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
  const stableMs = opts.stableMs ?? DEFAULT_STABLE_MS;
  const stopKillTimeoutMs =
    opts.stopKillTimeoutMs ?? DEFAULT_STOP_KILL_TIMEOUT_MS;
  const now = opts.now ?? Date.now;
  const schedule = opts.scheduleTimer ?? setTimeout;
  const clear =
    opts.clearTimer ??
    ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const spawnFn = opts.spawnFn ?? defaultSpawn;

  let state: BusSupervisorState = "stopped";
  let child: BusChildHandle | null = null;
  const pendingKillTimers = new Map<BusChildHandle, unknown>();
  const pendingStops = new Map<BusChildHandle, () => void>();
  const stoppingChildren = new Set<BusChildHandle>();
  let restarts = 0;
  let startedAt = 0;
  let lastExitCode: number | null = null;
  let lastError: string | null = null;
  let backoffTimer: unknown;
  let stopping = false;
  let validateIdentity: (() => boolean) | undefined;
  let onExit = () => {};

  const clearBackoff = (): void => {
    if (backoffTimer !== undefined) {
      clear(backoffTimer);
      backoffTimer = undefined;
    }
  };

  const clearPendingKill = (target: BusChildHandle): void => {
    const handle = pendingKillTimers.get(target);
    if (handle !== undefined) {
      clear(handle);
      pendingKillTimers.delete(target);
    }
    stoppingChildren.delete(target);
    pendingStops.get(target)?.();
    pendingStops.delete(target);
  };

  const launch = (): void => {
    if (stopping) return;
    clearBackoff();
    let spawned: BusChildHandle;
    try {
      if (validateIdentity && !validateIdentity())
        throw new Error("Machine changed");
      // Always re-run containment + env sanitization before every spawn.
      const spec = buildBusSpawnSpec({
        execPath: opts.execPath,
        resourcesDir: opts.resourcesDir,
        entryRelPath: opts.entryRelPath,
        busHome: opts.busHome,
        args: opts.args,
        platform: opts.platform ?? process.platform,
        parentEnv: opts.parentEnv ?? process.env,
      });

      spawned = spawnFn(spec);
      if (spawned.stderr) captureStderr(opts.busHome, spawned.stderr);
      spawned.unref();
    } catch {
      child = null;
      state = "error";
      lastError = "Could not launch the bundled bus.";
      onExit();
      return;
    }

    child = spawned;
    startedAt = now();
    state = "running";
    lastError = null;

    const handleCrash = (code: number | null, errMsg: string | null): void => {
      if (child !== spawned) return;
      child = null;
      lastExitCode = code;
      if (errMsg) lastError = errMsg;
      if (stopping) {
        state = "stopped";
        return;
      }

      if (now() - startedAt >= stableMs) {
        restarts = 0;
      }

      if (restarts >= maxRestarts) {
        lastError = "Bus restart limit reached.";
        state = "error";
        onExit();
        return;
      }

      const delayMs = Math.min(maxBackoffMs, baseBackoffMs * 2 ** restarts);
      restarts++;
      state = "starting";
      backoffTimer = schedule(() => {
        backoffTimer = undefined;
        launch();
      }, delayMs);
      onExit();
    };

    spawned.on("exit", (code) => {
      clearPendingKill(spawned);
      handleCrash(code, null);
    });
    spawned.on("error", () => {
      if (child !== spawned) return;
      lastError = "Bus process error.";
      // Only treat 'error' as terminal when spawn never produced a pid (no 'exit' will follow).
      if (spawned.pid === undefined) {
        handleCrash(null, lastError);
      }
    });
  };

  return {
    onUnexpectedExit(fn) {
      onExit = fn;
    },
    start(check): void {
      if (state === "running" || state === "starting") return;
      validateIdentity = check;
      stopping = false;
      restarts = 0;
      lastExitCode = null;
      lastError = null;
      launch();
    },

    stop() {
      stopping = true;
      clearBackoff();
      const active = child;
      child = null;
      state = "stopped";
      if (active) {
        const stopped = new Promise<void>((resolve) =>
          pendingStops.set(active, resolve),
        );
        stoppingChildren.add(active);
        try {
          active.kill("SIGTERM");
        } catch {
          // Process already exited.
          clearPendingKill(active);
          return;
        }
        if (stoppingChildren.has(active)) {
          const handle = schedule(() => {
            pendingKillTimers.delete(active);
            if (!stoppingChildren.has(active)) return;
            clearPendingKill(active);
            try {
              active.kill("SIGKILL");
            } catch {
              // Process already exited.
            }
          }, stopKillTimeoutMs);
          pendingKillTimers.set(active, handle);
        }
        return stopped;
      }
    },

    getStatus(): BusSupervisorStatus {
      return {
        state,
        pid: child?.pid ?? null,
        restarts,
        lastExitCode,
        lastError,
      };
    },
  };
}
