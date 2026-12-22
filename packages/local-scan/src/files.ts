// Small filesystem helpers. Nothing here follows a symlink found while walking.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { join } from "node:path";

/** The folder's entries in name order; empty when it cannot be read. */
export function entries(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  } catch {
    return [];
  }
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

/** Regular files under `root` that `want` accepts, without following symlinks. */
export function findFiles(
  root: string,
  want: (path: string, name: string) => boolean,
  skipDirs: ReadonlySet<string> = new Set(),
  maxEntries = 50_000,
  maxDepth = 12,
): Found[] {
  const found: Found[] = [];
  let seen = 0;
  const walk = (dir: string, depth: number) => {
    // Newest folders carry the latest sessions, and are named by date or time.
    for (const entry of entries(dir).reverse()) {
      if (++seen > maxEntries) return;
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
  return found;
}
