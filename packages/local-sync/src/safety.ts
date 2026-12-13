import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { MAX_DOC_BYTES } from "@oa/doc-ops";
import { LIMITS } from "@oa/shared";
import { diskIdentity, isStrictlyInside } from "./path-utils.ts";

export type SyncFileKind = "doc" | "html" | "pdf" | "docx" | "image" | "text";

export type SkipReason =
  | "sensitive_file"
  | "hidden_dir"
  | "os_junk"
  | "lockfile"
  | "unsupported_ext"
  | "oversized"
  | "symlink"
  | "symlink_escape"
  | "path_traversal"
  | "reserved_name"
  | "hardlink"
  | "non_regular_file"
  | "file_limit"
  | "depth_limit"
  | "scan_limit"
  | "malformed_yjs";

export type PathClassification =
  | { allowed: true; kind: SyncFileKind }
  | { allowed: false; reason: SkipReason };

export interface ContainedFileInfo {
  readonly relPath: string;
  readonly realPath: string;
  readonly kind: SyncFileKind;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export interface ScannedFile {
  readonly diskId: string | null;
  readonly relPath: string;
  readonly kind: SyncFileKind;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly sha256: string;
}

export interface SkippedFile {
  readonly relPath: string;
  readonly reason: SkipReason;
  readonly detail?: string;
}

const skipLabels: Record<SkipReason, string> = {
  sensitive_file: "Skipped for safety (contains secrets or system files)",
  hidden_dir: "Hidden file or folder",
  os_junk: "System file",
  lockfile: "Temporary file",
  unsupported_ext: "Unsupported format",
  oversized: "Exceeds 25 MB file cap (2 MB for Docs)",
  symlink: "Symlink skipped for safety",
  symlink_escape: "Symlink points outside synced folder",
  path_traversal: "Unsafe file path",
  reserved_name: "Reserved file name",
  hardlink: "Hard link skipped for safety",
  non_regular_file: "This file can’t be read safely",
  file_limit: "Too many files in this folder",
  depth_limit: "Folder is nested too deeply",
  scan_limit: "Too many items in this folder",
  malformed_yjs: "This document can’t be read",
};

export function describeSkip(file: SkippedFile): string {
  if (file.reason === "unsupported_ext" && /\.pptx$/i.test(file.relPath)) {
    return "Unsupported format (export as PDF to sync)";
  }
  return file.detail ?? skipLabels[file.reason];
}

export function isConflictCopy(relPath: string): boolean {
  return / \(conflict [^/()]+\)(?: \(\d+\))?(?:\.[^./]+)?$/i.test(relPath);
}

export interface FolderScanResult {
  readonly files: ScannedFile[];
  readonly skipped: SkippedFile[];
  readonly truncated: boolean;
}

export interface SafetyLimitsOptions {
  maxDocBytes?: number;
  maxFileBytes?: number;
  maxFiles?: number;
  maxDepth?: number;
  maxEntries?: number;
  maxSkipped?: number;
  platform?: NodeJS.Platform;
}

export class LocalSafetyError extends Error {
  constructor(
    readonly reason: SkipReason,
    message: string,
  ) {
    super(message);
    this.name = "LocalSafetyError";
  }
}

export const DEFAULT_MAX_SCAN_DEPTH = 16;
export const DEFAULT_MAX_SCAN_ENTRIES = 10_000;
export const DEFAULT_MAX_SKIPPED = 500;

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects NUL/control characters in paths
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_ABS_RE = /^(?:[A-Za-z]:[/\\]|\\\\)/;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const DENIED_DIRS = new Set([
  ".git",
  ".svn",
  ".hg",
  ".ssh",
  ".oa-sync",
  "node_modules",
]);

const OS_JUNK_NAMES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

const SENSITIVE_EXACT_NAMES = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  ".pypirc",
  "credentials.json",
  "secrets.json",
  "service-account.json",
  "service_account.json",
  "google-services.json",
  "token.json",
  "tokens.json",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
]);

const SENSITIVE_EXTS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".kdbx",
  ".oa-backup",
]);

const LOCKFILE_EXTS = new Set([".tmp", ".swp", ".swo", ".crdownload", ".part"]);

const EXT_TO_KIND: ReadonlyMap<string, SyncFileKind> = new Map([
  [".md", "doc"],
  [".markdown", "doc"],
  [".html", "html"],
  [".htm", "html"],
  [".pdf", "pdf"],
  [".docx", "docx"],
  [".png", "image"],
  [".jpg", "image"],
  [".jpeg", "image"],
  [".gif", "image"],
  [".webp", "image"],
  [".svg", "image"],
  [".txt", "text"],
  [".csv", "text"],
  [".json", "text"],
]);

function isDeniedDirectoryName(segment: string): boolean {
  const lower = segment.toLowerCase();
  return DENIED_DIRS.has(lower) || segment.startsWith(".");
}

export function isWindowsReservedName(segment: string): boolean {
  return WINDOWS_RESERVED_RE.test(segment);
}

function isSensitiveFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (SENSITIVE_EXACT_NAMES.has(lower)) return true;
  if (lower.startsWith(".env.")) return true;
  if (lower.startsWith("client_secret")) return true;
  if (lower.endsWith("-credentials.json")) return true;
  if (
    lower.startsWith("id_rsa.") ||
    lower.startsWith("id_ed25519.") ||
    lower.startsWith("id_ecdsa.") ||
    lower.startsWith("id_dsa.")
  ) {
    return true;
  }
  for (const ext of SENSITIVE_EXTS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

function isLockfileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (fileName.startsWith("~$") || fileName.startsWith(".~lock.")) return true;
  return LOCKFILE_EXTS.has(extname(lower));
}

/**
 * Splits and validates a relative path into safe path segments.
 * Rejects control characters, absolute prefixes, backslashes on POSIX, ADS `:`,
 * trailing dots/spaces, and `.`/`..` traversal segments.
 */
export function parseSafeRelativeSegments(
  relPath: string,
  opts: { platform?: NodeJS.Platform } = {},
): string[] | null {
  const platform = opts.platform ?? process.platform;
  if (!relPath || CONTROL_CHAR_RE.test(relPath)) return null;
  if (
    relPath.startsWith("/") ||
    relPath.startsWith("\\") ||
    WINDOWS_ABS_RE.test(relPath)
  ) {
    return null;
  }
  if (platform !== "win32" && relPath.includes("\\")) {
    return null;
  }
  const normalized =
    platform === "win32" ? relPath.replaceAll("\\", "/") : relPath;
  const segments = normalized.split("/");
  if (segments.length === 0) return null;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return null;
    if (seg.includes(":")) return null;
    if (seg.endsWith(".") || seg.endsWith(" ")) return null;
  }
  return segments;
}

/**
 * Classifies a relative path inside a synced folder against the sensitive-file denylist,
 * Windows reserved device names, hidden/internal directory rules, OS junk/lockfiles, and
 * supported artifact extensions.
 */
export function classifyLocalPath(
  relPath: string,
  opts: { platform?: NodeJS.Platform } = {},
): PathClassification {
  const segments = parseSafeRelativeSegments(relPath, opts);
  if (!segments) {
    return { allowed: false, reason: "path_traversal" };
  }

  for (const seg of segments) {
    if (isWindowsReservedName(seg)) {
      return { allowed: false, reason: "reserved_name" };
    }
  }

  for (let i = 0; i < segments.length - 1; i++) {
    const dir = segments[i];
    if (dir && isDeniedDirectoryName(dir)) {
      return { allowed: false, reason: "hidden_dir" };
    }
  }

  const fileName = segments[segments.length - 1] ?? "";
  const lower = fileName.toLowerCase();

  if (OS_JUNK_NAMES.has(lower)) {
    return { allowed: false, reason: "os_junk" };
  }
  if (isLockfileName(fileName)) {
    return { allowed: false, reason: "lockfile" };
  }
  if (isSensitiveFileName(fileName)) {
    return { allowed: false, reason: "sensitive_file" };
  }
  if (fileName.startsWith(".")) {
    return { allowed: false, reason: "hidden_dir" };
  }

  const kind = EXT_TO_KIND.get(extname(lower));
  if (!kind) {
    return { allowed: false, reason: "unsupported_ext" };
  }
  return { allowed: true, kind };
}

/**
 * Verifies a relative path resolves to a regular, non-symlinked, non-hardlinked, size-bounded file
 * strictly contained inside `folderRoot` (checking `lstatSync` on every intermediate segment).
 */
export function assertContainedLocalFile(
  folderRoot: string,
  relPath: string,
  opts: SafetyLimitsOptions = {},
): ContainedFileInfo {
  const platform = opts.platform ?? process.platform;
  const classified = classifyLocalPath(relPath, { platform });
  if (!classified.allowed) {
    throw new LocalSafetyError(
      classified.reason,
      `Refused local path "${relPath}": ${classified.reason}`,
    );
  }
  const segments = parseSafeRelativeSegments(relPath, { platform });
  if (!segments) {
    throw new LocalSafetyError("path_traversal", `Invalid path: ${relPath}`);
  }

  const realRoot = realpathSync.native(folderRoot);
  let cursor = realRoot;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i] as string;
    cursor = join(cursor, seg);
    const st = lstatSync(cursor);
    if (st.isSymbolicLink()) {
      throw new LocalSafetyError(
        "symlink",
        `Refusing symlink at "${segments.slice(0, i + 1).join("/")}"`,
      );
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new LocalSafetyError(
        "non_regular_file",
        `Expected directory at "${segments.slice(0, i + 1).join("/")}"`,
      );
    }
  }

  const finalStat = lstatSync(cursor);
  if (finalStat.isSymbolicLink()) {
    throw new LocalSafetyError("symlink", `Refusing symlink at "${relPath}"`);
  }
  if (!finalStat.isFile()) {
    throw new LocalSafetyError(
      "non_regular_file",
      `Target "${relPath}" is not a regular file`,
    );
  }
  if (finalStat.nlink > 1) {
    throw new LocalSafetyError(
      "hardlink",
      `Refusing hard-linked file "${relPath}" (nlink=${finalStat.nlink})`,
    );
  }

  const realCandidate = realpathSync.native(cursor);
  if (!isStrictlyInside(realRoot, realCandidate)) {
    throw new LocalSafetyError(
      "symlink_escape",
      `Path "${relPath}" resolves outside synced folder`,
    );
  }

  const maxDocBytes = opts.maxDocBytes ?? MAX_DOC_BYTES;
  const maxFileBytes = opts.maxFileBytes ?? LIMITS.fileBytes;
  const limit = classified.kind === "doc" ? maxDocBytes : maxFileBytes;
  if (finalStat.size > limit) {
    throw new LocalSafetyError(
      "oversized",
      `File "${relPath}" (${finalStat.size} bytes) exceeds limit (${limit} bytes)`,
    );
  }

  return {
    relPath: segments.join("/"),
    realPath: realCandidate,
    kind: classified.kind,
    sizeBytes: finalStat.size,
    mtimeMs: finalStat.mtimeMs,
  };
}

function hashRegularFileNoFollow(
  filePath: string,
  limitBytes: number,
  expectedStat: Stats,
  realRoot: string,
): { sha256: string; sizeBytes: number; mtimeMs: number } {
  // Open with O_NOFOLLOW | O_NONBLOCK so symlink swaps fail with ELOOP and swapped
  // FIFOs never hang. On Windows O_NOFOLLOW/O_NONBLOCK are undefined (0); we combine
  // prior per-segment lstat checks with fstat dev/ino + parent realpath verification.
  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") {
      throw new LocalSafetyError("symlink", `Refused symlink: ${filePath}`);
    }
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new LocalSafetyError(
        "non_regular_file",
        `Refused non-regular file during read: ${filePath}`,
      );
    }
    if (st.nlink > 1) {
      throw new LocalSafetyError(
        "hardlink",
        `Refused hard-linked file during read: ${filePath}`,
      );
    }
    if (st.dev !== expectedStat.dev || st.ino !== expectedStat.ino) {
      throw new LocalSafetyError(
        "symlink",
        `File identity changed between lstat and open: ${filePath}`,
      );
    }
    const realParent = realpathSync.native(dirname(filePath));
    if (realParent !== realRoot && !isStrictlyInside(realRoot, realParent)) {
      throw new LocalSafetyError(
        "symlink_escape",
        `Parent directory escaped synced folder: ${filePath}`,
      );
    }
    if (st.size > limitBytes) {
      throw new LocalSafetyError(
        "oversized",
        `File exceeded size limit (${limitBytes} bytes)`,
      );
    }
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(64 * 1024);
    let totalRead = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      totalRead += n;
      if (totalRead > limitBytes) {
        throw new LocalSafetyError(
          "oversized",
          `File grew past size limit (${limitBytes} bytes) during read`,
        );
      }
      hash.update(buf.subarray(0, n));
    }
    return {
      sha256: hash.digest("hex"),
      sizeBytes: totalRead,
      mtimeMs: st.mtimeMs,
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * Recursively scans a synced folder deterministically without following symlinks or hard links,
 * enforcing depth, entry, file-count, and skipped-list caps to prevent local scan DoS.
 */
export function scanSyncedFolder(
  folderRoot: string,
  opts: SafetyLimitsOptions = {},
): FolderScanResult {
  const platform = opts.platform ?? process.platform;
  const realRoot = realpathSync.native(folderRoot);
  const maxDocBytes = opts.maxDocBytes ?? MAX_DOC_BYTES;
  const maxFileBytes = opts.maxFileBytes ?? LIMITS.fileBytes;
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_SCAN_ENTRIES;
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_SCAN_DEPTH;
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_SCAN_ENTRIES;
  const maxSkipped = opts.maxSkipped ?? DEFAULT_MAX_SKIPPED;

  const files: ScannedFile[] = [];
  const skipped: SkippedFile[] = [];
  let entriesVisited = 0;
  let truncated = false;
  let stopScan = false;

  const recordSkip = (entry: SkippedFile): void => {
    if (skipped.length < maxSkipped) {
      skipped.push({ ...entry, detail: describeSkip(entry) });
    } else {
      truncated = true;
    }
  };

  const walk = (absDir: string, relPrefix: string, depth: number): void => {
    if (stopScan) return;
    const entries = readdirSync(absDir, { withFileTypes: false })
      .map((name) => String(name))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const name of entries) {
      if (stopScan) return;
      if (entriesVisited >= maxEntries) {
        truncated = true;
        stopScan = true;
        return;
      }
      entriesVisited++;

      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      const absPath = join(absDir, name);
      let st: Stats;
      try {
        st = lstatSync(absPath);
      } catch {
        recordSkip({ relPath, reason: "non_regular_file" });
        continue;
      }

      if (st.isSymbolicLink()) {
        // Inspect only the link text. Never traverse the target to label it.
        let reason: SkipReason = "symlink";
        try {
          const target = resolve(absDir, readlinkSync(absPath));
          if (target !== realRoot && !isStrictlyInside(realRoot, target))
            reason = "symlink_escape";
        } catch {
          /* Broken or concurrently removed link. */
        }
        recordSkip({ relPath, reason });
        continue;
      }

      if (st.isDirectory()) {
        if (isDeniedDirectoryName(name)) {
          recordSkip({ relPath, reason: "hidden_dir" });
          continue;
        }
        if (isWindowsReservedName(name)) {
          recordSkip({ relPath, reason: "reserved_name" });
          continue;
        }
        if (depth >= maxDepth) {
          truncated = true;
          recordSkip({
            relPath,
            reason: "depth_limit",
          });
          continue;
        }
        walk(absPath, relPath, depth + 1);
        continue;
      }

      if (!st.isFile()) {
        recordSkip({ relPath, reason: "non_regular_file" });
        continue;
      }

      if (isConflictCopy(name)) continue;
      if (st.nlink > 1) {
        recordSkip({
          relPath,
          reason: "hardlink",
        });
        continue;
      }

      const classified = classifyLocalPath(relPath, { platform });
      if (!classified.allowed) {
        recordSkip({ relPath, reason: classified.reason });
        continue;
      }

      const limit = classified.kind === "doc" ? maxDocBytes : maxFileBytes;
      if (st.size > limit) {
        const size = (st.size / (1024 * 1024)).toFixed(1);
        const reason =
          limit === MAX_DOC_BYTES
            ? "Exceeds 2 MB Doc cap"
            : limit === LIMITS.fileBytes
              ? skipLabels.oversized
              : `Exceeds ${limit} bytes`;
        recordSkip({
          relPath,
          reason: "oversized",
          detail: `${size} MB (${st.size} bytes) · ${reason}`,
        });
        continue;
      }

      if (files.length >= maxFiles) {
        truncated = true;
        stopScan = true;
        recordSkip({
          relPath,
          reason: "file_limit",
        });
        return;
      }

      try {
        const hashed = hashRegularFileNoFollow(absPath, limit, st, realRoot);
        files.push({
          relPath,
          kind: classified.kind,
          sizeBytes: hashed.sizeBytes,
          mtimeMs: hashed.mtimeMs,
          diskId: diskIdentity(st),
          sha256: hashed.sha256,
        });
      } catch (err) {
        if (err instanceof LocalSafetyError) {
          recordSkip({ relPath, reason: err.reason });
        } else {
          recordSkip({
            relPath,
            reason: "non_regular_file",
          });
        }
      }
    }
  };

  walk(realRoot, "", 0);
  return { files, skipped, truncated };
}
