import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  busHome,
  daemonSocketPath,
  ensureSocketDir,
  isNamedPipePath,
  MAX_SOCKET_PATH,
  claudeReturnDir as sharedReturnDir,
  shortSocketDir,
} from "@oa/bus-adapter-claude-code";
import { BUS_CMD, isMachineToken, newMachineLabel } from "@oa/bus-protocol";

export type Config = {
  hub: string;
  machine_id: string;
  label: string;
  machine_token: string;
};

export const home = () => busHome();
/**
 * #2806: whether `h` is the default home (~/.oa-bus). Only that daemon may
 * adopt Claude sessions it finds in the machine-wide ~/.claude/sessions; a
 * second home (--alongside) admits a session only on its own adapter's hello.
 * #2552: only the default home takes instance-driven updates.
 */
export const isDefaultHome = (h: string = home()): boolean => h === busHome({});

/**
 * #2806: the bus home a process was started for, from its OA_BUS_HOME:
 * undefined when it has none (the default home), null when its environment
 * cannot be read. Linux only (/proc); elsewhere always null. Best effort until
 * one daemon serves every instance (#2793).
 */
export function procBusHome(pid: number): string | null | undefined {
  if (process.platform !== "linux") return null;
  let env: string;
  try {
    env = readFileSync(`/proc/${pid}/environ`, "utf8");
  } catch {
    return null;
  }
  const v = env
    .split("\0")
    .find((e) => e.startsWith("OA_BUS_HOME="))
    ?.slice("OA_BUS_HOME=".length);
  return v ? busHome({ OA_BUS_HOME: v }) : undefined;
}
export const socketPath = () => daemonSocketPath(home());

/** Claude's return sockets (`<8 hex>.sock`): under the home, or the short folder when they would not fit. */
export const claudeReturnDir = (h = home()): string => sharedReturnDir(h);

/**
 * Creates the short socket folder when the daemon socket or the Claude return
 * folder is in it. A folder that another user made, or one open to them, is
 * never used, and neither is a socket path too long to bind: a lasting failure.
 */
export function prepareSocketDir(
  listenPath: string,
  returnDir: string,
  h = home(),
): void {
  if (isNamedPipePath(listenPath) || process.platform === "win32") return;
  if (Buffer.byteLength(listenPath) > MAX_SOCKET_PATH)
    throw new StartError(
      "SOCKET_PATH",
      `socket path is too long for a unix socket (${Buffer.byteLength(listenPath)} > ${MAX_SOCKET_PATH} bytes): ${listenPath}`,
    );
  const dir = shortSocketDir(h);
  if (![listenPath, returnDir].some((p) => p.startsWith(`${dir}/`))) return;
  const problem = ensureSocketDir(dir);
  if (problem)
    throw new StartError(
      "SOCKET_PATH",
      `${dir} ${problem}; refusing to use it`,
    );
}

/**
 * Readies Claude's return folder before each bind. In the short folder both
 * levels are re-checked every time: a cleaner may have removed them, and
 * another user recreated one, since the daemon started. Null when safe.
 */
export function prepareReturnDir(dir: string, h = home()): string | null {
  if (process.platform === "win32") {
    mkdirSync(dir, { recursive: true });
    return null;
  }
  const short = shortSocketDir(h);
  if (dir.startsWith(`${short}/`)) {
    const why = ensureSocketDir(short) ?? ensureSocketDir(dir);
    return why && `${dir} ${why}`;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return null;
}

const NOT_LOGGED_IN = `not logged in: run \`${BUS_CMD} install\``;

/** Start failures no restart fixes; the service matches on `code`, never the message. */
export const START_ERROR_CODES = [
  "NOT_LOGGED_IN",
  "HUB_MISMATCH",
  "BAD_HUB",
  "CREDENTIALS_OPEN",
  "CREDENTIALS_UNREADABLE",
  "REVOKED",
  "SOCKET_IN_USE",
  "SOCKET_PATH",
] as const;
export type StartErrorCode = (typeof START_ERROR_CODES)[number];

export class StartError extends Error {
  readonly code: StartErrorCode;
  constructor(code: StartErrorCode, message: string) {
    super(message);
    this.name = "StartError";
    this.code = code;
  }
}

const notLoggedIn = () => new StartError("NOT_LOGGED_IN", NOT_LOGGED_IN);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function checkHub(hub: string): void {
  let u: URL;
  try {
    u = new URL(hub);
  } catch {
    throw new StartError("BAD_HUB", `invalid hub url: ${hub}`);
  }
  if (!["ws:", "wss:", "http:", "https:"].includes(u.protocol)) {
    throw new StartError("BAD_HUB", `invalid hub url scheme: ${u.protocol}`);
  }
  if (
    (u.protocol === "ws:" || u.protocol === "http:") &&
    !LOOPBACK.has(u.hostname)
  ) {
    throw new StartError(
      "BAD_HUB",
      `refusing ${u.protocol}// to non-loopback host ${u.hostname}: the machine token would travel in the clear; use wss://`,
    );
  }
}

/** ws and http name the same server: compare as http(s) origins. */
function originOf(url: string): string | undefined {
  try {
    const u = new URL(url.replace(/^ws(s?):/, "http$1:"));
    return u.origin;
  } catch {
    return undefined;
  }
}

// An old or hand-edited label must not make the hub reject every hello.
export const cleanLabel = (raw: unknown): string =>
  typeof raw === "string" ? newMachineLabel(raw) : "machine";

/** How the revoked marker names a token: its sha256, never the token. */
export const tokenHash = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

/** The revoked marker's body for `token`. */
export const revokedMarker = (token: string, at = new Date()): string =>
  `${JSON.stringify({ at: at.toISOString(), token_sha256: tokenHash(token) })}\n`;

/** A reader treats an empty marker as revoking every token, even one
 * Desktop just obtained. Publish the entire marker in one rename. */
export function writeRevokedMarker(file: string, token: string): void {
  const tmp = `${file}.${randomBytes(12).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, revokedMarker(token));
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch (error) {
    unlinkSync(tmp);
    throw error;
  }
}

/**
 * Whether `h`'s revoked marker holds for `token`. A marker for another token
 * is stale: `login` saved a newer one since. One that names no token (an
 * older daemon's) or cannot be read still holds.
 */
export function revokedFor(token: string, h = home()): boolean {
  return markerHolds(join(h, "revoked"), token);
}

/** Whether the revoked marker at `file` holds for `token` (same rules as `revokedFor`). */
export function markerHolds(file: string, token: string): boolean {
  if (!existsSync(file)) return false;
  try {
    const m = JSON.parse(readFileSync(file, "utf8")) as {
      token_sha256?: unknown;
    };
    if (typeof m.token_sha256 === "string")
      return m.token_sha256 === tokenHash(token);
  } catch {}
  return true;
}

/**
 * Reads `machine.json` via a checked descriptor that never follows symlinks or
 * blocks on FIFOs and binds `fstatSync(fd)` `(dev, ino)` to pre- and post-open
 * `lstatSync` checks (works on both POSIX and Windows).
 */
export function readMachineFileText(
  h: string = home(),
  opts: { checkMode?: boolean } = {},
): string {
  const file = join(h, "machine.json");
  const isWin = process.platform === "win32";
  const checkMode = Boolean(opts.checkMode) && !isWin;
  let fd: number | undefined;
  try {
    const lsBefore = lstatSync(file, { bigint: true });
    if (
      lsBefore.isSymbolicLink() ||
      !lsBefore.isFile() ||
      lsBefore.ino === 0n
    ) {
      throw new StartError(
        "CREDENTIALS_UNREADABLE",
        `${file} must be a regular file, not a link`,
      );
    }
    if (checkMode && (lsBefore.mode & 0o077n) !== 0n) {
      throw new StartError(
        "CREDENTIALS_OPEN",
        `${file} is readable by other users: run \`chmod 600 ${file}\``,
      );
    }
    fd = openSync(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
    const st = fstatSync(fd, { bigint: true });
    if (
      !st.isFile() ||
      st.ino === 0n ||
      st.dev !== lsBefore.dev ||
      st.ino !== lsBefore.ino
    ) {
      throw new StartError(
        "CREDENTIALS_UNREADABLE",
        `${file} changed while it was being read`,
      );
    }
    if (checkMode && (st.mode & 0o077n) !== 0n) {
      throw new StartError(
        "CREDENTIALS_OPEN",
        `${file} is readable by other users: run \`chmod 600 ${file}\``,
      );
    }
    const lsAfter = lstatSync(file, { bigint: true });
    if (
      lsAfter.isSymbolicLink() ||
      !lsAfter.isFile() ||
      lsAfter.dev !== st.dev ||
      lsAfter.ino !== st.ino
    ) {
      throw new StartError(
        "CREDENTIALS_UNREADABLE",
        `${file} changed while it was being read`,
      );
    }
    return readFileSync(fd, "utf8");
  } catch (e) {
    if (e instanceof StartError) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw notLoggedIn();
    if (code === "ELOOP")
      throw new StartError(
        "CREDENTIALS_UNREADABLE",
        `${file} must be a regular file, not a link`,
      );
    // Owned by another user (a `sudo oa-bus`): no restart fixes it.
    if (code === "EACCES" || code === "EPERM")
      throw new StartError(
        "CREDENTIALS_UNREADABLE",
        `cannot read ${file} (${code}): it must belong to you`,
      );
    throw e;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** machine.json's token as saved now, or undefined when there is none to read. */
export function savedToken(h = home()): string | undefined {
  try {
    const r = JSON.parse(readMachineFileText(h, { checkMode: true })) as {
      machine_token?: unknown;
    };
    return typeof r.machine_token === "string" ? r.machine_token : undefined;
  } catch {
    return undefined;
  }
}

export function readConfig(h: string = home()): Config {
  const text = readMachineFileText(h, { checkMode: true });
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // The parser's message quotes the source, which holds the token.
    throw notLoggedIn();
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw notLoggedIn();
  }
  const r = raw as Partial<Config>;
  // A token with no hub of its own never goes to whatever OA_BUS_INSTANCE names.
  if (typeof r.hub !== "string" || !r.hub || r.machine_token === undefined)
    throw notLoggedIn();
  // The hub refused this token; `oa-bus install` approves it again and clears the marker.
  if (revokedFor(String(r.machine_token), h))
    throw new StartError(
      "REVOKED",
      `this machine was revoked; run \`${BUS_CMD} install\``,
    );
  const hub = process.env.OA_BUS_INSTANCE || r.hub;
  // The token goes only to the hub that issued it.
  if (hub !== r.hub && originOf(hub) !== originOf(r.hub))
    throw new StartError(
      "HUB_MISMATCH",
      `the hub ${hub} is not the one this machine was approved for (${r.hub}); run \`${BUS_CMD} login --instance ${hub}\` to approve it there`,
    );
  if (!isMachineToken(r.machine_token)) {
    throw new StartError(
      "NOT_LOGGED_IN",
      `machine.json has a malformed machine token: run \`${BUS_CMD} install\``,
    );
  }
  checkHub(hub);
  return {
    hub,
    machine_id: r.machine_id ?? "",
    label: cleanLabel(r.label),
    machine_token: r.machine_token,
  };
}
