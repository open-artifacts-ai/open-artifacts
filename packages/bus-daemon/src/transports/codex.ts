import { execFile } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import {
  splitWindowsCommandLine,
  splitWinPath,
  stripTerminalControls,
  systemTool,
  winProcessArgsAsync,
} from "@oa/bus-ipc";
import { INSTANCE_SENDER_NAME } from "@oa/bus-protocol";
import type { AgentRecord } from "../agents.ts";
import { CODEX_TOOL_NAMESPACE } from "../codex-attest.ts";
import { type QueueRead, readQueue } from "../codex-queue-store.ts";
import { NOTICE_WATCH_MS, type TakenWatch } from "../codex-taken.ts";
import type { DeliverOutcome, Mail } from "../deliver.ts";
import { steerCodex } from "./codex-steer.ts";
import { inboundMessageText } from "./inbound-message.ts";

/**
 * How long `codex queue` may run; it writes one sqlite row, but under heavy
 * laptop load (#2181) it took longer than 10 s. Bound: the hub only parks an
 * unacked held body after LIMITS.ackTimeoutMs (10 s; still pending, redelivered
 * on the next flush) and expires mail after LIMITS.mailTtlSec (1 h), so 30 s
 * costs latency, never an expiry.
 */
export const CODEX_QUEUE_TIMEOUT_MS = 30_000;
/**
 * The most text one `codex queue` carries, in UTF-8 bytes. Inline bodies are
 * at most 32 KB, so only a bug reaches it; over it, the fetch notice goes.
 */
export const CODEX_TEXT_CAP = 64 * 1024;

/**
 * The wake binary the installer pins: `{"bin": "/abs/path/codex"}` under the
 * Open Artifacts bus home. The CLI writes it (C26e) and the daemon reads it: one key.
 */
export const codexBinFile = (busHome: string): string =>
  join(busHome, "codex.json");

/** The JSON `codexBinFile` holds for `bin`. */
export const codexBinPin = (bin: string): string =>
  `${JSON.stringify({ bin }, null, 2)}\n`;

/** The Codex desktop app, which bundles its own `codex`. */
export const CODEX_APP = "/Applications/ChatGPT.app";
const CODEX_APP_ID = "com.openai.codex";

const executable = (p: string): boolean => {
  try {
    if (!statSync(p).isFile()) return false;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/**
 * The `codex` inside the bundle at `app` when the bundle is Codex's (its
 * Info.plist names `com.openai.codex`); never launched. Undefined otherwise.
 */
export function codexAppBin(app: string): string | undefined {
  try {
    // An XML plist; a binary one is not read, so that bundle is not used.
    const plist = readFileSync(join(app, "Contents", "Info.plist"), "utf8");
    const id =
      /<key>CFBundleIdentifier<\/key>\s*<string>([^<]*)<\/string>/.exec(
        plist,
      )?.[1];
    return id === CODEX_APP_ID
      ? join(app, "Contents", "Resources", "codex")
      : undefined;
  } catch {
    return undefined;
  }
}

/** Where the binary came from: doctor (C26e) names it. */
export type CodexBin = {
  path: string;
  from: "config" | "path" | "app";
};

/**
 * The user's own `codex`, in order: the path the installer pinned (when
 * `configFile` is given), `codex` on `path`, then the desktop app's bundled
 * one (only when the bundle is Codex's; `app: null` looks for none).
 * Undefined when there is none.
 */
export function resolveCodexBin(o: {
  platform?: NodeJS.Platform;
  configFile?: string;
  path?: string;
  app?: string | null;
}): CodexBin | undefined {
  if (o.configFile)
    try {
      const raw = JSON.parse(readFileSync(o.configFile, "utf8")) as {
        bin?: unknown;
      };
      if (
        typeof raw.bin === "string" &&
        isAbsolute(raw.bin) &&
        executable(raw.bin)
      )
        return { path: raw.bin, from: "config" };
    } catch {}
  const windows = (o.platform ?? process.platform) === "win32";
  const path = o.path ?? "";
  for (const dir of windows ? splitWinPath(path) : path.split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    // Filesystem probes do not expand PATHEXT. Queue runs without a shell.
    const p = join(dir, windows ? "codex.exe" : "codex");
    if (executable(p)) return { path: p, from: "path" };
  }
  const app = o.app === null ? undefined : codexAppBin(o.app ?? CODEX_APP);
  if (app && executable(app)) return { path: app, from: "app" };
  return undefined;
}

/** `codex` options that take a value: their value is not the subcommand. */
const VALUE_OPTS = new Set([
  "-c",
  "--config",
  "-p",
  "--profile",
  "-m",
  "--model",
  "-C",
  "--cd",
  "-s",
  "--sandbox",
  "-a",
  "--ask-for-approval",
  "-i",
  "--image",
  "--enable",
  "--disable",
  "--remote",
  "--remote-auth-token-env",
  "--local-provider",
  "--add-dir",
]);

/**
 * Whether a process with these arguments (after argv[0]) wakes a thread on
 * `codex queue`: every host but `codex exec`, which is one-shot, so a queued
 * message waits for the next resume (docs/probes/codex.md §3).
 */
export function hostWakes(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--") return true;
    if (a.startsWith("-")) {
      if (VALUE_OPTS.has(a)) i++;
      continue;
    }
    return a !== "exec" && a !== "e";
  }
  return true;
}

/**
 * Where argv[0] ends in `ps`'s `args` (argv joined by spaces): after the
 * first `codex` that is the whole string or ends a path segment, and is
 * followed by a space or the end. Among those, a prefix naming an existing
 * file wins, so a space inside the path (`Application Support`) is not a split.
 */
export function splitArgv0(args: string): string[] {
  const words = (s: string) => s.split(/\s+/).filter(Boolean);
  const ends: number[] = [];
  for (const m of args.matchAll(/(?:^|\/)codex(?=\s|$)/g))
    ends.push((m.index ?? 0) + m[0].length);
  if (!ends.length) return words(args).slice(1);
  const real = ends.find((e) => {
    const p = args.slice(0, e);
    try {
      return isAbsolute(p) && statSync(p).isFile();
    } catch {
      return false;
    }
  });
  return words(args.slice(real ?? (ends[0] as number)));
}

const execText = (cmd: string, args: string[]) =>
  new Promise<string | undefined>((resolve) => {
    execFile(
      cmd,
      args,
      {
        encoding: "utf8",
        timeout: 2_000,
        env: { ...process.env, LC_ALL: "C" },
      },
      (err, stdout) => resolve(err ? undefined : stdout),
    );
  });

/**
 * The arguments of process `pid` after argv[0], or undefined when it is gone.
 * Linux reads /proc (exact); Windows queries `Win32_Process` via CIM; elsewhere
 * one `ps -o args=`, split by splitArgv0.
 */
export async function processArgs(
  pid: number,
  platform: string = process.platform,
): Promise<string[] | undefined> {
  if (platform.startsWith("win32")) {
    const cmdLine = await winProcessArgsAsync(pid);
    return cmdLine ? splitWindowsCommandLine(cmdLine).slice(1) : undefined;
  }
  if (platform === "linux") {
    try {
      const raw = await readFile(`/proc/${pid}/cmdline`, "utf8");
      return raw.split("\0").slice(1, -1);
    } catch {
      return undefined;
    }
  }
  const out = await execText(systemTool("ps"), [
    "-ww",
    "-o",
    "args=",
    "-p",
    String(pid),
  ]);
  const args = out?.replace(/\n$/, "");
  return args ? splitArgv0(args) : undefined;
}

/**
 * Runs `bin args` with no shell. `code` is null only when killed at its
 * timeout; any other failure (a crash, too much output) is -1. Rejects when
 * it could not start.
 */
export type CodexRun = (
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => Promise<{ code: number | null; stderr: string }>;

const START_ERRORS = new Set(["ENOENT", "EACCES", "ENOEXEC"]);

export const execCodex =
  (timeoutMs = CODEX_QUEUE_TIMEOUT_MS): CodexRun =>
  (bin, args, env) =>
    new Promise((resolve, reject) => {
      // The timeout is our own timer (not execFile's) so a test can drive it
      // with fake timers instead of waiting it out.
      let timedOut = false;
      // execFile validates its own timeout before spawning (an integer in
      // 0..MAX_SAFE_INTEGER, else ERR_OUT_OF_RANGE); our timer keeps that.
      if (
        !Number.isInteger(timeoutMs) ||
        timeoutMs < 0 ||
        timeoutMs > Number.MAX_SAFE_INTEGER
      ) {
        throw Object.assign(
          new RangeError(
            `The value of "timeout" is out of range. It must be ${Number.isInteger(timeoutMs) ? ">= 0 && <= 9007199254740991" : "an integer"}. Received ${timeoutMs}`,
          ),
          { code: "ERR_OUT_OF_RANGE" },
        );
      }
      const child = execFile(
        bin,
        args,
        { maxBuffer: 64 * 1024, env },
        (err, _stdout, stderr) => {
          clearTimeout(timer);
          if (!err) return resolve({ code: 0, stderr });
          const e = err as NodeJS.ErrnoException & {
            code?: number | string;
            killed?: boolean;
            signal?: NodeJS.Signals | null;
          };
          if (typeof e.code === "string" && START_ERRORS.has(e.code))
            return reject(err);
          resolve({
            // Only our timer yields null: a maxBuffer kill is -1.
            code: timedOut ? null : typeof e.code === "number" ? e.code : -1,
            stderr: String(stderr ?? ""),
          });
        },
      );
      // Like execFile's own timeout: armed only for a positive value (0 is
      // "no timeout"), and the stdio pipes are destroyed before the kill, so
      // a grandchild holding them open cannot keep the callback from firing.
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              timedOut = true;
              child.stdout?.destroy();
              child.stderr?.destroy();
              child.kill("SIGTERM");
            }, timeoutMs)
          : undefined;
    });

/**
 * A message as the Codex thread reads it: the same notice as Pi and omp, with
 * the bus msg_id on the header line so a retry is recognisable.
 */
export function codexText(
  agent: AgentRecord,
  mail: Mail,
  now?: number,
): string {
  const text = inboundMessageText(agent, mail, now);
  if (Buffer.byteLength(text) <= CODEX_TEXT_CAP) return text;
  return inboundMessageText(
    agent,
    {
      ...mail,
      notice: {
        size: mail.notice?.size ?? Buffer.byteLength(mail.body),
        msg_id: mail.msg_id,
      },
    },
    now,
  );
}

export type CodexTransportOptions = {
  steer?: typeof steerCodex;
  /** Finds the binary; called at start and again after a failure. */
  resolve: () => CodexBin | undefined;
  run: CodexRun;
  /** The CODEX_HOME attestation reads; `codex queue` writes there. */
  home: string;
  /** Whether Codex process `pid` is a host that wakes on a queued message. */
  wakes: (pid: number) => Promise<boolean>;
  /**
   * One durable record per queued id (attempt, queued, taken, lost), kept on
   * disk: never queued twice across restarts, and delivered (#2029) only once
   * a turn took the item (the rollout's user item), never from a missing or
   * unwritable record. Codex unloads an idle thread, and a queued item then
   * waits for the next client.
   */
  taken: Pick<
    TakenWatch,
    | "openTurn"
    | "state"
    | "maybe"
    | "attempt"
    | "queued"
    | "take"
    | "drop"
    | "reconcile"
  >;
  /** Codex's own queue store, read only; default reads `queue_1.sqlite` in `home`. Undefined: cannot tell. */
  queueStore?: (thread: string, head: string) => QueueRead | undefined;
  /** Clock seam for tests; default `Date.now`. */
  now?: () => number;
  log?: (msg: string) => void;
  /** The always-on event log: a key and ids, never the message. */
  event?: (
    name: string,
    fields: Record<string, string | number | undefined>,
  ) => void;
};

type Queue =
  | { ok: true; busy?: boolean; how: "spawned" | "steered" | "known" | "taken" }
  | { ok: false; taken: "maybe" | "no" | "nobin" };

/**
 * Delivers to a Codex thread with the user's own `codex queue` (D2), and only
 * to a thread loaded in a live host that wakes: it starts a turn with the
 * text, so exit 0 is delivered. A thread under `codex exec` (one-shot, no
 * wake) gets nothing and its mail stays pending, as for an offline agent; a
 * closed thread is refused by createDeliver like any other kind.
 */
const RESUME_UNSUPPORTED_RE =
  /unexpected argument ['"]?--resume['"]?|unknown (?:option|flag) ['"]?--resume['"]?|unrecognized (?:option|flag) ['"]?--resume['"]?/i;

export class CodexTransport {
  #bin: CodexBin | undefined;
  #missingLogged = false;
  /** Binary path that rejected `--resume` on `codex queue`; skipped on subsequent runs. */
  #noResumeBin: string | undefined;
  /** Ids whose `codex queue` runs now: never run twice at once. */
  #flight = new Set<string>();

  constructor(private readonly opts: CodexTransportOptions) {
    this.#bin = opts.resolve();
  }

  /** The binary in use, or undefined when none was found. */
  bin(): CodexBin | undefined {
    return this.#bin;
  }

  async deliver(agent: AgentRecord, mail: Mail): Promise<DeliverOutcome> {
    // Only a taken record acks; a queued or lost one stays queued, never queued twice.
    const st = this.opts.taken.state(mail.msg_id);
    if (st === "taken") return { ok: true };
    if (st === "queued" || st === "lost")
      return { ok: false, reason: "queued" };
    if (!(await this.#wakes(agent))) return { ok: false, reason: "queued" };
    const r = await this.#queue(
      agent.ref,
      agent.pid,
      mail.msg_id,
      codexText(agent, mail, this.opts.now?.()),
      {
        // A hub notice (the instance's own sender) is kept 6 h by the hub.
        ...(mail.from_name === INSTANCE_SENDER_NAME
          ? { ttlMs: NOTICE_WATCH_MS }
          : {}),
      },
    );
    // Just queued: a turn taking it acks it late. Steered into an active turn:
    // mark busy so createDeliver notifies the sender immediately. Found taken
    // on reconcile or started idle via turn/start: acked now.
    if (r.ok) {
      if (r.how === "taken") return { ok: true };
      if (r.how === "steered" || r.busy)
        return { ok: false, reason: "queued", busy: true };
      return { ok: false, reason: "queued" };
    }
    return { ok: false, reason: r.taken === "no" ? "timeout" : "queued" };
  }

  /** An Open Artifacts bus notice about mail `msgId` (expired or refused); never a message from a peer. */
  async notify(
    agent: AgentRecord,
    text: string,
    msgId: string,
  ): Promise<boolean> {
    if (!(await this.#wakes(agent))) return false;
    const r = await this.#queue(
      agent.ref,
      agent.pid,
      `notice:${msgId}`,
      `[oa-bus] ${text}`,
    );
    // Maybe told already: a second copy is worse than none.
    return r.ok || r.taken === "maybe";
  }

  /**
   * #2029: one fixed bus-written text into a thread that is not admitted, as
   * `id` (once per id, even after a failure). Only to a host that wakes on a
   * queued message (`pid` is that host); admission is not touched.
   */
  canWake(pid: number): Promise<boolean> {
    return this.opts.wakes(pid);
  }

  async wake(ref: string, pid: number, id: string, text: string) {
    if (!(await this.opts.wakes(pid))) return "no_host" as const;
    const r = await this.#queue(ref, pid, id, text);
    if (r.ok) return "sent" as const;
    return r.taken === "maybe" ? ("maybe" as const) : ("failed" as const);
  }

  #peek(thread: string, head: string): QueueRead | undefined {
    return (
      this.opts.queueStore ?? ((t, h) => readQueue(this.opts.home, t, h))
    )(thread, head);
  }

  /** What a hub delivery can say about an interrupted attempt; it never spawns. */
  #resolve(id: string, ref: string, head: string, watched: boolean): Queue {
    const unsettled = (reason: string): Queue => {
      this.opts.event?.("codex_undelivered_unknown", { thread: ref, reason });
      return { ok: false, taken: "maybe" };
    };
    // A bus wake or notice has no head to match.
    if (!watched) return unsettled("no_head");
    const rc = this.opts.taken.reconcile(id);
    if (rc === "taken") return { ok: true, how: "taken" };
    if (rc === "pending") return unsettled("rollout");
    const q = this.#peek(ref, head);
    if (!q) return unsettled("queue_unreadable");
    if (q.present) {
      this.opts.taken.queued(id);
      return { ok: true, how: "known" };
    }
    return unsettled("not_seen");
  }

  #wakes(agent: AgentRecord): Promise<boolean> {
    return agent.live ? this.opts.wakes(agent.pid) : Promise.resolve(false);
  }

  async #queue(
    ref: string,
    writerPid: number,
    id: string,
    text: string,
    watch: false | { ttlMs?: number } = false,
  ): Promise<Queue> {
    const st = this.opts.taken.state(id);
    if (st === "taken") return { ok: true, how: "taken" };
    // Maybe never landed: stays queued, so it ends expired, never a false Delivered.
    if (st === "queued" || st === "lost")
      return this.opts.taken.maybe(id)
        ? { ok: false, taken: "maybe" }
        : { ok: true, how: "known" };
    if (this.#flight.has(id)) return { ok: false, taken: "maybe" };
    const head = text.split("\n", 1)[0] ?? "";
    // An interrupted attempt is never queued again: a `codex queue` child that
    // was suspended can still commit its row, and nothing proves it dead. Only
    // a hub delivery to a thread that rejoined looks: found in the rollout is
    // taken, present in Codex's queue is queued; anything else stays pending
    // until it is taken or expires (and the hub tells the sender).
    if (st === "attempt") return this.#resolve(id, ref, head, !!watch);
    // The attempt is durable BEFORE any socket or CLI delivery (a check may read
    // the new user item before delivery finishes, and a crash must not forget it);
    // it also captures the rollout boundary, before the queue peek and the call,
    // so a take that lands between them is still found. Without a written
    // record nothing is sent: a retryable failure.
    if (
      !this.opts.taken.attempt(
        id,
        ref,
        watch ? head : undefined,
        watch ? watch.ttlMs : undefined,
      )
    ) {
      this.opts.event?.("codex_queue_failed", {
        thread: ref,
        reason: "record",
      });
      this.opts.log?.(
        `codex ${id} not queued: its record could not be written`,
      );
      return { ok: false, taken: "no" };
    }
    // Already in Codex's queue (a lost record file): do not queue it again.
    if (watch && this.#peek(ref, head)?.present) {
      this.opts.taken.queued(id);
      return { ok: true, how: "known" };
    }
    this.#flight.add(id);
    try {
      // #2956 / #3539: prefer app-server-control.sock (turn/steer for active
      // turns, thread/resume + turn/start for idle/unloaded threads) before
      // falling back to the `codex queue --resume` CLI subprocess.
      const result = await (this.opts.steer ?? steerCodex)(
        this.opts.home,
        ref,
        text,
        { writerPid },
      );
      if (result === "started") {
        if (this.opts.taken.take(id)) return { ok: true, how: "taken" };
        this.opts.taken.queued(id);
        return { ok: true, how: "spawned" };
      }
      if (result === "steered") {
        this.opts.taken.queued(id);
        return { ok: true, how: "steered" };
      }
      if (result === "uncertain") {
        this.opts.taken.queued(id, true);
        return { ok: false, taken: "maybe" };
      }
      this.opts.event?.("codex_steer_fallback", { thread: ref, ...result });
      const inProcess = result.reason === "in_process_writer";
      this.#bin ??= this.opts.resolve();
      const bin = this.#bin;
      if (!bin) {
        this.opts.taken.drop(id);
        // Stays pending at the hub, as for an offline agent; doctor says why.
        if (!this.#missingLogged)
          this.opts.log?.(
            "no codex binary found (config, PATH or the Codex app); Codex messages stay queued",
          );
        this.#missingLogged = true;
        return { ok: false, taken: "nobin" };
      }
      this.#missingLogged = false;
      // `=` keeps a value that starts with `-` from reading as an option.
      const baseArgs = ["queue", `--thread=${ref}`, `--message=${text}`];
      const useResume = !inProcess && this.#noResumeBin !== bin.path;
      const args = useResume ? [...baseArgs, "--resume"] : baseArgs;
      let res: Awaited<ReturnType<CodexRun>>;
      const busy = watch !== false && inProcess && this.opts.taken.openTurn(id);
      const runEnv = { ...process.env, CODEX_HOME: this.opts.home };
      try {
        res = await this.opts.run(bin.path, args, runEnv);
        if (
          useResume &&
          res.code !== 0 &&
          res.code !== null &&
          RESUME_UNSUPPORTED_RE.test(res.stderr)
        ) {
          this.#noResumeBin = bin.path;
          res = await this.opts.run(bin.path, baseArgs, runEnv);
        }
      } catch (e) {
        this.opts.taken.drop(id);
        this.#bin = undefined;
        this.opts.event?.("codex_queue_failed", {
          thread: ref,
          reason: "start",
        });
        this.opts.log?.(
          `codex queue could not start (${bin.path}): ${e instanceof Error ? e.message : String(e)}`,
        );
        return { ok: false, taken: "no" };
      }
      if (res.code === 0) {
        this.opts.taken.queued(id);
        return { ok: true, how: "spawned", busy };
      }
      if (res.code === null) {
        // Killed at its timeout: it may have written the row, and a second copy is worse than a late one.
        this.opts.taken.queued(id, true);
        this.opts.event?.("codex_queue_failed", {
          thread: ref,
          reason: "timeout",
        });
        this.opts.log?.(`codex queue for ${ref} timed out; not queued again`);
        return { ok: false, taken: "maybe" };
      }
      this.opts.taken.drop(id);
      this.#bin = undefined;
      this.opts.event?.("codex_queue_failed", {
        thread: ref,
        reason: "exit",
        code: res.code,
      });
      this.opts.log?.(
        `codex queue for ${ref} exited ${res.code}: ${stripTerminalControls(res.stderr.trim()).slice(0, 300)}`,
      );
      return { ok: false, taken: "no" };
    } finally {
      this.#flight.delete(id);
    }
  }
}

/** The default `wakes`: the process is there and is not `codex exec`. */
export const codexHostWakes = async (pid: number): Promise<boolean> => {
  const args = await processArgs(pid);
  return args !== undefined && hostWakes(args);
};

/** #2029: the one text a bus wake queues into a thread; nothing is added to it. */
export const CODEX_WAKE_TEXT = `Open Artifacts bus: messages are waiting for this thread. Call the tool ${CODEX_TOOL_NAMESPACE}__self once, by that literal name (do not look it up from a tool list), to register this thread. The messages then arrive in this chat.`;
