import { execFile, execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { busHome } from "@oa/bus-adapter-claude-code";
import {
  CODEX_REFUSALS,
  CODEX_TOOL_NAMESPACE,
  CodexReadTool,
  type Hello,
  isValidPid as isValidWinPid,
  SPAWNED_SOURCES,
  systemTool,
  winProcessSnapshot,
} from "@oa/bus-ipc";
import {
  CodexDirectCallIdSchema,
  CodexExecCallIdSchema,
  CodexItemIdSchema,
  CodexThreadIdSchema,
  CodexToolNameSchema,
  canonicalArgsSha256,
  LinkProofHashSchema,
} from "@oa/bus-protocol";
import { parse as parseToml } from "smol-toml";
import type { CodexControlThread } from "./codex-control.ts";
import { sqliteReadOnlyHolds } from "./codex-queue-store.ts";
import { sameDarwinProcesses } from "./darwin-procs.ts";
import { lstartEpoch } from "./presence/opencode.ts";
import {
  batchProbe,
  type WindowsProbes,
  windowsProbes,
} from "./process-inspection.ts";
import { lockHoldersWindows } from "./win-locks.ts";

export { CODEX_REFUSALS, CODEX_TOOL_NAMESPACE } from "@oa/bus-ipc";
export type { CodexControlThread };

/**
 * #1856: where install keeps the instance entry it swapped for the Codex
 * proxy, in the bus home. Its `name` is the entry's key, whose tool namespace
 * the proxy's calls carry.
 */
export const CODEX_PROXY_ENTRY_FILE = "codex-mcp-entry.json";

/**
 * The tool namespace of the proxied entry, as Codex names it: `mcp__` and the
 * key, every character outside [A-Za-z0-9_] as `_` (codex-codex-mcp tools.rs,
 * sanitize_responses_api_tool_name). Empty when no entry was swapped or the
 * file is unreadable. Codex adds a hash suffix when two servers' names
 * collapse to one; such a call is then simply not attested (unlinked).
 */
export function codexProxyNamespaces(busHome: string): string[] {
  try {
    const v: unknown = JSON.parse(
      readFileSync(`${busHome}/${CODEX_PROXY_ENTRY_FILE}`, "utf8"),
    );
    const name = (v as { name?: unknown } | null)?.name;
    if (typeof name !== "string" || name === "") return [];
    const ns = `mcp__${name.replace(/[^A-Za-z0-9_]/g, "_")}`;
    return ns === CODEX_TOOL_NAMESPACE ? [] : [ns];
  } catch {
    return [];
  }
}

/**
 * #3108: where install records the Codex config entries that reach an
 * instance (`url` = `<origin>/mcp`) with a sign-in oa-bus cannot proxy (Codex's
 * own OAuth). Names and origins only, never a value. The daemon reads it to
 * know which tool namespaces to link through a server call check.
 */
export const CODEX_OA_ENTRIES_FILE = "codex-oa-entries.json";

/** Codex's tool namespace for a config entry key (see `codexProxyNamespaces`). */
export const codexEntryNamespace = (name: string): string =>
  `mcp__${name.replace(/[^A-Za-z0-9_]/g, "_")}`;

/**
 * A hub address as the origin install records (a ws or wss one as http or
 * https). The same rule as the CLI's `originOf` (bus-cli/src/machine.ts); a
 * test in bus-cli pins the two together.
 */
export const instanceOrigin = (hub: string): string => {
  try {
    return new URL(hub.replace(/^ws(s?):/, "http$1:")).origin;
  } catch {
    return hub;
  }
};

/** At most this many entries are read per instance. */
const OA_ENTRIES_MAX = 16;

/**
 * The recorded entry keys for the instance at `origin`. Empty when the file is
 * missing, unreadable or names none. Never throws.
 */
export function codexOaEntries(busHome: string, origin: string): string[] {
  try {
    const v: unknown = JSON.parse(
      readFileSync(`${busHome}/${CODEX_OA_ENTRIES_FILE}`, "utf8"),
    );
    const list = (v as { instances?: unknown } | null)?.instances;
    if (!Array.isArray(list)) return [];
    const out: string[] = [];
    for (const i of list) {
      if (!record(i) || i.origin !== origin || !Array.isArray(i.names))
        continue;
      for (const n of i.names)
        if (
          typeof n === "string" &&
          n !== "" &&
          n.length <= 128 &&
          out.length < OA_ENTRIES_MAX
        )
          out.push(n);
    }
    return out;
  } catch {
    return [];
  }
}

/** A thread's first scan starts this far from the end: the open call is near it. */
export const TAIL_CAP = 8 * 1024 * 1024;
/**
 * A longer line is skipped, never buffered: an oa_bus call or its output is
 * small, and session_meta (with base_instructions) is tens of KB.
 */
const LINE_CAP = 1024 * 1024;
/**
 * session_meta holds base_instructions and the user's instructions: tens of
 * KB seen, so a far larger cap. It is read once per thread.
 */
const META_CAP = 8 * 1024 * 1024;
const CHUNK = 64 * 1024;

export type Hold = { pid: number; file: string };

/** The parent, unabridged start time (ps lstart or CIM UTC) and executable. */
export type Proc = { ppid: number; start: string; comm: string };

/** Evidence for one decision. A failed read must never fall back to a
 * synchronous probe or a previous decision's evidence. */
export type CodexInspection = {
  procs: NonNullable<CodexAttestDeps["procs"]>;
  holding: typeof holdingFiles;
  holdersOf: NonNullable<CodexAttestDeps["holdersOf"]>;
};

export type CodexAttestDeps = {
  windows?: WindowsProbes;
  /** Codex's home; default `${CODEX_HOME:-~/.codex}` as the daemon sees it. */
  home?: string;
  /** One `ps -o pid=,ppid=,lstart=,comm=` for all of `pids`; a gone pid is absent. */
  procs?: (pids: number[]) => Map<number, Proc> | undefined;
  /** Optional async process reader for background liveness ticks. */
  sweepProcs?: (pids: number[]) => Promise<Map<number, Proc> | undefined>;
  /** Async process inspection for socket hellos. Defaults to a fresh batched ps on POSIX. */
  helloProcs?: (pids: number[]) => Promise<Map<number, Proc> | undefined>;
  /** One batch of writer checks for the given (pid, file) pairs. */
  holding?: typeof holdingFiles;
  /** Test seam for the live Darwin identity check on warm hellos. */
  sameProcesses?: typeof sameDarwinProcesses;
  /** #2029: every pid holding each file, for discovery and wake-up. */
  holdersOf?: (files: string[]) => Map<string, number[]> | undefined;
  /** Is this rollout's current writer a provider under the live T3 server? */
  underT3Code?: (pid: number, start: string) => boolean;
  /** Test overrides (#2079): the OS and the /proc root the default holder lookup reads. */
  platform?: NodeJS.Platform;
  procRoot?: string;
  /** Wait before reading an absent call once more; default 50 ms. */
  retryMs?: number;
  /** The wait itself; default a timer, so the daemon keeps serving. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * #1856: tool namespaces besides `mcp__oa_bus` whose calls may be attested
   * (the instance's proxied entry). Read at each check.
   */
  namespaces?: () => readonly string[];
};

export type CodexAttest =
  | {
      ok: true;
      cwd: string;
      pid: number;
      /** #1856: the call was a proxied Open Artifacts call: only link_proof may follow. */
      linkOnly?: true;
      /** Reuse this hello's process and lock evidence to check a prior writer. */
      inspection?: CodexInspection;
    }
  | { ok: false; reason: string };

export type CodexAttestor = {
  /** Read the process and writer evidence for one Windows sweep or discovery. */
  inspectWindows?: (
    threads: readonly string[],
    pids?: number[],
  ) => Promise<CodexInspection>;
  /** May await process inspection and one retry for an absent call. */
  attest: (
    hello: Hello,
    priorPid?: number,
  ) => CodexAttest | Promise<CodexAttest>;
  /** `attest` without the retry: an absent call is refused at once. */
  attestNow: (hello: Hello) => CodexAttest;
  /**
   * The threads, of those given, whose process is still the one pinned and,
   * with `relock`, still holds the thread's lock. A thread that misses the
   * lock keeps its proof (Codex unloads idle threads and reloads them), so a
   * later sweep with the same pid holding the lock again revives it; a process
   * that is gone or restarted is forgotten. A check that could not run (ps or
   * lsof timed out) is unknown: every thread given as live stays in the set.
   * Threads with `live: false` join the set only on a relock that finds the lock held.
   */
  sweep: (
    live: { thread: string; pid: number; live?: boolean }[],
    relock: boolean,
    inspect?: CodexAttestDeps["procs"] | CodexInspection,
    onCwd?: (thread: string, cwd: string) => void,
  ) => Set<string>;
  /**
   * #2029: for each thread given, a `codex` process that holds its writer lock
   * and has no proof for it, with the start `ps` shows. A thread nobody holds,
   * or whose holder is proven or not `codex`, is absent. Undefined when lsof
   * or ps could not run. Admits nothing.
   */
  holders: (
    threads: string[],
    io?: CodexInspection,
  ) => Map<string, { pid: number; start: string }> | undefined;
  /** The start time pinned for a codex process, if it is pinned (#1748). */
  startOf: (pid: number) => string | undefined;
  /**
   * #1748: takes back a thread this daemon attested before it restarted. The
   * process must still be `codex` with the start time it was pinned at, and
   * still hold the thread's lock (a `sweep` with relock). The trust is the
   * daemon's own earlier attestation; nothing in CODEX_HOME is believed more
   * than at the first hello. A thread that fails leaves nothing behind.
   */
  restore: (
    r: { thread: string; pid: number; start: string },
    io?: CodexInspection,
  ) => CodexRestore;
  /**
   * #3108: a call the server saw at /mcp (an entry Codex signs in itself, so
   * the call carries no proof) is open in `o.pid`'s thread. Returns the
   * namespace that matched, or false. The frame is hostile: it is validated
   * before any path is built. No process-tree check: the call came over the
   * network, not from an adapter this daemon spawned, so the bar is the same
   * rollout, lock and subagent checks plus the live Codex process the daemon
   * itself holds (design page: https://artifacts.leourbina.com/a/zMwG9y2ED2KeBnmg).
   */
  remote: (
    check: unknown,
    o: { pid: number; namespaces: readonly string[]; cwd?: string },
    io?: CodexInspection,
  ) => Promise<{ ns: string } | false>;
  /**
   * #3027: threads whose writer lock is currently held by a live `codex`
   * process (no rollout required; skips on-disk subagent/spawned rollouts).
   * Undefined when lock or process inspection fails.
   */
  heldLocks: (
    threads: readonly string[],
    io?: CodexInspection,
  ) => Set<string> | undefined;
  /**
   * #3393: discovers live user Codex threads holding writer locks in
   * `$CODEX_HOME/thread-writer-locks/` that are not in `known` (or only those
   * in `only`), pinning each live `codex` holder and recording its proof so
   * `sweep()`, `attest()`, and `remote()` recognize it before any `oa_bus`
   * tool call. Returns undefined when lock or process inspection fails.
   */
  discover: (
    known: ReadonlySet<string>,
    only?: readonly string[],
    control?: ReadonlyMap<string, CodexControlThread>,
    io?: CodexInspection,
  ) => DiscoveredCodex[] | undefined;
};

/** #3393: one live non-subagent Codex thread discovered from its writer lock and rollout. */
export type DiscoveredCodex = {
  thread: string;
  pid: number;
  start: string;
  cwd: string;
};

/**
 * #2202, #2297: how a restore ended. `unknown` is a process read that gave no
 * answer (ps timed out): retry later, never admit. `dropped` carries a fixed
 * reason for the event log.
 */
export type CodexRestore =
  | { cwd: string }
  | { unknown: true }
  | {
      dropped:
        | "other_process"
        | "no_rollout"
        | "subagent"
        | "no_lock"
        | "t3code";
    };

/** What a thread proved under one (P, start). `rollout` is absent until Codex materializes it (#3027). */
type Proof = { cwd: string; rollout?: string };

type OpenCall = {
  at: number;
  turn: string | undefined;
  /** A call under the proxied entry's namespace, not oa_bus (#1856). */
  proxied?: true;
};

/** A code-mode `exec` custom_tool_call with no output yet (C27). */
type OpenExec = OpenCall & { call: string };

/** The call id Codex mints for each call an `exec` makes (codex-rs delegate.rs). */
const EXEC_CALL = /^exec-[0-9a-f-]{36}$/;

/** What `visitLine` keeps from a rollout. */
type Seen = {
  /**
   * mcp__oa_bus calls with no output yet: each line's timestamp (ms) and its
   * turn. The end of that turn closes it.
   */
  open: Map<string, OpenCall>;
  /**
   * Code mode: open `exec` calls that name an Open Artifacts bus tool, by item id
   * (`_meta.itemId`), closed the same ways.
   */
  execs: Map<string, OpenExec & { reads: string[] }>;
  /** #2029: open `exec` calls that name no bus tool literally (a dynamic lookup), kept to tell the agent why. */
  lookups: Map<string, OpenExec>;
  /**
   * The last `task_started` turn: the thread's latest. Codex 0.165 rollouts
   * show no nested turns, so an earlier one never becomes latest again.
   */
  latest: string | undefined;
  /** `exec-<uuid>` call ids Codex reported done: never admitted. */
  done: Set<string>;
  /**
   * #3108, remote scans only: open function_calls under an instance entry's
   * namespace, by call id, and open exec scripts by item id. Both close the
   * way `open` and `execs` do.
   */
  remote: boolean;
  calls: Map<string, RemoteCall>;
  scripts: Map<string, OpenExec & { input: string }>;
};

type RemoteCall = OpenCall & { ns: string; tool: string; args: string };

/** Remote scans keep this many open calls and scripts; the oldest go first. */
const REMOTE_KEEP = 256;
/** A script or arguments text longer than this is not kept (never attested). */
const REMOTE_TEXT_CAP = 256 * 1024;

const seen = (remote = false): Seen => ({
  open: new Map(),
  execs: new Map(),
  lookups: new Map(),
  latest: undefined,
  done: new Set(),
  remote,
  calls: new Map(),
  scripts: new Map(),
});

const keep = <V>(m: Map<string, V>, k: string, v: V) => {
  m.delete(k);
  m.set(k, v);
  while (m.size > REMOTE_KEEP) m.delete(m.keys().next().value as string);
};

/** Admitted call ids kept per thread, oldest dropped first. */
const USED_CAP = 4096;

/** A thread's rollout, read forward from `offset`: only appended bytes are new. */
type Scan = Seen & {
  rollout: string;
  /** -1 until the first read, which starts TAIL_CAP from the end. */
  offset: number;
  /** The process that built the scan, for pruning when it goes. */
  pid: number;
};

export const codexHome = (): string =>
  process.env.CODEX_HOME || join(homedir(), ".codex");

const lockOf = (home: string, thread: string) =>
  join(home, "thread-writer-locks", `${thread}.lock`);

/** A regular file, not a symlink: a link could point the check at another thread. */
const plainFile = (path: string): boolean => {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * The codex check (D1): the adapter's parent P is a `codex` process whose
 * start is pinned at its first hello, P holds the thread's writer lock, the
 * thread's rollout has this call id as an unanswered `mcp__oa_bus`
 * function_call, and the thread is not a subagent. Stateful: one per daemon.
 *
 * Code mode (C27, docs/probes/codex.md §2): the call id is a fresh
 * `exec-<uuid>` the rollout never has, so the hello's item id must instead be
 * an open `exec` custom_tool_call that names an Open Artifacts bus tool, in the thread's
 * latest turn, which is the request's; one exclusive hello or only frame-bound reads per exec.
 *
 * The bar assumes nothing but Codex writes to CODEX_HOME (docs/probes/codex.md
 * §2): a same-user writer there can forge the rollout and the lock.
 */
export function codexAttestor(deps: CodexAttestDeps = {}): CodexAttestor {
  const platform = deps.platform ?? process.platform;
  const darwin = platform === "darwin";
  const windows = platform === "win32";
  const isCodex = ({ comm }: Proc) =>
    windows ? /(?:^|[\\/])codex\.exe$/i.test(comm) : basename(comm) === "codex";
  // CIM already supplies ISO UTC. Keep the full stamp for PID reuse checks,
  // but use the next whole second as the call cutoff, just as for ps lstart.
  const firstCallAt = (start: string) => {
    const seconds = windows
      ? Math.floor(Date.parse(start) / 1000)
      : lstartEpoch(start);
    return ((seconds ?? Number.POSITIVE_INFINITY) + 1) * 1000;
  };
  const procs = deps.procs ?? psRows;
  const win =
    windows && !deps.procs ? (deps.windows ?? windowsProbes()) : undefined;
  const readHello =
    deps.helloProcs ?? (deps.procs || windows ? undefined : psRowsAsync);
  const helloRows = readHello && batchProbe(readHello, true);
  // Cache verified pairs together. A new child must prove its actual parent.
  const verified = new Map<number, { parent: Proc; child: Proc; at: number }>();
  const holding: typeof holdingFiles =
    deps.holding ?? ((pairs, live) => holdingFiles(pairs, live, platform));
  const lockHolders = (files: string[], dir?: string) => {
    if (deps.holdersOf) return deps.holdersOf(files);
    if (platform === "linux") return lockHoldersLinux(files, deps.procRoot);
    if (windows) return lockHoldersWindows(files);
    return dir ? lsofDirHolders(dir, files, true) : lsofHolders(files, true);
  };
  const retryMs = deps.retryMs ?? 50;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  /** P's start time, pinned at its first proven hello. */
  const pinned = new Map<number, string>();
  /** Keyed by `${P}\0${start}\0${thread}`. */
  const proofs = new Map<string, Proof>();
  /** Proofs whose thread missed its lock: kept for revival, but a hello must show the lock again. */
  const lapsed = new Set<string>();
  /** Rebuilt on demand from a proof, so pruning one P's scan never strands another's proof. */
  const scans = new Map<string, Scan>();
  /**
   * Call ids already admitted, per thread, for the daemon's lifetime: never
   * pruned with a process, so a resumed thread cannot replay one.
   */
  const used = new Map<string, Set<string>>();
  /** Code-mode exec item ids already admitted, kept the same way. */
  const usedItems = new Map<string, Map<string, "reads" | "exclusive">>();
  const spend = (thread: string, id: string) => {
    const set = used.get(thread) ?? new Set<string>();
    set.add(id);
    if (set.size > USED_CAP) set.delete(set.values().next().value as string);
    used.set(thread, set);
  };
  /** Each thread's session_meta, read once per rollout. */
  const metas = new Map<
    string,
    { rollout: string; meta: Record<string, unknown> }
  >();
  const metaOf = (rollout: string, thread: string) => {
    const had = metas.get(thread);
    if (had?.rollout === rollout) return had.meta;
    const meta = sessionMeta(rollout, thread);
    if (meta) metas.set(thread, { rollout, meta });
    return meta;
  };
  // T3's app-server also takes a Codex writer lock. Suppress only passive
  // registration. A T3 MCP call still needs the full Codex attestation below.
  // The originator alone survives a later standalone resume.
  const t3Provider = (
    meta: Record<string, unknown> | undefined,
    pid: number,
    start: string,
  ) => meta?.originator === "T3 Code" && deps.underT3Code?.(pid, start);
  const no = (reason: string) => ({ ok: false as const, reason });

  /** P is gone or is another process now: nothing it proved stands. */
  const forget = (p: number) => {
    pinned.delete(p);
    for (const [pid, entry] of verified)
      if (pid === p || entry.child.ppid === p) verified.delete(pid);
    for (const k of proofs.keys())
      if (k.startsWith(`${p}\0`)) {
        proofs.delete(k);
        lapsed.delete(k);
      }
    for (const [t, s] of scans) if (s.pid === p) scans.delete(t);
  };

  // The synchronous decision code can only see evidence collected for
  // this operation. A new owner pinned during an OS read cannot be evicted
  // by a stale observation.
  const observedProcesses = (
    pids: number[],
    rows: Rows,
    before: ReadonlyMap<number, string>,
  ): CodexInspection["procs"] => {
    const observed = new Set(pids);
    const current = (id: number) =>
      observed.has(id) &&
      (before.get(id) === pinned.get(id) ||
        (pinned.has(id) && rows?.get(id)?.start === pinned.get(id)));
    return (ids) => (ids.every(current) ? rows : undefined);
  };

  const inspection = (
    procs: CodexInspection["procs"],
    files: string[],
    writers: Map<string, number[]> | undefined,
  ): CodexInspection => {
    const checked = new Set(files);
    const holdersOf = (paths: string[]) =>
      paths.every((f) => checked.has(f)) ? writers : undefined;
    return {
      procs,
      holdersOf,
      holding: (pairs) => {
        const held = holdersOf(pairs.map((p) => p.file));
        return (
          held &&
          pairs.map(({ file, pid }) => held.get(file)?.includes(pid) ?? false)
        );
      },
    };
  };

  const inspectWindows = async (
    reader: WindowsProbes,
    threads: readonly string[],
    pids: number[] = [],
  ) => {
    const home = deps.home ?? codexHome();
    const files = threads
      .filter((t) => CodexThreadIdSchema.safeParse(t).success)
      .map((t) => lockOf(home, t))
      .filter(plainFile);
    const before = new Map(pinned);
    const writers = await reader.writers(files);
    const ids = validPids([
      ...pids,
      ...Array.from(writers?.values() ?? []).flat(),
    ]).filter(isValidWinPid);
    const snapshot = observedProcesses(
      ids,
      ids.length ? await reader.processes(ids) : new Map<number, Proc>(),
      before,
    );
    return inspection(snapshot, files, writers);
  };

  const parentOf = (rows: Rows, child: number, p: number) => {
    // 1. Parent: the claimed ppid is the adapter's real parent, and it is codex.
    // ps timed out or failed: unknown, never "not Codex" and never admitted.
    if (!rows) return no(CODEX_REFUSALS.procUnknown);
    const proc = rows.get(p);
    if (!proc || rows.get(child)?.ppid !== p || !isCodex(proc))
      return no(CODEX_REFUSALS.notCodex);
    const was = pinned.get(p);
    if (was !== undefined && was !== proc.start) {
      // A reused pid: the next call proves itself afresh.
      forget(p);
      return no(CODEX_REFUSALS.restarted);
    }
    return proc;
  };

  const check = (
    hello: Hello,
    retry: boolean,
    inspect = procs,
    holds = holding,
  ): CodexAttest | Promise<CodexAttest> => {
    const cx = hello.codex;
    if (!cx || cx.thread_id !== hello.agent_ref)
      return no("codex hello does not name its thread");
    const home = deps.home ?? codexHome();
    const thread = cx.thread_id;
    const p = cx.ppid;
    const pids = validPids([hello.pid, p]);
    const proc = parentOf(
      pids.length ? inspect(pids) : new Map<number, Proc>(),
      hello.pid,
      p,
    );
    if ("ok" in proc) return proc;
    const key = `${p}\0${proc.start}\0${thread}`;
    const row = threadRow(home, thread);
    let proof = proofs.get(key);
    if (row && isSubagent(row.source)) return no(CODEX_REFUSALS.subagent);
    // Materializing or rotating the rollout invalidates the file proof, not
    // the pinned writer. Only that uninterrupted writer gets a PID-only scan.
    if (
      proof?.rollout &&
      row?.rollout_path &&
      row.rollout_path !== proof.rollout
    ) {
      // Retire the old file even if the new one cannot be read yet.
      proof = { cwd: proof.cwd };
      proofs.set(key, proof);
    }
    if (windows || !proof?.rollout || lapsed.has(key)) {
      const lock = lockOf(home, thread);
      try {
        if (!lstatSync(lock).isFile()) {
          if (proof) lapsed.add(key);
          return no(CODEX_REFUSALS.notLoaded);
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT")
          return no(CODEX_REFUSALS.lockUnknown);
        if (proof) lapsed.add(key);
        return no(CODEX_REFUSALS.lockMissing);
      }
      const continuing = darwin && proof && !lapsed.has(key) ? [lock] : [];
      const held = holds([{ pid: p, file: lock }], continuing)?.[0];
      if (held === undefined) return no(CODEX_REFUSALS.lockUnknown);
      if (!held) {
        if (proof) lapsed.add(key);
        return no(CODEX_REFUSALS.notLoaded);
      }
      lapsed.delete(key);
    }
    if (!proof?.rollout) {
      // 4. Not a subagent: the db decides; the rollout's session_meta when it can't.
      const rollout = row?.rollout_path ?? globRollout(home, thread);
      if (!rollout || !plainFile(rollout))
        return no(CODEX_REFUSALS.callNotFound);
      const meta = metaOf(rollout, thread);
      if (!meta) return no(CODEX_REFUSALS.callNotFound);
      if (
        isSubagent(meta.source) ||
        SPAWNED_SOURCES.has(String(meta.thread_source))
      )
        return no(CODEX_REFUSALS.subagent);
      const cwd = row?.cwd ?? absoluteCwd(meta.cwd);
      if (!cwd) return no(CODEX_REFUSALS.callNotFound);
      proof = { cwd, rollout };
      pinned.set(p, proc.start);
      proofs.set(key, proof);
    } else if (row?.cwd && row.cwd !== proof.cwd) {
      proof = { ...proof, cwd: row.cwd };
      proofs.set(key, proof);
    }
    // The hint is never enough, but an honest one saying subagent is believed.
    if (cx.thread_source && SPAWNED_SOURCES.has(cx.thread_source))
      return no(CODEX_REFUSALS.subagent);
    // 3. Call: this call id is in flight in this thread's current turn,
    // written by P (not before P started), and new to us.
    if (used.get(thread)?.has(cx.call_id))
      return no(CODEX_REFUSALS.callNotFound);
    const provenRollout = proof.rollout;
    if (!provenRollout) return no(CODEX_REFUSALS.callNotFound);
    let scan = scans.get(thread);
    if (scan?.rollout !== provenRollout) {
      scan = { rollout: provenRollout, offset: -1, pid: p, ...seen() };
      scans.set(thread, scan);
    }
    const since = firstCallAt(proc.start);
    const isOpen = (sc: Scan) => (sc.open.get(cx.call_id)?.at ?? -1) >= since;
    // Code mode: the exec is open in this turn, the thread's latest, and was
    // written by P; the call id is Codex-shaped and not reported done.
    const item = cx.item_id;
    const execOpen = (sc: Scan) => {
      if (!item || !cx.turn_id || !EXEC_CALL.test(cx.call_id)) return false;
      const e = sc.execs.get(item);
      return (
        e !== undefined &&
        (!cx.read_tool || e.reads.includes(cx.read_tool)) &&
        e.at >= since &&
        e.turn === cx.turn_id &&
        sc.latest === e.turn &&
        !sc.done.has(cx.call_id)
      );
    };
    const lookupOpen = (sc: Scan) => {
      if (!item || !cx.turn_id || !EXEC_CALL.test(cx.call_id)) return false;
      const e = sc.lookups.get(item);
      return (
        e !== undefined &&
        e.at >= since &&
        e.turn === cx.turn_id &&
        sc.latest === e.turn &&
        !sc.done.has(cx.call_id)
      );
    };
    const missing = (sc: Scan) =>
      no(
        lookupOpen(sc)
          ? CODEX_REFUSALS.dynamicLookup
          : CODEX_REFUSALS.callNotFound,
      );
    const ok: CodexAttest = { ok: true, cwd: proof.cwd, pid: p };
    const okFor = (sc: Scan): CodexAttest =>
      sc.open.get(cx.call_id)?.proxied ? { ...ok, linkOnly: true } : ok;
    // Check and claim synchronously, including after a flush retry. The first
    // admission fixes the mode. Older adapters always take the exclusive path.
    const admitExec = (sc: Scan): CodexAttest | undefined => {
      if (!item) return;
      const mode = usedItems.get(thread)?.get(item);
      if (mode === "exclusive" || (mode === "reads" && !cx.read_tool))
        return no(CODEX_REFUSALS.oneExec);
      if (!execOpen(sc)) return;
      spend(thread, cx.call_id);
      const items =
        usedItems.get(thread) ?? new Map<string, "reads" | "exclusive">();
      items.set(item, cx.read_tool ? "reads" : "exclusive");
      if (items.size > USED_CAP)
        items.delete(items.keys().next().value as string);
      usedItems.set(thread, items);
      return ok;
    };
    const ns = [CODEX_TOOL_NAMESPACE, ...(deps.namespaces?.() ?? [])];
    advance(scan, ns);
    if (isOpen(scan)) {
      spend(thread, cx.call_id);
      return okFor(scan);
    }
    const result = admitExec(scan);
    if (result) return result;
    if (!retry || retryMs <= 0) return missing(scan);
    // The live capture saw the call flushed before the MCP request; one short
    // wait covers a slower disk. Spent now: each call id gets one wait.
    spend(thread, cx.call_id);
    const sc = scan;
    return sleep(retryMs).then(() => {
      if (proofs.get(key) !== proof || lapsed.has(key))
        return no(CODEX_REFUSALS.callNotFound);
      advance(sc, ns);
      if (isOpen(sc)) return okFor(sc);
      return admitExec(sc) ?? missing(sc);
    });
  };

  const sweep: CodexAttestor["sweep"] = (live, relock, inspect, onCwd) => {
    const io = typeof inspect === "object" ? inspect : undefined;
    const read = typeof inspect === "function" ? inspect : (io?.procs ?? procs);
    const home = deps.home ?? codexHome();
    const pids = validPids(live.map((l) => l.pid));
    const rows = pids.length ? read(pids) : new Map<number, Proc>();
    const still = new Set<string>();
    // ps could not run: nothing is learned, so live stays live.
    if (!rows) {
      for (const l of live) if (l.live !== false) still.add(l.thread);
      return still;
    }
    // Live threads whose process and proof stand: kept when lsof cannot run.
    const alive = new Set<string>();
    const recheck: { thread: string; key: string; hold: Hold; was: boolean }[] =
      [];
    for (const { thread, pid, live: was } of live) {
      const row = rows.get(pid);
      const start = pinned.get(pid);
      if (!row || !isCodex(row) || start === undefined || row.start !== start) {
        forget(pid);
        continue;
      }
      const key = `${pid}\0${start}\0${thread}`;
      if (!proofs.has(key)) continue;
      if (was !== false) alive.add(thread);
      const file = lockOf(home, thread);
      if (!relock) {
        if (was !== false) still.add(thread);
      } else if (plainFile(file))
        recheck.push({ thread, key, hold: { pid, file }, was: was === true });
      else lapsed.add(key);
    }
    // One OS probe for every thread's lock.
    const pairs = recheck.map((r) => r.hold);
    // Only a continuing live session can use the Darwin PID-only scan.
    const continuing = darwin
      ? recheck
          .filter((r) => r.was && !lapsed.has(r.key))
          .map((r) => r.hold.file)
      : [];
    const held = pairs.length
      ? (io?.holding ?? holding)(pairs, continuing)
      : [];
    if (!held) return alive;
    recheck.forEach(({ thread, key }, i) => {
      if (held[i]) {
        still.add(thread);
        lapsed.delete(key);
        // Discovery skips live refs. Observe resumes on positive lock checks
        // too, without letting a missing database undo a known current cwd.
        if (onCwd) {
          const proof = proofs.get(key);
          const row = threadRow(home, thread);
          if (
            proof &&
            row?.cwd &&
            !isSubagent(row.source) &&
            (!row.rollout_path || row.rollout_path === proof.rollout)
          ) {
            if (proof.cwd !== row.cwd)
              proofs.set(key, { ...proof, cwd: row.cwd });
            onCwd(thread, row.cwd);
          }
        }
      } else lapsed.add(key);
    });
    return still;
  };

  const restore: CodexAttestor["restore"] = ({ thread, pid, start }, io) => {
    if (!isValidPid(pid)) return { dropped: "other_process" };
    const home = deps.home ?? codexHome();
    const rows = (io?.procs ?? procs)([pid]);
    if (!rows) return { unknown: true };
    const proc = rows.get(pid);
    if (!proc || !isCodex(proc) || proc.start !== start)
      return { dropped: "other_process" };
    // Another thread of this process pinned a different start: never mixed.
    const was = pinned.get(pid);
    if (was !== undefined && was !== start) return { dropped: "other_process" };
    const row = threadRow(home, thread);
    const rollout = row?.rollout_path ?? globRollout(home, thread);
    if (!rollout || !plainFile(rollout)) return { dropped: "no_rollout" };
    const meta = metaOf(rollout, thread);
    const cwd = row?.cwd ?? absoluteCwd(meta?.cwd);
    if (!meta || !cwd) return { dropped: "no_rollout" };
    if (t3Provider(meta, pid, start)) return { dropped: "t3code" };
    // The same bar as the first hello: never a subagent.
    if (
      isSubagent(row ? row.source : meta.source) ||
      isSubagent(meta.source) ||
      SPAWNED_SOURCES.has(String(meta.thread_source))
    )
      return { dropped: "subagent" };
    const had = was !== undefined;
    pinned.set(pid, start);
    proofs.set(`${pid}\0${start}\0${thread}`, { cwd, rollout });
    // An inconclusive sweep preserves live sessions. A restore isn't live yet.
    if (
      sweep([{ thread, pid, live: false }], true, io ?? (() => rows)).has(
        thread,
      )
    )
      return { cwd };
    // Failed: drop this thread's proof; the pin goes unless another thread uses it.
    proofs.delete(`${pid}\0${start}\0${thread}`);
    lapsed.delete(`${pid}\0${start}\0${thread}`);
    if (!had && ![...proofs.keys()].some((k) => k.startsWith(`${pid}\0`)))
      pinned.delete(pid);
    return { dropped: "no_lock" };
  };

  /** The thread's rollout names a user thread, not a subagent or spawned one. */
  const isUserThread = (home: string, thread: string): boolean => {
    const row = threadRow(home, thread);
    const rollout = row?.rollout_path ?? globRollout(home, thread);
    if (!rollout || !plainFile(rollout)) return false;
    const meta = metaOf(rollout, thread);
    if (!meta) return false;
    return !(
      isSubagent(row ? row.source : meta.source) ||
      isSubagent(meta.source) ||
      SPAWNED_SOURCES.has(String(meta.thread_source))
    );
  };

  const holders: CodexAttestor["holders"] = (threads, io) => {
    const home = deps.home ?? codexHome();
    const files = threads.filter((t) => plainFile(lockOf(home, t)));
    if (!files.length) return new Map();
    const held = (io?.holdersOf ?? lockHolders)(
      files.map((t) => lockOf(home, t)),
    );
    if (!held) return undefined;
    const pids = new Set<number>();
    for (const t of files)
      for (const p of held.get(lockOf(home, t)) ?? [])
        if (isValidPid(p)) pids.add(p);
    const rows = pids.size
      ? (io?.procs ?? procs)([...pids])
      : new Map<number, Proc>();
    if (!rows) return undefined;
    const out = new Map<string, { pid: number; start: string }>();
    for (const t of files) {
      // A mapped thread that is a subagent is never woken (the same bar as a hello).
      if (!isUserThread(home, t)) continue;
      for (const pid of held.get(lockOf(home, t)) ?? []) {
        const row = rows.get(pid);
        if (!row || !isCodex(row)) continue;
        if (proofs.has(`${pid}\0${row.start}\0${t}`)) continue;
        out.set(t, { pid, start: row.start });
        break;
      }
    }
    return out;
  };

  /** Remote scans, by thread: separate from the hello scans, which see other namespaces. */
  const remoteScans = new Map<string, Scan>();
  /** `${thread}\0${call}` links already given. */
  const linked = new Map<string, Set<string>>();
  /** Per `${thread}\0${item}`: links given, at most REMOTE_PER_ITEM. */
  const perItem = new Map<string, number>();

  const remote: CodexAttestor["remote"] = async (frame, o, io) => {
    const f = parseRemote(frame);
    if (!f || o.namespaces.length === 0 || !isValidPid(o.pid)) return false;
    const home = deps.home ?? codexHome();
    if (!io && win) io = await inspectWindows(win, [f.thread], [o.pid]);
    const rows = (io?.procs ?? procs)([o.pid]);
    const proc = rows?.get(o.pid);
    if (!proc || !isCodex(proc)) return false;
    // A reused pid or another start than the one this daemon pinned.
    const was = pinned.get(o.pid);
    if (was !== undefined && was !== proc.start) return false;
    const lock = lockOf(home, f.thread);
    if (
      !plainFile(lock) ||
      !(io?.holding ?? holding)([{ pid: o.pid, file: lock }])?.[0]
    )
      return false;
    if (!isUserThread(home, f.thread)) return false;
    const row = threadRow(home, f.thread);
    if (row?.cwd && o.cwd && row.cwd !== o.cwd) return false;
    const rollout = row?.rollout_path ?? globRollout(home, f.thread);
    if (!rollout || !plainFile(rollout)) return false;
    let scan = remoteScans.get(f.thread);
    if (scan?.rollout !== rollout) {
      scan = { rollout, offset: -1, pid: o.pid, ...seen(true) };
      remoteScans.set(f.thread, scan);
      while (remoteScans.size > 64)
        remoteScans.delete(remoteScans.keys().next().value as string);
    }
    const sc = scan;
    const since = firstCallAt(proc.start);
    const find = async (): Promise<{ ns: string } | false | undefined> => {
      advance(sc, o.namespaces);
      if (linked.get(f.thread)?.has(f.call)) return false;
      if (f.mode === "direct") {
        const c = sc.calls.get(f.call);
        if (!c || !(c.at >= since) || c.tool !== f.tool) return undefined;
        let args: unknown;
        try {
          args = JSON.parse(c.args);
        } catch {
          return false;
        }
        if ((await canonicalArgsSha256(args)) !== f.argsSha) return false;
        return { ns: c.ns };
      }
      const e = sc.scripts.get(f.item);
      if (
        !e ||
        !(e.at >= since) ||
        e.turn === undefined ||
        sc.latest !== e.turn ||
        sc.done.has(f.call)
      )
        return undefined;
      const ns = o.namespaces.find((n) =>
        namesTool(e.input, `${n}__${f.tool}`),
      );
      if (ns === undefined) return false;
      if ((perItem.get(`${f.thread}\0${f.item}`) ?? 0) >= REMOTE_PER_ITEM)
        return false;
      return { ns };
    };
    const admit = (hit: { ns: string }) => {
      // Single use, checked again after the await: two checks never both link.
      const set = linked.get(f.thread) ?? new Set<string>();
      if (set.has(f.call)) return false as const;
      set.add(f.call);
      if (set.size > USED_CAP) set.delete(set.values().next().value as string);
      linked.set(f.thread, set);
      if (f.mode === "code") {
        const k = `${f.thread}\0${f.item}`;
        perItem.set(k, (perItem.get(k) ?? 0) + 1);
        while (perItem.size > USED_CAP)
          perItem.delete(perItem.keys().next().value as string);
      }
      return hit;
    };
    let r = await find();
    if (r === undefined && retryMs > 0) {
      await sleep(retryMs);
      r = await find();
    }
    return r ? admit(r) : false;
  };

  const discover: CodexAttestor["discover"] = (known, only, control, io) => {
    const home = deps.home ?? codexHome();
    const locksDir = join(home, "thread-writer-locks");
    let candidates: string[];
    if (only !== undefined) {
      const seen = new Set<string>();
      candidates = [];
      for (const raw of only) {
        const parsed = CodexThreadIdSchema.safeParse(raw);
        if (!parsed.success || known.has(parsed.data) || seen.has(parsed.data))
          continue;
        if (!plainFile(lockOf(home, parsed.data))) continue;
        seen.add(parsed.data);
        candidates.push(parsed.data);
      }
    } else {
      let entries: string[];
      try {
        entries = readdirSync(locksDir);
      } catch {
        return [];
      }
      candidates = [];
      for (const name of entries) {
        if (!name.endsWith(".lock")) continue;
        const parsed = CodexThreadIdSchema.safeParse(name.slice(0, -5));
        if (!parsed.success || known.has(parsed.data)) continue;
        if (!plainFile(lockOf(home, parsed.data))) continue;
        candidates.push(parsed.data);
      }
    }
    if (candidates.length === 0) return [];
    // Filter out absent rollouts (unless trusted control-socket metadata covers
    // an unmaterialized fresh TUI, #3027) and subagents BEFORE running lsof/ps
    // (~250 ms on macOS), so a lock created before rollout flush or a subagent
    // lock never burns an lsof round-trip (#3393).
    const ready: { thread: string; rollout?: string; cwd: string }[] = [];
    for (const t of candidates) {
      const row = threadRow(home, t);
      const rollout = row?.rollout_path ?? globRollout(home, t);
      if (rollout && plainFile(rollout)) {
        const meta = metaOf(rollout, t);
        const cwd = row?.cwd ?? absoluteCwd(meta?.cwd);
        if (!meta || !cwd) continue;
        if (
          isSubagent(row ? row.source : meta.source) ||
          isSubagent(meta.source) ||
          SPAWNED_SOURCES.has(String(meta.thread_source))
        )
          continue;
        ready.push({ thread: t, rollout, cwd });
        continue;
      }
      const ctrl = control?.get(t);
      if (
        !ctrl ||
        ctrl.id !== t ||
        typeof ctrl.cwd !== "string" ||
        !isAbsolute(ctrl.cwd) ||
        ctrl.status === "notLoaded" ||
        ctrl.parentThreadId != null ||
        ctrl.attachedToThreadId != null ||
        ctrl.ephemeral === true ||
        isSubagent(row ? row.source : ctrl.source) ||
        isSubagent(ctrl.source) ||
        SPAWNED_SOURCES.has(String(ctrl.threadSource))
      )
        continue;
      ready.push({ thread: t, cwd: row?.cwd ?? ctrl.cwd });
    }
    if (ready.length === 0) return [];
    const files = ready.map((r) => lockOf(home, r.thread));
    const held = (io?.holdersOf ?? lockHolders)(
      files,
      only !== undefined && files.length <= 32 ? undefined : locksDir,
    );
    if (!held) return undefined;
    const pids = new Set<number>();
    for (const f of files)
      for (const p of held.get(f) ?? []) if (isValidPid(p)) pids.add(p);
    if (pids.size === 0) return [];
    const rows = (io?.procs ?? procs)([...pids]);
    if (!rows) return undefined;
    const out: DiscoveredCodex[] = [];
    for (const { thread: t, rollout, cwd } of ready) {
      const lock = lockOf(home, t);
      if (!plainFile(lock)) continue;
      let hit: { pid: number; proc: Proc } | undefined;
      for (const pid of held.get(lock) ?? []) {
        const proc = rows.get(pid);
        if (!proc || !isCodex(proc)) continue;
        const was = pinned.get(pid);
        if (was !== undefined && was !== proc.start) forget(pid);
        hit = { pid, proc };
        break;
      }
      if (!hit) continue;
      if (rollout && t3Provider(metaOf(rollout, t), hit.pid, hit.proc.start))
        continue;
      const key = `${hit.pid}\0${hit.proc.start}\0${t}`;
      pinned.set(hit.pid, hit.proc.start);
      proofs.set(key, {
        cwd,
        ...(rollout !== undefined ? { rollout } : {}),
      });
      lapsed.delete(key);
      out.push({
        thread: t,
        pid: hit.pid,
        start: hit.proc.start,
        cwd,
      });
    }
    return out;
  };

  const heldLocks: CodexAttestor["heldLocks"] = (threads, io) => {
    const home = deps.home ?? codexHome();
    const locksDir = join(home, "thread-writer-locks");
    const ready: string[] = [];
    for (const raw of threads) {
      const parsed = CodexThreadIdSchema.safeParse(raw);
      if (!parsed.success) continue;
      const t = parsed.data;
      if (!plainFile(lockOf(home, t))) continue;
      ready.push(t);
    }
    if (ready.length === 0) return new Set();
    const files = ready.map((t) => lockOf(home, t));
    const held = (io?.holdersOf ?? lockHolders)(
      files,
      files.length <= 32 ? undefined : locksDir,
    );
    if (!held) return undefined;
    const pids = new Set<number>();
    for (const f of files)
      for (const p of held.get(f) ?? []) if (isValidPid(p)) pids.add(p);
    if (pids.size === 0) return new Set();
    const rows = (io?.procs ?? procs)([...pids]);
    if (!rows) return undefined;
    const out = new Set<string>();
    for (const t of ready) {
      let hasCodex = false;
      for (const pid of held.get(lockOf(home, t)) ?? []) {
        const proc = rows.get(pid);
        if (proc && isCodex(proc)) {
          hasCodex = true;
          break;
        }
      }
      if (!hasCodex) continue;
      // Only inspect sqlite/rollout metadata for locks actually held by a live
      // `codex` process, so thousands of stale unheld lock files stay O(1).
      const row = threadRow(home, t);
      const rollout = row?.rollout_path ?? globRollout(home, t);
      if (rollout && plainFile(rollout)) {
        const meta = metaOf(rollout, t);
        if (
          meta &&
          (isSubagent(row ? row.source : meta.source) ||
            isSubagent(meta.source) ||
            SPAWNED_SOURCES.has(String(meta.thread_source)))
        )
          continue;
      }
      out.add(t);
    }
    return out;
  };

  const attestWithRows = async (
    hello: Hello,
    p: number,
    read: NonNullable<CodexAttestDeps["helloProcs"]>,
  ) => {
    const pid = hello.pid;
    const pids = validPids([pid, p]);

    if (!darwin) {
      const rows = pids.length ? await read(pids) : new Map<number, Proc>();
      return check(hello, true, () => rows);
    }
    const hit = verified.get(pid);
    if (
      hit &&
      hit.child.ppid === p &&
      pinned.get(p) === hit.parent.start &&
      performance.now() - hit.at < 5_000
    ) {
      const pair = new Map([
        [pid, hit.child],
        [p, hit.parent],
      ]);
      try {
        process.kill(pid, 0);
        process.kill(p, 0);
        // kill(0) alone can succeed after PID reuse. Compare both live
        // identities, then recheck the pin in check() as on a cold call.
        if (
          (await (deps.sameProcesses ?? sameDarwinProcesses)(pair)) &&
          verified.get(pid) === hit &&
          performance.now() - hit.at < 5_000
        )
          return check(hello, true, () => pair);
      } catch {
        // A dead PID or unavailable identity probe requires fresh ps.
      }
    }
    verified.delete(pid);
    const rows = pids.length ? await read(pids) : new Map<number, Proc>();
    const at = performance.now();
    const result = await check(hello, true, () => rows);
    const child = rows?.get(pid);
    const parent = rows?.get(p);
    if (result.ok && child && parent && pinned.get(p) === parent.start) {
      if (verified.size >= 256)
        verified.delete(verified.keys().next().value as number);
      verified.set(pid, { child, parent, at });
    }
    return result;
  };

  const attestWindows = async (
    reader: WindowsProbes,
    hello: Hello,
    cx: NonNullable<Hello["codex"]>,
    priorPid?: number,
  ) => {
    const thread = cx.thread_id;
    if (
      !CodexThreadIdSchema.safeParse(thread).success ||
      used.get(thread)?.has(cx.call_id)
    )
      return no(CODEX_REFUSALS.callNotFound);
    if (cx.thread_source && SPAWNED_SOURCES.has(cx.thread_source))
      return no(CODEX_REFUSALS.subagent);
    const ids = validPids(
      priorPid !== undefined
        ? [hello.pid, cx.ppid, priorPid]
        : [hello.pid, cx.ppid],
    ).filter(isValidWinPid);
    // Refuse bad identities before starting a lock probe. check() verifies
    // pins and replay state again after the await, against the same rows.
    const before = new Map(pinned);
    const snapshot = observedProcesses(
      ids,
      ids.length ? await reader.processes(ids) : new Map<number, Proc>(),
      before,
    );
    const parent = parentOf(snapshot([hello.pid, cx.ppid]), hello.pid, cx.ppid);
    if ("ok" in parent) return parent;
    const file = lockOf(deps.home ?? codexHome(), thread);
    const files = plainFile(file) ? [file] : [];
    const io = inspection(snapshot, files, await reader.writers(files));
    const result = await check(hello, true, io.procs, io.holding);
    return result.ok && priorPid !== undefined
      ? { ...result, inspection: io }
      : result;
  };

  return {
    ...(win
      ? {
          inspectWindows: (threads: readonly string[], pids?: number[]) =>
            inspectWindows(win, threads, pids),
        }
      : {}),
    remote,
    holders,
    heldLocks,
    discover,
    attest: (hello, priorPid) => {
      const cx = hello.codex;
      if (win && cx && cx.thread_id === hello.agent_ref)
        return attestWindows(win, hello, cx, priorPid);
      if (!helloRows || !cx || cx.thread_id !== hello.agent_ref)
        return check(hello, true);
      return attestWithRows(hello, cx.ppid, helloRows);
    },
    attestNow: (hello) => check(hello, false) as CodexAttest,
    sweep,
    startOf: (pid) => pinned.get(pid),
    restore,
  };
}

/** Most links one code-mode exec may give (#3108). */
const REMOTE_PER_ITEM = 50;

type RemoteFrame =
  | {
      thread: string;
      tool: string;
      call: string;
      mode: "direct";
      argsSha: string;
    }
  | { thread: string; tool: string; call: string; mode: "code"; item: string };

/** The check frame, checked against the exact schemas; undefined for anything else. */
function parseRemote(frame: unknown): RemoteFrame | undefined {
  const f = record(frame);
  const m = record(f?.mode);
  if (!f || !m) return undefined;
  const thread = CodexThreadIdSchema.safeParse(f.thread_id);
  const tool = CodexToolNameSchema.safeParse(f.tool);
  if (!thread.success || !tool.success) return undefined;
  if (m.kind === "direct") {
    const call = CodexDirectCallIdSchema.safeParse(m.call_id);
    const sha = LinkProofHashSchema.safeParse(m.args_sha256);
    if (!call.success || !sha.success) return undefined;
    return {
      thread: thread.data,
      tool: tool.data,
      call: call.data,
      mode: "direct",
      argsSha: sha.data,
    };
  }
  if (m.kind === "code") {
    const call = CodexExecCallIdSchema.safeParse(m.call_id);
    const item = CodexItemIdSchema.safeParse(m.item_id);
    if (!call.success || !item.success) return undefined;
    return {
      thread: thread.data,
      tool: tool.data,
      call: call.data,
      mode: "code",
      item: item.data,
    };
  }
  return undefined;
}

/** Reads the rollout's new complete lines into `scan.open`. */
function advance(
  scan: Scan,
  namespaces: readonly string[] = [CODEX_TOOL_NAMESPACE],
): void {
  let fd: number;
  try {
    fd = openSync(scan.rollout, "r");
  } catch {
    return;
  }
  try {
    const size = fstatSync(fd).size;
    // Replaced or truncated: start over.
    if (scan.offset > size) {
      scan.offset = -1;
      Object.assign(scan, seen(scan.remote));
    }
    let skipFirst = false;
    if (scan.offset < 0) {
      // First read: only the tail; the line it cuts into is skipped.
      scan.offset = Math.max(0, size - TAIL_CAP);
      skipFirst = scan.offset > 0;
    }
    scan.offset = readLines(fd, scan.offset, size, skipFirst, (l) => {
      visitLine(scan, l, namespaces);
      return false;
    });
  } finally {
    closeSync(fd);
  }
}

/**
 * Calls `visit` for each complete line in [from, size) until it returns true,
 * and returns the offset after the last complete line read. A line's parts
 * are joined once; a line past `cap` is skipped without buffering.
 */
export function readLines(
  fd: number,
  from: number,
  size: number,
  skipFirst: boolean,
  visit: (line: string) => boolean,
  cap = LINE_CAP,
): number {
  let pos = from;
  let done = from;
  let parts: Buffer[] = [];
  let partLen = 0;
  let skipping = skipFirst;
  while (pos < size) {
    const buf = Buffer.alloc(Math.min(CHUNK, size - pos));
    const got = readSync(fd, buf, 0, buf.length, pos);
    if (got <= 0) break;
    let s = 0;
    let nl = buf.indexOf(10, 0);
    while (nl >= 0 && nl < got) {
      let stop = false;
      if (!skipping) {
        parts.push(buf.subarray(s, nl));
        stop = visit(Buffer.concat(parts, partLen + nl - s).toString("utf8"));
      }
      parts = [];
      partLen = 0;
      skipping = false;
      s = nl + 1;
      done = pos + s;
      if (stop) return done;
      nl = buf.indexOf(10, s);
    }
    if (!skipping && s < got) {
      partLen += got - s;
      if (partLen > cap) {
        parts = [];
        partLen = 0;
        skipping = true;
      } else parts.push(buf.subarray(s, got));
    }
    pos += got;
  }
  return done;
}

/**
 * Events that end a turn: a call of that turn still open is dangling. A
 * turn's start closes nothing, since a nested turn may start inside another.
 */
const TURN_ENDS: ReadonlySet<string> = new Set([
  "task_complete",
  "turn_aborted",
]);

/**
 * One rollout line. An `mcp__oa_bus` function_call opens its call id; its
 * `function_call_output`, an `*_end` event, or the `item_completed` event
 * Codex writes for it (docs/probes/codex.md §2, live capture) closes it. The
 * end of its turn (`turn_id`, as the capture ties a call to its turn) closes
 * it too, so one left open by a crash or never dispatched is never a token;
 * an end naming no turn closes every call. A code-mode `exec`
 * custom_tool_call whose script names an Open Artifacts bus tool opens and closes the
 * same way, keyed by its item id (C27); `task_started` marks the latest turn.
 */
function visitLine(
  st: Seen,
  text: string,
  namespaces: readonly string[] = [CODEX_TOOL_NAMESPACE],
): void {
  if (!/call|task_complete|turn_aborted|task_started|item_completed/.test(text))
    return;
  const { open, execs, lookups } = st;
  let line: Record<string, unknown> | undefined;
  try {
    line = record(JSON.parse(text));
  } catch {
    return;
  }
  const p = record(line?.payload);
  if (!p || typeof p.type !== "string") return;
  if (line?.type === "event_msg" && p.type === "task_started") {
    if (typeof p.turn_id === "string") st.latest = p.turn_id;
    return;
  }
  if (line?.type === "event_msg" && TURN_ENDS.has(p.type)) {
    const turn = typeof p.turn_id === "string" ? p.turn_id : undefined;
    for (const [id, c] of open)
      if (turn === undefined || c.turn === undefined || c.turn === turn)
        open.delete(id);
    for (const m of [execs, lookups, st.scripts, st.calls])
      for (const [id, c] of m)
        if (turn === undefined || c.turn === undefined || c.turn === turn)
          m.delete(id);
    return;
  }
  if (p.type === "item_completed") {
    const id = record(p.item)?.id;
    if (typeof id === "string") {
      open.delete(id);
      st.calls.delete(id);
      if (EXEC_CALL.test(id)) {
        st.done.add(id);
        if (st.done.size > USED_CAP)
          st.done.delete(st.done.values().next().value as string);
      }
    }
    return;
  }
  if (typeof p.call_id !== "string") return;
  if (line?.type === "response_item" && p.type === "custom_tool_call") {
    const turn = record(p.internal_chat_message_metadata_passthrough)?.turn_id;
    // Only an exec whose script names an Open Artifacts bus tool: in code mode every
    // tool runs in an exec, and a dynamic lookup (`tools[name]`) is refused.
    if (
      p.name === "exec" &&
      p.namespace === undefined &&
      typeof p.id === "string" &&
      typeof p.input === "string"
    ) {
      const entry = {
        call: p.call_id,
        at: Date.parse(String(line.timestamp)),
        turn: typeof turn === "string" ? turn : undefined,
      };
      if ((p.input as string).includes(`${CODEX_TOOL_NAMESPACE}__`))
        execs.set(p.id, {
          ...entry,
          reads: CodexReadTool.options.filter((name) =>
            namesTool(p.input as string, `${CODEX_TOOL_NAMESPACE}__${name}`),
          ),
        });
      else lookups.set(p.id, entry);
      if (st.remote && (p.input as string).length <= REMOTE_TEXT_CAP)
        keep(st.scripts, p.id, { ...entry, input: p.input as string });
    }
    return;
  }
  if (line?.type === "response_item" && p.type === "function_call") {
    // oa_bus keeps its name-prefix form; a proxied entry's namespace must match exactly.
    const bus =
      p.namespace === CODEX_TOOL_NAMESPACE ||
      (p.namespace === undefined &&
        typeof p.name === "string" &&
        p.name.startsWith(`${CODEX_TOOL_NAMESPACE}__`));
    const proxied =
      !bus &&
      typeof p.namespace === "string" &&
      namespaces.includes(p.namespace);
    const ours = bus || proxied;
    // An unparseable timestamp reads as NaN: never at or after a start.
    const turn = record(p.internal_chat_message_metadata_passthrough)?.turn_id;
    if (st.remote && typeof p.name === "string") {
      const hit = remoteName(p, namespaces);
      if (
        hit &&
        typeof p.arguments === "string" &&
        p.arguments.length <= REMOTE_TEXT_CAP
      )
        keep(st.calls, p.call_id, {
          at: Date.parse(String(line.timestamp)),
          turn: typeof turn === "string" ? turn : undefined,
          ns: hit.ns,
          tool: hit.tool,
          args: p.arguments,
        });
    }
    if (ours)
      open.set(p.call_id, {
        at: Date.parse(String(line.timestamp)),
        turn: typeof turn === "string" ? turn : undefined,
        ...(proxied ? { proxied: true as const } : {}),
      });
    return;
  }
  if (p.type.endsWith("_output") || p.type.endsWith("_end")) {
    open.delete(p.call_id);
    st.calls.delete(p.call_id);
    for (const m of [execs, lookups, st.scripts])
      for (const [id, e] of m) if (e.call === p.call_id) m.delete(id);
  }
}

/** The namespace and bare tool name of a function_call under one of `namespaces`, by field or by name prefix. */
function remoteName(
  p: Record<string, unknown>,
  namespaces: readonly string[],
): { ns: string; tool: string } | undefined {
  const name = p.name as string;
  if (typeof p.namespace === "string")
    return namespaces.includes(p.namespace)
      ? { ns: p.namespace, tool: name }
      : undefined;
  if (p.namespace !== undefined) return undefined;
  for (const ns of namespaces)
    if (name.startsWith(`${ns}__`))
      return { ns, tool: name.slice(ns.length + 2) };
  return undefined;
}

/** `needle` in `script` as a whole identifier: no identifier character before or after it. */
const IDENT = /[A-Za-z0-9_$]/;
function namesTool(script: string, needle: string): boolean {
  for (
    let at = script.indexOf(needle);
    at >= 0;
    at = script.indexOf(needle, at + 1)
  ) {
    const before = at === 0 ? "" : (script[at - 1] as string);
    const after = script[at + needle.length] ?? "";
    if (!IDENT.test(before) && !IDENT.test(after)) return true;
  }
  return false;
}

/** Whether `callId` is an unanswered oa_bus call in the rollout's tail. */
export function callOpen(path: string, callId: string): boolean {
  const scan: Scan = { rollout: path, offset: -1, pid: 0, ...seen() };
  advance(scan);
  return scan.open.has(callId);
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;

/**
 * `source` as Codex stores it: a string (`exec`, `cli`), or `{"subagent":…}`
 * (rollouts / state_5.sqlite) or `{"subAgent":…}` (v2 app-server RPC, #3027),
 * raw or as JSON text.
 */
export function isSubagent(source: unknown): boolean {
  let s = source;
  if (typeof s === "string" && s.trimStart().startsWith("{"))
    try {
      s = JSON.parse(s);
    } catch {
      return true;
    }
  if (typeof s === "string") return s === "subagent" || s === "subAgent";
  const r = record(s);
  return r?.subagent !== undefined || r?.subAgent !== undefined;
}

function absoluteCwd(value: unknown): string | undefined {
  return typeof value === "string" &&
    isAbsolute(value) &&
    !value.includes("\0") &&
    !/[\r\n]/.test(value)
    ? value
    : undefined;
}

type ThreadRow = {
  rollout_path: string | undefined;
  source: unknown;
  cwd: string | undefined;
};

/**
 * The thread's row in `state_5.sqlite`, read-only. Not `immutable=1`: the db
 * is in WAL mode and a new thread's row may be only in the WAL. Undefined when
 * the db or the row can't be read; node:sqlite is built in, so no new dependency.
 */
export function threadRow(home: string, thread: string): ThreadRow | undefined {
  try {
    const sqlite = process.getBuiltinModule?.("node:sqlite") as
      | typeof import("node:sqlite")
      | undefined;
    if (!sqlite) return undefined;
    const db = new sqlite.DatabaseSync(join(home, "state_5.sqlite"), {
      readOnly: true,
    });
    try {
      let query: import("node:sqlite").StatementSync;
      try {
        // node:sqlite can truncate embedded NULs when decoding TEXT.
        query = db.prepare(
          "SELECT rollout_path, source, CASE WHEN instr(cwd, char(0)) = 0 THEN cwd END AS cwd FROM threads WHERE id = ?",
        );
      } catch {
        // Older schemas still carry authoritative source and rollout data.
        query = db.prepare(
          "SELECT rollout_path, source FROM threads WHERE id = ?",
        );
      }
      const row = query.get(thread);
      if (!row) return undefined;
      const path = row.rollout_path;
      return {
        rollout_path:
          typeof path === "string" && isAbsolute(path) ? path : undefined,
        source: row.source,
        cwd: absoluteCwd(row.cwd),
      };
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/**
 * #3662: the thread that spawned `thread`, as `state_5.sqlite` records it: its
 * `source` and an open `thread_spawn_edges` row must name the same one. Null
 * for a thread that is not a subagent; undefined when unknown or not provable.
 */
export function codexSpawnParent(
  home: string,
  thread: string,
): string | null | undefined {
  const row = threadRow(home, thread);
  if (!row) return undefined;
  if (!isSubagent(row.source)) return null;
  try {
    const source = record(
      typeof row.source === "string" ? JSON.parse(row.source) : row.source,
    );
    const spawn = record(
      record(source?.subagent ?? source?.subAgent)?.thread_spawn,
    );
    const parent = spawn?.parent_thread_id;
    const sqlite = process.getBuiltinModule?.("node:sqlite") as
      | typeof import("node:sqlite")
      | undefined;
    if (
      typeof parent !== "string" ||
      !sqlite ||
      !sqliteReadOnlyHolds(process.versions.node)
    )
      return undefined;
    const db = new sqlite.DatabaseSync(join(home, "state_5.sqlite"), {
      readOnly: true,
    });
    try {
      const edge = db
        .prepare(
          "SELECT parent_thread_id, status FROM thread_spawn_edges WHERE child_thread_id = ?",
        )
        .get(thread);
      return edge?.parent_thread_id === parent && edge.status === "open"
        ? parent
        : undefined;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

/** `sessions/YYYY/MM/DD/rollout-*-<thread>.jsonl`, the newest when several. */
export function globRollout(home: string, thread: string): string | undefined {
  const suffix = `-${thread}.jsonl`;
  const dirs = (d: string) => {
    try {
      return readdirSync(d).sort().reverse();
    } catch {
      return [];
    }
  };
  const root = join(home, "sessions");
  for (const y of dirs(root))
    for (const m of dirs(join(root, y)))
      for (const d of dirs(join(root, y, m)))
        for (const f of dirs(join(root, y, m, d)))
          if (f.startsWith("rollout-") && f.endsWith(suffix))
            return join(root, y, m, d, f);
  return undefined;
}

/** The rollout's first line, when it is complete, within META_CAP, and this thread's session_meta. */
export function sessionMeta(
  path: string,
  thread: string,
): Record<string, unknown> | undefined {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return undefined;
  }
  try {
    let first: string | undefined;
    const size = Math.min(fstatSync(fd).size, META_CAP + 1);
    readLines(
      fd,
      0,
      size,
      false,
      (l) => {
        first = l;
        return true;
      },
      META_CAP,
    );
    if (first === undefined) return undefined;
    const line = record(JSON.parse(first));
    const payload = record(line?.payload);
    if (line?.type !== "session_meta" || payload?.id !== thread)
      return undefined;
    return payload;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** A tool's normal "some target absent" exit: status 1, not killed or timed out. */
const exitedOne = (e: unknown): boolean => {
  const x = e as { status?: unknown; signal?: unknown; code?: unknown };
  return x.status === 1 && !x.signal && x.code !== "ETIMEDOUT";
};

type Rows = Map<number, Proc> | undefined;

const psArgs = (pids: number[]) => [
  "-o",
  "pid=,ppid=,lstart=,comm=",
  "-p",
  pids.join(","),
];
const psOptions = (platform = process.platform) => ({
  encoding: "utf8" as const,
  env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
  timeout: platform === "darwin" ? 8000 : 2000,
});

export const isValidPid = (pid: number | undefined): pid is number =>
  typeof pid === "number" && Number.isInteger(pid) && pid > 0;

export const validPids = (pids: Iterable<number>): number[] => {
  const out: number[] = [];
  const seen = new Set<number>();
  for (const pid of pids) {
    if (!isValidPid(pid) || seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
  }
  return out;
};

export function psRowsAsync(
  pids: number[],
  platform = process.platform,
): Promise<Rows> {
  const valid = validPids(pids);
  if (!valid.length) return Promise.resolve(new Map<number, Proc>());
  return new Promise((resolve) => {
    try {
      execFile(
        systemTool("ps"),
        psArgs(valid),
        psOptions(platform),
        (err, text, stderr) => {
          const stdout = String(text ?? "");
          const errText = String(stderr ?? "");
          // Unlike execFileSync, execFile reports the exit status in code.
          if (err) {
            if (err.code !== 1 || err.signal || err.killed)
              return resolve(undefined);
            // An argument/usage error (e.g. procps "process ID out of range")
            // exits 1 with empty stdout and non-empty stderr: treat as
            // inconclusive, never as "all PIDs exited".
            if (!stdout.trim() && errText.trim()) return resolve(undefined);
          }
          resolve(parsePsRows(stdout));
        },
      );
    } catch {
      resolve(undefined);
    }
  });
}

/**
 * `ps` once for every pid: `pid ppid lstart comm`, in UTC and the C locale.
 * lstart is five fields; comm is the rest (it may hold spaces).
 */
export function psRows(pids: number[]): Map<number, Proc> | undefined {
  const out = new Map<number, Proc>();
  const valid = validPids(pids);
  if (!valid.length) return out;
  if (process.platform === "win32") {
    const snap = winProcessSnapshot();
    if (!snap) return undefined;
    for (const pid of valid) {
      const info = snap.get(pid);
      if (!info?.creationDate) continue;
      out.set(pid, {
        ppid: info.ppid,
        start: info.creationDate,
        comm: info.executablePath ?? info.name,
      });
    }
    return out;
  }
  let text: string;
  try {
    text = execFileSync(systemTool("ps"), psArgs(valid), {
      ...psOptions(),
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    // ps exits 1 when some pid is gone, and still prints the others.
    // Any other failure (timeout, spawn error, signal) or an argument/usage
    // error (empty stdout with non-empty stderr, e.g. "process ID out of range")
    // is inconclusive, not "gone".
    if (!exitedOne(e)) return undefined;
    text = String((e as { stdout?: unknown }).stdout ?? "");
    const stderr = String((e as { stderr?: unknown }).stderr ?? "");
    if (!text.trim() && stderr.trim()) return undefined;
  }
  return parsePsRows(text);
}

function parsePsRows(text: string): Map<number, Proc> {
  const out = new Map<number, Proc>();
  for (const row of text.split("\n")) {
    const f = row.trim().split(/\s+/);
    if (f.length < 8) continue;
    const pid = Number(f[0]);
    const ppid = Number(f[1]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    out.set(pid, {
      ppid,
      start: f.slice(2, 7).join(" "),
      comm: f.slice(7).join(" "),
    });
  }
  return out;
}

/**
 * #3192: syncs between liveness lock checks, by platform. A Codex TUI that
 * exits while its thread is loaded keeps reading live until the lock check
 * runs again: its process is gone, but a shared app-server can hold the
 * thread's lock for up to a minute before it unloads it. On Linux the check
 * spawns nothing (one /proc/locks read and one stat per live thread), so it
 * runs every sync and an exit reads away within one 2 s sync. Elsewhere it is
 * one lsof for every thread (about 50-100 ms each), so it keeps the 15-sync
 * (30 s) cadence. This is the *liveness* cadence only: discovery, wakeAway and
 * reviving a dropped thread keep their own, slower tick (`relockEvery`).
 */
export const lockEveryFor = (platform: NodeJS.Platform): number =>
  platform === "linux" ? 1 : 15;

/**
 * Parses `lsof -F pfnl` output into a map from file path to the set of PIDs
 * holding an advisory lock on that file. Open fds without a lock (`l` field
 * absent or blank) are ignored so open-without-lock never masquerades as a
 * lock holder.
 */
export function parseLsofLockedHolders(
  out: string,
  allowFlockFlag?: ReadonlySet<string>,
): Map<string, Set<number>> {
  const holders = new Map<string, Set<number>>();
  let pid = 0;
  let fdName = "";
  let fdLocked = false;
  let flockFlag = false;
  const flushFd = () => {
    if (
      pid > 0 &&
      fdName &&
      (fdLocked || (flockFlag && allowFlockFlag?.has(fdName)))
    ) {
      const set = holders.get(fdName) ?? new Set<number>();
      set.add(pid);
      holders.set(fdName, set);
    }
    fdName = "";
    fdLocked = false;
    flockFlag = false;
  };
  for (const l of out.split("\n")) {
    if (l.startsWith("p")) {
      flushFd();
      pid = Number(l.slice(1));
    } else if (l.startsWith("f")) {
      flushFd();
    } else if (l.startsWith("l")) {
      if (l.slice(1).trim().length > 0) fdLocked = true;
    } else if (l.startsWith("G")) {
      // Apple's libproc lsof leaves l blank even on a locked flock fd.
      // LCK can persist after LOCK_UN. The caller must opt in per file
      // and corroborate this flag before treating it as ownership.
      flockFlag =
        l.slice(1).split(";", 1)[0]?.split(",").includes("LCK") ?? false;
    } else if (l.startsWith("n")) {
      fdName = l.slice(1);
    }
  }
  flushFd();
  return holders;
}

/**
 * Which (pid, file) pairs hold a lock, in one OS probe. lsof names files by
 * their real path.
 */
export function holdingFiles(
  pairs: Hold[],
  continuing: string[] = [],
  platform = process.platform,
): boolean[] | undefined {
  if (!pairs.length) return [];
  if (platform === "linux") return holdingLinux(pairs);
  const files = [...new Set(pairs.map((p) => p.file))];
  if (platform === "win32") {
    const writers = lockHoldersWindows(files);
    return (
      writers &&
      pairs.map(({ pid, file }) => writers.get(file)?.includes(pid) ?? false)
    );
  }
  const pids = [...new Set(pairs.map((p) => p.pid))];
  if (platform === "darwin") {
    // A cold or mixed batch needs every candidate. Filtering by the claimed
    // PID could credit its stale LCK when a different writer holds the lock.
    // Keep the cheaper PID scan for uninterrupted, already pinned writers.
    const live = new Set(continuing);
    const args = files.every((file) => live.has(file))
      ? ["-a", "-p", pids.join(","), ...files]
      : files;
    const writers = parseLsofHolders(args, files, true);
    return (
      writers &&
      pairs.map(({ pid, file }) => writers.get(file)?.includes(pid) ?? false)
    );
  }
  const real = (f: string) => {
    try {
      return realpathSync(f);
    } catch {
      return undefined;
    }
  };
  let out: string;
  try {
    out = execFileSync(
      systemTool("lsof"),
      ["-nP", "-a", "-p", pids.join(","), "-F", "pfnl", ...files],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 2000,
      },
    );
  } catch (e) {
    // lsof exits 1 when some file has no holder, and still lists the others.
    // Any other failure (timeout, spawn error, signal) is unknown.
    if (!exitedOne(e)) return undefined;
    out = String((e as { stdout?: unknown }).stdout ?? "");
  }
  const holders = parseLsofLockedHolders(out);
  return pairs.map(({ pid, file }) => {
    const r = real(file);
    return r !== undefined && (holders.get(r)?.has(pid) ?? false);
  });
}

/** Every pid `lsof` lists for each file, by the file's real path; undefined when lsof could not run. */
export function lsofHolders(
  files: string[],
  darwinLocks = false,
): Map<string, number[]> | undefined {
  return parseLsofHolders(files, files, darwinLocks);
}

/**
 * #3393: every pid `lsof` lists for open files directly inside `dir`, mapped
 * back to `files` by real path. Avoids passing unbounded historical `.lock`
 * paths on argv while matching `lsofHolders` semantics.
 */
export function lsofDirHolders(
  dir: string,
  files: string[],
  darwinLocks = false,
): Map<string, number[]> | undefined {
  return parseLsofHolders(["+d", dir], files, darwinLocks);
}

// Darwin open(2) O_SHLOCK (sys/fcntl.h). An exclusive writer will
// prevent this read-only nonblocking shared lock. Fail closed on other errors.
function writerPresent(path: string): boolean {
  const O_SHLOCK = 0x10;
  try {
    const fd = openSync(
      path,
      constants.O_RDONLY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        O_SHLOCK,
    );
    closeSync(fd);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EAGAIN";
  }
}

// A plain open fd never suffices. LCK can survive LOCK_UN, so it only
// counts when a unique candidate and actual lock contention agree.
export function darwinWriters(
  out: string,
  files: string[],
  contended = writerPresent,
) {
  const confirmed = parseLsofLockedHolders(out);
  const real = new Map<string, string>();
  for (const file of files) {
    try {
      real.set(realpathSync(file), file);
    } catch {}
  }
  const candidates = parseLsofLockedHolders(out, new Set(real.keys()));
  const result = new Map<string, number[]>();
  for (const [path, pids] of candidates) {
    const file = real.get(path);
    if (!file) continue;
    const locked = confirmed.get(path);
    if (locked) result.set(file, [...locked]);
    else if (pids.size === 1 && contended(file)) result.set(file, [...pids]);
  }
  return result;
}

function parseLsofHolders(
  args: string[],
  files: string[],
  darwinLocks: boolean,
): Map<string, number[]> | undefined {
  const darwin = darwinLocks && process.platform === "darwin";
  let out: string;
  try {
    // lsof's command name can differ from ps's executable (e.g. a symlink).
    // Establish uniqueness before checking the executable and start via ps.
    const filter = darwin ? ["-F", "pfnlG", "+fg"] : ["-F", "pn"];
    out = execFileSync(systemTool("lsof"), ["-nP", ...filter, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: process.platform === "darwin" ? 6000 : 2000,
    });
  } catch (e) {
    if (!exitedOne(e)) return undefined;
    out = String((e as { stdout?: unknown }).stdout ?? "");
  }
  if (darwin) return darwinWriters(out, files);
  const byReal = new Map<string, number[]>();
  let pid = 0;
  for (const l of out.split("\n")) {
    if (l.startsWith("p")) pid = Number(l.slice(1));
    else if (l.startsWith("n") && pid > 0) {
      const list = byReal.get(l.slice(1)) ?? [];
      list.push(pid);
      byReal.set(l.slice(1), list);
    }
  }
  const res = new Map<string, number[]>();
  for (const f of files) {
    try {
      res.set(f, byReal.get(realpathSync(f)) ?? []);
    } catch {}
  }
  return res;
}

/**
 * #3393: resolves the `OA_BUS_HOME` that `$CODEX_HOME/config.toml` routes
 * `[mcp_servers.oa_bus]` to, or `null` when Codex has no enabled `oa_bus`
 * entry (or invalid TOML). Mirrors `parseAgyPluginHome` so two daemons on one
 * machine never both passively discover the same `$CODEX_HOME`.
 */
export function parseCodexConfigHome(text: string): string | null {
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  let doc: Record<string, unknown>;
  try {
    doc = parseToml(body) as Record<string, unknown>;
  } catch {
    return null;
  }
  const servers = record(doc.mcp_servers);
  const entry = record(servers?.oa_bus);
  if (!entry || entry.enabled === false) return null;
  const env = record(entry.env);
  const raw = env?.OA_BUS_HOME;
  const oaBusHome = typeof raw === "string" && raw !== "" ? raw : undefined;
  return busHome(oaBusHome ? { OA_BUS_HOME: oaBusHome } : {});
}

/**
 * #3393: reads `$CODEX_HOME/config.toml` (refusing symlinks) and returns the
 * `OA_BUS_HOME` its `[mcp_servers.oa_bus]` entry points to, or `null`.
 */
export function codexConfigHome(dir: string = codexHome()): string | null {
  const path = join(dir, "config.toml");
  if (!plainFile(path)) return null;
  try {
    return parseCodexConfigHome(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function isArtifactsProxyEntry(entry: Record<string, unknown>): boolean {
  if (entry.enabled === false) return false;
  if (typeof entry.command !== "string" || !Array.isArray(entry.args))
    return false;
  const args: string[] = [];
  for (const a of entry.args) {
    if (typeof a !== "string") return false;
    args.push(a);
  }
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "mcp-artifacts" || args[i] === "mcp-memory") return true;
    if (args[i] === "mcp" && args[i + 1] === "open-artifacts") return true;
  }
  return false;
}

/**
 * #3995: extracts the Codex tool namespaces (`mcp__<entry>`) for every enabled
 * `[mcp_servers.<name>]` entry in `$CODEX_HOME/config.toml` that invokes
 * `oa-bus mcp-artifacts`, `oa-bus mcp open-artifacts` or `oa-bus mcp-memory`.
 * When `expectedBusHome` is provided, only entries whose `env.OA_BUS_HOME` (or default `busHome()`)
 * matches `expectedBusHome` are returned.
 */
export function parseCodexArtifactsProxyNamespaces(
  text: string,
  expectedBusHome?: string,
): string[] {
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  let doc: Record<string, unknown>;
  try {
    doc = parseToml(body) as Record<string, unknown>;
  } catch {
    return [];
  }
  const servers = record(doc.mcp_servers);
  if (!servers) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const [name, raw] of Object.entries(servers)) {
    if (!name || name.length > 128 || out.length >= OA_ENTRIES_MAX) continue;
    const entry = record(raw);
    if (!entry || !isArtifactsProxyEntry(entry)) continue;
    if (expectedBusHome !== undefined) {
      const env = record(entry.env);
      const rawHome = env?.OA_BUS_HOME;
      const entryHome = busHome(
        typeof rawHome === "string" && rawHome !== ""
          ? { OA_BUS_HOME: rawHome }
          : {},
      );
      if (entryHome !== expectedBusHome) continue;
    }
    const ns = codexEntryNamespace(name);
    if (ns === CODEX_TOOL_NAMESPACE || seen.has(ns)) continue;
    seen.add(ns);
    out.push(ns);
  }
  return out;
}

/**
 * #3995: reads `$CODEX_HOME/config.toml` (refusing symlinks) and returns the
 * Codex tool namespaces for any enabled `oa-bus mcp-artifacts` MCP server
 * entries belonging to `expectedBusHome`. Never throws.
 */
export function codexArtifactsProxyNamespaces(
  dir: string = codexHome(),
  expectedBusHome?: string,
): string[] {
  const path = join(dir, "config.toml");
  if (!plainFile(path)) return [];
  try {
    return parseCodexArtifactsProxyNamespaces(
      readFileSync(path, "utf8"),
      expectedBusHome,
    );
  } catch {
    return [];
  }
}

/** A Linux st_dev split as /proc/locks prints it (glibc's major/minor). */
export function devParts(dev: bigint): { major: bigint; minor: bigint } {
  return {
    major: ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn),
    minor: (dev & 0xffn) | ((dev >> 12n) & ~0xffn),
  };
}

type LinuxLock = { owners: Set<number>; writer?: number };

function linuxFileKey(st: { dev: bigint; ino: bigint }): string {
  const { major, minor } = devParts(st.dev);
  return `${major}:${minor}:${st.ino}`;
}

/** One kernel snapshot per batch. A blocked request has "->" in column 2. */
function linuxLocks(procRoot: string): Map<string, LinuxLock> {
  const locks = new Map<string, LinuxLock>();
  try {
    for (const l of readFileSync(join(procRoot, "locks"), "utf8").split("\n")) {
      // `1: FLOCK  ADVISORY  WRITE 1234 08:01:131074 0 EOF`
      const f = l.trim().split(/\s+/);
      if (!REAL_LOCKS.has(f[1] ?? "")) continue;
      const pid = Number(f[4]);
      if (!Number.isInteger(pid)) continue;
      const [maj, min, ino] = (f[5] ?? "").split(":");
      if (!maj || !min || !ino) continue;
      if (!/^[0-9a-f]+$/i.test(maj + min) || !/^\d+$/.test(ino)) continue;
      const key = `${BigInt(`0x${maj}`)}:${BigInt(`0x${min}`)}:${ino}`;
      const lock: LinuxLock = locks.get(key) ?? { owners: new Set() };
      lock.owners.add(pid);
      if (
        pid > 1 &&
        f[1] === "FLOCK" &&
        f[2] === "ADVISORY" &&
        f[3] === "WRITE" &&
        f[6] === "0" &&
        f[7] === "EOF"
      )
        lock.writer = pid;
      locks.set(key, lock);
    }
  } catch {
    locks.clear();
  }
  return locks;
}

// #4753: non-dumpable Codex processes deny even their own user access to
// /proc/PID/fd. Only that denial permits the kernel's direct writer proof.
// A missing directory, an empty listing or an unreadable fdinfo never does.
function linuxFds(procRoot: string, pid: number): string[] | null {
  try {
    return readdirSync(join(procRoot, String(pid), "fd"));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "EACCES" || code === "EPERM" ? null : [];
  }
}

function protectedCodex(procRoot: string, pid: number): boolean {
  const dir = join(procRoot, String(pid));
  try {
    return (
      statSync(dir).uid === process.getuid?.() &&
      readFileSync(join(dir, "comm"), "utf8").trimEnd() === "codex"
    );
  } catch {
    return false;
  }
}

/** A direct owner with the file open, or an inherited lock proven by fdinfo. */
export function holdingLinux(pairs: Hold[], procRoot = "/proc"): boolean[] {
  return checkLinuxLocks(pairs, procRoot, linuxLocks(procRoot));
}

function checkLinuxLocks(
  pairs: Hold[],
  procRoot: string,
  locks: Map<string, LinuxLock>,
): boolean[] {
  const fdsOf = new Map<number, Map<string, string[]> | null>();
  const openBy = (pid: number) => {
    const cached = fdsOf.get(pid);
    if (cached !== undefined) return cached;
    const fds = linuxFds(procRoot, pid);
    if (!fds) {
      fdsOf.set(pid, null);
      return null;
    }
    const map = new Map<string, string[]>();
    const dir = join(procRoot, String(pid), "fd");
    for (const fd of fds)
      try {
        const f = statSync(join(dir, fd), { bigint: true });
        const k = `${f.dev}:${f.ino}`;
        const list = map.get(k) ?? [];
        list.push(fd);
        map.set(k, list);
      } catch {}
    fdsOf.set(pid, map);
    return map;
  };
  return pairs.map(({ pid, file }) => {
    try {
      const st = statSync(file, { bigint: true });
      const lock = locks.get(linuxFileKey(st));
      if (!lock) return false;
      const open = openBy(pid);
      if (!open) return lock.writer === pid && protectedCodex(procRoot, pid);
      const fds = open.get(`${st.dev}:${st.ino}`);
      if (!fds?.length) return false;
      if (lock.owners.has(pid)) return true;
      return fds.some((fd) => fdHoldsLock(procRoot, pid, fd, st));
    } catch {
      return false;
    }
  });
}

/** Discover holders without lsof, including inherited locks (#2158). */
export function lockHoldersLinux(
  files: string[],
  procRoot = "/proc",
): Map<string, number[]> | undefined {
  let pids: number[];
  try {
    pids = readdirSync(procRoot)
      .filter((n) => /^\d+$/.test(n))
      .map(Number);
  } catch {
    return undefined;
  }
  const want = new Map<string, string[]>();
  for (const f of files) {
    try {
      const st = statSync(f, { bigint: true });
      const k = `${st.dev}:${st.ino}`;
      want.set(k, [...(want.get(k) ?? []), f]);
    } catch {}
  }
  const pairs: Hold[] = [];
  const denied = new Set<number>();
  for (const pid of pids) {
    const fds = linuxFds(procRoot, pid);
    if (!fds) {
      denied.add(pid);
      continue;
    }
    const dir = join(procRoot, String(pid), "fd");
    const seen = new Set<string>();
    for (const fd of fds)
      try {
        const st = statSync(join(dir, fd), { bigint: true });
        // #2158: the fd itself must carry the lock, not just be the file.
        for (const f of want.get(`${st.dev}:${st.ino}`) ?? [])
          if (!seen.has(f) && fdHoldsLock(procRoot, pid, fd, st)) {
            seen.add(f);
            pairs.push({ pid, file: f });
          }
      } catch {}
  }
  // Take the kernel snapshot *after* the fd walk. A denied directory adds
  // only the exact writer as a candidate, subject to the same checks as a hello.
  const locks = linuxLocks(procRoot);
  if (denied.size) {
    for (const file of files) {
      try {
        const st = statSync(file, { bigint: true });
        const pid = locks.get(linuxFileKey(st))?.writer;
        if (pid && denied.has(pid)) pairs.push({ pid, file });
      } catch {}
    }
  }
  const locked = checkLinuxLocks(pairs, procRoot, locks);
  const out = new Map<string, number[]>(files.map((f) => [f, []]));
  pairs.forEach((p, i) => {
    if (locked[i]) out.get(p.file)?.push(p.pid);
  });
  return out;
}

/**
 * #2158: /proc/<pid>/fdinfo/<fd> lists the locks held through that open file
 * description (flock, fcntl and OFD alike) as `lock:\t1: FLOCK ... MAJ:MIN:INO`.
 * An fd that inherited the description counts; a separate open of the file does
 * not. Unreadable fdinfo is no proof.
 */
const REAL_LOCKS = new Set(["FLOCK", "POSIX", "OFDLCK"]);

function fdHoldsLock(
  procRoot: string,
  pid: number,
  fd: string,
  st: { dev: bigint; ino: bigint },
): boolean {
  try {
    const want = linuxFileKey(st);
    return readFileSync(join(procRoot, String(pid), "fdinfo", fd), "utf8")
      .split("\n")
      .some((l) => {
        if (!l.startsWith("lock:")) return false;
        // #2307: leases and delegations are listed too; only real locks count.
        const f = l.trim().split(/\s+/);
        if (!REAL_LOCKS.has(f[2] ?? "")) return false;
        const [maj, min, ino] = (f[6] ?? "").split(":");
        if (!maj || !min || !ino) return false;
        if (!/^[0-9a-f]+$/i.test(maj + min) || !/^\d+$/.test(ino)) return false;
        return `${BigInt(`0x${maj}`)}:${BigInt(`0x${min}`)}:${ino}` === want;
      });
  } catch {
    return false;
  }
}

/** `holdingLinux` for one pair. */
export const holdsFileLinux = (
  pid: number,
  file: string,
  procRoot = "/proc",
): boolean => holdingLinux([{ pid, file }], procRoot)[0] ?? false;
