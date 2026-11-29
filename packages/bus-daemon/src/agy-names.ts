import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { agyAppDataDir } from "@oa/bus-adapter-claude-code";
import { fitName } from "@oa/bus-ipc";
import { type GroupCheck, ownGroup } from "./own-file.ts";

/** Most of `history.jsonl` read per call: the latest entries are at the end. */
export const AGY_HISTORY_MAX_BYTES = 1024 * 1024;

/** Antigravity's CLI data folder (`ANTIGRAVITY_APP_DATA_DIR`, else `~/.gemini/antigravity-cli`). */
export const agyCliHome = (
  env: Record<string, string | undefined> = process.env,
  userHome: string = homedir(),
): string => agyAppDataDir(env, userHome);

/**
 * #3386: Antigravity records every interactive slash command in
 * `<agy app data>/history.jsonl` with `type: "slash_command"`, `conversationId`
 * and `display`. A person's `/rename <name>` is written there; automatic
 * summaries in `conversation_summaries.db` and `annotations/*.pbtxt` are not.
 * Normal chat prompts carry no `type: "slash_command"`, so chat text starting
 * with `/rename` is ignored. The latest `/rename <name>` for each conversation
 * wins. The read is bounded (the last 1 MB), a partial first line or bad line
 * is skipped, and a missing file is no names, never an error.
 *
 * The file is opened as own-file.ts and codex-names.ts do: never through a
 * symlink, never blocking (a FIFO cannot hang the daemon). It must be a
 * regular file owned by us, not world-writable, and group-writable only in our
 * private group (#1527). Any refusal is no names, never an error.
 */
export const agyRenamedNames = (
  cliHome: string = agyCliHome(),
  opts: { uid?: number | undefined; group?: GroupCheck } = {},
): Map<string, string> => {
  const uid = "uid" in opts ? opts.uid : process.getuid?.();
  const names = new Map<string, string>();
  let fd: number;
  try {
    fd = openSync(
      join(cliHome, "history.jsonl"),
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return names;
  }
  let text: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return names;
    if (uid !== undefined && st.uid !== uid) return names;
    if (st.mode & 0o002) return names;
    if (st.mode & 0o020) {
      const g = opts.group ?? ownGroup();
      if (st.gid !== g.gid || !g.isPrivate(st.gid)) return names;
    }
    const len = Math.min(st.size, AGY_HISTORY_MAX_BYTES);
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = readSync(fd, buf, got, len - got, st.size - len + got);
      if (n <= 0) break;
      got += n;
    }
    text = buf.subarray(0, got).toString("utf8");
    // A read that began mid-file starts in the middle of a line: drop it.
    if (st.size > len) {
      const nl = text.indexOf("\n");
      text = nl === -1 ? "" : text.slice(nl + 1);
    }
  } catch {
    return names;
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof o !== "object" || o === null) continue;
    const { type, conversationId, display } = o as {
      type?: unknown;
      conversationId?: unknown;
      display?: unknown;
    };
    if (
      type !== "slash_command" ||
      typeof conversationId !== "string" ||
      conversationId === "" ||
      typeof display !== "string"
    )
      continue;
    const m = /^\/rename\s+(\S[\s\S]*)$/.exec(display.trim());
    if (!m) continue;
    const name = fitName((m[1] as string).trim(), 200);
    if (name !== "") names.set(conversationId, name);
  }
  return names;
};
