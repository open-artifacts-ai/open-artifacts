import {
  STREAM_ACTION_RE,
  STREAM_MAX_FRAME_BYTES,
  STREAM_MAX_FRAMES_PER_SEC,
} from "@oa/shared/streams";
import type { AllowedAction } from "./allow.ts";

/**
 * The producer engine of `oa-bus stream` (#3998 Slice 2): forwards the JSON
 * lines a command prints as frames, inside the hub's caps, and runs the
 * allowlisted callbacks a viewer asks for. Everything outside it (the socket,
 * the child processes, the clock, the randomness) comes in through `StreamIo`,
 * so the tests drive it with fakes and fake timers.
 */

/** One frame per this long: 4 a second, under the hub's 5 (STREAM_MAX_FRAMES_PER_SEC), so network jitter cannot bunch a window over the cap. */
export const MIN_FRAME_INTERVAL_MS = Math.ceil(
  1000 / (STREAM_MAX_FRAMES_PER_SEC - 1),
);
export const BACKOFF_BASE_MS = 1000;
export const BACKOFF_MAX_MS = 30_000;
/** A connection that stayed up this long starts the backoff over. */
export const STABLE_MS = 10_000;
export const REPORT_MS = 10_000;
export const ACTION_TIMEOUT_MS = 30_000;
export const MAX_RUNNING_ACTIONS = 2;
/** Bytes of a line kept while waiting for its newline; a longer one is dropped whole. */
const MAX_LINE_CHARS = STREAM_MAX_FRAME_BYTES * 4;
/** Non-JSON and oversize warnings printed one by one before only the summary speaks. */
const WARN_EACH = 10;

export type Conn = { send(text: string): void; close(): void };
export type ConnHandlers = {
  open(): void;
  message(text: string): void;
  close(code: number): void;
  /** The server answered the upgrade with this HTTP status instead of switching. */
  rejected(status: number): void;
  error(message: string): void;
};
export type Child = {
  onStdout(cb: (chunk: string) => void): void;
  onExit(cb: (code: number | null) => void): void;
  kill(): void;
};

export type StreamIo = {
  connect(handlers: ConnHandlers): Conn;
  /** The `--run` command, through the shell: the operator wrote it. */
  spawnRun(): Child;
  /** An allowlisted program, never through a shell. */
  spawnAction(a: {
    argv: string[];
    stdin: string;
    env: Record<string, string>;
  }): Child;
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
  now(): number;
  random(): number;
  /** stderr lines */
  warn(msg: string): void;
  info(msg: string): void;
  /** Calls `cb` on SIGINT or SIGTERM. */
  onTerminate(cb: () => void): void;
};

export type StreamOpts = {
  stream: string;
  allow: Map<string, AllowedAction>;
};

/** Printable ASCII only, short: what a peer sent never reaches a terminal raw. */
const clean = (s: unknown, max = 64): string =>
  String(s)
    .slice(0, max)
    .replace(/[^\x20-\x7e]/g, "?");

export function backoffMs(attempt: number, random: () => number): number {
  const cap = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
  return Math.floor(cap / 2 + random() * (cap / 2));
}

export function runProducer(opts: StreamOpts, io: StreamIo): Promise<number> {
  return new Promise<number>((resolve) => {
    let conn: Conn | null = null;
    let connected = false;
    let ended = false;
    let attempt = 0;
    let reconnectTimer: unknown = null;
    let stableTimer: unknown = null;
    let flushTimer: unknown = null;
    let reportTimer: unknown = null;
    let lastSentAt = Number.NEGATIVE_INFINITY;
    let pending: string | null = null;
    let exitCode: number | null = null;
    let buf = "";
    let skipping = false;
    const running = new Set<Child>();

    const n = {
      sent: 0,
      coalesced: 0,
      offline: 0,
      oversize: 0,
      notJson: 0,
      hubRefused: 0,
      actionsRun: 0,
      actionsRejected: 0,
      reconnects: 0,
    };
    const warned = { notJson: 0, oversize: 0 };

    const child = io.spawnRun();

    const report = (final: boolean) => {
      const parts: string[] = [];
      if (n.coalesced) parts.push(`${n.coalesced} coalesced (rate cap)`);
      if (n.offline) parts.push(`${n.offline} dropped while disconnected`);
      if (n.oversize)
        parts.push(
          `${n.oversize} over ${STREAM_MAX_FRAME_BYTES} bytes dropped`,
        );
      if (n.notJson) parts.push(`${n.notJson} non-JSON lines dropped`);
      if (n.hubRefused) parts.push(`${n.hubRefused} refused by the hub`);
      if (n.actionsRejected)
        parts.push(`${n.actionsRejected} actions rejected`);
      if (parts.length || final)
        io.warn(
          `stream ${opts.stream}: ${n.sent} frames sent${parts.length ? `, ${parts.join(", ")}` : ""}`,
        );
    };

    const armReport = () => {
      reportTimer = io.setTimeout(() => {
        if (ended) return;
        const quiet =
          !n.coalesced &&
          !n.offline &&
          !n.oversize &&
          !n.notJson &&
          !n.hubRefused &&
          !n.actionsRejected;
        if (!quiet) {
          report(false);
          n.coalesced = n.offline = n.oversize = n.notJson = 0;
          n.hubRefused = n.actionsRejected = 0;
        }
        armReport();
      }, REPORT_MS);
    };

    const finalize = (code: number) => {
      if (ended) return;
      ended = true;
      for (const t of [reconnectTimer, stableTimer, flushTimer, reportTimer])
        if (t !== null) io.clearTimeout(t);
      // Never leave the command running with nowhere to send its frames.
      if (exitCode === null) child.kill();
      for (const a of running) a.kill();
      running.clear();
      try {
        conn?.close();
      } catch {
        // already closed
      }
      conn = null;
      report(true);
      resolve(code);
    };

    const sendNow = (text: string) => {
      if (!conn) return;
      try {
        conn.send(text);
      } catch {
        n.offline++;
        return;
      }
      lastSentAt = io.now();
      n.sent++;
    };

    const flush = () => {
      flushTimer = null;
      if (ended) return;
      if (pending !== null && connected) {
        const t = pending;
        pending = null;
        sendNow(t);
      }
      if (exitCode !== null && pending === null) finalize(exitCode);
    };

    const schedule = () => {
      if (flushTimer !== null) return;
      const wait = Math.max(0, lastSentAt + MIN_FRAME_INTERVAL_MS - io.now());
      flushTimer = io.setTimeout(flush, wait);
    };

    const submit = (text: string) => {
      if (!connected) {
        n.offline++;
        return;
      }
      if (pending === null && io.now() - lastSentAt >= MIN_FRAME_INTERVAL_MS) {
        sendNow(text);
        return;
      }
      // One slot, latest wins: the queue never grows.
      if (pending !== null) n.coalesced++;
      pending = text;
      schedule();
    };

    const onLine = (raw: string) => {
      const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
      if (line.trim() === "") return;
      if (Buffer.byteLength(line, "utf8") > STREAM_MAX_FRAME_BYTES) {
        n.oversize++;
        if (warned.oversize++ < WARN_EACH)
          io.warn(
            `stream ${opts.stream}: dropped a line over ${STREAM_MAX_FRAME_BYTES} bytes`,
          );
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        n.notJson++;
        if (warned.notJson++ < WARN_EACH)
          io.warn(
            `stream ${opts.stream}: dropped a non-JSON line: ${clean(line, 60)}`,
          );
        return;
      }
      // The hub reads this shape as a control frame; only the local allowlist counts here.
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed) &&
        (parsed as Record<string, unknown>).type === "allowlist"
      ) {
        n.notJson++;
        io.warn(
          `stream ${opts.stream}: dropped a frame of type "allowlist" (reserved)`,
        );
        return;
      }
      submit(line);
    };

    child.onStdout((chunk) => {
      buf += chunk;
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl === -1) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (skipping) skipping = false;
        else onLine(line);
      }
      if (buf.length > MAX_LINE_CHARS) {
        // A line with no end in sight: drop it whole, keep memory bounded.
        if (!skipping) {
          n.oversize++;
          if (warned.oversize++ < WARN_EACH)
            io.warn(
              `stream ${opts.stream}: dropped a line over ${STREAM_MAX_FRAME_BYTES} bytes`,
            );
        }
        skipping = true;
        buf = "";
      }
    });

    child.onExit((code) => {
      if (buf !== "" && !skipping) onLine(buf);
      buf = "";
      exitCode = code ?? 1;
      if (pending !== null && connected) schedule();
      else finalize(exitCode);
    });

    const handleAction = (msg: Record<string, unknown>) => {
      const id = msg.action;
      if (typeof id !== "string" || !STREAM_ACTION_RE.test(id)) {
        n.actionsRejected++;
        io.warn(
          `stream ${opts.stream}: rejected an action with a bad id: ${clean(id)}`,
        );
        return;
      }
      const entry = opts.allow.get(id);
      if (!entry) {
        n.actionsRejected++;
        io.warn(
          `stream ${opts.stream}: rejected action "${id}": not in the local allowlist`,
        );
        return;
      }
      if (running.size >= MAX_RUNNING_ACTIONS) {
        n.actionsRejected++;
        io.warn(
          `stream ${opts.stream}: skipped action "${id}": ${MAX_RUNNING_ACTIONS} already running`,
        );
        return;
      }
      const actor = typeof msg.actor === "string" ? clean(msg.actor) : "";
      const ts = typeof msg.ts === "number" ? msg.ts : 0;
      // The wire payload reaches the program as data: stdin and env, never an argument or a shell string.
      const a = io.spawnAction({
        argv: entry.argv,
        stdin: `${JSON.stringify({ action: id, actor, ts, stream: opts.stream })}\n`,
        env: {
          OA_STREAM_NAME: opts.stream,
          OA_STREAM_ACTION: id,
          OA_STREAM_ACTOR: actor,
        },
      });
      running.add(a);
      n.actionsRun++;
      io.info(`stream ${opts.stream}: running action "${id}"`);
      const killer = io.setTimeout(() => {
        io.warn(`stream ${opts.stream}: action "${id}" timed out; stopped`);
        a.kill();
      }, ACTION_TIMEOUT_MS);
      a.onExit((code) => {
        io.clearTimeout(killer);
        running.delete(a);
        if (code !== 0)
          io.warn(
            `stream ${opts.stream}: action "${id}" exited with ${code ?? "a signal"}`,
          );
      });
    };

    const onMessage = (text: string) => {
      let msg: unknown;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (typeof msg !== "object" || msg === null) return;
      const m = msg as Record<string, unknown>;
      if (m.type === "action") handleAction(m);
      else if (m.type === "refused") {
        n.hubRefused++;
        if (n.hubRefused <= WARN_EACH)
          io.warn(
            `stream ${opts.stream}: the hub refused a frame: ${clean(m.reason)}`,
          );
      }
    };

    const scheduleReconnect = () => {
      if (ended || reconnectTimer !== null) return;
      const delay = backoffMs(attempt, io.random);
      attempt++;
      n.reconnects++;
      io.info(
        `stream ${opts.stream}: reconnecting in ${Math.round(delay / 1000)}s`,
      );
      reconnectTimer = io.setTimeout(() => {
        reconnectTimer = null;
        open();
      }, delay);
    };

    const lost = () => {
      connected = false;
      conn = null;
      if (stableTimer !== null) {
        io.clearTimeout(stableTimer);
        stableTimer = null;
      }
      pending = null;
      if (flushTimer !== null) {
        io.clearTimeout(flushTimer);
        flushTimer = null;
      }
      // The command already ended and its last frame has nowhere to go.
      if (exitCode !== null) {
        finalize(exitCode);
        return;
      }
      scheduleReconnect();
    };

    const open = () => {
      if (ended) return;
      let me: Conn;
      let done = false;
      const handlers: ConnHandlers = {
        open: () => {
          if (ended) return;
          connected = true;
          conn = me;
          io.info(`stream ${opts.stream}: connected`);
          stableTimer = io.setTimeout(() => {
            stableTimer = null;
            attempt = 0;
          }, STABLE_MS);
        },
        message: onMessage,
        close: (code) => {
          if (done) return;
          done = true;
          // 4403: the hub closed this producer on purpose (access revoked).
          if (code === 4403) {
            io.warn(
              `stream ${opts.stream}: the hub closed this key (access revoked)`,
            );
            finalize(1);
            return;
          }
          if (!ended) io.warn(`stream ${opts.stream}: disconnected (${code})`);
          lost();
        },
        rejected: (status) => {
          if (done) return;
          done = true;
          // A wrong, revoked or out-of-scope key, or a stream the hub does not serve: retrying cannot fix it.
          if (status === 401 || status === 403 || status === 404) {
            io.warn(
              `stream ${opts.stream}: the hub refused this key (HTTP ${status}); check the key, the stream name and that streams are on`,
            );
            finalize(1);
            return;
          }
          io.warn(`stream ${opts.stream}: the hub answered HTTP ${status}`);
          lost();
        },
        error: (message) => {
          io.warn(`stream ${opts.stream}: ${clean(message, 120)}`);
        },
      };
      me = io.connect(handlers);
      conn = me;
    };

    io.onTerminate(() => finalize(130));
    armReport();
    open();
  });
}
