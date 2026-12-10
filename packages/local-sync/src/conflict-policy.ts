import { randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  realpathSync,
  type Stats,
  unlinkSync,
  writeSync,
} from "node:fs";
import { extname, join } from "node:path";
import { isStrictlyInside } from "./path-utils.ts";
import {
  isWindowsReservedName,
  LocalSafetyError,
  parseSafeRelativeSegments,
  type SyncFileKind,
} from "./safety.ts";

export type SyncDecision =
  | "noop"
  | "upload-new-version"
  | "pull-new"
  | "pull-remote"
  | "yjs-merge"
  | "quiet-sibling-copy"
  | "local-deleted"
  | "remote-deleted"
  | "edit-delete-conflict";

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
 * - Brand-new remote files (`baseHash === null`, `localHash === null`) pull cleanly (`pull-new`).
 * - Concurrent edit/delete collisions surface as `edit-delete-conflict` (never silently deleted).
 * - Docs (`kind === "doc"`) always reconcile concurrent edits via Yjs CRDT (`yjs-merge`).
 * - Non-Yjs files publish sequentially into existing artifact Version history (`upload-new-version`
 *   / `pull-remote`), writing a quiet sibling conflict copy ONLY on rare simultaneous offline collisions.
 */
export function decideSyncAction(input: SyncActionInput): SyncDecision {
  const { kind, baseHash, localHash, remoteHash } = input;

  if (localHash === null && remoteHash === null) return "noop";

  if (localHash === null && remoteHash !== null) {
    if (baseHash === null) return "pull-new";
    return remoteHash === baseHash ? "local-deleted" : "edit-delete-conflict";
  }

  if (localHash !== null && remoteHash === null) {
    if (baseHash === null) return "upload-new-version";
    return localHash === baseHash ? "remote-deleted" : "edit-delete-conflict";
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
 * strictly enforcing `<= 255` UTF-8 bytes even for pathologically long stems or extensions.
 * Example: `finance/2027 Budget.pdf` -> `finance/2027 Budget (conflict 2026-12-10 18-30).pdf`
 */
export function buildConflictCopyName(
  relPath: string,
  at: Date,
  duplicateIndex?: number,
  opts: { platform?: NodeJS.Platform } = {},
): string {
  const segments = parseSafeRelativeSegments(relPath, opts);
  if (!segments) {
    throw new LocalSafetyError("path_traversal", `Invalid relPath: ${relPath}`);
  }
  for (const seg of segments) {
    if (isWindowsReservedName(seg)) {
      throw new LocalSafetyError(
        "reserved_name",
        `Reserved filename segment: ${seg}`,
      );
    }
  }
  const fileName = segments[segments.length - 1] as string;
  const rawExt = extname(fileName);
  const rawStem = rawExt
    ? fileName.slice(0, fileName.length - rawExt.length)
    : fileName;
  const stamp = formatUtcStamp(at);
  const dup =
    duplicateIndex !== undefined && duplicateIndex >= 2
      ? ` (${duplicateIndex})`
      : "";
  const stampPart = ` (conflict ${stamp})${dup}`;
  const stampBytes = Buffer.byteLength(stampPart, "utf8");

  // Cap extension budget so even pathologically long extensions never exceed 255 bytes.
  const maxExtBytes = Math.max(0, MAX_FILENAME_BYTES - stampBytes - 1);
  const safeExt =
    Buffer.byteLength(rawExt, "utf8") <= maxExtBytes
      ? rawExt
      : truncateUtf8(rawExt, Math.min(64, maxExtBytes));

  const suffix = `${stampPart}${safeExt}`;
  const maxStemBytes = MAX_FILENAME_BYTES - Buffer.byteLength(suffix, "utf8");
  const stem = truncateUtf8(rawStem, Math.max(1, maxStemBytes)) || "f";
  const conflictName = `${stem}${suffix}`;
  return [...segments.slice(0, -1), conflictName].join("/");
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function writeAllSync(fd: number, bytes: Uint8Array): void {
  let offset = 0;
  while (offset < bytes.byteLength) {
    const written = writeSync(fd, bytes, offset, bytes.byteLength - offset);
    if (written <= 0) {
      throw new Error("Short write while writing conflict copy");
    }
    offset += written;
  }
}

/**
 * Atomically writes a quiet sibling conflict copy inside `folderRoot`:
 * 1. Writes complete bytes to an `O_CREAT | O_EXCL | O_NOFOLLOW | O_NONBLOCK` temp file,
 *    loops `writeSync`, calls `fsyncSync` + `fchmodSync(fd, 0o600)`, and re-verifies parent dev/ino.
 * 2. Publishes into the final `(conflict ...)` slot atomically via non-overwriting `linkSync`,
 *    deduplicating collisions as `(2)..(99)`, refusing planted symlinks, and unlinking the temp file.
 */
export function writeConflictCopySafe(
  folderRoot: string,
  relPath: string,
  bytes: Uint8Array,
  at: Date,
  opts: { platform?: NodeJS.Platform } = {},
): string {
  const platform = opts.platform ?? process.platform;
  const segments = parseSafeRelativeSegments(relPath, { platform });
  if (!segments) {
    throw new LocalSafetyError("path_traversal", `Invalid relPath: ${relPath}`);
  }
  for (const seg of segments) {
    if (isWindowsReservedName(seg)) {
      throw new LocalSafetyError(
        "reserved_name",
        `Reserved filename segment: ${seg}`,
      );
    }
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

  const expectedParentStat = lstatSync(dirCursor);
  const realParent = realpathSync.native(dirCursor);
  if (realParent !== realRoot && !isStrictlyInside(realRoot, realParent)) {
    throw new LocalSafetyError(
      "symlink_escape",
      "Conflict copy parent escapes synced folder",
    );
  }

  const tmpName = `.oa-conflict-${process.pid}-${randomBytes(8).toString("hex")}.tmp`;
  const tmpPath = join(realParent, tmpName);
  let fd: number | undefined;
  let tmpCreated = false;

  try {
    // Write complete payload to hidden exclusive temp file first so crashes/ENOSPC
    // never leave a truncated conflict copy at the target filename.
    fd = openSync(
      tmpPath,
      fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW ?? 0) |
        (fsConstants.O_NONBLOCK ?? 0),
      platform !== "win32" ? 0o600 : 0o666,
    );
    tmpCreated = true;
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new LocalSafetyError(
        "non_regular_file",
        `Conflict copy temp path is not a regular file: ${tmpName}`,
      );
    }
    writeAllSync(fd, bytes);
    fsyncSync(fd);
    if (platform !== "win32") fchmodSync(fd, 0o600);
    closeSync(fd);
    fd = undefined;

    // Re-verify parent directory identity after write to block TOCTOU swaps.
    const parentAfter = lstatSync(realParent);
    if (
      parentAfter.isSymbolicLink() ||
      parentAfter.dev !== expectedParentStat.dev ||
      parentAfter.ino !== expectedParentStat.ino ||
      realpathSync.native(realParent) !== realParent
    ) {
      throw new LocalSafetyError(
        "symlink_escape",
        "Conflict copy parent directory changed during write",
      );
    }

    for (let attempt = 1; attempt <= 99; attempt++) {
      const relCandidate = buildConflictCopyName(
        relPath,
        at,
        attempt === 1 ? undefined : attempt,
        { platform },
      );
      const candSegments = parseSafeRelativeSegments(relCandidate, {
        platform,
      });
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

      const existingTarget = lstatOrNull(absTarget);
      if (existingTarget?.isSymbolicLink()) {
        throw new LocalSafetyError(
          "symlink",
          `Refusing planted symlink at conflict copy target: ${relCandidate}`,
        );
      }

      try {
        // Atomic non-overwriting publish: POSIX/NTFS link() fails with EEXIST if target exists
        // and never follows a symlink at the target path.
        linkSync(tmpPath, absTarget);
        return relCandidate;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EEXIST") {
          if (lstatOrNull(absTarget)?.isSymbolicLink()) {
            throw new LocalSafetyError(
              "symlink",
              `Refusing planted symlink at conflict copy target: ${relCandidate}`,
            );
          }
          continue;
        }
        throw err;
      }
    }

    throw new Error(
      `Unable to allocate unique conflict copy filename for "${relPath}" after 99 attempts`,
    );
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close cleanup failure.
      }
    }
    if (tmpCreated) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore temp cleanup failure.
      }
    }
  }
}
