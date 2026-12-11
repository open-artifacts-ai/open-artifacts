import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { agyAppDataDir } from "@oa/bus-adapter-claude-code";
import { fitName } from "@oa/bus-ipc";
import { type GroupCheck, ownGroup } from "./own-file.ts";

/** Most of `history.jsonl` read per call: the latest entries are at the end. */
export const AGY_HISTORY_MAX_BYTES = 1024 * 1024;
/** Most of an `annotations/<id>.pbtxt` file read per call. */
export const AGY_ANNOTATION_MAX_BYTES = 64 * 1024;

const SAFE_CONVERSATION_ID = /^[A-Za-z0-9._-]+$/;

/** Antigravity's CLI data folder (`ANTIGRAVITY_APP_DATA_DIR`, else `~/.gemini/antigravity-cli`). */
export const agyCliHome = (
  env: Record<string, string | undefined> = process.env,
  userHome: string = homedir(),
): string => agyAppDataDir(env, userHome);

export type AgyRenameCandidate = {
  ref: string;
  cwd?: string;
};

export type AgyRenamedNamesOpts = {
  uid?: number | undefined;
  group?: GroupCheck;
  platform?: string;
  /**
   * Live/joining conversations to check against pre-conversation `/rename`
   * entries in `history.jsonl` (entries recorded without `conversationId`
   * when `/rename` ran before the conversation existed) via
   * `annotations/<ref>.pbtxt` + workspace matching.
   */
  candidates?: readonly AgyRenameCandidate[];
};

const safeOwnMode = (
  st: { uid: number | bigint; gid: number | bigint; mode: number | bigint },
  uid: number | undefined,
  group?: GroupCheck,
  platform: string = process.platform,
): boolean => {
  if (platform.startsWith("win32")) return true;
  if (uid !== undefined && BigInt(st.uid) !== BigInt(uid)) return false;
  if ((BigInt(st.mode) & 0o002n) !== 0n) return false;
  if ((BigInt(st.mode) & 0o020n) !== 0n) {
    const g = group ?? ownGroup();
    if (
      g.gid === undefined ||
      BigInt(st.gid) !== BigInt(g.gid) ||
      !g.isPrivate(Number(st.gid))
    )
      return false;
  }
  return true;
};

const readOwnRegular = (
  file: string,
  maxBytes: number,
  fromTail: boolean,
  opts: { uid?: number | undefined; group?: GroupCheck; platform?: string },
): string | undefined => {
  const uid = "uid" in opts ? opts.uid : process.getuid?.();
  const platform = opts.platform ?? process.platform;
  let lsBefore: BigIntStats;
  let fd: number;
  try {
    lsBefore = lstatSync(file, { bigint: true });
    if (lsBefore.isSymbolicLink() || !lsBefore.isFile() || lsBefore.ino === 0n)
      return undefined;
    fd = openSync(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    if (
      !st.isFile() ||
      st.ino === 0n ||
      st.dev !== lsBefore.dev ||
      st.ino !== lsBefore.ino ||
      !safeOwnMode(st, uid, opts.group, platform)
    )
      return undefined;
    const lsAfter = lstatSync(file, { bigint: true });
    if (
      lsAfter.isSymbolicLink() ||
      !lsAfter.isFile() ||
      lsAfter.dev !== st.dev ||
      lsAfter.ino !== st.ino
    )
      return undefined;
    const maxBig = BigInt(maxBytes);
    if (!fromTail && st.size > maxBig) return undefined;
    const len = Number(st.size < maxBig ? st.size : maxBig);
    const offset = fromTail ? st.size - BigInt(len) : 0n;
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = readSync(fd, buf, got, len - got, offset + BigInt(got));
      if (n <= 0) break;
      got += n;
    }
    let text = buf.subarray(0, got).toString("utf8");
    // A tail read that began mid-file starts in the middle of a line: drop it.
    if (fromTail && st.size > BigInt(len)) {
      const nl = text.indexOf("\n");
      text = nl === -1 ? "" : text.slice(nl + 1);
    }
    return text;
  } catch {
    return undefined;
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
};

const SIMPLE_ESCAPES: Record<string, number> = {
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  v: 0x0b,
  "\\": 0x5c,
  '"': 0x22,
  "'": 0x27,
  "?": 0x3f,
};

/** Decodes a protobuf text-format string literal (including Go prototext octal UTF-8 escapes). */
function unescapeProtoText(raw: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] as string;
    if (ch !== "\\" || i + 1 >= raw.length) {
      for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
      continue;
    }
    const next = raw[i + 1] as string;
    if (next in SIMPLE_ESCAPES) {
      bytes.push(SIMPLE_ESCAPES[next] as number);
      i += 1;
      continue;
    }
    if (next >= "0" && next <= "7") {
      const m = /^[0-7]{1,3}/.exec(raw.slice(i + 1));
      if (m) {
        bytes.push(Number.parseInt(m[0], 8) & 0xff);
        i += m[0].length;
        continue;
      }
    }
    if (next === "x" || next === "X") {
      const m = /^[0-9a-fA-F]{1,2}/.exec(raw.slice(i + 2));
      if (m) {
        bytes.push(Number.parseInt(m[0], 16) & 0xff);
        i += 1 + m[0].length;
        continue;
      }
    }
    if (next === "u" || next === "U") {
      const width = next === "u" ? 4 : 8;
      const hex = raw.slice(i + 2, i + 2 + width);
      if (hex.length === width && /^[0-9a-fA-F]+$/.test(hex)) {
        const cp = Number.parseInt(hex, 16);
        if (cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff)) {
          for (const b of Buffer.from(String.fromCodePoint(cp), "utf8"))
            bytes.push(b);
          i += 1 + width;
          continue;
        }
      }
    }
    for (const b of Buffer.from(next, "utf8")) bytes.push(b);
    i += 1;
  }
  return Buffer.from(bytes).toString("utf8");
}

function parseProtoTextTitle(text: string): string | undefined {
  const m = /(?:^|[\s{])title\s*:\s*/.exec(text);
  if (!m) return undefined;
  let pos = m.index + m[0].length;
  let joined = "";
  let found = false;
  while (pos < text.length) {
    while (pos < text.length && /\s/.test(text[pos] as string)) pos += 1;
    const quote = text[pos];
    if (quote !== '"' && quote !== "'") break;
    pos += 1;
    let raw = "";
    let closed = false;
    while (pos < text.length) {
      const c = text[pos] as string;
      if (c === "\\" && pos + 1 < text.length) {
        raw += c + (text[pos + 1] as string);
        pos += 2;
        continue;
      }
      if (c === quote) {
        pos += 1;
        closed = true;
        break;
      }
      raw += c;
      pos += 1;
    }
    if (!closed) return undefined;
    joined += unescapeProtoText(raw);
    found = true;
  }
  if (!found) return undefined;
  const fitted = fitName(joined.trim(), 200);
  return fitted || undefined;
}

/**
 * Reads `title` from `<cliHome>/annotations/<conversationId>.pbtxt`, written
 * immediately by Antigravity when `/rename` executes (even before the first
 * prompt). Refuses path traversal, symlinks, FIFOs, and unsafe permissions.
 */
export const agyAnnotationTitle = (
  cliHome: string,
  conversationId: string,
  opts: {
    uid?: number | undefined;
    group?: GroupCheck;
    platform?: string;
  } = {},
): string | undefined => {
  if (
    conversationId === "" ||
    conversationId === "." ||
    conversationId === ".." ||
    conversationId.length > 128 ||
    !SAFE_CONVERSATION_ID.test(conversationId)
  )
    return undefined;
  const uid = "uid" in opts ? opts.uid : process.getuid?.();
  const annDir = join(cliHome, "annotations");
  try {
    const dirSt = lstatSync(annDir);
    if (
      dirSt.isSymbolicLink() ||
      !dirSt.isDirectory() ||
      !safeOwnMode(dirSt, uid, opts.group, opts.platform)
    )
      return undefined;
  } catch {
    return undefined;
  }
  const text = readOwnRegular(
    join(annDir, `${conversationId}.pbtxt`),
    AGY_ANNOTATION_MAX_BYTES,
    false,
    opts,
  );
  return text === undefined ? undefined : parseProtoTextTitle(text);
};

/**
 * #3386: Antigravity records every interactive slash command in
 * `<agy app data>/history.jsonl` with `type: "slash_command"`, `conversationId`
 * and `display`. A person's `/rename <name>` is written there; automatic
 * summaries in `conversation_summaries.db` and `annotations/*.pbtxt` are not.
 * Normal chat prompts carry no `type: "slash_command"`, so chat text starting
 * with `/rename` is ignored. The latest `/rename <name>` for each conversation
 * wins.
 *
 * When a person runs `/rename <name>` in a fresh Antigravity session before
 * sending the first prompt, Antigravity logs `history.jsonl` milliseconds
 * before creating the conversation, so that line omits `conversationId` while
 * Antigravity immediately writes `annotations/<conversationId>.pbtxt` with
 * `title:"<name>"`. When `opts.candidates` are provided, an unattached
 * `/rename <name>` is matched to a candidate conversation only when BOTH its
 * `annotations/<ref>.pbtxt` title equals `<name>` AND its workspace matches
 * the candidate's `cwd`, so unrenamed or concurrent sessions never inherit it.
 *
 * Files are opened as own-file.ts and codex-names.ts do: never through a
 * symlink, never blocking (a FIFO cannot hang the daemon). They must be
 * regular files owned by us, not world-writable, and group-writable only in
 * our private group (#1527). Any refusal is no names, never an error.
 */
export const agyRenamedNames = (
  cliHome: string = agyCliHome(),
  opts: AgyRenamedNamesOpts = {},
): Map<string, string> => {
  const names = new Map<string, string>();
  const text = readOwnRegular(
    join(cliHome, "history.jsonl"),
    AGY_HISTORY_MAX_BYTES,
    true,
    opts,
  );
  if (text === undefined) return names;
  const unattached: { name: string; workspace?: string }[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof o !== "object" || o === null) continue;
    const { type, conversationId, display, workspace } = o as {
      type?: unknown;
      conversationId?: unknown;
      display?: unknown;
      workspace?: unknown;
    };
    if (type !== "slash_command" || typeof display !== "string") continue;
    const m = /^\/rename\s+(\S[\s\S]*)$/.exec(display.trim());
    if (!m) continue;
    const name = fitName((m[1] as string).trim(), 200);
    if (name === "") continue;
    if (typeof conversationId === "string" && conversationId !== "") {
      names.set(conversationId, name);
    } else {
      unattached.push({
        name,
        ...(typeof workspace === "string" && workspace !== ""
          ? { workspace }
          : {}),
      });
    }
  }
  if (unattached.length > 0 && opts.candidates && opts.candidates.length > 0) {
    const normCache = new Map<string, string>();
    const norm = (p: string): string => {
      const hit = normCache.get(p);
      if (hit !== undefined) return hit;
      let out: string;
      try {
        out = realpathSync(p);
      } catch {
        out = resolve(p);
      }
      normCache.set(p, out);
      return out;
    };
    for (const c of opts.candidates) {
      if (names.has(c.ref)) continue;
      const title = agyAnnotationTitle(cliHome, c.ref, opts);
      if (title === undefined) continue;
      const wantWs = c.cwd ? norm(c.cwd) : undefined;
      const matched = unattached.some(
        (u) =>
          u.name === title &&
          (wantWs === undefined ||
            (u.workspace !== undefined && norm(u.workspace) === wantWs)),
      );
      if (matched) names.set(c.ref, title);
    }
  }
  return names;
};

/** Resolves a single Antigravity conversation's person-chosen `/rename`, if any. */
export const agyRenamedName = (
  cliHome: string,
  conversationId: string,
  cwd?: string,
  opts: {
    uid?: number | undefined;
    group?: GroupCheck;
    platform?: string;
  } = {},
): string | undefined =>
  agyRenamedNames(cliHome, {
    ...opts,
    candidates: [
      { ref: conversationId, ...(cwd !== undefined ? { cwd } : {}) },
    ],
  }).get(conversationId);
