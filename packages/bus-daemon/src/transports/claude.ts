import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import {
  claudeReturnPipePath,
  InjectError,
  inject,
  isNamedPipePath,
  MAX_SOCKET_PATH,
  readPipeSecret,
} from "@oa/bus-adapter-claude-code";
import { formatAgeStamp } from "@oa/bus-ipc";
import { isId, LIMITS, newMsgId } from "@oa/bus-protocol";
import type { AgentRecord } from "../agents.ts";
import type { DeliverOutcome, Mail } from "../deliver.ts";
import { HeldStore } from "./held.ts";

type Detail = "denied" | "refused" | "expired" | "dropped";
type Status = "held" | "delivered" | Detail;
const STATUSES = new Set<string>([
  "held",
  "delivered",
  "denied",
  "refused",
  "expired",
  "dropped",
]);
/** The transport is closing: nothing more will be heard. */
const STOPPED = Symbol("stopped");

type Sink = {
  key: string;
  path: string;
  server: Server;
  conns: Set<Socket>;
  agentRef: string;
  namespace: string;
  peerName: string;
  /** Claude's own socket: the only `from` this sink believes. */
  claudeFrom: string;
  /** The notice socket: it believes nothing, so a notice never routes a reply. */
  notice?: boolean;
  /**
   * The agent this socket answers (deliver.from_id), when the hub named it.
   * Part of the key: a reply to a message goes to that message's writer.
   */
  fromId?: string;
  /** When mail last came through this socket, ms: a reply after the TTL is refused. */
  at: number;
  /** Bound again by `revive`, not by a delivery in this run. */
  revived?: boolean;
  /** Its entry is in the return index. */
  indexed?: boolean;
};

/**
 * Why Claude's own socket must not be sent a peerToken or a body, or null.
 * It must be our socket, in a real folder of ours that no other user can
 * write: otherwise they could swap it and read every injected message.
 */
export function unsafeClaudeSocket(path: string): string | null {
  if (isNamedPipePath(path) || process.platform === "win32") return null;
  const uid = process.getuid?.();
  let sock: ReturnType<typeof lstatSync>;
  try {
    sock = lstatSync(path);
  } catch (e) {
    // Nothing there: the session is gone, and inject says so.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    return `${path} cannot be checked (${(e as NodeJS.ErrnoException).code ?? String(e)})`;
  }
  try {
    if (!sock.isSocket()) return `${path} is not a socket`;
    if (sock.uid !== uid) return `${path} belongs to another user`;
    const dir = dirname(path);
    const st = lstatSync(dir);
    if (!st.isDirectory()) return `${dir} is not a folder`;
    if (st.uid !== uid) return `${dir} belongs to another user`;
    if (st.mode & 0o022)
      return `${dir} is open to other users (mode ${(st.mode & 0o777).toString(8)})`;
  } catch (e) {
    return `${path} cannot be checked (${(e as NodeJS.ErrnoException).code ?? String(e)})`;
  }
  return null;
}

/** At most this many return sockets are remembered for revival; the oldest go first. */
export const RETURN_INDEX_MAX = 500;

type ReturnEntry = {
  agentRef: string;
  namespace: string;
  peerName: string;
  /** The agent that wrote, when the hub named it (BUS_CAPS.ids). */
  fromId?: string;
  at: number;
};
type ReturnIndex = Record<string, ReturnEntry>;

/**
 * How long a return socket answers after the mail that bound it: the hub's
 * mail TTL. Past it the name may belong to another agent, so a reply is
 * refused, and the entry is dropped.
 */
export const RETURN_TTL_MS = LIMITS.mailTtlSec * 1000;
/** A delivery through a known socket rewrites its index entry at most this often. */
const INDEX_REFRESH_MS = 60_000;

/**
 * One return socket per (session, namespace, peer name, writer's agent id):
 * a reply to a message goes to the agent that wrote it, even if another agent
 * has written under the same name since. No id (an older hub) is "".
 */
function returnKey(
  agentRef: string,
  namespace: string,
  peerName: string,
  fromId: string | undefined,
): string {
  return `${agentRef}\u0000${namespace}\u0000${peerName}\u0000${fromId ?? ""}`;
}

/** The return index, its malformed entries dropped; empty when there is none. */
function readReturnIndex(file: string): ReturnIndex {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return Object.create(null);
  }
  const out: ReturnIndex = Object.create(null);
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const e = v as Record<string, unknown>;
    if (
      e &&
      typeof e.agentRef === "string" &&
      typeof e.namespace === "string" &&
      typeof e.peerName === "string" &&
      typeof e.at === "number" &&
      (e.fromId === undefined || isId(e.fromId)) &&
      k ===
        returnKey(
          e.agentRef,
          e.namespace,
          e.peerName,
          typeof e.fromId === "string" ? e.fromId : undefined,
        )
    )
      out[k] = {
        agentRef: e.agentRef,
        namespace: e.namespace,
        peerName: e.peerName,
        ...(typeof e.fromId === "string" ? { fromId: e.fromId } : {}),
        at: e.at,
      };
  }
  return out;
}

/**
 * A return socket's file name: 8 hex of the key's sha256, so the same
 * (session, namespace, peer) binds the same path after any restart. One
 * already taken by another key falls back to a random name.
 */
export function returnName(
  key: string,
  taken: Set<string>,
  toPath?: (name: string) => string,
): string {
  const name = createHash("sha256").update(key).digest("hex").slice(0, 8);
  const collides = toPath
    ? taken.has(toPath(name))
    : [...taken].some(
        (p) => p.endsWith(`/${name}.sock`) || p.endsWith(`\\${name}.sock`),
      );
  return collides ? randomUUID().slice(0, 8) : name;
}

/** The return-socket folder failed its check: refuse, never bind in it. */
class UnsafeDir extends Error {}

/**
 * The notices' sender name: not a valid bus name, so no peer can register it
 * and pass for Open Artifacts bus. Its socket drops whatever comes back.
 */
export const NOTICE_FROM = "[oa-bus]";
const NOTICE_KEY = "\u0000notice";

export type ClaudeTransportOptions = {
  /** Return sockets live here: 0700, each socket 0600. */
  socketsDir: string;
  /** Bus home used to load `<busHome>/pipe-secret` on Windows. Defaults to `dirname(socketsDir)`. */
  busHome?: string;
  /** Platform override for cross-platform unit tests; defaults to `process.platform`. */
  platform?: string;
  /**
   * Explicit per-user pipe secret override (static string in tests) or getter
   * returning the live daemon's freshly rotated Windows pipe secret.
   */
  pipeSecret?: string | (() => string | undefined);
  /** Where to inject for a session right now; null when the session is gone. */
  target: (ref: string) => { socketPath: string; peerToken: string } | null;
  /**
   * #2110: why a null target is null (see claudeTargetState). Unknown is
   * re-read a few times; unreachable closes as a delivery refusal; gone closes
   * as a liveness miss, which the sync reopens when the session is seen again.
   */
  state?: (agent: AgentRecord) => "unknown" | "unreachable" | "gone" | "dead";
  /** Production 100 ms between the re-reads of an unknown target. */
  unknownRetryMs?: number;
  /** Production 2000 ms: how long a hold status may take to arrive. */
  statusWindowMs?: number;
  /** How long a held message waits for the user; the mail TTL bounds it anyway. */
  heldMs?: number;
  injectTimeoutMs?: number;
  /** Readies `socketsDir` before each bind; why it is unsafe, or null. Default: create it 0700. */
  prepareDir?: (dir: string) => string | null;
  /** Held msg_ids survive a restart here (0600); a restarted daemon never re-injects them. */
  heldFile?: string;
  /**
   * Every (session, namespace, peer) a return socket was bound for (0600).
   * A restarted daemon, or a session that comes back, binds them again at
   * the same paths, so a reply to one is routed by bus name (open-bus #426).
   */
  returnIndexFile?: string;
  /** Test seam: the clock for the reply TTL. */
  now?: () => number;
  /** Test seam: called after each line a return socket received was handled (acted on or dropped). */
  onLineHandled?: () => void;
  /** Test seam: called with the outcome of each delivery attempt, as it settles. */
  onDeliverSettled?: (outcome: DeliverOutcome) => void;
  log?: (msg: string) => void;
  /**
   * A native reply from `agentRef`'s session to `peerName` in `namespace`.
   * `peerId` is the agent that wrote, when the hub named it: the reply must
   * reach only that agent. `unnamed` is set when the socket was revived
   * without knowing who wrote: the caller refuses it once it knows whether the
   * hub names writers (an older hub never does, so the TTL alone guards it).
   */
  onReply?: (
    agentRef: string,
    peerName: string,
    body: string,
    namespace: string,
    peerId?: string,
    unnamed?: boolean,
  ) => void;
  /**
   * A native reply not sent: the mail it answers is older than RETURN_TTL_MS,
   * or its socket was revived without knowing which agent wrote.
   */
  onReplyRefused?: (agentRef: string, peerName: string) => void;
};

/**
 * Delivers into a Claude session's own UDS socket, from one return socket per
 * (session, remote peer); whatever arrives there routes back to that peer.
 *
 * 2.1.306 sends no peer_message_status on plain delivery (measured; the frame
 * exists only on the hold path). So: write the frame, wait the status window;
 * silence means delivered. `held` stays pending and acks only on `delivered`;
 * any other status is a refusal with that detail, never an ack.
 */
export class ClaudeTransport {
  #sinks = new Map<string, Promise<Sink>>();
  /** Each bound return socket's path, by key: two keys never share one. */
  #paths = new Map<string, string>();
  #inflight = new Map<string, Promise<DeliverOutcome>>();
  /** msg_id → the sink it was injected from: a status counts only there. */
  #expecting = new Map<string, string>();
  #waiting = new Map<string, (s: Status | typeof STOPPED) => void>();
  /** A status can arrive before the caller starts waiting; keep the latest. */
  #buffered = new Map<string, Status>();
  #closed = false;
  /** Claude sockets already logged as unsafe: each is logged once. */
  #unsafeLogged = new Set<string>();
  readonly #held: HeldStore | undefined;
  /** Injected, outcome not yet heard: a restart inside the status window must not inject again. */
  readonly #injected: HeldStore | undefined;

  /** Why every delivery is refused, when the transport cannot work at all. */
  readonly #disabled: string | undefined;
  /** Ephemeral per-daemon-instance secret mixed into Windows Claude return pipes. */
  readonly #instancePipeSecret = randomBytes(32).toString("hex");

  constructor(private readonly opts: ClaudeTransportOptions) {
    this.#held = opts.heldFile ? new HeldStore(opts.heldFile) : undefined;
    this.#injected = opts.heldFile
      ? new HeldStore(opts.heldFile.replace(/(\.json)?$/, ".injected.json"))
      : undefined;
    const sample = join(opts.socketsDir, "00000000.sock");
    if (Buffer.byteLength(sample) > MAX_SOCKET_PATH) {
      this.#disabled = `claude delivery disabled: return socket paths are too long for a unix socket (${Buffer.byteLength(sample)} > ${MAX_SOCKET_PATH} bytes under ${opts.socketsDir}); use a shorter OA_BUS_HOME`;
      opts.log?.(this.#disabled);
    }
  }

  /** Disk trouble with the held file is logged; the in-memory wait still guards this daemon. */
  #heldOp<T>(
    what: string,
    fn: (h: HeldStore) => T,
    store = this.#held,
  ): T | undefined {
    if (!store) return undefined;
    try {
      return fn(store);
    } catch (e) {
      this.opts.log?.(
        `claude held file ${what} failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return undefined;
    }
  }

  deliver(agent: AgentRecord, mail: Mail): Promise<DeliverOutcome> {
    const running = this.#inflight.get(mail.msg_id);
    if (running) return running; // a hub redelivery never injects twice
    const p = this.#deliver(agent, mail)
      .finally(() => {
        this.#inflight.delete(mail.msg_id);
        this.#expecting.delete(mail.msg_id);
        this.#buffered.delete(mail.msg_id);
      })
      .then((outcome) => {
        this.opts.onDeliverSettled?.(outcome);
        return outcome;
      });
    this.#inflight.set(mail.msg_id, p);
    return p;
  }

  async #deliver(agent: AgentRecord, mail: Mail): Promise<DeliverOutcome> {
    if (this.#closed) return { ok: false, reason: "timeout" };
    // Refused, not closed: the session is fine, this daemon cannot reach it.
    if (this.#disabled)
      return { ok: false, reason: "closed", cause: "dropped" };
    // Claude still holds the copy an earlier daemon injected: a second one would
    // double it, and that copy's status went to a socket that is gone.
    if (this.#heldOp("read", (h) => h.has(mail.msg_id)))
      return { ok: false, reason: "closed", cause: "expired" };
    // An earlier daemon injected it and stopped inside the status window, where
    // silence means delivered: ack it, never inject a second copy.
    if (this.#heldOp("read", (h) => h.has(mail.msg_id), this.#injected)) {
      this.#heldOp("write", (h) => h.delete(mail.msg_id), this.#injected);
      return { ok: true };
    }
    let target = this.opts.target(agent.ref);
    // A mid-rewrite session file clears in milliseconds: look again.
    for (
      let i = 0;
      !target && i < 5 && this.opts.state?.(agent) === "unknown";
      i++
    ) {
      await new Promise((r) => setTimeout(r, this.opts.unknownRetryMs ?? 100));
      if (this.#closed) return { ok: false, reason: "timeout" };
      target = this.opts.target(agent.ref);
    }
    if (!target) {
      const why = this.opts.state?.(agent) ?? "dead";
      // Still unknown: not a close; the receipt stays pending.
      if (why === "unknown")
        return { ok: false, reason: "timeout", retryable: true };
      return {
        ok: false,
        reason: "closed",
        closedBy: why === "gone" ? "liveness" : "delivery",
      };
    }
    const unsafe = unsafeClaudeSocket(target.socketPath);
    if (unsafe) {
      if (!this.#unsafeLogged.has(target.socketPath)) {
        this.#unsafeLogged.add(target.socketPath);
        this.opts.log?.(`claude delivery refused: ${unsafe}`);
      }
      return { ok: false, reason: "closed", cause: "dropped" };
    }

    let sink: Sink;
    try {
      sink = await this.#sink(
        agent.ref,
        mail.namespace,
        mail.from_name,
        mail.from_id,
      );
    } catch (e) {
      // A return folder someone else could reach: never bound in, refused.
      if (e instanceof UnsafeDir) {
        this.opts.log?.(`claude delivery refused: ${e.message}`);
        return { ok: false, reason: "closed", cause: "dropped" };
      }
      return { ok: false, reason: "timeout" }; // our side failed; let the hub retry
    }
    sink.claudeFrom = `uds:${target.socketPath}`;
    this.#expecting.set(mail.msg_id, sink.key);
    try {
      const age =
        mail.sentAt !== undefined
          ? formatAgeStamp(mail.sentAt, this.opts.now?.())
          : undefined;
      await inject({
        socketPath: target.socketPath,
        peerToken: target.peerToken,
        fromSocket: sink.path,
        fromName: mail.from_name,
        msgId: mail.msg_id,
        text: age ? `${age}\n${mail.body}` : mail.body,
        timeoutMs: this.opts.injectTimeoutMs,
      });
    } catch (e) {
      // Nothing listening: the session is gone. Anything after connecting: a
      // timeout the hub or the local retry resolves. A timer that fired before
      // 'connect' (#2110) proves nothing about the session and nothing was
      // written, so it is a retryable timeout; after connecting it may have
      // been delivered, so it is not retried.
      if (e instanceof InjectError && e.code === "ETIMEDOUT" && !e.connected)
        return { ok: false, reason: "timeout", retryable: true };
      return e instanceof InjectError && !e.connected
        ? { ok: false, reason: "closed" }
        : { ok: false, reason: "timeout" };
    }
    // Claude has the mail: a reply through this socket answers it, from now.
    this.#answered(sink);

    // Recorded only once Claude has drained the frame: a daemon killed before that
    // leaves no record, and the next one injects again. Losing mail is worse than
    // a duplicate. Residual: a kill between the drain and this synchronous write
    // re-injects once.
    this.#heldOp("write", (h) => h.add(mail.msg_id), this.#injected);
    // Stopped while injecting: the record stays, the next daemon acks.
    if (this.#closed) return { ok: false, reason: "timeout" };
    let st = await this.#waitFor(mail.msg_id, this.opts.statusWindowMs ?? 2000);
    // Stopping keeps the injected record, so the next daemon acks, never re-injects.
    if (st === STOPPED) return { ok: false, reason: "timeout" };
    if (st === "held") this.#heldOp("write", (h) => h.add(mail.msg_id));
    this.#heldOp("write", (h) => h.delete(mail.msg_id), this.#injected);
    if (st === undefined) return { ok: true }; // silence: a plain delivery
    if (st === "held") {
      // Stay pending; ack only when the user lets it through.
      do st = await this.#waitFor(mail.msg_id, this.opts.heldMs ?? 3_600_000);
      while (st === "held");
      st ??= "expired";
    }
    // Stopping keeps the held record, so the next daemon does not inject again.
    if (st === STOPPED) return { ok: false, reason: "timeout" };
    this.#heldOp("write", (h) => h.delete(mail.msg_id));
    if (st === "delivered") return { ok: true };
    return { ok: false, reason: "closed", cause: st };
  }

  #waitFor(
    msgId: string,
    ms: number,
  ): Promise<Status | undefined | typeof STOPPED> {
    return new Promise((resolve) => {
      const buffered = this.#buffered.get(msgId);
      if (buffered !== undefined) {
        this.#buffered.delete(msgId);
        resolve(buffered);
        return;
      }
      const timer = setTimeout(() => {
        this.#waiting.delete(msgId);
        resolve(undefined);
      }, ms);
      timer.unref();
      this.#waiting.set(msgId, (s) => {
        clearTimeout(timer);
        this.#waiting.delete(msgId);
        resolve(s);
      });
    });
  }

  #onStatus(sink: Sink, msgId: string, status: string): void {
    if (!STATUSES.has(status) || this.#expecting.get(msgId) !== sink.key)
      return;
    const waiter = this.#waiting.get(msgId);
    if (waiter) waiter(status as Status);
    else this.#buffered.set(msgId, status as Status);
  }

  #onLine(sink: Sink, line: string): void {
    if (sink.notice) return;
    let frame: Record<string, unknown>;
    try {
      frame = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    // Any same-uid process can dial a sink; only the session itself is believed:
    // the socket it was injected from, or, after a restart, its current one.
    if (frame?.from !== sink.claudeFrom && frame?.from !== this.#current(sink))
      return;
    if (frame.type === "control" && frame.action === "peer_message_status") {
      this.#onStatus(
        sink,
        String(frame.orig_msg_id ?? ""),
        String(frame.status),
      );
      return;
    }
    if (frame.type !== "user") return;
    const content = (frame.message as { content?: unknown } | undefined)
      ?.content;
    if (typeof content !== "string") return;
    const body = (
      content.match(
        /^\s*<cross-session-message\b[^>]*>([\s\S]*)<\/cross-session-message>\s*$/,
      )?.[1] ?? content
    ).trim();
    if (!body) return;
    // Past the mail TTL the name may now belong to another agent: refused,
    // and the session is told. A revived socket that does not know its writer
    // is decided when the reply is sent, not here (`unnamed`).
    if (this.#now() - sink.at > RETURN_TTL_MS) {
      this.opts.onReplyRefused?.(sink.agentRef, sink.peerName);
      return;
    }
    if (sink.fromId === undefined) {
      if (sink.revived)
        this.opts.onReply?.(
          sink.agentRef,
          sink.peerName,
          body,
          sink.namespace,
          undefined,
          true,
        );
      else
        this.opts.onReply?.(sink.agentRef, sink.peerName, body, sink.namespace);
    } else
      this.opts.onReply?.(
        sink.agentRef,
        sink.peerName,
        body,
        sink.namespace,
        sink.fromId,
      );
  }

  #now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /**
   * A mail went in through `sink`: replies through it are fresh again. The
   * index is rewritten only when the entry is new or its time is stale by
   * more than INDEX_REFRESH_MS, not on every delivery.
   */
  #answered(sink: Sink): void {
    const now = this.#now();
    const stale = now - sink.at > INDEX_REFRESH_MS;
    const known = !sink.revived && sink.indexed;
    sink.at = now;
    sink.revived = false;
    if (known && !stale) return;
    sink.indexed = true;
    this.#index("add", sink.key, {
      agentRef: sink.agentRef,
      namespace: sink.namespace,
      peerName: sink.peerName,
      ...(sink.fromId === undefined ? {} : { fromId: sink.fromId }),
    });
  }

  /** The session's own socket now, from its session file; "" when it has none. */
  #current(sink: Sink): string {
    if (sink.notice) return "";
    const t = this.opts.target(sink.agentRef);
    return t ? `uds:${t.socketPath}` : "";
  }

  /** A global session hears from alice@ns1 and alice@ns2 on different sockets. */
  #sink(
    agentRef: string,
    namespace: string,
    peerName: string,
    fromId: string | undefined,
    revived?: ReturnEntry,
  ): Promise<Sink> {
    const key = returnKey(agentRef, namespace, peerName, fromId);
    let sink = this.#sinks.get(key);
    if (!sink) {
      sink = this.#listen(
        key,
        agentRef,
        namespace,
        peerName,
        false,
        revived,
        fromId,
      );
      this.#sinks.set(key, sink);
      sink.catch(() => {
        this.#sinks.delete(key);
        this.#paths.delete(key);
      });
    }
    return sink;
  }

  async #listen(
    key: string,
    agentRef: string,
    namespace: string,
    peerName: string,
    notice = false,
    revived?: ReturnEntry,
    fromId?: string,
  ) {
    const usePipe = (this.opts.platform ?? process.platform) === "win32";
    let sec = "";
    if (usePipe) {
      if (typeof this.opts.pipeSecret === "string") {
        sec = this.opts.pipeSecret;
      } else {
        const daemonSec =
          typeof this.opts.pipeSecret === "function"
            ? this.opts.pipeSecret()
            : readPipeSecret(
                this.opts.busHome ?? dirname(this.opts.socketsDir),
              );
        // Mix a fresh per-pipe random nonce so local users cannot predict and
        // squat on return pipe names; because the path is non-deterministic
        // across restarts, `revive()` skips revival on win32.
        const nonce = randomBytes(16).toString("hex");
        sec = daemonSec
          ? `${daemonSec}:${this.#instancePipeSecret}:${nonce}`
          : `${this.#instancePipeSecret}:${nonce}`;
      }
    }
    const pathFor = (name: string) =>
      usePipe
        ? claudeReturnPipePath(this.opts.socketsDir, name, sec)
        : join(this.opts.socketsDir, `${name}.sock`);
    const baseName = notice
      ? randomUUID().slice(0, 8)
      : returnName(key, this.#pathsInUse(), pathFor);
    const path = pathFor(baseName);
    if (!usePipe) {
      if (this.opts.prepareDir) {
        const unsafe = this.opts.prepareDir(this.opts.socketsDir);
        if (unsafe) throw new UnsafeDir(unsafe);
      } else {
        mkdirSync(this.opts.socketsDir, { recursive: true, mode: 0o700 });
        chmodSync(this.opts.socketsDir, 0o700);
      }
      rmSync(path, { force: true });
    }
    this.#paths.set(key, path);
    const conns = new Set<Socket>();
    const sink: Sink = {
      key,
      path,
      conns,
      agentRef,
      namespace,
      peerName,
      claudeFrom: "",
      notice,
      at: revived?.at ?? this.#now(),
      ...(revived ? { revived: true, indexed: true } : {}),
      ...(fromId === undefined ? {} : { fromId }),
      server: createServer((sock) => {
        conns.add(sock);
        sock.on("close", () => conns.delete(sock));
        sock.on("error", () => {});
        createInterface({ input: sock }).on("line", (l) => {
          this.#onLine(sink, l);
          this.opts.onLineHandled?.();
        });
      }),
    };
    await new Promise<void>((resolve, reject) => {
      sink.server.once("error", reject);
      if (usePipe) {
        sink.server.listen({ path, exclusive: true }, () => resolve());
      } else {
        sink.server.listen(path, () => resolve());
      }
    });
    if (!usePipe) chmodSync(path, 0o600);
    return sink;
  }

  /** Paths of the sinks bound or binding now, by key. */
  #pathsInUse(): Set<string> {
    return new Set(this.#paths.values());
  }

  /**
   * A session is live (again): binds every return socket it had, at the same
   * paths, so a reply Claude sends to one from before a daemon or session
   * restart reaches its peer by bus name instead of failing with ENOENT.
   */
  async revive(agentRef: string): Promise<void> {
    if (this.#closed || this.#disabled) return;
    // On Windows, return pipes mix the rotated daemon pipe-secret with a fresh
    // per-pipe random nonce (#4274) so local users cannot squat on predictable
    // pipe names. A revived pipe would bind a brand-new path that no prior
    // Claude process holds, so skip revival on win32.
    if ((this.opts.platform ?? process.platform) === "win32") return;
    const entries = this.#index("read") ?? {};
    await Promise.all(
      Object.values(entries)
        .filter((e) => e.agentRef === agentRef)
        .map((e) =>
          this.#sink(e.agentRef, e.namespace, e.peerName, e.fromId, e).catch(
            () => {},
          ),
        ),
    );
  }

  /** The return index on disk: read, add (bounded, newest kept) or nothing without a file. */
  #index(
    op: "read" | "add",
    key?: string,
    entry?: Omit<ReturnEntry, "at">,
  ): ReturnIndex | undefined {
    const file = this.opts.returnIndexFile;
    if (!file) return undefined;
    try {
      // Entries past the TTL are gone: never revived, dropped on the next write.
      const cutoff = this.#now() - RETURN_TTL_MS;
      const all: ReturnIndex = Object.create(null);
      for (const [k, v] of Object.entries(readReturnIndex(file)))
        if (v.at >= cutoff) all[k] = v;
      if (op === "read") return all;
      if (!key || !entry) return all;
      all[key] = { ...entry, at: this.#now() };
      const keep = Object.entries(all)
        .sort(([, a], [, b]) => b.at - a.at)
        .slice(0, RETURN_INDEX_MAX);
      const out: ReturnIndex = Object.create(null);
      for (const [k, v] of keep) out[k] = v;
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
      return out;
    } catch (e) {
      this.opts.log?.(
        `claude return index ${op} failed: ${e instanceof Error ? e.message : String(e)}`,
      );
      return undefined;
    }
  }

  /** Injects an Open Artifacts bus notice into the session, from the notice socket. */
  async notify(agent: AgentRecord, text: string): Promise<boolean> {
    if (this.#closed || this.#disabled) return false;
    const target = this.opts.target(agent.ref);
    if (!target) return false;
    let sink: Sink;
    try {
      sink = await this.#noticeSink();
    } catch {
      return false;
    }
    try {
      await inject({
        socketPath: target.socketPath,
        peerToken: target.peerToken,
        fromSocket: sink.path,
        fromName: NOTICE_FROM,
        msgId: newMsgId(),
        text,
        timeoutMs: this.opts.injectTimeoutMs,
      });
      return true;
    } catch {
      return false;
    }
  }

  #noticeSink(): Promise<Sink> {
    let sink = this.#sinks.get(NOTICE_KEY);
    if (!sink) {
      sink = this.#listen(NOTICE_KEY, "", "", NOTICE_FROM, true);
      this.#sinks.set(NOTICE_KEY, sink);
      sink.catch(() => this.#sinks.delete(NOTICE_KEY));
    }
    return sink;
  }

  /** The session is gone: its return sockets go with it. */
  async drop(agentRef: string): Promise<void> {
    const mine = [...this.#sinks.entries()].filter(([k]) =>
      k.startsWith(`${agentRef}\u0000`),
    );
    const keys = new Set(mine.map(([k]) => k));
    for (const k of keys) {
      this.#sinks.delete(k);
      this.#paths.delete(k);
    }
    // A held message for a gone session will hear nothing more.
    for (const [msgId, k] of this.#expecting)
      if (keys.has(k)) this.#waiting.get(msgId)?.(STOPPED);
    await Promise.all(mine.map(([, s]) => s.then(shut, () => {})));
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const w of [...this.#waiting.values()]) w(STOPPED);
    const all = [...this.#sinks.values()];
    this.#sinks.clear();
    this.#paths.clear();
    await Promise.all(all.map((s) => s.then(shut, () => {})));
  }
}

async function shut(sink: Sink): Promise<void> {
  for (const c of sink.conns) c.destroy();
  await new Promise<void>((r) => sink.server.close(() => r()));
  if (!isNamedPipePath(sink.path)) rmSync(sink.path, { force: true });
}
