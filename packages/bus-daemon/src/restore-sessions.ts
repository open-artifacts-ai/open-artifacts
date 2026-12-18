import {
  lstatSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
  type RestorableKind,
  type StartableKind,
  StartableKindSchema,
} from "@oa/bus-ipc";
import { AgentRefSchema, isFallbackName } from "@oa/bus-protocol";
import { z } from "zod";
import { findTranscript } from "./claude-guests.ts";
import { globRollout, threadRow } from "./codex-attest.ts";
import { readOwnFile } from "./own-file.ts";

/** #3530: saved restorable sessions from this machine (mode 0600, refs/names/folders only). */
export const RESTORE_SESSIONS_FILE = "restore-sessions.json";
export const RESTORE_MAX = 64;
/** Match the hub's 7-day away window so expired sessions don't linger forever. */
export const RESTORE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Short-lived local handover window for `Start replacement` and `oa-bus start`. */
export const PENDING_LAUNCH_TTL_MS = 5 * 60 * 1000;
export const PENDING_LAUNCH_MAX = 32;

export const SavedSessionSchema = z.strictObject({
  ref: AgentRefSchema,
  kind: StartableKindSchema,
  name: z.string().min(1).max(64),
  cwd: z
    .string()
    .min(1)
    .max(4096)
    .refine((p) => isAbsolute(p), { message: "cwd must be absolute" }),
  namespace: z.string().min(1).max(256),
  global: z.boolean(),
  instance: z
    .string()
    .regex(/^[a-z0-9-]{1,32}$/)
    .optional(),
  nameChosen: z.literal(true).optional(),
  /** Local title superseded by a hub rename. A later change is a new choice. */
  sessionName: z.string().optional(),
  savedAt: z.number().int().nonnegative(),
});
export type SavedSession = z.infer<typeof SavedSessionSchema>;

const FileSchema = z.strictObject({
  v: z.literal(1),
  sessions: z.array(z.unknown()),
});

export function isRestorableKind(kind: string): kind is RestorableKind {
  return kind === "claude-code" || kind === "codex" || kind === "pi";
}

export function isStartableKind(kind: string): kind is StartableKind {
  return kind === "opencode" || kind === "t3code" || isRestorableKind(kind);
}

/** Scope + lowercased role name key so restore shows one line per role. */
export function roleScopeKey(entry: {
  instance?: string;
  namespace: string;
  global: boolean;
  name: string;
}): string {
  const inst = entry.instance ?? "main";
  return `${inst}\0${entry.global ? "*" : entry.namespace}\0${entry.name.toLowerCase()}`;
}

/** Canonical folder path for matching launches across symlinks (e.g. /tmp vs /private/tmp). */
export function canonicalFolder(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return resolve(dir);
  }
}

/**
 * Reads saved restorable sessions from `file`; returns [] when missing,
 * unsafe (symlink, wrong owner, world-writable), or corrupt. Never throws.
 */
export function readRestoreSessions(
  file: string,
  uid: number | undefined = process.getuid?.(),
  log: (m: string) => void = () => {},
): SavedSession[] {
  try {
    const f = readOwnFile(file, uid);
    if (f.state === "unsafe") log(`ignoring ${file}: ${f.why}`);
    if (f.state !== "ok") return [];
    const top = FileSchema.safeParse(JSON.parse(f.text));
    if (!top.success) {
      log(`ignoring ${file}: not the expected shape`);
      return [];
    }
    const out: SavedSession[] = [];
    const seen = new Set<string>();
    for (const raw of top.data.sessions) {
      if (out.length >= RESTORE_MAX) break;
      const one = SavedSessionSchema.safeParse(raw);
      if (!one.success || seen.has(one.data.ref)) continue;
      seen.add(one.data.ref);
      out.push(one.data);
    }
    return out;
  } catch (e) {
    log(`ignoring ${file}: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
}

/** Replaces `file` atomically with mode 0600; tmp is created fresh (`wx`), never followed. */
export function writeRestoreSessions(
  file: string,
  sessions: readonly SavedSession[],
): void {
  const tmp = `${file}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  try {
    writeFileSync(
      tmp,
      JSON.stringify({ v: 1, sessions: sessions.slice(0, RESTORE_MAX) }),
      { mode: 0o600, flag: "wx" },
    );
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export type LiveSessionSnapshot = {
  ref: string;
  kind: string;
  busName: string;
  proposedName?: string;
  sessionName?: string;
  cwd: string;
  namespace: string;
  global: boolean;
  instance?: string;
  nameChosen?: boolean;
  live: boolean;
  starting?: true;
};

/**
 * Merges persisted saved sessions with currently live daemon records:
 * - drops expired (> RESTORE_MAX_AGE_MS) and replaced refs
 * - upserts live restorable sessions (claude-code, codex, pi)
 * - deduplicates by ref and by role scope (newest wins; live beats saved)
 */
export function mergeRestoreSessions(
  existing: readonly SavedSession[],
  liveAgents: readonly LiveSessionSnapshot[],
  opts: { now?: number; removedRefs?: ReadonlySet<string> } = {},
): SavedSession[] {
  const now = opts.now ?? Date.now();
  const removed = opts.removedRefs;
  const byRef = new Map<string, { entry: SavedSession; live: boolean }>();

  for (const s of existing) {
    if (removed?.has(s.ref)) continue;
    if (now - s.savedAt > RESTORE_MAX_AGE_MS) continue;
    byRef.set(s.ref, { entry: s, live: false });
  }

  for (const a of liveAgents) {
    if (!a.live || a.starting || !isStartableKind(a.kind)) continue;
    if (a.kind === "opencode" && !a.nameChosen) {
      byRef.delete(a.ref);
      continue;
    }
    if (!isAbsolute(a.cwd) || !a.busName) continue;
    const entry: SavedSession = {
      ref: a.ref,
      kind: a.kind,
      name: a.busName.slice(0, 64),
      cwd: a.cwd,
      namespace: a.namespace,
      global: a.global,
      ...(a.instance !== undefined ? { instance: a.instance } : {}),
      ...(a.sessionName &&
      a.sessionName !== a.busName &&
      a.proposedName === a.busName
        ? { sessionName: a.sessionName }
        : {}),
      ...(a.nameChosen ? { nameChosen: true as const } : {}),
      savedAt: now,
    };
    byRef.set(a.ref, { entry, live: true });
  }

  // Deduplicate by roleScopeKey so each role appears at most once; live wins over saved, then newer savedAt.
  const ordered = [...byRef.values()].sort((a, b) => {
    if (a.live !== b.live) return a.live ? -1 : 1;
    return b.entry.savedAt - a.entry.savedAt;
  });
  const seenRoles = new Set<string>();
  const out: SavedSession[] = [];
  for (const item of ordered) {
    const key = roleScopeKey(item.entry);
    if (seenRoles.has(key)) continue;
    seenRoles.add(key);
    out.push(item.entry);
    if (out.length >= RESTORE_MAX) break;
  }
  return out;
}

export type PendingLaunchInput = {
  mode: "replace" | "start";
  kind: StartableKind;
  roleName: string;
  cwd: string;
  namespace: string;
  global: boolean;
  instance?: string;
  replacesRef?: string;
};

export type PendingLaunch = PendingLaunchInput & {
  canonicalCwd: string;
  createdAt: number;
};

/**
 * Short-lived local handover queue populated by `oa-bus restore` ("Start
 * replacement") and `oa-bus start` right before opening a terminal tab.
 */
export class PendingLaunches {
  readonly #items: PendingLaunch[] = [];
  readonly #ttlMs: number;
  readonly #max: number;

  constructor(opts: { ttlMs?: number; max?: number } = {}) {
    this.#ttlMs = opts.ttlMs ?? PENDING_LAUNCH_TTL_MS;
    this.#max = opts.max ?? PENDING_LAUNCH_MAX;
  }

  #prune(now: number): void {
    for (let i = this.#items.length - 1; i >= 0; i--) {
      if (now - (this.#items[i] as PendingLaunch).createdAt > this.#ttlMs)
        this.#items.splice(i, 1);
    }
  }

  add(input: PendingLaunchInput, now = Date.now()): void {
    this.#prune(now);
    const canonicalCwd = canonicalFolder(input.cwd);
    // Replace any identical pending replacement for the same old ref.
    if (input.mode === "replace" && input.replacesRef) {
      const idx = this.#items.findIndex(
        (x) => x.mode === "replace" && x.replacesRef === input.replacesRef,
      );
      if (idx !== -1) this.#items.splice(idx, 1);
    }
    this.#items.push({ ...input, canonicalCwd, createdAt: now });
    while (this.#items.length > this.#max) this.#items.shift();
  }

  /** True when a pending `start` launch already claimed `roleName` in this scope. */
  hasActiveStartRole(
    scope: { instance?: string; namespace: string; global: boolean },
    roleName: string,
    now = Date.now(),
  ): boolean {
    this.#prune(now);
    const target = roleName.toLowerCase();
    const wantInst = scope.instance ?? "main";
    return this.#items.some(
      (x) =>
        x.mode === "start" &&
        (x.instance ?? "main") === wantInst &&
        x.roleName.toLowerCase() === target &&
        (scope.global || x.global || x.namespace === scope.namespace),
    );
  }

  /** True when an unexpired launch waits for `(kind, cwd)`. */
  hasFor(kind: StartableKind, cwd: string, now = Date.now()): boolean {
    this.#prune(now);
    const canon = canonicalFolder(cwd);
    return this.#items.some((x) => x.kind === kind && x.canonicalCwd === canon);
  }

  /**
   * Matches and consumes one pending launch for a newly joined session.
   * 1) Exact match on `(kind, canonicalCwd, lower(roleName))`.
   * 2) Fallback FIFO match on `(kind, canonicalCwd)` when the harness has no
   *    CLI name flag (`codex`, `opencode`) or reported a fallback/ref/empty name.
   */
  claim(
    kind: StartableKind,
    cwd: string,
    proposedName: string | undefined,
    now = Date.now(),
  ): PendingLaunch | undefined {
    this.#prune(now);
    const canon = canonicalFolder(cwd);
    const asked = proposedName?.trim().toLowerCase();

    if (asked) {
      const exactIdx = this.#items.findIndex(
        (x) =>
          x.kind === kind &&
          x.canonicalCwd === canon &&
          x.roleName.toLowerCase() === asked,
      );
      if (exactIdx !== -1) return this.#items.splice(exactIdx, 1)[0];
    }

    const canFallback =
      kind === "codex" ||
      kind === "opencode" ||
      !asked ||
      isFallbackName(proposedName ?? "", kind) ||
      asked === kind;
    if (!canFallback) return undefined;

    const fifoIdx = this.#items.findIndex(
      (x) => x.kind === kind && x.canonicalCwd === canon,
    );
    if (fifoIdx !== -1) return this.#items.splice(fifoIdx, 1)[0];
    return undefined;
  }

  /** Releases a matching pending launch reservation (e.g. when spawn fails). */
  cancel(
    input: {
      mode: "replace" | "start";
      kind: StartableKind;
      roleName: string;
      cwd: string;
      replacesRef?: string;
    },
    now = Date.now(),
  ): boolean {
    this.#prune(now);
    const canon = canonicalFolder(input.cwd);
    const target = input.roleName.toLowerCase();
    for (let i = this.#items.length - 1; i >= 0; i--) {
      const x = this.#items[i] as PendingLaunch;
      if (
        x.mode === input.mode &&
        x.kind === input.kind &&
        x.canonicalCwd === canon &&
        x.roleName.toLowerCase() === target &&
        (input.mode !== "replace" || x.replacesRef === input.replacesRef)
      ) {
        this.#items.splice(i, 1);
        return true;
      }
    }
    return false;
  }

  size(now = Date.now()): number {
    this.#prune(now);
    return this.#items.length;
  }
}

/** A session ref safe to match against filenames (no separators or dots). */
const SAFE_REF = /^[A-Za-z0-9_-]{1,128}$/;

function isPlainFile(p: string): boolean {
  try {
    const st = lstatSync(p);
    return st.isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Pi encodes `/Users/foo/bar` as `--Users-foo-bar--` under `<agentDir>/sessions/`. */
export function encodePiSessionDir(cwd: string): string {
  return `--${cwd.replace(/^[/\\]+/, "").replace(/[/\\:]/g, "-")}--`;
}

export type SessionAvailabilityOpts = {
  env?: Record<string, string | undefined>;
  userHome?: string;
  claudeConfigDir?: string;
  codexHome?: string;
  piAgentDir?: string;
};

/**
 * Checks whether a saved session's local conversation data still exists on disk
 * so its harness resume command (`claude --resume`, `codex resume`, `pi --continue`)
 * can reopen it. Returns false when deleted, missing, or unsafe.
 */
export function checkSavedSessionAvailable(
  session: Pick<SavedSession, "ref" | "kind" | "cwd">,
  opts: SessionAvailabilityOpts = {},
): boolean {
  if (!SAFE_REF.test(session.ref)) return false;
  if (!isAbsolute(session.cwd) || !isDir(session.cwd)) return false;

  const env = opts.env ?? process.env;
  const userHome = opts.userHome ?? homedir();

  if (session.kind === "claude-code") {
    const claudeDir =
      opts.claudeConfigDir ??
      env.CLAUDE_CONFIG_DIR ??
      join(userHome, ".claude");
    const projectsDir = join(claudeDir, "projects");
    const found =
      findTranscript(projectsDir, session.ref, session.cwd) ??
      findTranscript(projectsDir, session.ref, canonicalFolder(session.cwd));
    return found !== undefined && isPlainFile(found);
  }

  if (session.kind === "codex") {
    const cxHome = opts.codexHome ?? env.CODEX_HOME ?? join(userHome, ".codex");
    const rolled = globRollout(cxHome, session.ref);
    if (rolled !== undefined && isPlainFile(rolled)) return true;
    const row = threadRow(cxHome, session.ref);
    const sessionsRoot = `${resolve(cxHome, "sessions")}/`;
    if (
      row?.rollout_path &&
      resolve(row.rollout_path).startsWith(sessionsRoot) &&
      isPlainFile(row.rollout_path)
    )
      return true;
    return false;
  }

  if (session.kind !== "pi") return false;

  // Pi: `<piAgentDir>/sessions/--<encoded-cwd>--/*_<ref>.jsonl` (or `<ref>.jsonl`)
  const piDir =
    opts.piAgentDir ??
    env.PI_CODING_AGENT_DIR ??
    join(userHome, ".pi", "agent");
  const sessionsRoot = join(piDir, "sessions");
  const dirs = new Set([
    join(sessionsRoot, encodePiSessionDir(session.cwd)),
    join(sessionsRoot, encodePiSessionDir(canonicalFolder(session.cwd))),
  ]);
  const suffix = `_${session.ref}.jsonl`;
  const exact = `${session.ref}.jsonl`;
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const f of entries) {
      if ((f.endsWith(suffix) || f === exact) && isPlainFile(join(dir, f)))
        return true;
    }
  }
  return false;
}
