import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { LIMITS } from "@oa/shared";
import { diskIdentity, isStrictlyInside } from "./path-utils.ts";
import {
  assertContainedLocalFile,
  classifyLocalPath,
  isWindowsReservedName,
  LocalSafetyError,
  parseSafeRelativeSegments,
} from "./safety.ts";

export const DEFAULT_ATOMIC_MAX_FILE_BYTES = LIMITS.fileBytes;
export const ATOMIC_TEMP_PREFIX = ".oa-tmp-";
const DEFAULT_NEW_FILE_MODE = 0o644;
const WINDOWS_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const MAX_RENAME_ATTEMPTS = 3;
const RENAME_RETRY_DELAYS_MS = [25, 75] as const;

export class LocalConcurrentEditError extends Error {
  constructor(
    readonly relPath: string,
    message = `Local file changed concurrently before atomic write: ${relPath}`,
  ) {
    super(message);
    this.name = "LocalConcurrentEditError";
  }
}

export interface WriteLocalFileAtomicOptions {
  readonly maxFileBytes?: number;
  readonly platform?: NodeJS.Platform;
  /**
   * Optional optimistic-concurrency guard checked right before `rename`:
   * - `null`: target must not exist on disk yet (`pull-new`).
   * - `string`: target must exist as a regular non-symlink file with exact SHA-256 hex.
   * - `undefined`: unconditional atomic write.
   */
  readonly expectedPreWriteSha256?: string | null;
  readonly renameFn?: (oldPath: string, newPath: string) => void;
  readonly fsyncDirFn?: (dirPath: string) => void;
  readonly waitMsFn?: (ms: number) => void;
}

export interface WriteLocalFileAtomicResult {
  readonly diskId: string | null;
  readonly absPath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export type DeleteLocalFileSafeResult =
  | { readonly deleted: true }
  | {
      readonly deleted: false;
      readonly reason: "missing" | "modified_locally";
    };

function lstatOrNull(filePath: string): Stats | null {
  try {
    return lstatSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function writeAll(fd: number, buf: Uint8Array): void {
  let offset = 0;
  while (offset < buf.byteLength) {
    const written = writeSync(fd, buf, offset, buf.byteLength - offset);
    if (written <= 0) {
      throw new Error("Short write to temporary sync file");
    }
    offset += written;
  }
}

function defaultFsyncDir(dirPath: string): void {
  if (process.platform === "win32") return;
  let dirFd: number | null = null;
  try {
    dirFd = openSync(dirPath, fsConstants.O_RDONLY);
    fsyncSync(dirFd);
  } catch {
    // Best-effort directory durability fsync (some filesystems return EINVAL/EPERM).
  } finally {
    if (dirFd !== null) {
      try {
        closeSync(dirFd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

function defaultWaitMs(ms: number): void {
  if (ms <= 0 || typeof SharedArrayBuffer !== "function") return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Ignore environments that disallow Atomics.wait on the calling thread.
  }
}

function renameWithRetry(
  renameFn: (oldPath: string, newPath: string) => void,
  oldPath: string,
  newPath: string,
  waitMsFn: (ms: number) => void,
): void {
  for (let attempt = 1; attempt <= MAX_RENAME_ATTEMPTS; attempt += 1) {
    try {
      renameFn(oldPath, newPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (
        attempt < MAX_RENAME_ATTEMPTS &&
        typeof code === "string" &&
        WINDOWS_RETRY_CODES.has(code)
      ) {
        waitMsFn(RENAME_RETRY_DELAYS_MS[attempt - 1] ?? 75);
        continue;
      }
      throw err;
    }
  }
}

/**
 * Atomically writes `bytes` to `relPath` strictly inside `rootPath`:
 * - Rejects traversal, denylisted files, Windows reserved names, oversized payloads,
 *   symlink parent directories, and symlink targets.
 * - Preserves existing file mode on POSIX (defaults to `0o644` for new files).
 * - Optionally verifies `expectedPreWriteSha256` immediately before rename (throwing
 *   `LocalConcurrentEditError` if the local file changed while a download was in flight).
 * - Retries transient Windows `EPERM`/`EACCES`/`EBUSY` rename errors and fsyncs parent dir.
 */
export function writeLocalFileAtomic(
  rootPath: string,
  relPath: string,
  bytes: Uint8Array,
  opts: WriteLocalFileAtomicOptions = {},
): WriteLocalFileAtomicResult {
  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_ATOMIC_MAX_FILE_BYTES;
  if (bytes.byteLength > maxFileBytes) {
    throw new LocalSafetyError(
      "oversized",
      `File ${relPath} (${bytes.byteLength} bytes) exceeds limit (${maxFileBytes} bytes)`,
    );
  }

  const segments = parseSafeRelativeSegments(relPath, {
    platform: opts.platform,
  });
  if (!segments) {
    throw new LocalSafetyError("path_traversal", `Unsafe relPath: ${relPath}`);
  }
  for (const seg of segments) {
    if (isWindowsReservedName(seg)) {
      throw new LocalSafetyError(
        "reserved_name",
        `Windows reserved path segment: ${seg}`,
      );
    }
  }

  const classified = classifyLocalPath(segments.join("/"), {
    platform: opts.platform,
  });
  if (!classified.allowed) {
    throw new LocalSafetyError(
      classified.reason,
      `Refusing to write disallowed path ${relPath}: ${classified.reason}`,
    );
  }

  const rootStat = lstatOrNull(rootPath);
  if (!rootStat?.isDirectory()) {
    throw new LocalSafetyError(
      "non_regular_file",
      `Synced folder root is unavailable: ${rootPath}`,
    );
  }
  const rootReal = realpathSync.native(rootPath);

  let currentDir = rootReal;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i] as string;
    const nextDir = join(currentDir, seg);
    const stat = lstatOrNull(nextDir);
    if (stat) {
      if (stat.isSymbolicLink()) {
        throw new LocalSafetyError(
          "symlink_escape",
          `Refusing to traverse symlink directory: ${seg}`,
        );
      }
      if (!stat.isDirectory()) {
        throw new LocalSafetyError(
          "non_regular_file",
          `Parent path component is not a directory: ${seg}`,
        );
      }
    } else {
      mkdirSync(nextDir, { mode: 0o700 });
    }
    const realDir = realpathSync.native(nextDir);
    if (!isStrictlyInside(rootReal, realDir)) {
      throw new LocalSafetyError(
        "symlink_escape",
        `Parent directory escapes synced root: ${seg}`,
      );
    }
    currentDir = realDir;
  }

  const fileName = segments[segments.length - 1] as string;
  const targetPath = join(currentDir, fileName);
  const existingTarget = lstatOrNull(targetPath);
  if (existingTarget) {
    if (existingTarget.isSymbolicLink()) {
      throw new LocalSafetyError(
        "symlink_escape",
        `Refusing to overwrite symlink target: ${relPath}`,
      );
    }
    if (!existingTarget.isFile()) {
      throw new LocalSafetyError(
        "non_regular_file",
        `Refusing to overwrite non-regular file: ${relPath}`,
      );
    }
  }
  const preservedMode = existingTarget
    ? existingTarget.mode & 0o777
    : DEFAULT_NEW_FILE_MODE;

  const tmpName = `${ATOMIC_TEMP_PREFIX}${randomBytes(8).toString("hex")}`;
  const tmpPath = join(currentDir, tmpName);
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const flags =
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow;
  const doRename = opts.renameFn ?? renameSync;
  const doFsyncDir = opts.fsyncDirFn ?? defaultFsyncDir;
  const doWaitMs = opts.waitMsFn ?? defaultWaitMs;

  let fd: number | null = null;
  let renamed = false;
  try {
    fd = openSync(tmpPath, flags, 0o600);
    writeAll(fd, bytes);
    if (process.platform !== "win32") {
      try {
        fchmodSync(fd, preservedMode);
      } catch {
        // Best-effort permission preservation.
      }
    }
    fsyncSync(fd);
    const st = fstatSync(fd);
    closeSync(fd);
    fd = null;

    // Re-check target immediately before rename to block symlink swaps and TOCTOU clobbers.
    const preRenameTarget = lstatOrNull(targetPath);
    if (preRenameTarget?.isSymbolicLink()) {
      throw new LocalSafetyError(
        "symlink_escape",
        `Target became a symlink before rename: ${relPath}`,
      );
    }
    if (opts.expectedPreWriteSha256 === null) {
      if (preRenameTarget !== null) {
        throw new LocalConcurrentEditError(
          relPath,
          `Target file appeared locally before atomic write: ${relPath}`,
        );
      }
    } else if (typeof opts.expectedPreWriteSha256 === "string") {
      if (!preRenameTarget?.isFile()) {
        throw new LocalConcurrentEditError(
          relPath,
          `Target file vanished or changed type before atomic write: ${relPath}`,
        );
      }
      const diskSha = createHash("sha256")
        .update(readFileSync(targetPath))
        .digest("hex");
      if (diskSha !== opts.expectedPreWriteSha256) {
        throw new LocalConcurrentEditError(relPath);
      }
    }

    renameWithRetry(doRename, tmpPath, targetPath, doWaitMs);
    renamed = true;
    doFsyncDir(currentDir);

    const finalStat = lstatSync(targetPath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return {
      absPath: targetPath,
      diskId: diskIdentity(finalStat),
      sha256,
      sizeBytes: bytes.byteLength,
      mtimeMs: finalStat.mtimeMs ?? st.mtimeMs,
    };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close cleanup failure.
      }
    }
    if (!renamed) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Temp file may not have been created yet.
      }
    }
  }
}

/**
 * Safely deletes a contained local file, optionally requiring the on-disk SHA-256 to match
 * `expectedSha256` so unsynced local edits are never lost to a remote deletion race.
 */
export function deleteLocalFileSafe(
  rootPath: string,
  relPath: string,
  expectedSha256?: string,
  opts: { platform?: NodeJS.Platform } = {},
): DeleteLocalFileSafeResult {
  const segments = parseSafeRelativeSegments(relPath, {
    platform: opts.platform,
  });
  if (!segments) {
    throw new LocalSafetyError("path_traversal", `Unsafe relPath: ${relPath}`);
  }
  const rootReal = realpathSync.native(rootPath);
  const directPath = join(rootReal, ...segments);
  const preStat = lstatOrNull(directPath);
  if (!preStat) {
    return { deleted: false, reason: "missing" };
  }

  const info = assertContainedLocalFile(rootPath, relPath, {
    platform: opts.platform,
  });

  if (expectedSha256 !== undefined) {
    const bytes = readFileSync(info.realPath);
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== expectedSha256) {
      return { deleted: false, reason: "modified_locally" };
    }
  }

  try {
    unlinkSync(info.realPath);
    return { deleted: true };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { deleted: false, reason: "missing" };
    }
    throw err;
  }
}
