import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

// The block between the markers is copied byte for byte into the Pi
// extension (assets/oa-bus.ts), which cannot import it; a test keeps them equal.
// <socket-path>
/** sun_path holds 104 bytes on macOS and 108 on Linux, NUL included. */
export const MAX_SOCKET_PATH = process.platform === "linux" ? 107 : 103;

/** unsafeSocketDir's answer for a folder another user owns: only an admin can remove it. */
export const NOT_OURS = "belongs to another user";

/**
 * The canonical home: its deepest existing ancestor through realpath.native
 * (symlinks resolved, and the volume's own case on a case-insensitive one),
 * the same before and after the home exists. Every limit and hash uses it.
 */
export function canonicalHome(p: string): string {
  const rest: string[] = [];
  for (let cur = p; ; cur = dirname(cur)) {
    try {
      return join(realpathSync.native(cur), ...rest);
    } catch {
      if (dirname(cur) === cur) return p;
      rest.unshift(basename(cur));
    }
  }
}

/** True for a Windows named pipe path (`\\.\pipe\...` or `\\?\pipe\...`). */
export function isNamedPipePath(path: string): boolean {
  return /^\\\\[.?]\\pipe\\/i.test(path);
}

/**
 * Why a socket folder must not be used, or null when it is safe. Another
 * local user could create it first, so it must be ours, a real folder (not a
 * symlink) and 0700. A missing folder is safe: the daemon creates it.
 */
export function unsafeSocketDir(
  dir: string,
  platform: string = process.platform,
): string | null {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(dir);
  } catch {
    return null;
  }
  const isWin = platform.startsWith("win32");
  if (!isWin && st.uid !== process.getuid?.()) return NOT_OURS;
  if (st.isSymbolicLink()) return "is a symlink";
  if (!st.isDirectory()) return "is not a folder";
  if (!isWin && (st.mode & 0o777) !== 0o700)
    return `is open to other users (mode ${(st.mode & 0o777).toString(8)})`;
  return null;
}

/**
 * Where the short folder goes. On Linux, /run/user/<uid> (from getuid, never
 * $XDG_RUNTIME_DIR) when it is ours and 0700: no other user can create in it
 * and nothing ages it out. Otherwise /tmp, never $TMPDIR: a launchd daemon and
 * an MCP server started from a terminal see different TMPDIRs.
 */
export function socketBase(
  platform: string = process.platform,
  runDir = `/run/user/${process.getuid?.() ?? 0}`,
): string {
  if (platform !== "linux") return "/tmp";
  try {
    if (lstatSync(runDir).isDirectory() && !unsafeSocketDir(runDir, platform))
      return runDir;
  } catch {}
  return "/tmp";
}

/** The short per-user folder for sockets that would not fit under `home`. */
export function shortSocketDir(home: string): string {
  const hash = createHash("sha256").update(canonicalHome(home)).digest("hex");
  return join(
    socketBase(),
    `oa-bus-${process.getuid?.() ?? 0}-${hash.slice(0, 8)}`,
  );
}

const fits = (p: string) => Buffer.byteLength(p) <= MAX_SOCKET_PATH;

const normalizeWindowsHome = (home: string): string =>
  canonicalHome(home).replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();

/** Per-user 32-byte random secret mixed into Windows named-pipe names to prevent local squatting. */
export const PIPE_SECRET_FILE = "pipe-secret";
const PIPE_SECRET_RE = /^[0-9a-f]{64}$/;

function readPipeSecret(file: string): string | null {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`${file} is not a regular file`);
  }
  const text = readFileSync(file, "utf8").trim();
  return PIPE_SECRET_RE.test(text) ? text : null;
}

/**
 * Loads or atomically generates a 32-byte hex pipe secret under `<home>/pipe-secret`
 * (mode 0600, refusing symlinks). Mixed into Windows named-pipe hashes so other
 * local users cannot predict and squat on the daemon or Claude return pipes.
 */
export function pipeSecret(home: string): string {
  const dir = canonicalHome(home);
  const file = join(dir, PIPE_SECRET_FILE);
  const existing = readPipeSecret(file);
  if (existing) return existing;

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const generated = randomBytes(32).toString("hex");
  const tmp = join(
    dir,
    `.${PIPE_SECRET_FILE}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  const fd = openSync(
    tmp,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
    0o600,
  );
  try {
    writeFileSync(fd, `${generated}\n`, "utf8");
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, file);
    return generated;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") {
      const raced = readPipeSecret(file);
      if (raced) return raced;
      renameSync(tmp, file);
      return generated;
    }
    if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV") {
      try {
        const directFd = openSync(
          file,
          constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
          0o600,
        );
        try {
          writeFileSync(directFd, `${generated}\n`, "utf8");
        } finally {
          closeSync(directFd);
        }
        return generated;
      } catch (directErr) {
        if ((directErr as NodeJS.ErrnoException).code === "EEXIST") {
          const raced = readPipeSecret(file);
          if (raced) return raced;
        }
        throw directErr;
      }
    }
    throw e;
  } finally {
    try {
      rmSync(tmp, { force: true });
    } catch {}
  }
}

/**
 * Where the daemon listens: `\\.\pipe\oa-bus-<hash>` on Windows (keyed with
 * `<home>/pipe-secret`), else `<home>/daemon.sock` unless that is too long for a unix socket.
 */
export function daemonSocketPath(
  home: string,
  platform: string = process.platform,
  secret?: string,
): string {
  if (platform.startsWith("win32")) {
    const sec = secret ?? pipeSecret(home);
    const hash = createHash("sha256")
      .update(`${sec}\0${normalizeWindowsHome(home)}`)
      .digest("hex")
      .slice(0, 24);
    return `\\\\.\\pipe\\oa-bus-${hash}`;
  }
  const plain = join(canonicalHome(home), "daemon.sock");
  return fits(plain) ? plain : join(shortSocketDir(home), "daemon.sock");
}

/** Windows named-pipe path for a Claude return sink, keyed with the per-user pipe secret. */
export function claudeReturnPipePath(
  socketsDir: string,
  baseName: string,
  secret: string,
): string {
  const hash = createHash("sha256")
    .update(`${secret}\0${normalizeWindowsHome(socketsDir)}\0${baseName}`)
    .digest("hex")
    .slice(0, 24);
  return `\\\\.\\pipe\\oa-bus-ret-${hash}`;
}

/** Claude's return sockets (`<8 hex>.sock`): under the home, or the short folder when they would not fit. */
export function claudeReturnDir(
  home: string,
  platform: string = process.platform,
): string {
  const dir = join(canonicalHome(home), "claude-return");
  if (platform.startsWith("win32")) return dir;
  return fits(join(dir, "00000000.sock"))
    ? dir
    : join(shortSocketDir(home), "claude-return");
}

/** Whether the daemon socket or the Claude return sockets live in the short folder. */
export function shortDirInUse(
  home: string,
  platform: string = process.platform,
): boolean {
  if (platform.startsWith("win32")) return false;
  const dir = shortSocketDir(home);
  return [
    daemonSocketPath(home, platform),
    claudeReturnDir(home, platform),
  ].some((p) => p.startsWith(`${dir}/`));
}

/** Why the daemon socket for `home` must not be dialed or bound, or null. */
export function socketDirProblem(
  home: string,
  platform: string = process.platform,
): string | null {
  if (platform.startsWith("win32")) return null;
  const sock = daemonSocketPath(home, platform);
  if (isNamedPipePath(sock)) return null;
  const dir = shortSocketDir(home);
  if (dirname(sock) !== dir) return null;
  const why = unsafeSocketDir(dir, platform);
  return why && `${dir} ${why}`;
}
// </socket-path>

/**
 * Creates socket folder `dir` (0700, never recursive, never a chmod that
 * could follow a symlink), or checks the one already there. Null when it is
 * safe to bind in; else why not. Run before every bind in the short folder.
 */
export function ensureSocketDir(dir: string): string | null {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST")
      return `cannot be created (${e instanceof Error ? e.message : String(e)})`;
  }
  return unsafeSocketDir(dir);
}
