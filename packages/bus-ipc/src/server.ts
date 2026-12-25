import { randomBytes } from "node:crypto";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname } from "node:path";
import { daemonStatus } from "./client.ts";
import {
  AdapterFrame,
  CancelLaunchRequest,
  type DaemonFrame,
  Habits,
  type HabitsRequest,
  type Hello,
  type LaunchCanceledReply,
  type LaunchRegisteredReply,
  LinkProofRequest,
  MAX_BODY_BYTES,
  RegisterLaunchRequest,
  type RestoreStateReply,
  RestoreStateRequest,
  SetTurnRequest,
  SetWaitingRequest,
  type StatusReply,
  StatusRequest,
} from "./frames.ts";
import { FrameTooLarge, LineDecoder } from "./lines.ts";
import {
  computePipeStatusProof,
  readPipeSecret,
  rotatePipeSecret,
  verifyPipeStatusProof,
  windowsDaemonPipePath,
} from "./pipe-secret.ts";
import {
  isValidPid,
  winCurrentUserSid,
  winProcessOwnerSid,
} from "./win-process.ts";

/** A daemon frame without the envelope the server fills in; distributes over the union. */
export type Unframed<T = DaemonFrame> = T extends unknown
  ? Omit<T, "v" | "id">
  : never;

export type HelloResult = {
  bus_name: string;
  namespace: string;
  global: boolean;
  /** ADAPTER_CAPS this daemon accepts; sent only to an adapter that listed `rename`. */
  caps?: string[];
  /** #1608: a pi-like ref's binding token, issued in the welcome. */
  bind_token?: string;
};
export type ServeOptions = {
  path: string;
  /**
   * Bus home directory for Windows named-pipe secret rotation (#2792, #4274).
   * When set on `win32` (or when `path` is a Windows named pipe), `serveDaemon`
   * probes any existing pipe derived from `<pipeHome>/pipe-secret`; if no live
   * daemon answers, it atomically rotates `<pipeHome>/pipe-secret` to a fresh
   * 32-byte random secret and listens on the newly derived pipe path.
   */
  pipeHome?: string;
  /** Optional explicit pipe secret used to sign `status` proofs when `pipeHome` is not rotated. */
  pipeSecret?: string;
  /** Optional custom liveness probe (overridden by `io.probe` in tests). */
  probe?: (path: string, pipeSecret?: string) => Promise<boolean>;
  /**
   * May answer later: frames after the hello wait for it, in order. `closed`
   * says whether the connection has gone since, so a late answer admits nothing.
   */
  onHello: (
    hello: Hello,
    closed: () => boolean,
  ) =>
    | HelloResult
    | { error: string }
    | Promise<HelloResult | { error: string }>;
  /** Pushes a later answer on this connection, for requests the hub answers asynchronously. */
  onFrame: (
    frame: AdapterFrame,
    hello: Hello,
    /** False when the connection is gone and nothing was written. */
    reply: (f: DaemonFrame) => boolean,
  ) => Unframed | undefined;
  /** After the welcome is written: `push` writes later frames on this connection. */
  onOpen?: (hello: Hello, push: (f: DaemonFrame) => void) => void;
  onClose?: (hello?: Hello) => void;
  /**
   * True for a connection that proves itself per request (Codex: per call
   * id): it serves one request, closes once that is answered, and any other
   * request on it is refused.
   */
  oneRequest?: (hello: Hello) => boolean;
  /** Answers a `link_proof` request, which needs no hello; without it the frame is refused. */
  onLinkProof?: (req: LinkProofRequest) => {
    bound: boolean;
    reason?: string;
  };
  /** #4179: answers a `set_turn` request from a local harness hook; needs no hello. */
  onSetTurn?: (req: SetTurnRequest) => { applied: boolean };
  /** #3363: answers a `set_waiting` request from a local harness hook; needs no hello. */
  onSetWaiting?: (req: SetWaitingRequest) => { applied: boolean };
  /** #3043: answers an un-helloed `habits` request (for the Codex SessionStart hook CLI). */
  onHabits?: (req: HabitsRequest) => string | null;
  /** Answers a `status` request; without it, status needs a hello like anything else. */
  onStatus?: (
    req: StatusRequest,
  ) =>
    | Omit<StatusReply, "v" | "id" | "type">
    | Promise<Omit<StatusReply, "v" | "id" | "type">>;
  /** #3530: answers a local `restore_state` request without hello. */
  onRestoreState?: (
    req: RestoreStateRequest,
  ) =>
    | Omit<RestoreStateReply, "v" | "id" | "type">
    | Promise<Omit<RestoreStateReply, "v" | "id" | "type">>;
  /** #3530: answers a local `register_launch` request without hello. */
  onRegisterLaunch?: (
    req: RegisterLaunchRequest,
  ) =>
    | Omit<LaunchRegisteredReply, "v" | "id" | "type">
    | Promise<Omit<LaunchRegisteredReply, "v" | "id" | "type">>;
  /** #4110: answers a local `cancel_launch` request without hello. */
  onCancelLaunch?: (
    req: CancelLaunchRequest,
  ) =>
    | Omit<LaunchCanceledReply, "v" | "id" | "type">
    | Promise<Omit<LaunchCanceledReply, "v" | "id" | "type">>;
};

export type ServedDaemon = {
  close: () => Promise<void>;
  mode: number;
  /** Bound path (on Windows with `pipeHome`, the newly rotated named-pipe path). */
  path: string;
  /** Freshly rotated 64-hex pipe secret when `pipeHome` rotated `<pipeHome>/pipe-secret`. */
  pipeSecret?: string;
};

/** True for a Windows named pipe path (`\\.\pipe\...` or `\\?\pipe\...`). */
export function isNamedPipePath(path: string): boolean {
  return /^\\\\[.?]\\pipe\\/i.test(path);
}

/** Injectable I/O seams for cross-platform unit tests. */
export type ServeIo = {
  platform?: string;
  probe?: (path: string, pipeSecret?: string) => Promise<boolean>;
  pipePath?: (home: string, secret: string) => string;
  readPipeSecret?: (home: string) => string | null;
  rotatePipeSecret?: (home: string) => string;
  createServer?: typeof createServer;
  mkdirSync?: typeof mkdirSync;
  chmodSync?: typeof chmodSync;
  lstatSync?: typeof lstatSync;
  rmSync?: typeof rmSync;
  statSync?: typeof statSync;
  linkSync?: typeof linkSync;
  renameSync?: typeof renameSync;
};

export type ProbeLivePipeDeps = {
  timeoutMs?: number;
  checkOwnerSid?: boolean;
  currentUserSid?: () => string | null;
  processOwnerSid?: (pid: number) => string | null;
};

/**
 * Authenticates a candidate Windows named-pipe listener against `pipeSecret`
 * using a fresh 16-byte random challenge nonce (#4274). Returns true only if
 * the listener answers `status` with a valid HMAC-SHA256 proof of `pipeSecret`,
 * a valid PID distinct from our own, and (when `checkOwnerSid` is enabled) a
 * matching Windows owner SID. Any missing/invalid proof or error returns false
 * so `serveDaemon` rotates `pipe-secret` instead of trusting a pipe squatter.
 */
export async function probeLivePipe(
  path: string,
  pipeSecret?: string,
  deps: ProbeLivePipeDeps = {},
): Promise<boolean> {
  if (!pipeSecret) return false;
  try {
    const nonce = randomBytes(16).toString("hex");
    const st = await daemonStatus({
      path,
      nonce,
      timeoutMs: deps.timeoutMs ?? 1000,
    });
    if (!verifyPipeStatusProof(pipeSecret, nonce, st.proof)) return false;
    if (!isValidPid(st.pid) || st.pid === process.pid) return false;
    if (deps.checkOwnerSid) {
      const cur = (deps.currentUserSid ?? winCurrentUserSid)();
      return (
        cur !== null &&
        (deps.processOwnerSid ?? winProcessOwnerSid)(st.pid) === cur
      );
    }
    return true;
  } catch {
    return false;
  }
}

/** Probes whether a live listener already answers on `path`. */
function probeLiveSocket(path: string, timeoutMs = 500): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (v: boolean) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };
    const probe = connect(path);
    probe.once("connect", () => {
      probe.destroy();
      done(true);
    });
    probe.once("error", () => done(false));
    probe.setTimeout(timeoutMs, () => {
      probe.destroy();
      done(false);
    });
  });
}

const addrInUseError = (path: string) =>
  Object.assign(new Error(`daemon already listening on ${path}`), {
    code: "EADDRINUSE",
  });

/** Unlinks a socket file left by a dead daemon; throws EADDRINUSE if something still answers. */
async function clearStale(path: string, io: ServeIo = {}): Promise<void> {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = (io.lstatSync ?? lstatSync)(path);
  } catch {
    return;
  }
  if (!st.isSocket()) {
    throw Object.assign(new Error(`${path} exists and is not a socket`), {
      code: "ENOTSOCK",
    });
  }
  const live = await (io.probe ?? probeLiveSocket)(path);
  if (live) throw addrInUseError(path);
  (io.rmSync ?? rmSync)(path, { force: true });
}

export async function serveDaemon(
  opts: ServeOptions,
  io: ServeIo = {},
): Promise<ServedDaemon> {
  const platform = io.platform ?? process.platform;
  // Only skip filesystem socket setup when the path actually targets a Windows
  // named pipe (`\\.\pipe\...` or `\\?\pipe\...`) or `pipeHome` is used on win32.
  const namedPipe =
    isNamedPipePath(opts.path) ||
    (Boolean(opts.pipeHome) && platform.startsWith("win32"));
  let listenPath = opts.path;
  let rotatedSecret: string | undefined;

  const probeFn: (path: string, pipeSecret?: string) => Promise<boolean> =
    io.probe ??
    opts.probe ??
    (namedPipe && opts.pipeHome
      ? probeLivePipe
      : (p: string) => probeLiveSocket(p));
  const resolvePipePath = io.pipePath ?? windowsDaemonPipePath;

  if (namedPipe) {
    if (opts.pipeHome) {
      // 1. Probe any existing live daemon on the CURRENT pipe-secret first.
      const existing = (io.readPipeSecret ?? readPipeSecret)(opts.pipeHome);
      if (existing) {
        const existingPipe = resolvePipePath(opts.pipeHome, existing);
        if (await probeFn(existingPipe, existing)) {
          throw addrInUseError(existingPipe);
        }
      }
      // 2. Confirmed no live daemon: atomically rotate pipe-secret BEFORE
      //    deriving the new pipe path and binding, preventing pipe squatting.
      rotatedSecret = (io.rotatePipeSecret ?? rotatePipeSecret)(opts.pipeHome);
      listenPath = resolvePipePath(opts.pipeHome, rotatedSecret);
    } else {
      // Named pipes are kernel objects on Windows: never mkdir, chmod, lstat, or unlink.
      if (await probeFn(listenPath)) throw addrInUseError(listenPath);
    }
  } else {
    const parent = dirname(listenPath);
    (io.mkdirSync ?? mkdirSync)(parent, { recursive: true, mode: 0o700 });
    (io.chmodSync ?? chmodSync)(parent, 0o700);
    await clearStale(listenPath, { ...io, probe: probeFn });
  }
  const activePipeSecret = rotatedSecret ?? opts.pipeSecret;
  const sockets = new Set<Socket>();
  const server: Server = (io.createServer ?? createServer)((sock: Socket) => {
    sockets.add(sock);
    sock.once("close", () => sockets.delete(sock));
    handle(sock, opts, activePipeSecret);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", (err: NodeJS.ErrnoException) => {
      if (namedPipe && err.code === "EADDRINUSE") {
        reject(addrInUseError(listenPath));
        return;
      }
      reject(err);
    });
    if (namedPipe) {
      server.listen({ path: listenPath, exclusive: true }, () => resolve());
    } else {
      server.listen(listenPath, () => resolve());
    }
  });
  if (namedPipe) {
    return {
      mode: 0o600,
      path: listenPath,
      ...(rotatedSecret !== undefined ? { pipeSecret: rotatedSecret } : {}),
      close: () =>
        new Promise<void>((resolve) => {
          for (const s of sockets) s.destroy();
          server.close(() => resolve());
        }),
    };
  }
  (io.chmodSync ?? chmodSync)(listenPath, 0o600);
  const st = (io.statSync ?? statSync)(listenPath);
  const mode = st.mode & 0o777;
  return {
    mode,
    path: listenPath,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        // libuv unlinks the path inside server.close() whatever is there. If
        // it is no longer our socket, park a hard link and put it back after.
        let parked: string | undefined;
        try {
          const now = (io.statSync ?? statSync)(listenPath);
          if (now.ino !== st.ino || now.dev !== st.dev) {
            parked = `${listenPath}.keep-${process.pid}`;
            (io.linkSync ?? linkSync)(listenPath, parked);
          }
        } catch {}
        server.close(() => {
          if (parked) {
            try {
              (io.renameSync ?? renameSync)(parked, listenPath);
            } catch {}
          }
          resolve();
        });
      }),
  };
}

function handle(sock: Socket, opts: ServeOptions, pipeSecret?: string) {
  const decoder = new LineDecoder();
  let hello: Hello | undefined;
  /** An un-helloed status was asked: the connection closes once it is answered. */
  let answered = false;
  /** Set for a one-request connection once its request was read. */
  let served = false;
  const send = (frame: Unframed & { id?: string }) => {
    if (sock.destroyed) return;
    const out = { ...frame, v: 1 as const, id: frame.id ?? "0" } as DaemonFrame;
    sock.write(`${JSON.stringify(out)}\n`);
  };
  const push = (f: DaemonFrame): boolean => {
    if (sock.destroyed || !sock.writable) return false;
    sock.write(`${JSON.stringify(f)}\n`);
    return true;
  };
  const CLOSE_FLUSH_TIMEOUT_MS = 500;
  const closeAfterFlush = () => {
    answered = true;
    sock.pause();
    if (sock.destroyed) return;
    const timer = setTimeout(() => {
      if (!sock.destroyed) sock.destroy();
    }, CLOSE_FLUSH_TIMEOUT_MS);
    timer.unref();
    sock.once("close", () => clearTimeout(timer));
    if (!sock.writableEnded) sock.end();
  };
  const fail = (id: string, message: string) => {
    send({ type: "error", id, code: "internal", message });
    closeAfterFlush();
  };

  /** Frames read while an asynchronous hello is pending, handled once it settles. */
  let backlog: unknown[] | undefined;
  sock.on("data", (chunk) => {
    if (answered) return;
    let frames: unknown[];
    try {
      frames = decoder.push(chunk);
    } catch (e) {
      const code = e instanceof FrameTooLarge ? "frame_too_large" : "bad_frame";
      send({ type: "error", id: "0", code, message: String(e) });
      closeAfterFlush();
      return;
    }
    if (backlog) backlog.push(...frames);
    else handleFrames(frames);
  });
  const handleFrames = (frames: unknown[]) => {
    for (let i = 0; i < frames.length; i += 1) {
      const raw = frames[i];
      const status = opts.onStatus && StatusRequest.safeParse(raw);
      if (status?.success && opts.onStatus) {
        const { id } = status.data;
        const helloed = Boolean(hello);
        // Without a hello a connection is one status question: nothing else is read.
        if (!helloed) {
          answered = true;
          sock.pause();
        }
        Promise.resolve()
          .then(() => opts.onStatus?.(status.data))
          .then(
            (r) => {
              if (r) {
                const proof =
                  pipeSecret && status.data.nonce
                    ? computePipeStatusProof(pipeSecret, status.data.nonce)
                    : undefined;
                send({
                  type: "status",
                  id,
                  ...r,
                  ...(proof !== undefined ? { proof } : {}),
                });
              }
              if (!helloed) closeAfterFlush();
            },
            (e: unknown) =>
              fail(id, e instanceof Error ? e.message : String(e)),
          );
        if (!helloed) return;
        continue;
      }
      const proof =
        !hello && opts.onLinkProof
          ? LinkProofRequest.safeParse(raw)
          : undefined;
      if (proof?.success && opts.onLinkProof) {
        answered = true;
        sock.pause();
        let bound = false;
        let reason: string | undefined;
        try {
          const r = opts.onLinkProof(proof.data);
          bound = r.bound;
          reason = r.reason;
        } catch {}
        send({
          type: "link_proofed",
          id: proof.data.id,
          bound,
          ...(reason === undefined ? {} : { reason }),
        });
        closeAfterFlush();
        return;
      }
      const habits =
        !hello && opts.onHabits ? Habits.safeParse(raw) : undefined;
      if (habits?.success && opts.onHabits) {
        answered = true;
        sock.pause();
        let rules: string | null = null;
        try {
          rules = opts.onHabits(habits.data);
        } catch {}
        send({ type: "habits", id: habits.data.id, rules });
        closeAfterFlush();
        return;
      }
      if (
        !hello &&
        opts.onSetWaiting &&
        typeof raw === "object" &&
        raw !== null &&
        (raw as { type?: unknown }).type === "set_waiting"
      ) {
        answered = true;
        sock.pause();
        const parsedWaiting = SetWaitingRequest.safeParse(raw);
        if (!parsedWaiting.success) {
          const id =
            typeof (raw as { id?: unknown }).id === "string" &&
            (raw as { id: string }).id
              ? (raw as { id: string }).id.slice(0, 64)
              : "0";
          send({
            type: "error",
            id,
            code: "bad_frame",
            message: "invalid waiting state",
          });
          closeAfterFlush();
          return;
        }
        let applied = false;
        try {
          applied = opts.onSetWaiting(parsedWaiting.data).applied;
        } catch {}
        send({ type: "waiting_set", id: parsedWaiting.data.id, applied });
        closeAfterFlush();
        return;
      }
      if (
        !hello &&
        opts.onSetTurn &&
        typeof raw === "object" &&
        raw !== null &&
        (raw as { type?: unknown }).type === "set_turn"
      ) {
        answered = true;
        sock.pause();
        const parsedTurn = SetTurnRequest.safeParse(raw);
        if (!parsedTurn.success) {
          const id =
            typeof (raw as { id?: unknown }).id === "string" &&
            (raw as { id: string }).id
              ? (raw as { id: string }).id.slice(0, 64)
              : "0";
          send({
            type: "error",
            id,
            code: "bad_frame",
            message: "invalid turn state",
          });
          closeAfterFlush();
          return;
        }
        let applied = false;
        try {
          applied = opts.onSetTurn(parsedTurn.data).applied;
        } catch {}
        send({ type: "turn_set", id: parsedTurn.data.id, applied });
        closeAfterFlush();
        return;
      }
      if (
        !hello &&
        opts.onRestoreState &&
        typeof raw === "object" &&
        raw !== null &&
        (raw as { type?: unknown }).type === "restore_state"
      ) {
        answered = true;
        sock.pause();
        const parsedRestore = RestoreStateRequest.safeParse(raw);
        if (!parsedRestore.success) {
          const id =
            typeof (raw as { id?: unknown }).id === "string" &&
            (raw as { id: string }).id
              ? (raw as { id: string }).id.slice(0, 64)
              : "0";
          send({
            type: "error",
            id,
            code: "bad_frame",
            message: "invalid restore_state request",
          });
          closeAfterFlush();
          return;
        }
        const { id } = parsedRestore.data;
        Promise.resolve()
          .then(() => opts.onRestoreState?.(parsedRestore.data))
          .then(
            (r) => {
              if (r) send({ type: "restore_state", id, ...r });
              closeAfterFlush();
            },
            (e: unknown) =>
              fail(id, e instanceof Error ? e.message : String(e)),
          );
        return;
      }
      if (
        !hello &&
        opts.onRegisterLaunch &&
        typeof raw === "object" &&
        raw !== null &&
        (raw as { type?: unknown }).type === "register_launch"
      ) {
        answered = true;
        sock.pause();
        const parsedLaunch = RegisterLaunchRequest.safeParse(raw);
        if (!parsedLaunch.success) {
          const id =
            typeof (raw as { id?: unknown }).id === "string" &&
            (raw as { id: string }).id
              ? (raw as { id: string }).id.slice(0, 64)
              : "0";
          send({
            type: "error",
            id,
            code: "bad_frame",
            message:
              parsedLaunch.error.issues[0]?.message ??
              "invalid register_launch request",
          });
          closeAfterFlush();
          return;
        }
        const { id } = parsedLaunch.data;
        Promise.resolve()
          .then(() => opts.onRegisterLaunch?.(parsedLaunch.data))
          .then(
            (r) => {
              if (r) send({ type: "launch_registered", id, ...r });
              closeAfterFlush();
            },
            (e: unknown) =>
              fail(id, e instanceof Error ? e.message : String(e)),
          );
        return;
      }
      if (
        !hello &&
        opts.onCancelLaunch &&
        typeof raw === "object" &&
        raw !== null &&
        (raw as { type?: unknown }).type === "cancel_launch"
      ) {
        answered = true;
        sock.pause();
        const parsedCancel = CancelLaunchRequest.safeParse(raw);
        if (!parsedCancel.success) {
          const id =
            typeof (raw as { id?: unknown }).id === "string" &&
            (raw as { id: string }).id
              ? (raw as { id: string }).id.slice(0, 64)
              : "0";
          send({
            type: "error",
            id,
            code: "bad_frame",
            message:
              parsedCancel.error.issues[0]?.message ??
              "invalid cancel_launch request",
          });
          closeAfterFlush();
          return;
        }
        const { id } = parsedCancel.data;
        Promise.resolve()
          .then(() => opts.onCancelLaunch?.(parsedCancel.data))
          .then(
            (r) => {
              if (r) send({ type: "launch_canceled", id, ...r });
              closeAfterFlush();
            },
            (e: unknown) =>
              fail(id, e instanceof Error ? e.message : String(e)),
          );
        return;
      }
      const parsed = AdapterFrame.safeParse(raw);
      if (!parsed.success) {
        const r = raw as { id?: unknown; type?: unknown; body?: unknown };
        const id = typeof r?.id === "string" && r.id ? r.id.slice(0, 64) : "0";
        if (hello && id !== "0") {
          // Framing is intact, so after hello a bad request costs only itself.
          const tooLarge =
            r.type === "send" &&
            typeof r.body === "string" &&
            Buffer.byteLength(r.body, "utf8") > MAX_BODY_BYTES;
          send({
            type: "error",
            id,
            code: tooLarge ? "too_large" : "bad_frame",
            message: tooLarge
              ? "body too large"
              : (parsed.error.issues[0]?.message ?? "bad frame"),
          });
          continue;
        }
        send({
          type: "error",
          id,
          code: "bad_frame",
          message: parsed.error.issues[0]?.message ?? "bad frame",
        });
        closeAfterFlush();
        return;
      }
      const frame = parsed.data;
      if (!hello) {
        if (frame.type !== "hello") {
          send({
            type: "error",
            id: frame.id,
            code: "unauthorized",
            message: "hello first",
          });
          closeAfterFlush();
          return;
        }
        let result: ReturnType<ServeOptions["onHello"]>;
        try {
          result = opts.onHello(frame, () => sock.destroyed);
        } catch (e) {
          fail(frame.id, e instanceof Error ? e.message : String(e));
          return;
        }
        if (result instanceof Promise) {
          backlog = frames.slice(i + 1);
          result.then(
            (r) => {
              const rest = backlog ?? [];
              backlog = undefined;
              if (sock.destroyed || answered) return;
              if (welcomed(frame, r)) handleFrames(rest);
            },
            (e: unknown) =>
              fail(frame.id, e instanceof Error ? e.message : String(e)),
          );
          return;
        }
        if (!welcomed(frame, result)) return;
        continue;
      }
      if (frame.type === "hello") {
        send({
          type: "error",
          id: frame.id,
          code: "bad_frame",
          message: "already helloed",
        });
        closeAfterFlush();
        return;
      }
      const one = opts.oneRequest?.(hello) ?? false;
      if (one && served) {
        send({
          type: "error",
          id: frame.id,
          code: "unauthorized",
          message: "this connection already served its one request",
        });
        closeAfterFlush();
        return;
      }
      served = true;
      // The answer (its id) ends a one-request connection.
      const reply = one
        ? (f: DaemonFrame): boolean => {
            const ok = push(f);
            if (f.id === frame.id) closeAfterFlush();
            return ok;
          }
        : push;
      try {
        const replyNow = opts.onFrame(frame, hello, reply);
        if (replyNow) {
          send({ ...replyNow, id: frame.id });
          if (one) {
            closeAfterFlush();
            return;
          }
        }
      } catch (e) {
        fail(frame.id, e instanceof Error ? e.message : String(e));
        return;
      }
    }
  };
  /** Answers a settled hello: true once welcomed, false (and closed) when refused. */
  const welcomed = (
    frame: Hello,
    result: HelloResult | { error: string },
  ): boolean => {
    if ("error" in result) {
      send({
        type: "error",
        id: frame.id,
        code: "unauthorized",
        message: result.error,
      });
      closeAfterFlush();
      return false;
    }
    hello = frame;
    send({
      type: "welcome",
      id: frame.id,
      agent_ref: frame.agent_ref,
      ...result,
    });
    try {
      opts.onOpen?.(frame, push);
    } catch (e) {
      fail(frame.id, e instanceof Error ? e.message : String(e));
      return false;
    }
    return true;
  };
  sock.on("close", () => opts.onClose?.(hello));
  sock.on("error", () => {});
}
