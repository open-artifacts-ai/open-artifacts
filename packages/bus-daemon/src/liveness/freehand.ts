import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { claudeProcStartOf } from "@oa/bus-adapter-claude-code";
import { AgentRefSchema } from "@oa/bus-protocol";
import { isRunning } from "./claude.ts";

export type FreeHandSessionRecord = {
  id: string;
  cwd: string;
  title?: string;
  pid?: number;
  /** Linux `/proc/<pid>/stat` field 22 or macOS/BSD `ps -o lstart=`; null/absent on older builds. */
  procStart: string | null;
  /** True when `session.json` carries `"inbox": 1` (FreeHand PR #179). */
  inbox: boolean;
  sessionDir: string;
};

export type FreeHandSessionRead =
  | { state: "ok"; rec: FreeHandSessionRecord }
  | { state: "none" }
  | { state: "unreadable" };

export type FreeHandLivenessDeps = {
  isRunning?: (pid: number) => boolean;
  procStart?: (pid: number) => string | null;
};

export type FreeHandWebInfo = {
  url: string;
  token: string;
  pid: number;
};

/**
 * Resolves `$FREEHAND_HOME` (expanding leading `~`), defaulting to `~/.freehand`.
 */
export function freehandHome(
  env: Record<string, string | undefined> = process.env,
  userHome: string = homedir(),
): string {
  const raw = env.FREEHAND_HOME?.trim();
  if (!raw) return join(userHome, ".freehand");
  if (raw === "~") return userHome;
  if (raw.startsWith("~/")) return resolve(join(userHome, raw.slice(2)));
  return resolve(raw);
}

/** `<FREEHAND_HOME>/sessions`. */
export const freehandSessionsDir = (fhHome: string = freehandHome()): string =>
  join(fhHome, "sessions");

/**
 * FreeHand writes Linux `/proc/self/stat` field 22 or macOS/BSD `ps -o lstart=`
 * into `session.json`'s `proc_start`, matching `claudeProcStartOf`.
 */
export const freehandProcStartOf = (pid: number): string | null =>
  claudeProcStartOf(pid);

const isSafeSegment = (s: string): boolean =>
  s.length > 0 &&
  s !== "." &&
  s !== ".." &&
  !/[/\\\0]/.test(s) &&
  AgentRefSchema.safeParse(s).success;

/**
 * Validates that `<sessionsDir>/<sessionId>` is a real directory strictly
 * inside `sessionsDir` (no path traversal, no symlink escape).
 * Returns the resolved directory path, or `null` when missing or unsafe.
 */
export function safeFreehandSessionDir(
  sessionsDir: string,
  sessionId: string,
): string | null {
  if (!isSafeSegment(sessionId)) return null;
  let realRoot: string;
  try {
    realRoot = realpathSync(sessionsDir);
  } catch {
    return null;
  }
  const candidate = join(realRoot, sessionId);
  try {
    const lst = lstatSync(candidate);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
    const realCand = realpathSync(candidate);
    const rel = relative(realRoot, realCand);
    if (!rel || rel.startsWith("..") || isAbsolute(rel) || /[/\\]/.test(rel)) {
      return null;
    }
    return realCand;
  } catch {
    return null;
  }
}

/**
 * Validates an externally supplied `FREEHAND_SESSION` directory path against
 * `sessionsDir`: must be a direct, non-symlink child directory inside
 * `sessionsDir` whose basename is a valid `AgentRefSchema` session id.
 */
export function validateFreehandSessionDir(
  sessionsDir: string,
  sessionDir: string,
): { sessionId: string; sessionDir: string } | null {
  if (!sessionDir || !isAbsolute(sessionDir)) return null;
  let realRoot: string;
  try {
    realRoot = realpathSync(sessionsDir);
  } catch {
    return null;
  }
  try {
    const lst = lstatSync(sessionDir);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return null;
    const realCand = realpathSync(sessionDir);
    const rel = relative(realRoot, realCand);
    if (!rel || rel.startsWith("..") || isAbsolute(rel) || /[/\\]/.test(rel)) {
      return null;
    }
    if (!isSafeSegment(rel)) return null;
    return { sessionId: rel, sessionDir: realCand };
  } catch {
    return null;
  }
}

/**
 * Reads and validates `<sessionsDir>/<sessionId>/session.json`.
 * Refuses symlink escapes and path traversal.
 */
export function readFreeHandSession(
  sessionsDir: string,
  sessionId: string,
): FreeHandSessionRead {
  if (!isSafeSegment(sessionId)) return { state: "none" };
  let realRoot: string;
  try {
    realRoot = realpathSync(sessionsDir);
  } catch {
    return { state: "none" };
  }
  const candidate = join(realRoot, sessionId);
  let dirStat: ReturnType<typeof lstatSync>;
  try {
    dirStat = lstatSync(candidate);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "none" }
      : { state: "unreadable" };
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { state: "unreadable" };
  }
  const sessionDir = safeFreehandSessionDir(sessionsDir, sessionId);
  if (!sessionDir) return { state: "unreadable" };

  const metaPath = join(sessionDir, "session.json");
  try {
    const mst = lstatSync(metaPath);
    if (mst.isSymbolicLink() || !mst.isFile()) return { state: "unreadable" };
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT"
      ? { state: "none" }
      : { state: "unreadable" };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(metaPath, "utf8"));
  } catch {
    return { state: "unreadable" };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { state: "unreadable" };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== "string" || obj.id !== sessionId) {
    return { state: "unreadable" };
  }
  if (typeof obj.cwd !== "string" || !isAbsolute(obj.cwd)) {
    return { state: "unreadable" };
  }
  const pid =
    typeof obj.pid === "number" && Number.isSafeInteger(obj.pid) && obj.pid > 1
      ? obj.pid
      : undefined;
  const procStart =
    typeof obj.proc_start === "string" && obj.proc_start.trim() !== ""
      ? obj.proc_start.trim()
      : null;
  const title =
    typeof obj.title === "string" && obj.title.trim() !== ""
      ? obj.title.trim()
      : undefined;
  return {
    state: "ok",
    rec: {
      id: obj.id,
      cwd: obj.cwd,
      ...(title !== undefined ? { title } : {}),
      ...(pid !== undefined ? { pid } : {}),
      procStart,
      inbox: obj.inbox === 1,
      sessionDir,
    },
  };
}

/**
 * Compares a `proc_start` recorded by FreeHand against a live `proc_start` read
 * by `freehandProcStartOf` (`claudeProcStartOf`).
 * - Linux `/proc/<pid>/stat` field 22 ticks (pure digits) require exact equality.
 * - macOS/BSD `ps -o lstart=` is recorded by FreeHand in its local timezone,
 *   while `procStartOf` forces `TZ=UTC LC_ALL=C`. Parse both into epoch ms
 *   (interpreting `recorded` in local time or UTC, and `live` in UTC or local)
 *   and allow <= 1000 ms for `ps` second rounding.
 */
export function freehandProcStartsMatch(
  recorded: string,
  live: string,
  opts: { parseLocal?: (s: string) => number } = {},
): boolean {
  const a = recorded.trim();
  const b = live.trim();
  if (!a || !b) return false;
  if (a === b) return true;
  if (/^\d+$/.test(a) || /^\d+$/.test(b)) return false;

  const parseLocal = opts.parseLocal ?? ((s: string) => Date.parse(s));
  const liveUtcMs = Date.parse(`${b} UTC`);
  const recLocalMs = parseLocal(a);
  const recUtcMs = Date.parse(`${a} UTC`);
  if (!Number.isNaN(liveUtcMs)) {
    if (!Number.isNaN(recLocalMs) && Math.abs(recLocalMs - liveUtcMs) <= 1000) {
      return true;
    }
    if (!Number.isNaN(recUtcMs) && Math.abs(recUtcMs - liveUtcMs) <= 1000) {
      return true;
    }
  }
  const liveLocalMs = parseLocal(b);
  if (
    !Number.isNaN(recLocalMs) &&
    !Number.isNaN(liveLocalMs) &&
    Math.abs(recLocalMs - liveLocalMs) <= 1000
  ) {
    return true;
  }
  return false;
}

/** `<sessionDir>/.state/session.lock` (FreeHand's per-session flock file). */
export const freehandSessionLockPath = (sessionDir: string): string =>
  join(sessionDir, ".state", "session.lock");

/**
 * Checks whether a FreeHand session's process is still live:
 * - If `pid` is absent (older FreeHand), returns `"unknown"`.
 * - If `pid` is not running, returns `"no"`.
 * - If `proc_start` is present, compares against live `procStart(pid)` (`"unknown"` if OS read returns null).
 * - If `proc_start` is null/absent on an older build, trusts running `pid` (`"yes"`).
 */
export function freehandSessionAlive(
  rec: Pick<FreeHandSessionRecord, "pid" | "procStart">,
  deps: FreeHandLivenessDeps = {},
): "yes" | "unknown" | "no" {
  if (rec.pid === undefined) return "unknown";
  const running = deps.isRunning ?? isRunning;
  if (!running(rec.pid)) return "no";
  if (rec.procStart !== null) {
    const start = (deps.procStart ?? freehandProcStartOf)(rec.pid);
    if (start === null) return "unknown";
    return freehandProcStartsMatch(rec.procStart, start) ? "yes" : "no";
  }
  return "yes";
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Strict loopback-only URL check for `~/.freehand/web.json` to prevent SSRF.
 * Allows only `http:` or `https:` to loopback hosts, with no embedded credentials.
 */
export function isLoopbackWebUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  if (!LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return null;
  // Strip trailing slashes so joining `/api/sessions/...` is clean.
  return u.origin + u.pathname.replace(/\/+$/, "");
}

/**
 * Reads `<fhHome>/web.json` (`{ url, token, pid }`) and verifies:
 * - regular file (no symlink),
 * - strict loopback URL (SSRF guard),
 * - non-empty token,
 * - live `pid`.
 */
export function readFreeHandWebJson(
  fhHome: string = freehandHome(),
  deps: Pick<FreeHandLivenessDeps, "isRunning"> = {},
): FreeHandWebInfo | null {
  const webPath = join(fhHome, "web.json");
  try {
    const st = lstatSync(webPath);
    if (st.isSymbolicLink() || !st.isFile()) return null;
  } catch {
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(webPath, "utf8"));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.url !== "string" || typeof obj.token !== "string") return null;
  const url = isLoopbackWebUrl(obj.url);
  if (!url) return null;
  const token = obj.token.trim();
  if (!token) return null;
  if (
    typeof obj.pid !== "number" ||
    !Number.isSafeInteger(obj.pid) ||
    obj.pid <= 1
  ) {
    return null;
  }
  const running = deps.isRunning ?? isRunning;
  if (!running(obj.pid)) return null;
  return { url, token, pid: obj.pid };
}
