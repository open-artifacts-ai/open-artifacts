import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import { extname, join } from "node:path";
import { MAX_DOC_BYTES } from "@oa/doc-ops";
import { LIMITS } from "@oa/shared";
import { isStrictlyInside } from "./path-utils.ts";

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
  | "non_regular_file"
  | "file_limit"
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

export interface FolderScanResult {
  readonly files: ScannedFile[];
  readonly skipped: SkippedFile[];
}

export interface SafetyLimitsOptions {
  maxDocBytes?: number;
  maxFileBytes?: number;
  maxFiles?: number;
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

// biome-ignore lint/suspicious/noControlCharactersInRegex: rejects NUL/control characters in paths
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_ABS_RE = /^(?:[A-Za-z]:[/\\]|\\\\)/;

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

function isSensitiveFileName(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  if (SENSITIVE_EXACT_NAMES.has(lower)) return true;
  if (lower.startsWith(".env.")) return true;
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
 * Splits and validates a relative POSIX/Windows path into safe path segments.
 * Returns `null` if the path contains traversal, absolute prefixes, empty segments, or control chars.
 */
export function parseSafeRelativeSegments(relPath: string): string[] | null {
  if (!relPath || CONTROL_CHAR_RE.test(relPath)) return null;
  if (
    relPath.startsWith("/") ||
    relPath.startsWith("\\") ||
    WINDOWS_ABS_RE.test(relPath)
  ) {
    return null;
  }
  const normalized = relPath.replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (segments.length === 0) return null;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return null;
  }
  return segments;
}

/**
 * Classifies a relative path inside a synced folder against the sensitive-file denylist,
 * hidden/internal directory rules, OS junk/lockfiles, and supported artifact extensions.
 */
export function classifyLocalPath(relPath: string): PathClassification {
  const segments = parseSafeRelativeSegments(relPath);
  if (!segments) {
    return { allowed: false, reason: "path_traversal" };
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
 * Verifies a relative path resolves to a regular, non-symlinked, size-bounded file
 * strictly contained inside `folderRoot` (checking `lstatSync` on every intermediate segment).
 */
export function assertContainedLocalFile(
  folderRoot: string,
  relPath: string,
  opts: SafetyLimitsOptions = {},
): ContainedFileInfo {
  const classified = classifyLocalPath(relPath);
  if (!classified.allowed) {
    throw new LocalSafetyError(
      classified.reason,
      `Refused local path "${relPath}": ${classified.reason}`,
    );
  }
  const segments = parseSafeRelativeSegments(relPath);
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
  if (!finalStat.isFile()) {
    throw new LocalSafetyError(
      "non_regular_file",
      `Target "${relPath}" is not a regular file`,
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
): { sha256: string; sizeBytes: number; mtimeMs: number } {
  // Note: On Windows `O_NOFOLLOW` is undefined (falls back to 0); we combine
  // prior per-segment `lstatSync` checks with `fstatSync(fd).isFile()` below
  // as a belt-and-suspenders regular-file check.
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(filePath, flags);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new LocalSafetyError(
        "non_regular_file",
        `Refused non-regular file during read: ${filePath}`,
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
 * Recursively scans a synced folder deterministically without following symlinks,
 * collecting valid artifact files (with SHA-256 digests) and structured skip records.
 */
export function scanSyncedFolder(
  folderRoot: string,
  opts: SafetyLimitsOptions = {},
): FolderScanResult {
  const realRoot = realpathSync.native(folderRoot);
  const maxDocBytes = opts.maxDocBytes ?? MAX_DOC_BYTES;
  const maxFileBytes = opts.maxFileBytes ?? LIMITS.fileBytes;
  const maxFiles = opts.maxFiles ?? LIMITS.filesPerVersion;

  const files: ScannedFile[] = [];
  const skipped: SkippedFile[] = [];

  const walk = (absDir: string, relPrefix: string): void => {
    const entries = readdirSync(absDir, { withFileTypes: false })
      .map((name) => String(name))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    for (const name of entries) {
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      const absPath = join(absDir, name);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(absPath);
      } catch {
        continue;
      }

      if (st.isSymbolicLink()) {
        skipped.push({ relPath, reason: "symlink" });
        continue;
      }

      if (st.isDirectory()) {
        if (isDeniedDirectoryName(name)) {
          skipped.push({ relPath, reason: "hidden_dir" });
          continue;
        }
        walk(absPath, relPath);
        continue;
      }

      if (!st.isFile()) {
        skipped.push({ relPath, reason: "non_regular_file" });
        continue;
      }

      const classified = classifyLocalPath(relPath);
      if (!classified.allowed) {
        skipped.push({ relPath, reason: classified.reason });
        continue;
      }

      const limit = classified.kind === "doc" ? maxDocBytes : maxFileBytes;
      if (st.size > limit) {
        skipped.push({
          relPath,
          reason: "oversized",
          detail: `${st.size} bytes > ${limit} bytes`,
        });
        continue;
      }

      if (files.length >= maxFiles) {
        skipped.push({
          relPath,
          reason: "file_limit",
          detail: `Exceeded maxFiles (${maxFiles})`,
        });
        continue;
      }

      try {
        const hashed = hashRegularFileNoFollow(absPath, limit);
        files.push({
          relPath,
          kind: classified.kind,
          sizeBytes: hashed.sizeBytes,
          mtimeMs: hashed.mtimeMs,
          sha256: hashed.sha256,
        });
      } catch (err) {
        if (err instanceof LocalSafetyError) {
          skipped.push({ relPath, reason: err.reason, detail: err.message });
        } else {
          skipped.push({
            relPath,
            reason: "non_regular_file",
            detail: err instanceof Error ? err.message : "read failed",
          });
        }
      }
    }
  };

  walk(realRoot, "");
  return { files, skipped };
}
