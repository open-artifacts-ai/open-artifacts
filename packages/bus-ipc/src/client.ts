import { connect, type Socket } from "node:net";
import type { AgentWaitingInput, TurnState } from "@oa/bus-protocol";
import {
  ADAPTER_CAPS,
  CLIENT_VERSION,
  DaemonFrame,
  type Hello,
  type LaunchRegisteredReply,
  type RestoreStateReply,
  type StartableKind,
  type StatusReply,
} from "./frames.ts";
import { LineDecoder } from "./lines.ts";
import { WIN_PROC_TIMEOUT_MS, WIN_SNAPSHOT_TIMEOUT_MS } from "./win-process.ts";

/** Only the initial hello waits for native verification. A Windows Codex
 * hello needs CIM, then possibly an active writer scan and its own scan.
 * Socket plugins need one CIM query. A refusal always settles immediately. */
export function helloTimeoutMs(
  kind: Hello["kind"],
  platform = process.platform,
): number {
  if (platform === "win32") {
    if (kind === "codex")
      return WIN_SNAPSHOT_TIMEOUT_MS + 2 * WIN_PROC_TIMEOUT_MS + 2_000;
    if (
      kind === "opencode" ||
      kind === "cyberstrike" ||
      kind === "pi" ||
      kind === "omp" ||
      kind === "hermes" ||
      kind === "openclaw" ||
      kind === "kimi-work" ||
      kind === "kimi-code" ||
      kind === "gemini-cli"
    )
      return WIN_SNAPSHOT_TIMEOUT_MS + 2_000;
  }
  // A cold Codex hello on macOS may need both ps (8 s) and lsof (6 s).
  return platform === "darwin" && kind === "codex" ? 16_000 : 5_000;
}

export type DaemonClient = {
  welcome: Extract<DaemonFrame, { type: "welcome" }>;
  state: "open" | "closed";
  request: (frame: {
    type:
      | "list"
      | "self"
      | "send"
      | "fetch"
      | "set_status"
      | "follow"
      | "unfollow"
      | "following"
      | "propose_reach"
      | "habits"
      | "link_proof";
    id?: string;
    to?: string;
    /** send: the target's namespace (`to_namespace` on the hub wire). */
    namespace?: string;
    /** send: optional replace_key (#3539); supersedes earlier pending mail under the same key. */
    replace_key?: string;
    body?: string;
    msg_id?: string;
    /** set_status: one of STATUS_STATES, and an optional label. */
    state?: string;
    label?: string;
    /** self: also the agent's status, from its hub roster row. */
    row?: true;
    /** follow, unfollow: an artifact id or link. */
    artifact?: string;
    /** propose_reach: the namespaces the agent's role should reach. */
    namespaces?: string[];
    /** link_proof: the sha256 hex of this root's proof (needs the welcome's `link` cap). */
    hash?: string;
    /** link_proof (#3995): optional expected instance origin; daemon binds only if lane hub origin matches. */
    origin?: string;
    instance?: string;
    /** A tool call: the reply carries this agent's late-delivery notices. */
    late?: true;
  }) => Promise<DaemonFrame>;
  /** Confirms a delivery was injected. Fire-and-forget: the daemon sends no reply. */
  ack: (msg_id: string) => void;
  /** Sends a session rename when the welcome listed `rename`. Fire-and-forget. */
  rename?: (name: string, name_chosen?: boolean) => void;
  onDeliver: (
    cb: (frame: Extract<DaemonFrame, { type: "deliver" }>) => void,
  ) => void;
  /** Open Artifacts bus notices (expired or refused mail) the daemon pushes to this session. */
  onNotice: (cb: (text: string) => void) => void;
  /** agy S3, a watcher's connection: the messages to hand to agy. */
  onAgyDeliver: (
    cb: (frame: Extract<DaemonFrame, { type: "agy_deliver" }>) => void,
  ) => void;
  /** agy S3: agy did not take `msg_id`; the daemon may push it again. */
  agyFailed: (msg_id: string) => void;
  /**
   * agy S3: whether agy got `msg_id` is unknown (an earlier hand-off may
   * have reached it); the receipt stays pending, never delivered.
   */
  agyUnknown: (msg_id: string) => void;
  /** Called once when the connection closes, for any reason. */
  onClose: (cb: () => void) => void;
  close: () => void;
};

/** The daemon answered hello with something other than welcome: `reason` is its message. */
export class HelloRefused extends Error {
  readonly frame: DaemonFrame;
  readonly reason: string | undefined;
  constructor(frame: DaemonFrame) {
    super(`daemon refused hello: ${JSON.stringify(frame)}`);
    this.frame = frame;
    this.reason = frame.type === "error" ? frame.message : undefined;
  }
}

export async function connectDaemon(opts: {
  path: string;
  hello: Hello;
  timeoutMs?: number;
  /** A request the daemon has not answered by then rejects. Default 20 s: above the daemon's 10 s hub wait plus its 5 s wait for delivered. */
  requestTimeoutMs?: number;
  /** Receives errors thrown by the onDeliver callback; defaults to console.error. */
  onError?: (e: unknown) => void;
  /**
   * Do not keep the process alive for this connection while it is idle. For
   * an adapter that lives inside a host it must not hold open, such as a
   * one-shot CLI run. The socket is ref'd only while a request is waiting for
   * its answer, so the host cannot exit with a reply owed.
   */
  unref?: boolean;
}): Promise<DaemonClient> {
  const sock: Socket = connect(opts.path);
  if (opts.unref) sock.unref();
  await new Promise<void>((resolve, reject) => {
    sock.once("connect", resolve);
    sock.once("error", reject);
  });
  const decoder = new LineDecoder();
  let state: "open" | "closed" = "open";
  let seq = 0;
  type Waiter = {
    resolve: (f: DaemonFrame) => void;
    reject: (e: Error) => void;
  };
  const pending = new Map<string, Waiter>();
  const waiters: Waiter[] = [];
  type Deliver = Extract<DaemonFrame, { type: "deliver" }>;
  let deliver: ((f: Deliver) => void) | undefined;
  const early: Deliver[] = [];
  let notice: ((text: string) => void) | undefined;
  const earlyNotices: string[] = [];
  type AgyDeliver = Extract<DaemonFrame, { type: "agy_deliver" }>;
  let agyDeliver: ((f: AgyDeliver) => void) | undefined;
  const earlyAgy: AgyDeliver[] = [];
  const closers: (() => void)[] = [];
  let closedOnce = false;
  const report =
    opts.onError ?? ((e: unknown) => console.error("onDeliver threw", e));
  const dispatch = (f: Deliver) => {
    try {
      deliver?.(f);
    } catch (e) {
      report(e);
    }
  };

  /** With `unref`: hold the process only while a request is pending. */
  const holdWhilePending = () => {
    if (!opts.unref || sock.destroyed) return;
    if (pending.size > 0) sock.ref();
    else sock.unref();
  };
  const failAll = (err: Error) => {
    state = "closed";
    for (const w of [...pending.values(), ...waiters.splice(0)]) w.reject(err);
    pending.clear();
    holdWhilePending();
  };

  sock.on("data", (chunk) => {
    try {
      for (const raw of decoder.push(chunk)) {
        const frame = DaemonFrame.parse(raw);
        if (frame.type === "deliver") {
          if (deliver) dispatch(frame);
          else early.push(frame);
          continue;
        }
        if (frame.type === "agy_deliver") {
          if (!agyDeliver) earlyAgy.push(frame);
          else
            try {
              agyDeliver(frame);
            } catch (e) {
              report(e);
            }
          continue;
        }
        if (frame.type === "notice") {
          if (notice) {
            try {
              notice(frame.text);
            } catch (e) {
              report(e);
            }
          } else earlyNotices.push(frame.text);
          continue;
        }
        const waiter = pending.get(frame.id);
        if (waiter) {
          pending.delete(frame.id);
          holdWhilePending();
          waiter.resolve(frame);
          continue;
        }
        waiters.shift()?.resolve(frame);
      }
    } catch (e) {
      failAll(e instanceof Error ? e : new Error(String(e)));
      sock.destroy();
    }
  });
  sock.on("error", (e) => failAll(e));
  sock.on("close", () => {
    failAll(new Error("daemon connection closed"));
    if (closedOnce) return;
    closedOnce = true;
    for (const cb of closers.splice(0)) cb();
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const welcomeRaw = await new Promise<DaemonFrame>((resolve, reject) => {
    waiters.push({ resolve, reject });
    timer = setTimeout(() => {
      reject(new DaemonSilentError("daemon did not answer hello"));
      sock.destroy();
    }, opts.timeoutMs ?? helloTimeoutMs(opts.hello.kind));
    sock.write(`${JSON.stringify(opts.hello)}\n`);
  }).finally(() => clearTimeout(timer));
  if (welcomeRaw.type !== "welcome") {
    sock.destroy();
    throw new HelloRefused(welcomeRaw);
  }
  const welcome = welcomeRaw;

  return {
    welcome,
    get state() {
      return state;
    },
    request: (partial) => {
      if (state === "closed")
        return Promise.reject(new Error("daemon connection closed"));
      const id = partial.id ?? String(++seq);
      return new Promise((resolve, reject) => {
        const ms = opts.requestTimeoutMs ?? 20_000;
        const timer = setTimeout(() => {
          // A late answer for this id is then dropped as unmatched.
          if (pending.delete(id)) {
            holdWhilePending();
            reject(
              new DaemonSilentError(
                `daemon request ${partial.type} timed out after ${ms} ms`,
              ),
            );
          }
        }, ms);
        timer.unref?.();
        const done =
          <A extends unknown[]>(f: (...a: A) => void) =>
          (...a: A) => {
            clearTimeout(timer);
            f(...a);
          };
        pending.set(id, { resolve: done(resolve), reject: done(reject) });
        holdWhilePending();
        sock.write(`${JSON.stringify({ v: 1, ...partial, id })}\n`);
      });
    },
    ack: (msg_id) => {
      if (state === "closed") return;
      sock.write(
        `${JSON.stringify({ v: 1, type: "ack", id: `ack-${++seq}`, msg_id })}\n`,
      );
    },
    rename: (name, name_chosen) => {
      if (state === "closed") return;
      sock.write(
        `${JSON.stringify({
          v: 1,
          type: "rename",
          id: `rename-${++seq}`,
          name,
          ...(name_chosen ? { name_chosen: true } : {}),
        })}\n`,
      );
    },
    onDeliver: (cb) => {
      deliver = cb;
      for (const f of early.splice(0)) dispatch(f);
    },
    onNotice: (cb) => {
      notice = cb;
      for (const t of earlyNotices.splice(0)) cb(t);
    },
    onAgyDeliver: (cb) => {
      agyDeliver = cb;
      for (const f of earlyAgy.splice(0)) cb(f);
    },
    agyFailed: (msg_id) => {
      if (state === "closed") return;
      sock.write(
        `${JSON.stringify({ v: 1, type: "agy_failed", id: `agyf-${++seq}`, msg_id })}\n`,
      );
    },
    agyUnknown: (msg_id) => {
      if (state === "closed") return;
      sock.write(
        `${JSON.stringify({ v: 1, type: "agy_failed", id: `agyf-${++seq}`, msg_id, outcome: "unknown" })}\n`,
      );
    },
    onClose: (cb) => {
      if (closedOnce) cb();
      else closers.push(cb);
    },
    close: () => sock.destroy(),
  };
}

/**
 * The socket took the connection but no usable reply came back: silence,
 * a close, an error frame or garbage. Something listens, so the daemon is
 * running; it is stalled or confused, not missing.
 */
export class DaemonSilentError extends Error {
  override name = "DaemonSilentError";
}

/** Connect errors that mean no daemon listens; any other socket error came after it accepted. */
const NOT_LISTENING = new Set([
  "ENOENT",
  "ECONNREFUSED",
  "ENOTDIR",
  "EACCES",
  "ENOTSOCK",
]);

/** Asks the daemon how it is, without a hello. Rejects if it does not answer in time. */
export function daemonStatus(opts: {
  path: string;
  cwd?: string;
  attachInstance?: string;
  /** #4274: optional hex challenge nonce for Windows named-pipe HMAC proof. */
  nonce?: string;
  timeoutMs?: number;
}): Promise<StatusReply> {
  return new Promise((resolve, reject) => {
    const sock = connect(opts.path);
    const decoder = new LineDecoder();
    const done = (f: () => void) => {
      clearTimeout(timer);
      sock.destroy();
      f();
    };
    const timer = setTimeout(
      () =>
        done(() =>
          reject(new DaemonSilentError("daemon did not answer status")),
        ),
      opts.timeoutMs ?? 2000,
    );
    sock.once("error", (e: NodeJS.ErrnoException) =>
      done(() =>
        reject(
          NOT_LISTENING.has(e.code ?? "")
            ? e
            : new DaemonSilentError(e.message),
        ),
      ),
    );
    sock.once("close", () =>
      done(() => reject(new DaemonSilentError("daemon connection closed"))),
    );
    sock.once("connect", () =>
      sock.write(
        `${JSON.stringify({
          v: 1,
          id: "status",
          type: "status",
          client_version: CLIENT_VERSION,
          caps: [ADAPTER_CAPS.pending],
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(opts.attachInstance
            ? { attach_instance: opts.attachInstance }
            : {}),
          ...(opts.nonce ? { nonce: opts.nonce } : {}),
        })}\n`,
      ),
    );
    sock.on("data", (chunk) => {
      try {
        for (const raw of decoder.push(chunk)) {
          const f = DaemonFrame.parse(raw);
          if (f.type === "status") return done(() => resolve(f));
          if (f.type === "error")
            return done(() =>
              reject(
                new DaemonSilentError(`daemon refused status: ${f.message}`),
              ),
            );
        }
      } catch (e) {
        done(() =>
          reject(
            new DaemonSilentError(e instanceof Error ? e.message : String(e)),
          ),
        );
      }
    });
  });
}

export type LinkProofReply = {
  bound: boolean;
  reason?: string;
  active_instance?: string;
  active_origin?: string;
  target_instance?: string;
  target_origin?: string;
};

/**
 * Tells the daemon `hash` is the proof of the Claude process `pid` (#1822, #3289, #3290).
 * Returns `{ bound, reason? }`. Rejects when the daemon is down, silent, or too
 * old to know the frame; the caller fails open or spools for retry.
 */
export function daemonLinkProofResult(opts: {
  path: string;
  pid: number;
  hash: string;
  /** The instance the proof is for; omitted means main (the frame is then what it always was). */
  instance?: string;
  timeoutMs?: number;
}): Promise<LinkProofReply> {
  return new Promise((resolve, reject) => {
    const sock = connect(opts.path);
    const decoder = new LineDecoder();
    const done = (f: () => void) => {
      clearTimeout(timer);
      sock.destroy();
      f();
    };
    const timer = setTimeout(
      () => done(() => reject(new Error("daemon did not answer link_proof"))),
      opts.timeoutMs ?? 2000,
    );
    sock.once("error", (e) => done(() => reject(e)));
    sock.once("close", () =>
      done(() => reject(new Error("daemon connection closed"))),
    );
    sock.once("connect", () =>
      sock.write(
        `${JSON.stringify({ v: 1, id: "link", type: "link_proof", pid: opts.pid, hash: opts.hash, ...(opts.instance === undefined ? {} : { instance: opts.instance }) })}\n`,
      ),
    );
    sock.on("data", (chunk) => {
      try {
        for (const raw of decoder.push(chunk)) {
          const f = DaemonFrame.parse(raw);
          if (f.type === "link_proofed")
            return done(() =>
              resolve({
                bound: f.bound,
                ...(f.reason === undefined ? {} : { reason: f.reason }),
              }),
            );
          if (f.type === "error")
            return done(() => reject(new Error(f.message)));
        }
      } catch (e) {
        done(() => reject(e instanceof Error ? e : new Error(String(e))));
      }
    });
  });
}

/**
 * Tells the daemon `hash` is the proof of the Claude process `pid` (#1822).
 * True when a live Claude record took it. Rejects when the daemon is down,
 * silent, or too old to know the frame; the caller fails open.
 */
export async function daemonLinkProof(opts: {
  path: string;
  pid: number;
  hash: string;
  /** The instance the proof is for; omitted means main (the frame is then what it always was). */
  instance?: string;
  timeoutMs?: number;
}): Promise<boolean> {
  return (await daemonLinkProofResult(opts)).bound;
}

/**
 * #3043: asks the daemon for the current bus rules without a hello (for the
 * Codex SessionStart hook CLI). Resolves to the rules string or null (opted
 * out); rejects on timeout, error frame, or connection failure.
 */
export function daemonHabits(opts: {
  path: string;
  timeoutMs?: number;
  /** #3393: Codex thread id from SessionStart stdin, nudging discovery. */
  codexThread?: string;
}): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const sock = connect(opts.path);
    const decoder = new LineDecoder();
    const done = (f: () => void) => {
      clearTimeout(timer);
      sock.destroy();
      f();
    };
    const timer = setTimeout(
      () => done(() => reject(new Error("daemon did not answer habits"))),
      opts.timeoutMs ?? 3_000,
    );
    sock.once("error", (e) => done(() => reject(e)));
    sock.once("close", () =>
      done(() => reject(new Error("daemon connection closed"))),
    );
    sock.once("connect", () =>
      sock.write(
        `${JSON.stringify({
          v: 1,
          id: "habits",
          type: "habits",
          ...(opts.codexThread ? { codex_thread: opts.codexThread } : {}),
        })}\n`,
      ),
    );
    sock.on("data", (chunk) => {
      try {
        for (const raw of decoder.push(chunk)) {
          const f = DaemonFrame.parse(raw);
          if (f.type === "habits") return done(() => resolve(f.rules));
          if (f.type === "error")
            return done(() => reject(new Error(f.message)));
        }
      } catch (e) {
        done(() => reject(e instanceof Error ? e : new Error(String(e))));
      }
    });
  });
}

/**
 * #3363: tells the daemon a live agent is waiting on a permission prompt (or
 * cleared it with `waiting: null`), without a hello. True when forwarded.
 */
export function daemonSetWaiting(opts: {
  path: string;
  agentRef: string;
  waiting: AgentWaitingInput | null;
  atMs?: number;
  startTicks?: string;
  timeoutMs?: number;
}): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const sock = connect(opts.path);
    const decoder = new LineDecoder();
    const done = (f: () => void) => {
      clearTimeout(timer);
      sock.destroy();
      f();
    };
    const timer = setTimeout(
      () => done(() => reject(new Error("daemon did not answer set_waiting"))),
      opts.timeoutMs ?? 2000,
    );
    sock.once("error", (e) => done(() => reject(e)));
    sock.once("close", () =>
      done(() => reject(new Error("daemon connection closed"))),
    );
    sock.once("connect", () =>
      sock.write(
        `${JSON.stringify({
          v: 1,
          id: "waiting",
          type: "set_waiting",
          agent_ref: opts.agentRef,
          waiting: opts.waiting,
          ...(opts.atMs !== undefined ? { at_ms: opts.atMs } : {}),
          ...(opts.startTicks !== undefined
            ? { start_ticks: opts.startTicks }
            : {}),
        })}\n`,
      ),
    );
    sock.on("data", (chunk) => {
      try {
        for (const raw of decoder.push(chunk)) {
          const f = DaemonFrame.parse(raw);
          if (f.type === "waiting_set") return done(() => resolve(f.applied));
          if (f.type === "error")
            return done(() => reject(new Error(f.message)));
        }
      } catch (e) {
        done(() => reject(e instanceof Error ? e : new Error(String(e))));
      }
    });
  });
}

/**
 * #4179: tells the daemon a live agent's turn started, goes on, or ended,
 * without a hello. True when taken; an older daemon rejects.
 */
export function daemonSetTurn(opts: {
  path: string;
  agentRef: string;
  state: TurnState;
  atMs?: number;
  startTicks?: string;
  timeoutMs?: number;
}): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const sock = connect(opts.path);
    const decoder = new LineDecoder();
    const done = (f: () => void) => {
      clearTimeout(timer);
      sock.destroy();
      f();
    };
    const timer = setTimeout(
      () => done(() => reject(new Error("daemon did not answer set_turn"))),
      opts.timeoutMs ?? 2000,
    );
    sock.once("error", (e) => done(() => reject(e)));
    sock.once("close", () =>
      done(() => reject(new Error("daemon connection closed"))),
    );
    sock.once("connect", () =>
      sock.write(
        `${JSON.stringify({
          v: 1,
          id: "turn",
          type: "set_turn",
          agent_ref: opts.agentRef,
          state: opts.state,
          ...(opts.atMs !== undefined ? { at_ms: opts.atMs } : {}),
          ...(opts.startTicks !== undefined
            ? { start_ticks: opts.startTicks }
            : {}),
        })}\n`,
      ),
    );
    sock.on("data", (chunk) => {
      try {
        for (const raw of decoder.push(chunk)) {
          const f = DaemonFrame.parse(raw);
          if (f.type === "turn_set") return done(() => resolve(f.applied));
          if (f.type === "error")
            return done(() => reject(new Error(f.message)));
        }
      } catch (e) {
        done(() => reject(e instanceof Error ? e : new Error(String(e))));
      }
    });
  });
}

/**
 * #3530: asks the local daemon for the live count, saved restorable sessions,
 * and existing role names (no hello; local 0600 socket only).
 */
export function daemonRestoreState(opts: {
  path: string;
  cwd?: string;
  timeoutMs?: number;
}): Promise<RestoreStateReply> {
  return new Promise((resolve, reject) => {
    const sock = connect(opts.path);
    const decoder = new LineDecoder();
    const done = (f: () => void) => {
      clearTimeout(timer);
      sock.destroy();
      f();
    };
    const timer = setTimeout(
      () =>
        done(() =>
          reject(new DaemonSilentError("daemon did not answer restore_state")),
        ),
      opts.timeoutMs ?? 3000,
    );
    sock.once("error", (e: NodeJS.ErrnoException) =>
      done(() =>
        reject(
          NOT_LISTENING.has(e.code ?? "")
            ? e
            : new DaemonSilentError(e.message),
        ),
      ),
    );
    sock.once("close", () =>
      done(() => reject(new DaemonSilentError("daemon connection closed"))),
    );
    sock.once("connect", () =>
      sock.write(
        `${JSON.stringify({
          v: 1,
          id: "restore_state",
          type: "restore_state",
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
        })}\n`,
      ),
    );
    sock.on("data", (chunk) => {
      try {
        for (const raw of decoder.push(chunk)) {
          const f = DaemonFrame.parse(raw);
          if (f.type === "restore_state") return done(() => resolve(f));
          if (f.type === "error")
            return done(() =>
              reject(
                new DaemonSilentError(
                  `daemon refused restore_state: ${f.message}`,
                ),
              ),
            );
        }
      } catch (e) {
        done(() =>
          reject(
            new DaemonSilentError(e instanceof Error ? e.message : String(e)),
          ),
        );
      }
    });
  });
}

export type RegisterLaunchResult = Pick<LaunchRegisteredReply, "ok" | "reason">;

/**
 * #3530: registers a short-lived local handover (`replace` or `start`) with
 * the daemon before opening a terminal tab (no hello; local 0600 socket only).
 */
export function daemonRegisterLaunch(opts: {
  path: string;
  mode: "replace" | "start";
  kind: StartableKind;
  roleName: string;
  cwd: string;
  replacesRef?: string;
  timeoutMs?: number;
}): Promise<RegisterLaunchResult> {
  return new Promise((resolve, reject) => {
    const sock = connect(opts.path);
    const decoder = new LineDecoder();
    const done = (f: () => void) => {
      clearTimeout(timer);
      sock.destroy();
      f();
    };
    const timer = setTimeout(
      () =>
        done(() =>
          reject(
            new DaemonSilentError("daemon did not answer register_launch"),
          ),
        ),
      opts.timeoutMs ?? 3000,
    );
    sock.once("error", (e: NodeJS.ErrnoException) =>
      done(() =>
        reject(
          NOT_LISTENING.has(e.code ?? "")
            ? e
            : new DaemonSilentError(e.message),
        ),
      ),
    );
    sock.once("close", () =>
      done(() => reject(new DaemonSilentError("daemon connection closed"))),
    );
    sock.once("connect", () =>
      sock.write(
        `${JSON.stringify({
          v: 1,
          id: "register_launch",
          type: "register_launch",
          mode: opts.mode,
          kind: opts.kind,
          role_name: opts.roleName,
          cwd: opts.cwd,
          ...(opts.replacesRef ? { replaces_ref: opts.replacesRef } : {}),
        })}\n`,
      ),
    );
    sock.on("data", (chunk) => {
      try {
        for (const raw of decoder.push(chunk)) {
          const f = DaemonFrame.parse(raw);
          if (f.type === "launch_registered")
            return done(() =>
              resolve({
                ok: f.ok,
                ...(f.reason === undefined ? {} : { reason: f.reason }),
              }),
            );
          if (f.type === "error")
            return done(() => reject(new Error(f.message)));
        }
      } catch (e) {
        done(() => reject(e instanceof Error ? e : new Error(String(e))));
      }
    });
  });
}

/**
 * #4110: releases a previously registered local launch reservation when the
 * harness spawn fails (no hello; local 0600 socket only).
 */
export function daemonCancelLaunch(opts: {
  path: string;
  mode: "replace" | "start";
  kind: StartableKind;
  roleName: string;
  cwd: string;
  replacesRef?: string;
  timeoutMs?: number;
}): Promise<{ removed: boolean }> {
  return new Promise((resolve, reject) => {
    const sock = connect(opts.path);
    const decoder = new LineDecoder();
    const done = (f: () => void) => {
      clearTimeout(timer);
      sock.destroy();
      f();
    };
    const timer = setTimeout(
      () =>
        done(() =>
          reject(new DaemonSilentError("daemon did not answer cancel_launch")),
        ),
      opts.timeoutMs ?? 3000,
    );
    sock.once("error", (e: NodeJS.ErrnoException) =>
      done(() =>
        reject(
          NOT_LISTENING.has(e.code ?? "")
            ? e
            : new DaemonSilentError(e.message),
        ),
      ),
    );
    sock.once("close", () =>
      done(() => reject(new DaemonSilentError("daemon connection closed"))),
    );
    sock.once("connect", () =>
      sock.write(
        `${JSON.stringify({
          v: 1,
          id: "cancel_launch",
          type: "cancel_launch",
          mode: opts.mode,
          kind: opts.kind,
          role_name: opts.roleName,
          cwd: opts.cwd,
          ...(opts.replacesRef ? { replaces_ref: opts.replacesRef } : {}),
        })}\n`,
      ),
    );
    sock.on("data", (chunk) => {
      try {
        for (const raw of decoder.push(chunk)) {
          const f = DaemonFrame.parse(raw);
          if (f.type === "launch_canceled")
            return done(() => resolve({ removed: f.removed }));
          if (f.type === "error")
            return done(() => reject(new Error(f.message)));
        }
      } catch (e) {
        done(() => reject(e instanceof Error ? e : new Error(String(e))));
      }
    });
  });
}
