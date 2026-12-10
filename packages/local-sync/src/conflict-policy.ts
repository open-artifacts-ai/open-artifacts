import {
  closeSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { extname, join } from "node:path";
import { isStrictlyInside } from "./path-utils.ts";
import {
  LocalSafetyError,
  parseSafeRelativeSegments,
  type SyncFileKind,
} from "./safety.ts";

export type SyncDecision =
  | "noop"
  | "upload-new-version"
  | "pull-remote"
  | "yjs-merge"
  | "quiet-sibling-copy"
  | "local-deleted"
  | "remote-deleted";

export interface SyncActionInput {
  kind: SyncFileKind;
  baseHash: string | null;
  localHash: string | null;
  remoteHash: string | null;
  baseVersion: number | null;
  remoteVersion: number | null;
}

/**
 * Decides the sync action for a tracked file per Q5 (`yjs_plus_versions_no_diff_ui`):
 * - Docs (`kind === "doc"`) always reconcile concurrent edits via Yjs CRDT (`yjs-merge`).
 * - Non-Yjs files publish sequentially into existing artifact Version history (`upload-new-version`
 *   / `pull-remote`), writing a quiet sibling conflict copy ONLY on rare simultaneous offline collisions.
 */
export function decideSyncAction(input: SyncActionInput): SyncDecision {
  const { kind, baseHash, localHash, remoteHash } = input;

  if (localHash === null && remoteHash === null) return "noop";
  if (localHash === null && remoteHash !== null) return "local-deleted";
  if (localHash !== null && remoteHash === null) {
    return baseHash === null ? "upload-new-version" : "remote-deleted";
  }

  // Both localHash and remoteHash are non-null.
  if (localHash === remoteHash) return "noop";

  const localChanged = baseHash === null || localHash !== baseHash;
  const remoteChanged = baseHash === null || remoteHash !== baseHash;

  if (localChanged && !remoteChanged) return "upload-new-version";
  if (!localChanged && remoteChanged) return "pull-remote";
  if (!localChanged && !remoteChanged) return "noop";

  // Both sides changed concurrently.
  if (kind === "doc") return "yjs-merge";
  return "quiet-sibling-copy";
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatUtcStamp(at: Date): string {
  return `${at.getUTCFullYear()}-${pad2(at.getUTCMonth() + 1)}-${pad2(at.getUTCDate())} ${pad2(at.getUTCHours())}-${pad2(at.getUTCMinutes())}`;
}

const MAX_FILENAME_BYTES = 255;

function truncateUtf8(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(str, "utf8") <= maxBytes) return str;
  let out = "";
  let used = 0;
  for (const ch of str) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > maxBytes) break;
    out += ch;
    used += chBytes;
  }
  return out;
}

/**
 * Builds a model-agnostic UTC sibling conflict copy filename preserving parent folders and extension,
 * clamping the stem UTF-8 byte length so the leaf filename never exceeds 255 bytes (`ENAMETOOLONG`).
 * Example: `finance/2027 Budget.pdf` -> `finance/2027 Budget (conflict 2026-12-10 18-30).pdf`
 */
export function buildConflictCopyName(
  relPath: string,
  at: Date,
  duplicateIndex?: number,
): string {
  const segments = parseSafeRelativeSegments(relPath);
  if (!segments) {
    throw new LocalSafetyError("path_traversal", `Invalid relPath: ${relPath}`);
  }
  const fileName = segments[segments.length - 1] as string;
  const ext = extname(fileName);
  const rawStem = ext
    ? fileName.slice(0, fileName.length - ext.length)
    : fileName;
  const stamp = formatUtcStamp(at);
  const dup =
    duplicateIndex !== undefined && duplicateIndex >= 2
      ? ` (${duplicateIndex})`
      : "";
  const suffix = ` (conflict ${stamp})${dup}${ext}`;
  const maxStemBytes = MAX_FILENAME_BYTES - Buffer.byteLength(suffix, "utf8");
  const stem = truncateUtf8(rawStem, Math.max(1, maxStemBytes)) || "file";
  const conflictName = `${stem}${suffix}`;
  return [...segments.slice(0, -1), conflictName].join("/");
}

/**
 * Writes a quiet sibling conflict copy inside `folderRoot` without overwriting any existing
 * file (`O_CREAT | O_EXCL` + `fsyncSync`), deduplicating same-minute collisions as `(2)..(99)`
 * and refusing symlinked parent directories or targets.
 */
export function writeConflictCopySafe(
  folderRoot: string,
  relPath: string,
  bytes: Uint8Array,
  at: Date,
  opts: { platform?: NodeJS.Platform } = {},
): string {
  const platform = opts.platform ?? process.platform;
  const segments = parseSafeRelativeSegments(relPath);
  if (!segments) {
    throw new LocalSafetyError("path_traversal", `Invalid relPath: ${relPath}`);
  }

  const realRoot = realpathSync.native(folderRoot);
  let dirCursor = realRoot;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i] as string;
    dirCursor = join(dirCursor, seg);
    const st = lstatSync(dirCursor);
    if (st.isSymbolicLink()) {
      throw new LocalSafetyError(
        "symlink",
        `Refusing symlink parent directory at "${segments.slice(0, i + 1).join("/")}"`,
      );
    }
    if (!st.isDirectory()) {
      throw new LocalSafetyError(
        "non_regular_file",
        `Parent path is not a directory: ${segments.slice(0, i + 1).join("/")}`,
      );
    }
  }

  const realParent = realpathSync.native(dirCursor);
  if (realParent !== realRoot && !isStrictlyInside(realRoot, realParent)) {
    throw new LocalSafetyError(
      "symlink_escape",
      "Conflict copy parent escapes synced folder",
    );
  }

  for (let attempt = 1; attempt <= 99; attempt++) {
    const relCandidate = buildConflictCopyName(
      relPath,
      at,
      attempt === 1 ? undefined : attempt,
    );
    const candSegments = parseSafeRelativeSegments(relCandidate);
    if (!candSegments) {
      throw new LocalSafetyError(
        "path_traversal",
        `Invalid conflict path: ${relCandidate}`,
      );
    }
    const targetName = candSegments[candSegments.length - 1] as string;
    const absTarget = join(realParent, targetName);
    if (!isStrictlyInside(realRoot, absTarget)) {
      throw new LocalSafetyError(
        "symlink_escape",
        "Conflict copy path escapes synced folder",
      );
    }

    let fd: number | undefined;
    try {
      // Note: On Windows `O_NOFOLLOW` is undefined (0); `O_CREAT | O_EXCL` +
      // `fstatSync(fd).isFile()` below enforce non-overwrite regular-file semantics.
      fd = openSync(
        absTarget,
        fsConstants.O_WRONLY |
          fsConstants.O_CREAT |
          fsConstants.O_EXCL |
          (fsConstants.O_NOFOLLOW ?? 0),
        platform !== "win32" ? 0o600 : 0o666,
      );
      if (!fstatSync(fd).isFile()) {
        throw new LocalSafetyError(
          "non_regular_file",
          `Conflict copy target is not a regular file: ${relCandidate}`,
        );
      }
      writeSync(fd, bytes, 0, bytes.byteLength, 0);
      fsyncSync(fd);
      if (platform !== "win32") fchmodSync(fd, 0o600);
      closeSync(fd);
      fd = undefined;
      return relCandidate;
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close error.
        }
      }
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
  }

  throw new Error(
    `Unable to allocate unique conflict copy filename for "${relPath}" after 99 attempts`,
  );
}
