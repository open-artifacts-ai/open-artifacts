import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import { type GroupCheck, ownGroup } from "./own-file.ts";

/** Most of `session_index.jsonl` read per call: the latest entries are at the end. */
export const CODEX_INDEX_MAX_BYTES = 1024 * 1024;

export type CodexThreadName = { name: string; chosen: boolean };

/**
 * Codex records thread names, including automatic titles, in
 * `<codex home>/session_index.jsonl`. The latest entry for an id wins.
 * Codex writes an automatic title once, so a thread's first visible entry is
 * a harness title and any later entry for it is a person's `/rename`, even one
 * that repeats the same words (#3652). Only that file is read, never a rollout or a session. The read is bounded (the
 * last 1 MB), a partial first line, a bad line or a nameless entry is skipped,
 * and a missing file (an older Codex) is no names, never an error.
 *
 * The file is opened as own-file.ts does: never through a symlink, never
 * blocking (a FIFO cannot hang the daemon). It must be a regular file owned
 * by us, not world-writable, and group-writable only in our private group
 * (#1527; POSIX mode bits skipped on win32). Any refusal is no names, never an error.
 */
export const codexThreadNames = (
  home: string,
  opts: {
    uid?: number | undefined;
    group?: GroupCheck;
    platform?: string;
  } = {},
): Map<string, CodexThreadName> => {
  const isWin = (opts.platform ?? process.platform).startsWith("win32");
  const uid = "uid" in opts ? opts.uid : process.getuid?.();
  const names = new Map<string, CodexThreadName>();
  const file = join(home, "session_index.jsonl");
  let lsBefore: BigIntStats;
  let fd: number;
  try {
    lsBefore = lstatSync(file, { bigint: true });
    if (lsBefore.isSymbolicLink() || !lsBefore.isFile() || lsBefore.ino === 0n)
      return names;
    fd = openSync(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return names;
  }
  let text: string;
  try {
    const st = fstatSync(fd, { bigint: true });
    if (
      !st.isFile() ||
      st.ino === 0n ||
      st.dev !== lsBefore.dev ||
      st.ino !== lsBefore.ino
    )
      return names;
    const lsAfter = lstatSync(file, { bigint: true });
    if (
      lsAfter.isSymbolicLink() ||
      !lsAfter.isFile() ||
      lsAfter.dev !== st.dev ||
      lsAfter.ino !== st.ino
    )
      return names;
    if (!isWin) {
      if (uid !== undefined && st.uid !== BigInt(uid)) return names;
      if ((st.mode & 0o002n) !== 0n) return names;
      if ((st.mode & 0o020n) !== 0n) {
        const g = opts.group ?? ownGroup();
        if (
          g.gid === undefined ||
          st.gid !== BigInt(g.gid) ||
          !g.isPrivate(Number(st.gid))
        )
          return names;
      }
    }
    const maxBig = BigInt(CODEX_INDEX_MAX_BYTES);
    const len = Number(st.size < maxBig ? st.size : maxBig);
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = readSync(
        fd,
        buf,
        got,
        len - got,
        st.size - BigInt(len) + BigInt(got),
      );
      if (n <= 0) break;
      got += n;
    }
    text = buf.subarray(0, got).toString("utf8");
    // A read that began mid-file starts in the middle of a line: drop it.
    if (st.size > BigInt(len)) text = text.slice(text.indexOf("\n") + 1);
  } catch {
    return names;
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
  const seen = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof o !== "object" || o === null) continue;
    const { id, thread_name } = o as { id?: unknown; thread_name?: unknown };
    if (typeof id !== "string" || id === "") continue;
    // The latest entry wins, so a cleared name clears it.
    const name = typeof thread_name === "string" ? thread_name.trim() : "";
    if (name === "") {
      names.delete(id);
      continue;
    }
    const before = seen.get(id) ?? 0;
    seen.set(id, before + 1);
    names.set(id, { name, chosen: before > 0 });
  }
  return names;
};
