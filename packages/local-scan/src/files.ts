// Small filesystem helpers. Nothing here follows a symlink found while walking.
import {
  closeSync,
  constants,
  type Dirent,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { join } from "node:path";

export type DirReadStatus = "ok" | "missing" | "denied" | "error";

export type DirRead = {
  entries: Dirent[];
  status: DirReadStatus;
  reason?: string;
};

const errorCode = (err: unknown): string | undefined =>
  err &&
  typeof err === "object" &&
  "code" in err &&
  typeof err.code === "string"
    ? err.code
    : undefined;

/** The folder's entries in name order, with explicit missing/denied status. */
export function entriesWithStatus(dir: string): DirRead {
  try {
    return {
      entries: readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      ),
      status: "ok",
    };
  } catch (err) {
    const code = errorCode(err);
    if (code === "ENOENT" || code === "ENOTDIR")
      return { entries: [], status: "missing" };
    if (code === "EACCES" || code === "EPERM")
      return { entries: [], status: "denied", reason: "permission denied" };
    return {
      entries: [],
      status: "error",
      reason: code ? `read failed (${code})` : "read failed",
    };
  }
}

/** The folder's entries in name order; empty when it cannot be read. */
export function entries(dir: string) {
  return entriesWithStatus(dir).entries;
}

export function statOf(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Up to `max` bytes of a regular file, from the start or the end; undefined
 * when it cannot be read or is not a regular file. Never blocks on a FIFO.
 */
export function readBytes(
  path: string,
  max: number,
  from: "start" | "end" = "start",
): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const stat = fstatSync(fd);
    if (!stat.isFile()) return undefined;
    const length = Math.min(stat.size, max);
    const buffer = Buffer.alloc(length);
    const position = from === "end" ? stat.size - length : 0;
    let done = 0;
    while (done < length) {
      const n = readSync(fd, buffer, done, length - done, position + done);
      if (n <= 0) break;
      done += n;
    }
    return buffer.subarray(0, done);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export const readText = (path: string, max: number) =>
  readBytes(path, max)?.toString("utf8");

export type Found = { path: string; size: number; mtimeMs: number };

export type FoundFiles = {
  files: Found[];
  status: DirReadStatus;
  reason?: string;
  truncated: boolean;
};

/** Regular files under `root` that `want` accepts, reporting denied/missing root. */
export function findFilesWithStatus(
  root: string,
  want: (path: string, name: string) => boolean,
  skipDirs: ReadonlySet<string> = new Set(),
  maxEntries = 50_000,
  maxDepth = 12,
): FoundFiles {
  const found: Found[] = [];
  let seen = 0;
  let truncated = false;
  let rootStatus: DirReadStatus = "ok";
  let rootReason: string | undefined;
  const walk = (dir: string, depth: number) => {
    const read = entriesWithStatus(dir);
    if (read.status !== "ok") {
      if (depth === 0) {
        rootStatus = read.status;
        rootReason = read.reason;
      } else if (read.status === "denied" || read.status === "error") {
        truncated = true;
      }
      return;
    }
    // Newest folders carry the latest sessions, and are named by date or time.
    for (const entry of read.entries.reverse()) {
      if (++seen > maxEntries) {
        truncated = true;
        return;
      }
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth && !skipDirs.has(entry.name))
          walk(path, depth + 1);
      } else if (entry.isFile() && want(path, entry.name)) {
        const stat = statOf(path);
        if (stat) found.push({ path, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
  };
  walk(root, 0);
  return {
    files: found,
    status: rootStatus,
    ...(rootReason ? { reason: rootReason } : {}),
    truncated,
  };
}

/** Regular files under `root` that `want` accepts, without following symlinks. */
export function findFiles(
  root: string,
  want: (path: string, name: string) => boolean,
  skipDirs: ReadonlySet<string> = new Set(),
  maxEntries = 50_000,
  maxDepth = 12,
): Found[] {
  return findFilesWithStatus(root, want, skipDirs, maxEntries, maxDepth).files;
}
