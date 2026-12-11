import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, readlinkSync } from "node:fs";
import { basename, join } from "node:path";
import {
  claudeSessionsDir,
  daemonSocketPath,
  detectT3CodeThread,
  readSessionFile,
  T3CODE_THREAD_ENV,
  t3codeHello,
} from "@oa/bus-adapter-claude-code";
import {
  claudePendingDir,
  claudeProcStartOf,
  createEventLog,
  MAIN_INSTANCE,
  nameProblem,
  writePendingProof,
} from "@oa/bus-daemon";
import {
  ADAPTER_CAPS,
  connectDaemon,
  type DaemonClient,
  daemonLinkProofResult,
  type Hello,
  HelloRefused,
  type LinkProofReply,
  systemTool,
  winBasename,
  winProcessInfo,
  winProcessSnapshot,
} from "@oa/bus-ipc";
import { PS_TIMEOUT_MS } from "@oa/bus-ipc/process-start";
import { LINK_PROOF_HEADER, LINK_WHY_HEADER } from "@oa/bus-protocol";
import { type Ctx, say } from "../context.ts";
import { UNBOUND_EVENT } from "../steps/claude-sessions.ts";

/** The most the helper waits for its log line. */
const LOG_WAIT_MS = 300;
/** #3289: synchronous attempts to read the Claude ancestor's start time before IPC. */
const PROC_START_ATTEMPTS = 3;
/** #2688: tight timeouts for T3 Code hello-based link_proof within Claude headersHelper budget. */
const T3CODE_HELLO_TIMEOUT_MS = 2_000;
const T3CODE_LINK_TIMEOUT_MS = 2_000;
const T3CODE_LINK_CAPS = [ADAPTER_CAPS.link, ADAPTER_CAPS.linkOrigin];

/** What the helper reads from the process table and the daemon; tests bring their own. */
export type ProofDeps = {
  /** A process's parent and executable name; null when it cannot be read. */
  proc: (pid: number) => { ppid: number; name: string } | null;
  /** Tells the daemon; boolean or `{ bound, reason }` (true when a live record took the hash). */
  link: (
    pid: number,
    hash: string,
    instance?: string,
  ) => Promise<boolean | LinkProofReply>;
  /** #2688: connects to the daemon with a hello frame to bind a T3 Code thread's proof. */
  connectT3Code?: (hello: Hello) => Promise<DaemonClient>;
  /** #2688: tells the daemon a T3 Code thread's proof hash over a hello'd connection. */
  linkT3Code?: (
    hello: Hello,
    hash: string,
    instance?: string,
  ) => Promise<boolean | LinkProofReply>;
  /** Current working directory for hello-based binding (default: `ctx.cwd || process.cwd()`). */
  cwd?: () => string;
  /** Current helper PID for hello-based binding (default: `process.pid`). */
  pid?: number;
  /** Start time of `pid` for PID-reuse verification when spooling a retry. */
  procStart?: (pid: number) => string | null;
  /** Whether a bus is installed in `ctx.home` (default: `machine.json` exists). */
  canSpool?: () => boolean;
  /** 32 random bytes. */
  random: () => Buffer;
  /** The helper's own parent: the shell, or Claude itself. */
  ppid: number;
  /** Live parent PID reader for ancestor re-verification (default: `() => process.ppid`). */
  currentPpid?: () => number;
};

/** Claude's process: its name is `claude` (or `claude.exe`, or the native build's versions file). */
const isClaude = (name: string) =>
  /^claude(?:\.exe)?$/i.test(name) ||
  /[\\/]claude[\\/]versions[\\/][^\\/]+$/i.test(name);

/** One `ps -o ppid=,comm=` line. The full path is kept when it is Claude's versions file. */
export function parsePs(out: string): { ppid: number; name: string } | null {
  const m = /^(\d+)\s+(.+)$/.exec(out.trim());
  if (!m) return null;
  const comm = m[2] as string;
  return { ppid: Number(m[1]), name: isClaude(comm) ? comm : basename(comm) };
}

/** One row of the process table: parent, executable name, and start time as Claude writes procStart. */
export type PsRow = { ppid: number; name: string; start: string };

/**
 * `ps -A -o pid=,ppid=,lstart=,comm=` output, one row per process. lstart is
 * always five fields (`Wed Dec  3 10:00:00 2026`) and keeps its own spacing,
 * the form Claude writes as procStart. Lines that do not parse are skipped.
 */
export function parsePsSnapshot(out: string): Map<number, PsRow> {
  const rows = new Map<number, PsRow>();
  for (const line of out.split("\n")) {
    const m =
      /^\s*(\d+)\s+(\d+)\s+(\S{3} \S{3} [ \d]\d \d\d:\d\d:\d\d \d{4})\s+(.+)$/.exec(
        line,
      );
    if (!m) continue;
    const comm = (m[4] as string).trim();
    rows.set(Number(m[1]), {
      ppid: Number(m[2]),
      name: isClaude(comm) ? comm : basename(comm),
      start: m[3] as string,
    });
  }
  return rows;
}

/**
 * #3593: the whole process table from ONE `ps` (macOS and other non-Linux
 * systems), bounded by PS_TIMEOUT_MS. Null when ps fails or times out. The
 * helper used to fork `ps` once per ancestor and again per check (8 to 20
 * forks), which a loaded Mac could not finish inside Claude's wait.
 */
function psSnapshot(): Map<number, PsRow> | null {
  if (process.platform === "win32") {
    const snap = winProcessSnapshot();
    if (!snap) return null;
    const rows = new Map<number, PsRow>();
    for (const [pid, info] of snap) {
      const comm = info.executablePath ?? info.name;
      rows.set(pid, {
        ppid: info.ppid,
        name: isClaude(comm) ? comm : winBasename(comm, true),
        start: info.creationDate ?? "",
      });
    }
    return rows.size > 0 ? rows : null;
  }
  try {
    const out = execFileSync(
      systemTool("ps"),
      ["-A", "-o", "pid=,ppid=,lstart=,comm="],
      {
        encoding: "utf8",
        timeout: PS_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
        // Claude writes procStart as `TZ=UTC LC_ALL=C ps -o lstart=`.
        env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
      },
    );
    const rows = parsePsSnapshot(out);
    return rows.size > 0 ? rows : null;
  } catch {
    return null;
  }
}

/** The procStart Claude wrote in its own `<pid>.json` (#3593 fallback: no fork). */
export function sessionFileStart(
  pid: number,
  dir: string = claudeSessionsDir(),
): string | null {
  const f = readSessionFile(dir, pid);
  if (f.state !== "ok") return null;
  const start = f.rec.procStart;
  return typeof start === "string" && start.length > 0 ? start : null;
}

/**
 * #3593: the helper's process reads. Linux reads /proc (no fork). Elsewhere
 * the first read takes one `ps` snapshot that every later read in this run
 * uses; only when that snapshot fails does a read fall back to one `ps` for
 * that pid. A start time falls back to the session file Claude wrote.
 */
export function processReads(
  opts: {
    linux?: boolean;
    snapshot?: () => Map<number, PsRow> | null;
    readProc?: (pid: number) => { ppid: number; name: string } | null;
    procStart?: (pid: number) => string | null;
    sessionStart?: (pid: number) => string | null;
  } = {},
): {
  proc: ProofDeps["proc"];
  procStart: (pid: number) => string | null;
} {
  const linux = opts.linux ?? process.platform === "linux";
  const read = opts.readProc ?? readProc;
  const liveStart = opts.procStart ?? claudeProcStartOf;
  const fileStart =
    opts.sessionStart ?? ((pid: number) => sessionFileStart(pid));
  let snap: Map<number, PsRow> | null | undefined;
  const table = () => {
    if (snap === undefined) snap = (opts.snapshot ?? psSnapshot)();
    return snap;
  };
  return {
    proc: (pid) => {
      if (linux) return read(pid);
      const t = table();
      if (!t) return read(pid);
      const row = t.get(pid);
      return row ? { ppid: row.ppid, name: row.name } : null;
    },
    procStart: (pid) => {
      let start: string | null = null;
      if (linux) {
        try {
          start = liveStart(pid);
        } catch {}
      } else {
        start = table()?.get(pid)?.start ?? null;
      }
      return start ?? fileStart(pid);
    },
  };
}

/** `/proc` on Linux; Windows CIM on win32; `ps` elsewhere. */
function readProc(pid: number): { ppid: number; name: string } | null {
  if (process.platform === "win32") {
    const info = winProcessInfo(pid);
    if (!info) return null;
    const comm = info.executablePath ?? info.name;
    return comm
      ? {
          ppid: info.ppid,
          name: isClaude(comm) ? comm : winBasename(comm, true),
        }
      : null;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 1).split(/\s+/)[2]);
    let exe = "";
    try {
      exe = readlinkSync(`/proc/${pid}/exe`);
    } catch {}
    const comm = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    return { ppid, name: isClaude(exe) ? exe : comm };
  } catch {}
  try {
    const out = execFileSync(
      systemTool("ps"),
      ["-o", "ppid=,comm=", "-p", String(pid)],
      {
        encoding: "utf8",
        timeout: PS_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    return parsePs(out);
  } catch {
    return null;
  }
}

/** The first process above `from` (itself included) whose executable is Claude. */
export function findClaude(
  from: number,
  proc: ProofDeps["proc"],
): number | undefined {
  let pid = from;
  for (let i = 0; i < 12 && pid > 1; i += 1) {
    const p = proc(pid);
    if (!p) return undefined;
    if (isClaude(p.name)) return pid;
    pid = p.ppid;
  }
  return undefined;
}

/** The token, trimmed; undefined when the file cannot be read or is empty. */
function tokenOf(file: string | undefined): string | undefined {
  if (!file) return undefined;
  try {
    return readFileSync(file, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * #2688: binds a proof hash for a Claude Code session running inside T3 Code
 * over a hello'd `t3code` daemon connection, enforcing `instance` so a proof
 * never binds on another instance's hub. Always closes the client.
 */
async function linkT3CodeProof(
  socketPath: string,
  hello: Hello,
  hash: string,
  instance: string | undefined,
  connectFn?: (hello: Hello) => Promise<DaemonClient>,
): Promise<LinkProofReply> {
  const client = await (connectFn
    ? connectFn(hello)
    : connectDaemon({
        path: socketPath,
        hello,
        timeoutMs: T3CODE_HELLO_TIMEOUT_MS,
        requestTimeoutMs: T3CODE_LINK_TIMEOUT_MS,
        unref: true,
      }));
  try {
    const caps = client.welcome.caps;
    if (!Array.isArray(caps) || !caps.includes(ADAPTER_CAPS.link)) {
      return { bound: false, reason: "link_unsupported" };
    }
    const reply = await client.request({
      type: "link_proof",
      hash,
      instance: instance ?? MAIN_INSTANCE,
    });
    if (reply.type === "link_proofed") {
      return {
        bound: reply.bound,
        ...(reply.reason === undefined ? {} : { reason: reply.reason }),
      };
    }
    return { bound: false };
  } finally {
    client.close();
  }
}

/**
 * The `headersHelper` of the instance's Claude entry (#1822). Claude runs it
 * at each connection and on a 401, and sends the JSON it prints as headers.
 * It makes a new proof, tells the daemon which Claude process it belongs to,
 * and prints the proof header. With `--token-file` it also prints what the
 * entry's old helper printed, the Authorization line. It never prints
 * Authorization for an OAuth entry: Claude would stop using its own sign-in.
 * Any problem prints only what the entry printed before and exits 0 (Claude
 * must still connect), and adds one line with the cause to the bus event log
 * (#2688), so doctor can say why a session is unlinked. No secret goes in it.
 */
export async function mcpProof(
  opts: { tokenFile?: string; instance?: string },
  ctx: Ctx,
  deps: ProofDeps = {
    ...processReads(),
    link: (pid, hash, instance) =>
      daemonLinkProofResult({
        path: daemonSocketPath(ctx.home),
        pid,
        hash,
        ...(instance === undefined ? {} : { instance }),
      }),
    random: () => randomBytes(32),
    ppid: process.ppid,
    currentPpid: () => process.ppid,
  },
): Promise<number> {
  const headers: Record<string, string> = {};
  const token = tokenOf(opts.tokenFile);
  if (token) headers.Authorization = `Bearer ${token}`;
  let why: string | undefined;
  let detail: string | undefined;
  let retrying = false;
  let claude: number | undefined;
  // #2793 S4: the proof is for one instance. No flag means main, and then the
  // daemon is told nothing new. A name that is not one is never turned into main.
  const instance =
    opts.instance === undefined || opts.instance === MAIN_INSTANCE
      ? undefined
      : opts.instance;
  const badInstance =
    instance !== undefined && nameProblem(instance) !== undefined;
  const rawT3Thread = ctx.env[T3CODE_THREAD_ENV];
  const hasT3ThreadEnv =
    typeof rawT3Thread === "string" && rawT3Thread.trim().length > 0;
  if (badInstance) {
    why = "bad_instance";
  } else if (hasT3ThreadEnv) {
    // #2688: inside T3 Code, Claude Code joins the bus as `kind: "t3code"`
    // (`agent_ref: "t3code:<threadId>"`), not `kind: "claude-code"`, so bind
    // the proof over a hello'd `t3code` connection rather than Claude PID IPC.
    const t3 = detectT3CodeThread(ctx.env);
    if (!t3) {
      why = "invalid_t3code_thread";
    } else {
      const cwd = deps.cwd?.() ?? (ctx.cwd || process.cwd());
      const hello = t3codeHello({
        threadId: t3.threadId,
        pid: deps.pid ?? process.pid,
        cwd,
        provider: "claude-code",
        caps: T3CODE_LINK_CAPS,
      });
      if (!hello) {
        why = "invalid_t3code_thread";
      } else {
        const proof = deps.random().toString("base64url");
        const hash = createHash("sha256").update(proof).digest("hex");
        try {
          const reply = deps.linkT3Code
            ? await (instance === undefined
                ? deps.linkT3Code(hello, hash)
                : deps.linkT3Code(hello, hash, instance))
            : await linkT3CodeProof(
                daemonSocketPath(ctx.home),
                hello,
                hash,
                instance,
                deps.connectT3Code,
              );
          const bound = typeof reply === "boolean" ? reply : reply.bound;
          const reason = typeof reply === "boolean" ? undefined : reply.reason;
          if (bound) {
            headers[LINK_PROOF_HEADER] = proof;
          } else if (reason === "not_added" || reason === "revoked") {
            headers[LINK_WHY_HEADER] = reason;
            why = reason;
          } else if (reason === "wrong_instance") {
            why = "wrong_instance";
          } else if (reason === "link_unsupported") {
            why = "link_unsupported";
          } else {
            why = "t3code_not_bound";
          }
        } catch (e) {
          if (e instanceof HelloRefused) {
            why = "t3code_hello_refused";
          } else {
            why = "daemon_unreachable";
            // The class only (never a message or a path): why the daemon was not reached.
            const code = (e as { code?: unknown })?.code;
            const msg = e instanceof Error ? e.message : "";
            detail =
              code === "ENOENT" || code === "ECONNREFUSED"
                ? code
                : /did not answer|time/i.test(msg)
                  ? "timeout"
                  : "other";
          }
        }
      }
    }
  } else {
    try {
      claude = findClaude(deps.ppid, deps.proc);
      if (claude === undefined) why = "no_claude_ancestor";
    } catch {
      why = "process_table_error";
    }
  }
  if (claude !== undefined) {
    const proof = deps.random().toString("base64url");
    const hash = createHash("sha256").update(proof).digest("hex");
    const installed = deps.canSpool
      ? deps.canSpool()
      : existsSync(join(ctx.home, "machine.json"));
    const readStart = (): string | null => {
      try {
        return (deps.procStart ?? claudeProcStartOf)(claude) || null;
      } catch {
        return null;
      }
    };
    type AncestorCheck = "same" | "lost" | "inconclusive";
    const checkClaudeAncestor = (): AncestorCheck => {
      let pid: number;
      try {
        pid = deps.currentPpid ? deps.currentPpid() : deps.ppid;
      } catch {
        return "inconclusive";
      }
      for (let i = 0; i < 12 && pid > 1; i += 1) {
        let p: { ppid: number; name: string } | null;
        try {
          p = deps.proc(pid);
        } catch {
          return "inconclusive";
        }
        if (!p) return "inconclusive";
        if (isClaude(p.name)) return pid === claude ? "same" : "lost";
        pid = p.ppid;
      }
      return "lost";
    };
    const verifyClaudeAncestor = (): AncestorCheck => {
      for (let attempt = 0; attempt < PROC_START_ATTEMPTS; attempt += 1) {
        const check = checkClaudeAncestor();
        if (check !== "inconclusive") return check;
      }
      return "inconclusive";
    };
    // #3289: capture original process start time BEFORE the asynchronous link
    // call, retrying a transient null read only while `claude` is still our
    // live Claude ancestor (an exited ancestor cannot re-enter our parent
    // chain, so confirming parentage after readStart prevents capturing a
    // reused PID's start time). Distinguish lost/unverifiable ancestry from an
    // unreadable start time, retrying inconclusive process-table reads within
    // PROC_START_ATTEMPTS while still requiring successful revalidation before
    // binding or spooling.
    type StartCapture =
      | { kind: "ok"; procStart: string }
      | { kind: "missing" }
      | {
          kind: "lost_ancestor";
          why: "no_claude_ancestor" | "process_table_error";
        };
    const failAncestor = (check: "lost" | "inconclusive"): StartCapture => ({
      kind: "lost_ancestor",
      why: check === "lost" ? "no_claude_ancestor" : "process_table_error",
    });
    const captureOrigProcStart = (): StartCapture => {
      for (let attempt = 0; attempt < PROC_START_ATTEMPTS; attempt += 1) {
        if (attempt > 0) {
          const pre = verifyClaudeAncestor();
          if (pre !== "same") return failAncestor(pre);
        }
        const start = readStart();
        if (start !== null) {
          const post = verifyClaudeAncestor();
          return post === "same"
            ? { kind: "ok", procStart: start }
            : failAncestor(post);
        }
      }
      const finalCheck = verifyClaudeAncestor();
      return finalCheck === "same"
        ? { kind: "missing" }
        : failAncestor(finalCheck);
    };
    const capture: StartCapture = installed
      ? captureOrigProcStart()
      : { kind: "missing" };
    if (capture.kind === "lost_ancestor") {
      why = capture.why;
    } else {
      const origProcStart = capture.kind === "ok" ? capture.procStart : null;
      let transientReason:
        | "daemon_unreachable"
        | "process_not_matched"
        | undefined;
      try {
        const reply = await (instance === undefined
          ? deps.link(claude, hash)
          : deps.link(claude, hash, instance));
        const bound = typeof reply === "boolean" ? reply : reply.bound;
        const reason = typeof reply === "boolean" ? undefined : reply.reason;
        if (bound) {
          headers[LINK_PROOF_HEADER] = proof;
        } else if (reason === "not_added" || reason === "revoked") {
          // #3290: permanent refusal for this instance — emit the non-secret
          // LINK_WHY_HEADER (never a proof and never spooled) so writes on that
          // instance report the failed link while non-bus users stay silent.
          headers[LINK_WHY_HEADER] = reason;
          why = reason;
        } else if (reason === "wrong_instance") {
          why = "wrong_instance";
        } else {
          why = "process_not_matched";
          transientReason = "process_not_matched";
        }
      } catch (e) {
        why = "daemon_unreachable";
        transientReason = "daemon_unreachable";
        // The class only (never a message or a path): why the daemon was not reached.
        const code = (e as { code?: unknown })?.code;
        const msg = e instanceof Error ? e.message : "";
        detail =
          code === "ENOENT" || code === "ECONNREFUSED"
            ? code
            : /did not answer|time/i.test(msg)
              ? "timeout"
              : "other";
      }
      // #3289: Claude Code caches headersHelper output for the entire MCP
      // connection and never re-runs it without a manual /mcp Reconnect. When an
      // installed bus hits a transient failure AND we captured the original
      // Claude process's start time before the async link call (and it has not
      // already moved to a replacement process), spool ONLY the SHA-256 hash for
      // the daemon to retry automatically and still print the proof header so
      // the session links with zero user action.
      if (transientReason !== undefined && installed && origProcStart) {
        const afterStart = readStart();
        if (
          afterStart === origProcStart ||
          (afterStart === null && verifyClaudeAncestor() === "same")
        ) {
          try {
            writePendingProof(claudePendingDir(ctx.home), {
              v: 1,
              pid: claude,
              hash,
              at: ctx.now(),
              procStart: origProcStart,
              ...(instance !== undefined ? { instance } : {}),
              reason: transientReason,
            });
            headers[LINK_PROOF_HEADER] = proof;
            retrying = true;
          } catch {}
        }
      }
    }
  }
  // Claude's connect comes first: the headers go out before the log is touched.
  say(ctx, JSON.stringify(headers));
  if (why !== undefined)
    try {
      const events = createEventLog(join(ctx.home, "logs", "events.log"));
      events(UNBOUND_EVENT, {
        reason: why,
        ...(detail !== undefined ? { code: detail } : {}),
        ...(retrying ? { state: "retrying" } : {}),
      });
      // Bounded: a slow disk never holds the helper up.
      await Promise.race([
        events.flush(),
        new Promise((r) => setTimeout(r, LOG_WAIT_MS).unref()),
      ]);
    } catch {}
  return 0;
}
