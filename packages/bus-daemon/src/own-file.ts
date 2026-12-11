import { execFileSync } from "node:child_process";
import {
  type BigIntStats,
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

/** Strict Windows SID syntax (`S-1-...`). */
const WIN_SID_RE = /^S-1-\d+(?:-\d+)+$/i;

/**
 * Language-independent Windows trustees allowed to hold write/modify/full
 * permissions on access-control files:
 * - `SY` / `S-1-5-18`: Local System
 * - `BA` / `S-1-5-32-544`: Built-in Administrators
 * Plus the current process user's exact SID (from `whoami /user /fo csv /nh`).
 *
 * Owner Rights (`OW` / `S-1-3-4`) is ONLY allowed in an SDDL DACL AFTER the
 * SDDL Owner (`O:<ownerSid>`) has been verified against this exact owner
 * allowlist (`WIN_ALLOWED_SDDL_OWNERS ∪ {currentUserSid}`). Ownerless plain
 * `icacls` display text is never accepted and always fails closed.
 *
 * Never denylist English principal names (on localized Windows, Everyone is
 * `Todos` / `Jeder`, Users is `Usuarios` / `Benutzer`, etc.): any trustee
 * outside this explicit SID/SDDL allowlist fails closed.
 */
const WIN_ALLOWED_SDDL_OWNERS = new Set([
  "SY",
  "S-1-5-18",
  "BA",
  "S-1-5-32-544",
]);

const WIN_ALLOWED_SDDL_TRUSTEES = new Set([
  "SY",
  "S-1-5-18",
  "BA",
  "S-1-5-32-544",
  "OW",
  "S-1-3-4",
]);

/**
 * Windows ACCESS_MASK bits that are strictly read/execute/sync only:
 * GENERIC_READ (0x80000000), GENERIC_EXECUTE (0x20000000),
 * SYNCHRONIZE (0x00100000), READ_CONTROL (0x00020000),
 * FILE_READ_ATTRIBUTES (0x00000080), FILE_EXECUTE (0x00000020),
 * FILE_READ_EA (0x00000008), FILE_READ_DATA (0x00000001).
 * Any bit outside this mask (Write, Append, WriteEA, DeleteChild, WriteAttrs,
 * Delete, WriteDAC, WriteOwner, GenericWrite, GenericAll, MaxAllowed, etc.)
 * is treated as unsafe.
 */
const WIN_READ_ONLY_ACCESS_MASK = 0xa01200a9;

/** SDDL 2-character right tokens that are strictly read/execute only. */
const SDDL_READ_ONLY_RIGHTS = new Set(["FR", "FX", "GR", "GX", "RC"]);

/** Explicit SDDL deny ACE types (do not grant write access). */
const SDDL_DENY_ACE_TYPES = new Set(["D", "OD", "XD"]);

/** Explicit SDDL allow ACE types in a DACL. */
const SDDL_ALLOW_ACE_TYPES = new Set(["A", "OA", "XA", "ZA"]);

/** Official Microsoft SDDL SACL ACE types (Sddl.h / ace-strings). */
const SDDL_SACL_ACE_TYPES = new Set([
  "AU",
  "AL",
  "OU",
  "OL",
  "ML",
  "SP",
  "RA",
  "XU",
  "TL",
  "FL",
]);

/**
 * Official Microsoft SDDL 2-letter SID string aliases
 * (https://learn.microsoft.com/en-us/windows/win32/secauthz/sid-strings).
 */
const SDDL_SID_ALIASES = new Set([
  "AA",
  "AC",
  "AN",
  "AO",
  "AP",
  "AU",
  "BA",
  "BG",
  "BO",
  "BU",
  "CA",
  "CD",
  "CG",
  "CN",
  "CO",
  "CY",
  "DA",
  "DC",
  "DD",
  "DG",
  "DU",
  "EA",
  "ED",
  "EK",
  "ER",
  "ES",
  "HA",
  "HI",
  "HO",
  "IS",
  "IU",
  "KA",
  "LA",
  "LG",
  "LS",
  "LU",
  "LW",
  "ME",
  "MP",
  "MU",
  "NO",
  "NS",
  "NU",
  "OW",
  "PA",
  "PO",
  "PS",
  "PU",
  "RA",
  "RC",
  "RD",
  "RE",
  "RM",
  "RO",
  "RS",
  "RU",
  "SA",
  "SH",
  "SI",
  "SO",
  "SS",
  "SU",
  "SY",
  "UD",
  "WD",
  "WR",
]);

/** Strict Microsoft SDDL DACL/SACL flag tokens (`P`, `AR`, `AI`; MS-DTYP 2.5.1.1). */
const SDDL_ACL_FLAGS_RE = /^(?:P|AR|AI)*$/i;

function isValidSddlSid(raw: string): boolean {
  const upper = raw.trim().toUpperCase();
  return WIN_SID_RE.test(upper) || SDDL_SID_ALIASES.has(upper);
}

/**
 * Walks consecutive top-level `(...)` SDDL ACE blocks starting at `startIdx`,
 * supporting nested parentheses in conditional ACEs. Stops at end-of-string
 * or (when `stopAtSacl` is true) at a trailing `S:` SACL section.
 */
function parseSddlAces(
  text: string,
  startIdx: number,
  stopAtSacl: boolean,
): { aces: string[]; nextIdx: number } | undefined {
  const aces: string[] = [];
  let idx = startIdx;
  while (idx < text.length) {
    if (stopAtSacl && /^S:/i.test(text.slice(idx))) break;
    if (text[idx] !== "(") return undefined;
    let depth = 0;
    const start = idx + 1;
    let end = -1;
    for (let j = idx; j < text.length; j++) {
      const ch = text[j];
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) {
          end = j;
          break;
        }
      }
    }
    if (end < 0) return undefined;
    const ace = text.slice(start, end);
    if (ace.split(";").length < 6) return undefined;
    aces.push(ace);
    idx = end + 1;
  }
  return { aces, nextIdx: idx };
}

function normalizeSid(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().replace(/^\*/, "").toUpperCase();
  return WIN_SID_RE.test(trimmed) ? trimmed : undefined;
}

/**
 * Extracts the current user's SID from `whoami.exe /user /fo csv /nh` output
 * (e.g. `"DESKTOP-DEV\\alice","S-1-5-21-..."`). Language-independent on every
 * Windows locale.
 */
export function parseWhoamiUserSid(output: string): string | undefined {
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = /,\s*"?(S-1-\d+(?:-\d+)+)"?\s*$/i.exec(line);
    if (m?.[1]) return normalizeSid(m[1]);
  }
  return undefined;
}

function isSddlReadOnlyRights(rawRights: string): boolean {
  const rights = rawRights.trim().toUpperCase();
  if (!rights) return false;
  if (/^0X[0-9A-F]+$/.test(rights)) {
    const mask = Number.parseInt(rights, 16);
    if (!Number.isFinite(mask) || mask < 0 || mask > 0xffffffff) return false;
    return (mask & ~WIN_READ_ONLY_ACCESS_MASK) >>> 0 === 0;
  }
  if (rights.length % 2 !== 0) return false;
  for (let i = 0; i < rights.length; i += 2) {
    if (!SDDL_READ_ONLY_RIGHTS.has(rights.slice(i, i + 2))) return false;
  }
  return true;
}

/**
 * Parses a Windows SDDL security descriptor using a strict language-independent
 * owner + trustee allowlist:
 * 1. The SDDL Owner (`O:<ownerSid>`) is ALWAYS required and must be in
 *    `{SY, S-1-5-18, BA, S-1-5-32-544, currentUserSid}`. Missing or untrusted
 *    owners fail closed (so `OW` / `S-1-3-4` Owner Rights is NEVER trusted
 *    without a verified trusted owner).
 * 2. In the DACL (`D:...`), only SYSTEM (`SY` / `S-1-5-18`), Built-in
 *    Administrators (`BA` / `S-1-5-32-544`), Owner Rights (`OW` / `S-1-3-4`),
 *    and `currentUserSid` may hold any non-read-only allow ACE. Every other
 *    trustee (including `WD`/Everyone, `BU`/Users, `AU`/Authenticated Users,
 *    localized names, or other user SIDs) fails closed.
 */
export function parseWinSddlAcl(
  output: string,
  currentUserSid: string,
): WinAclResult {
  const userSid = normalizeSid(currentUserSid);
  if (!userSid) return { ok: false, why: "cannot verify Windows ACL" };

  const allowedOwners = new Set(WIN_ALLOWED_SDDL_OWNERS);
  allowedOwners.add(userSid);

  const allowed = new Set(WIN_ALLOWED_SDDL_TRUSTEES);
  allowed.add(userSid);

  // Locate the SDDL line and require an explicit Owner (`O:<ownerSid>`) + DACL (`D:...`).
  let rawOwner: string | undefined;
  let rawGroup: string | undefined;
  let daclAndTail: string | undefined;
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^[A-Z]:[\\/]/i.test(line)) continue;
    const sddlMatch =
      /^O:([A-Z]{2}|S-1-\d+(?:-\d+)+)(?:G:([A-Z]{2}|S-1-\d+(?:-\d+)+))?D:([^\r\n]*)$/i.exec(
        line,
      );
    if (!sddlMatch) continue;
    rawOwner = (sddlMatch[1] ?? "").trim();
    rawGroup = sddlMatch[2]?.trim();
    daclAndTail = (sddlMatch[3] ?? "").trim();
    break;
  }

  if (!rawOwner || !daclAndTail) {
    return { ok: false, why: "cannot verify Windows ACL" };
  }
  if (rawGroup && !isValidSddlSid(rawGroup)) {
    return { ok: false, why: "cannot verify Windows ACL" };
  }
  const normalizedOwner = rawOwner.toUpperCase();
  if (!allowedOwners.has(normalizedOwner)) {
    return { ok: false, why: `is owned by ${rawOwner}` };
  }
  if (/^NO_ACCESS_CONTROL(?:$|S:)/i.test(daclAndTail)) {
    return { ok: false, why: "has an unrestricted Windows DACL" };
  }

  const firstParen = daclAndTail.indexOf("(");
  if (firstParen < 0) return { ok: false, why: "cannot verify Windows ACL" };
  const daclFlags = daclAndTail.slice(0, firstParen);
  if (!SDDL_ACL_FLAGS_RE.test(daclFlags)) {
    return { ok: false, why: "cannot verify Windows ACL" };
  }

  const parsedDacl = parseSddlAces(daclAndTail, firstParen, true);
  if (!parsedDacl || parsedDacl.aces.length === 0) {
    return { ok: false, why: "cannot verify Windows ACL" };
  }

  // Validate optional trailing SACL (`S:...`) section so malformed SACL flags or ACEs fail closed.
  if (parsedDacl.nextIdx < daclAndTail.length) {
    const tail = daclAndTail.slice(parsedDacl.nextIdx);
    if (!/^S:/i.test(tail)) {
      return { ok: false, why: "cannot verify Windows ACL" };
    }
    const saclBody = tail.slice(2);
    if (!/^NO_ACCESS_CONTROL$/i.test(saclBody)) {
      const saclFirstParen = saclBody.indexOf("(");
      if (saclFirstParen < 0) {
        if (!SDDL_ACL_FLAGS_RE.test(saclBody)) {
          return { ok: false, why: "cannot verify Windows ACL" };
        }
      } else {
        const saclFlags = saclBody.slice(0, saclFirstParen);
        if (!SDDL_ACL_FLAGS_RE.test(saclFlags)) {
          return { ok: false, why: "cannot verify Windows ACL" };
        }
        const parsedSacl = parseSddlAces(saclBody, saclFirstParen, false);
        if (!parsedSacl || parsedSacl.nextIdx !== saclBody.length) {
          return { ok: false, why: "cannot verify Windows ACL" };
        }
        for (const saclAce of parsedSacl.aces) {
          const saclAceType = (saclAce.split(";")[0] ?? "")
            .trim()
            .toUpperCase();
          if (!SDDL_SACL_ACE_TYPES.has(saclAceType)) {
            return { ok: false, why: "cannot verify Windows ACL" };
          }
        }
      }
    }
  }

  for (const ace of parsedDacl.aces) {
    const parts = ace.split(";");
    const aceType = (parts[0] as string).trim().toUpperCase();
    if (SDDL_DENY_ACE_TYPES.has(aceType)) continue;
    if (!SDDL_ALLOW_ACE_TYPES.has(aceType)) {
      return { ok: false, why: "cannot verify Windows ACL" };
    }

    const rights = (parts[2] as string).trim();
    if (isSddlReadOnlyRights(rights)) continue;

    const rawTrustee = (parts[5] as string).trim();
    const normalizedTrustee = rawTrustee.toUpperCase();
    if (!normalizedTrustee || !allowed.has(normalizedTrustee)) {
      return {
        ok: false,
        why: `is writable by ${rawTrustee || "unknown principal"}`,
      };
    }
  }

  return { ok: true };
}

function winSystemExe(name: string): string {
  const sysRoot = process.env.SystemRoot ?? process.env.WINDIR;
  return sysRoot ? join(sysRoot, "System32", name) : name;
}

let cachedCurrentUserSid: string | undefined;

function defaultGetCurrentUserSid(): string | undefined {
  if (cachedCurrentUserSid) return cachedCurrentUserSid;
  const out = execFileSync(
    winSystemExe("whoami.exe"),
    ["/user", "/fo", "csv", "/nh"],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const sid = parseWhoamiUserSid(out);
  if (sid) cachedCurrentUserSid = sid;
  return sid;
}

function winPowerShellExe(): string {
  const sysRoot = process.env.SystemRoot ?? process.env.WINDIR;
  return sysRoot
    ? join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
    : "powershell.exe";
}

/**
 * Fetches the target's SDDL security descriptor including BOTH Owner (`O:`)
 * and DACL (`D:`). `icacls /save` omits `O:`, so we query the .NET
 * `FileSystemSecurity` descriptor via Windows PowerShell with `-LiteralPath`
 * and an environment variable (never interpolating paths into script text).
 */
function defaultRunWinSddl(targetPath: string): string {
  return execFileSync(
    winPowerShellExe(),
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference = 'Stop'; $acl = Get-Acl -LiteralPath ('Microsoft.PowerShell.Core\\FileSystem::' + $env:OA_ACL_TARGET); [Console]::Out.WriteLine($acl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Owner -bor [System.Security.AccessControl.AccessControlSections]::Access))",
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, OA_ACL_TARGET: targetPath },
    },
  );
}

/**
 * Builds a fail-closed, locale-independent Windows ACL verifier backed by
 * SDDL (`O:<ownerSid>D:<dacl>`) and `whoami.exe /user /fo csv /nh` (current
 * user SID), both injectable for deterministic tests.
 */
export function createWinAclChecker(
  runAcl: (targetPath: string) => string = defaultRunWinSddl,
  getCurrentUserSid: () => string | undefined = defaultGetCurrentUserSid,
): WinAclChecker {
  return (targetPath: string): WinAclResult => {
    let userSid: string | undefined;
    let output: string;
    try {
      userSid = getCurrentUserSid();
      if (!normalizeSid(userSid)) {
        return { ok: false, why: "cannot verify Windows ACL" };
      }
      output = runAcl(targetPath);
    } catch {
      return { ok: false, why: "cannot verify Windows ACL" };
    }
    return parseWinSddlAcl(output, userSid as string);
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
  /** Override bigint `lstatSync` (for deterministic 64-bit file ID tests). */
  lstat?: (path: string) => BigIntStats;
  /** Override bigint `fstatSync` (for deterministic 64-bit file ID tests). */
  fstat?: (fd: number) => BigIntStats;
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
  const statPath =
    opts.lstat ?? ((p: string) => lstatSync(p, { bigint: true }));
  const statFd = opts.fstat ?? ((d: number) => fstatSync(d, { bigint: true }));
  let lsBefore: BigIntStats;
  let fd: number;
  try {
    lsBefore = statPath(file);
    if (lsBefore.isSymbolicLink())
      return { state: "unsafe", why: "is a symlink" };
    if (!lsBefore.isFile())
      return { state: "unsafe", why: "is not a regular file" };
    if (lsBefore.ino === 0n)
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
    const st = statFd(fd);
    if (!st.isFile()) return { state: "unsafe", why: "is not a regular file" };
    if (st.ino === 0n || st.dev !== lsBefore.dev || st.ino !== lsBefore.ino)
      return { state: "unsafe", why: "changed while it was being read" };
    if (!isWin && uid !== undefined && st.uid !== BigInt(uid))
      return { state: "unsafe", why: "belongs to another user" };
    if (opts.maxBytes !== undefined && st.size > BigInt(opts.maxBytes))
      return { state: "unsafe", why: "is too large" };
    if (isWin) {
      const parent = dirname(file);
      const dirBefore = statPath(parent);
      if (
        dirBefore.isSymbolicLink() ||
        !dirBefore.isDirectory() ||
        dirBefore.ino === 0n
      )
        return { state: "unsafe", why: "parent folder cannot be verified" };
      const checkAcl = opts.checkWinAcl ?? defaultWinAclChecker;
      const fileAcl = checkAcl(file);
      if (!fileAcl.ok) return { state: "unsafe", why: fileAcl.why };
      const dirAcl = checkAcl(parent);
      if (!dirAcl.ok)
        return { state: "unsafe", why: `parent folder ${dirAcl.why}` };
      // Re-verify fd and parent directory identity AFTER ACL checks so the
      // checked ACLs and the bytes read from `fd` are bound to the same inode.
      const lsAfter = statPath(file);
      const stAfter = statFd(fd);
      const dirAfter = statPath(parent);
      if (
        lsAfter.isSymbolicLink() ||
        !lsAfter.isFile() ||
        lsAfter.dev !== st.dev ||
        lsAfter.ino !== st.ino ||
        !stAfter.isFile() ||
        stAfter.dev !== st.dev ||
        stAfter.ino !== st.ino ||
        dirAfter.isSymbolicLink() ||
        !dirAfter.isDirectory() ||
        dirAfter.dev !== dirBefore.dev ||
        dirAfter.ino !== dirBefore.ino
      )
        return { state: "unsafe", why: "changed while it was being read" };
      return { state: "ok", text: readFileSync(fd, "utf8") };
    }
    const lsAfter = statPath(file);
    if (
      lsAfter.isSymbolicLink() ||
      !lsAfter.isFile() ||
      lsAfter.dev !== st.dev ||
      lsAfter.ino !== st.ino
    )
      return { state: "unsafe", why: "changed while it was being read" };
    if (opts.allowGroupWrite) {
      if ((st.mode & 0o002n) !== 0n)
        return { state: "unsafe", why: "is writable by everyone" };
      let note: string | undefined;
      if ((st.mode & 0o020n) !== 0n) {
        const g = opts.group ?? ownGroup();
        if (
          g.gid === undefined ||
          st.gid !== BigInt(g.gid) ||
          !g.isPrivate(Number(st.gid))
        )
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
    if ((st.mode & 0o022n) !== 0n)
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
