import { execFileSync } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";

export type OwnFile =
  | { state: "ok"; text: string; note?: string }
  | { state: "none" }
  | { state: "unsafe"; why: string };

export type WinAclResult = { ok: true } | { ok: false; why: string };
export type WinAclChecker = (targetPath: string) => WinAclResult;

/** Broad Windows principals that must never hold write/modify/full-control on access-control files. */
const UNTRUSTED_WIN_TRUSTEES = new Set([
  "everyone",
  "s-1-1-0",
  "builtin\\users",
  "s-1-5-32-545",
  "nt authority\\authenticated users",
  "authenticated users",
  "s-1-5-11",
]);

/** Inheritance-only flags in `icacls.exe` output (not access rights). */
const ICACLS_INHERIT_FLAGS = new Set(["I", "OI", "CI", "IO", "NP"]);

/** `icacls.exe` access rights that allow modifying, replacing, or altering ACLs/ownership. */
const WIN_WRITE_RIGHTS = new Set([
  "F",
  "M",
  "W",
  "D",
  "WD",
  "AD",
  "WEA",
  "WA",
  "DC",
  "DE",
  "WDAC",
  "WO",
  "GW",
  "GA",
]);

/**
 * Parses `icacls.exe <targetPath>` output and fails closed if any ACE grants
 * Write/Modify/FullControl (or delete/ACL/owner modification) to Everyone
 * (S-1-1-0), BUILTIN\Users (S-1-5-32-545), or Authenticated Users (S-1-5-11),
 * or if no valid ACE lines can be parsed.
 */
export function parseIcaclsOutput(
  output: string,
  targetPath: string,
): WinAclResult {
  let parsedAces = 0;
  const targetLower = targetPath.toLowerCase();
  for (const rawLine of output.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    // The first ACE line starts with the target path followed by whitespace.
    if (
      targetLower.length > 0 &&
      line.toLowerCase().startsWith(targetLower) &&
      line.length > targetLower.length &&
      /\s/.test(line[targetLower.length] as string)
    ) {
      line = line.slice(targetLower.length).trim();
    }
    // Match `<trustee>:(perm1)(perm2)...` (skips the trailing summary line).
    const m = /^(.+?):((?:\([^)]+\))+)$/.exec(line);
    if (!m) continue;
    parsedAces++;
    const rawTrustee = (m[1] as string).trim();
    const normalizedTrustee = rawTrustee.replace(/^\*/, "").toLowerCase();
    if (!UNTRUSTED_WIN_TRUSTEES.has(normalizedTrustee)) continue;

    const groups = [...(m[2] as string).matchAll(/\(([^)]+)\)/g)].map((g) =>
      (g[1] as string).trim(),
    );
    // An explicit DENY ACE does not grant write access.
    if (groups.some((g) => g.toUpperCase() === "DENY")) continue;

    for (const group of groups) {
      for (const token of group.split(",")) {
        const right = token.trim().toUpperCase();
        if (!right || ICACLS_INHERIT_FLAGS.has(right)) continue;
        if (WIN_WRITE_RIGHTS.has(right)) {
          return { ok: false, why: `is writable by ${rawTrustee}` };
        }
      }
    }
  }
  if (parsedAces === 0) return { ok: false, why: "cannot verify Windows ACL" };
  return { ok: true };
}

function defaultRunIcacls(targetPath: string): string {
  const sysRoot = process.env.SystemRoot ?? process.env.WINDIR;
  const icacls = sysRoot
    ? join(sysRoot, "System32", "icacls.exe")
    : "icacls.exe";
  return execFileSync(icacls, [targetPath], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 5_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/** Builds a fail-closed Windows ACL verifier backed by `icacls.exe` (injectable for tests). */
export function createWinAclChecker(
  runIcacls: (targetPath: string) => string = defaultRunIcacls,
): WinAclChecker {
  return (targetPath: string): WinAclResult => {
    let output: string;
    try {
      output = runIcacls(targetPath);
    } catch {
      return { ok: false, why: "cannot verify Windows ACL" };
    }
    return parseIcaclsOutput(output, targetPath);
  };
}

const defaultWinAclChecker: WinAclChecker = createWinAclChecker();

export type OwnFileOpts = {
  allowGroupWrite?: boolean;
  group?: GroupCheck;
  /** A larger file is refused unread. */
  maxBytes?: number;
  /** Override `process.platform` (for deterministic win32 tests). */
  platform?: string;
  /** Override Windows ACL verification (for deterministic win32 tests). */
  checkWinAcl?: WinAclChecker;
};

/**
 * Whether `gid` is the user's private group: its /etc/group entry is named
 * `user`, lists no members, and no other /etc/passwd user has it as their
 * primary group. A missing or unreadable file, or no entry, is not private.
 */
export function isPrivateGroup(
  gid: number,
  user: string,
  read: () => string = () => readFileSync("/etc/group", "utf8"),
  readPasswd: () => string = () => readFileSync("/etc/passwd", "utf8"),
): boolean {
  let text: string;
  let passwd: string;
  try {
    text = read();
    passwd = readPasswd();
  } catch {
    return false;
  }
  // A primary group is membership too, though /etc/group does not list it.
  for (const line of passwd.split("\n")) {
    const f = line.split(":");
    if (f[3] === String(gid) && f[0] !== user) return false;
  }
  for (const line of text.split("\n")) {
    const [name, , id, members] = line.split(":");
    if (id === String(gid))
      return name === user && (members ?? "").trim() === "";
  }
  return false;
}

/** The process's own group, and whether it is private. Linux only: macOS `staff` is shared. */
export type GroupCheck = {
  gid: number | undefined;
  isPrivate: (gid: number) => boolean;
};
export const ownGroup = (): GroupCheck => ({
  gid: process.getgid?.(),
  isPrivate: (gid) => {
    if (process.platform !== "linux") return false;
    try {
      return isPrivateGroup(gid, userInfo().username);
    } catch {
      return false;
    }
  },
});

/**
 * Reads a small config file only when it is safely ours: one open that never
 * follows a symlink and never blocks (a planted FIFO cannot hang it), then
 * fstat on that same fd, so the file checked is the file read. It must be a
 * regular file, owned by `uid`, and not writable by group or others.
 *
 * `allowGroupWrite` (#1527) relaxes only the group bit, and only when the
 * file's group is the process's own AND the user's private group (so nobody
 * else is in it): such a file is read, with a `note`. A world-writable file,
 * or one in a shared group, is still refused. Only callers whose file cannot
 * widen access take it (not the global allowlist). `group` is injected by tests.
 */
export function readOwnFile(
  file: string,
  uid: number | undefined = process.getuid?.(),
  opts: OwnFileOpts = {},
): OwnFile {
  const isWin = (opts.platform ?? process.platform).startsWith("win32");
  let lsBefore: ReturnType<typeof lstatSync>;
  let fd: number;
  try {
    lsBefore = lstatSync(file);
    if (lsBefore.isSymbolicLink())
      return { state: "unsafe", why: "is a symlink" };
    if (!lsBefore.isFile())
      return { state: "unsafe", why: "is not a regular file" };
    if (lsBefore.ino === 0)
      return { state: "unsafe", why: "cannot verify file identity" };
    fd = openSync(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { state: "none" };
    return {
      state: "unsafe",
      why: code === "ELOOP" ? "is a symlink" : `cannot be read (${code})`,
    };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { state: "unsafe", why: "is not a regular file" };
    if (st.ino === 0 || st.dev !== lsBefore.dev || st.ino !== lsBefore.ino)
      return { state: "unsafe", why: "changed while it was being read" };
    const lsAfter = lstatSync(file);
    if (
      lsAfter.isSymbolicLink() ||
      !lsAfter.isFile() ||
      lsAfter.dev !== st.dev ||
      lsAfter.ino !== st.ino
    )
      return { state: "unsafe", why: "changed while it was being read" };
    if (!isWin && uid !== undefined && st.uid !== uid)
      return { state: "unsafe", why: "belongs to another user" };
    if (opts.maxBytes !== undefined && st.size > opts.maxBytes)
      return { state: "unsafe", why: "is too large" };
    if (isWin) {
      const checkAcl = opts.checkWinAcl ?? defaultWinAclChecker;
      const fileAcl = checkAcl(file);
      if (!fileAcl.ok) return { state: "unsafe", why: fileAcl.why };
      const dirAcl = checkAcl(dirname(file));
      if (!dirAcl.ok)
        return { state: "unsafe", why: `parent folder ${dirAcl.why}` };
      return { state: "ok", text: readFileSync(fd, "utf8") };
    }
    if (opts.allowGroupWrite) {
      if (st.mode & 0o002)
        return { state: "unsafe", why: "is writable by everyone" };
      let note: string | undefined;
      if (st.mode & 0o020) {
        const g = opts.group ?? ownGroup();
        if (st.gid !== g.gid || !g.isPrivate(st.gid))
          return {
            state: "unsafe",
            why: "is writable by a group others share",
          };
        note = "is writable by its group";
      }
      return {
        state: "ok",
        text: readFileSync(fd, "utf8"),
        ...(note ? { note } : {}),
      };
    }
    if (st.mode & 0o022)
      return { state: "unsafe", why: "is writable by others" };
    return { state: "ok", text: readFileSync(fd, "utf8") };
  } catch (e) {
    return {
      state: "unsafe",
      why: `cannot be read (${(e as NodeJS.ErrnoException).code ?? String(e)})`,
    };
  } finally {
    closeSync(fd);
  }
}
