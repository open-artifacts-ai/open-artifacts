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
import { isStrictlyInside } from "./path-utils.ts";
import {
  assertContainedLocalFile,
  classifyLocalPath,
  isWindowsReservedName,
  LocalSafetyError,
  parseSafeRelativeSegments,
} from "./safety.ts";

export const DEFAULT_ATOMIC_MAX_FILE_BYTES = 50 * 1024 * 1024;
export const ATOMIC_TEMP_PREFIX = ".oa-tmp-";

export interface WriteLocalFileAtomicOptions {
  readonly maxFileBytes?: number;
  readonly platform?: NodeJS.Platform;
}

export interface WriteLocalFileAtomicResult {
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

/**
 * Atomically writes `bytes` to `relPath` strictly inside `rootPath`:
 * - Rejects traversal, denylisted files, Windows reserved names, oversized payloads,
 *   symlink parent directories, and symlink targets.
 * - Writes to a same-directory `.oa-tmp-<hex>` file (`O_CREAT | O_EXCL | O_NOFOLLOW`, `0o600`),
 *   fsyncs, and atomically renames into place.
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

  // Walk and safely ensure every parent directory component is contained and not a symlink.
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

  const tmpName = `${ATOMIC_TEMP_PREFIX}${randomBytes(8).toString("hex")}`;
  const tmpPath = join(currentDir, tmpName);
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  const flags =
    fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | noFollow;

  let fd: number | null = null;
  let renamed = false;
  try {
    fd = openSync(tmpPath, flags, 0o600);
    if (process.platform !== "win32") {
      try {
        fchmodSync(fd, 0o600);
      } catch {
        // Best-effort permission hardening.
      }
    }
    writeAll(fd, bytes);
    fsyncSync(fd);
    const st = fstatSync(fd);
    closeSync(fd);
    fd = null;

    // Re-check target immediately before rename to minimize TOCTOU window.
    const preRenameTarget = lstatOrNull(targetPath);
    if (preRenameTarget?.isSymbolicLink()) {
      throw new LocalSafetyError(
        "symlink_escape",
        `Target became a symlink before rename: ${relPath}`,
      );
    }

    renameSync(tmpPath, targetPath);
    renamed = true;

    const finalStat = lstatSync(targetPath);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return {
      absPath: targetPath,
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

  // Always enforce containment & symlink safety before reading or unlinking.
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
