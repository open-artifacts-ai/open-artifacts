// Where each agent keeps its sessions, and which records in them are words the
// user typed. Tool output, replies and injected context are never returned.
import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type DirReadStatus,
  type Found,
  findFilesWithStatus,
  readBytes,
} from "./files.ts";

export const KNOWN_HARNESSES = [
  "claude-code",
  "codex",
  "antigravity",
  "pi",
  "kimi-code",
  "cursor",
  "gemini-cli",
  "opentraces",
  "opencode",
] as const;

export type KnownHarness = (typeof KNOWN_HARNESSES)[number];

export type SourceReadStatus =
  | "read"
  | "empty"
  | "missing"
  | "locked"
  | "denied"
  | "unsupported"
  | "error";

export type Turn = {
  text: string;
  /** Epoch ms; absent when the record has no time. */
  at?: number;
  cwd?: string;
  session: string;
};

export type ReadLimits = {
  since: number;
  maxFiles: number;
  maxFileBytes: number;
  /** Over all harnesses together. */
  maxTotalBytes: number;
};

export type HarnessRead = {
  harness: string;
  turns: Turn[];
  files: number;
  status?: SourceReadStatus;
  reason?: string;
  partial?: boolean;
};

type Json = Record<string, unknown>;
/** `skip`: another program drove this session, so nothing in it is the user's. */
type State = { session: string; cwd?: string; skip?: boolean };
type Store = {
  harness: string;
  root: string;
  want: (path: string, name: string) => boolean;
  skipDirs?: ReadonlySet<string>;
  /** One record of a JSONL file (or one message of a JSON one). */
  turn: (record: Json, state: State) => Omit<Turn, "session"> | undefined;
  /** Lines without one of these are never parsed. */
  marks: string[];
};

const MAX_LINE = 256 * 1024;

const object = (v: unknown): Json | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Json) : undefined;
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const time = (v: unknown) => {
  const ms = typeof v === "number" ? v : Date.parse(str(v) ?? "");
  return Number.isFinite(ms) ? ms : undefined;
};

/** A message's text: a string, or its text parts. */
function textOf(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content.flatMap((part) => {
    const p = object(part);
    const type = str(p?.type);
    return p && (!type || type === "text" || type === "input_text")
      ? (str(p.text) ?? [])
      : [];
  });
  return parts.length ? parts.join("\n") : undefined;
}

const made = (
  text: string | undefined,
  at?: unknown,
  cwd?: string,
): Omit<Turn, "session"> | undefined => {
  if (!text?.trim()) return undefined;
  const when = time(at);
  return {
    text,
    ...(when === undefined ? {} : { at: when }),
    ...(cwd ? { cwd } : {}),
  };
};

const claudeCode: Store["turn"] = (r) => {
  const message = object(r.message);
  const origin = str(object(r.origin)?.kind);
  if (r.type !== "user" || message?.role !== "user") return;
  if (r.isMeta || r.isSidechain || r.isCompactSummary) return;
  if (origin && origin !== "human") return;
  if (str(r.promptSource) === "sdk" || str(r.entrypoint)?.startsWith("sdk"))
    return;
  return made(textOf(message.content), r.timestamp, str(r.cwd));
};

const codex: Store["turn"] = (r, state) => {
  const p = object(r.payload);
  if (r.type === "session_meta") {
    state.cwd = str(p?.cwd);
    state.skip =
      p?.source === "exec" ||
      p?.thread_source === "subagent" ||
      Boolean(object(p?.source)?.subagent);
    return;
  }
  if (
    state.skip ||
    r.type !== "response_item" ||
    p?.type !== "message" ||
    p.role !== "user"
  )
    return;
  const kinds = object(
    p.internal_chat_message_metadata_passthrough,
  )?.content_item_kinds;
  if (Array.isArray(kinds) && !kinds.includes("user.text")) return;
  return made(textOf(p.content), r.timestamp, state.cwd);
};

const antigravity: Store["turn"] = (r) => {
  if (r.type !== "USER_INPUT" || r.source !== "USER_EXPLICIT") return;
  const content = str(r.content) ?? "";
  const request = /<USER_REQUEST>([\s\S]*?)(?:<\/USER_REQUEST>|$)/.exec(
    content,
  );
  return made(request?.[1] ?? content, r.created_at);
};

const pi: Store["turn"] = (r, state) => {
  if (r.type === "session") {
    state.cwd = str(r.cwd);
    return;
  }
  const message = object(r.message);
  if (r.type !== "message" || message?.role !== "user") return;
  return made(textOf(message.content), r.timestamp, state.cwd);
};

const kimiCode: Store["turn"] = (r) => {
  const message = object(r.message);
  const origin = str(object(message?.origin ?? r.origin)?.kind);
  if (origin && origin !== "user") return;
  if (r.type === "turn.prompt" || r.type === "turn.steer")
    return made(textOf(r.input), r.time);
  if (r.type === "context.append_message" && message?.role === "user")
    return made(textOf(message.content), r.time);
};

const cursor: Store["turn"] = (r) => {
  if (r.role !== "user") return;
  const content = textOf(object(r.message)?.content) ?? "";
  const query = /<user_query>([\s\S]*?)(?:<\/user_query>|$)/.exec(content);
  return made(query?.[1] ?? content);
};

const geminiCli: Store["turn"] = (r) =>
  r.type === "user" ? made(textOf(r.content), r.timestamp) : undefined;

/** OpenTraces keeps one trace a line, with its steps inside. */
const openTraces = (r: Json, state: State): Omit<Turn, "session">[] => {
  const at = r.timestamp_start ?? r.timestamp;
  const steps = Array.isArray(r.steps) ? r.steps : [r];
  return steps.flatMap((step) => {
    const s = object(step);
    if (s?.role !== "user") return [];
    return made(textOf(s.content), s.timestamp ?? at, state.cwd) ?? [];
  });
};

function stores(
  home: string,
  env: Record<string, string | undefined>,
): Store[] {
  const dir = (set: string | undefined, ...fallback: string[]) =>
    set?.trim() || join(home, ...fallback);
  const jsonl = (_: string, name: string) => name.endsWith(".jsonl");
  return [
    {
      harness: "claude-code",
      root: join(dir(env.CLAUDE_CONFIG_DIR, ".claude"), "projects"),
      want: jsonl,
      skipDirs: new Set(["subagents", "memory"]),
      turn: claudeCode,
      marks: ['"user"'],
    },
    {
      harness: "codex",
      root: join(dir(env.CODEX_HOME, ".codex"), "sessions"),
      want: jsonl,
      turn: codex,
      marks: ['"user"', '"session_meta"'],
    },
    {
      harness: "antigravity",
      root: join(home, ".gemini", "antigravity-cli", "brain"),
      want: (_, name) => name === "transcript.jsonl",
      turn: antigravity,
      marks: ['"USER_INPUT"'],
    },
    {
      harness: "pi",
      root: join(home, ".pi", "agent", "sessions"),
      want: jsonl,
      turn: pi,
      marks: ['"user"', '"session"'],
    },
    {
      harness: "kimi-code",
      root: join(dir(env.KIMI_CODE_HOME, ".kimi-code"), "sessions"),
      want: (path, name) =>
        name === "wire.jsonl" && /[\\/]agents[\\/]main[\\/]/.test(path),
      turn: kimiCode,
      marks: ['"turn.prompt"', '"turn.steer"', '"user"'],
    },
    {
      harness: "cursor",
      root: join(home, ".cursor", "projects"),
      want: (path, name) =>
        name.endsWith(".jsonl") && /[\\/]agent-transcripts[\\/]/.test(path),
      turn: cursor,
      marks: ['"user"'],
    },
    {
      harness: "gemini-cli",
      root: join(home, ".gemini", "tmp"),
      want: (path, name) =>
        /^session-.*\.jsonl?$/.test(name) && /[\\/]chats[\\/]/.test(path),
      turn: geminiCli,
      marks: ['"user"'],
    },
    {
      harness: "opentraces",
      root: join(home, ".opentraces"),
      want: jsonl,
      turn: () => undefined,
      marks: ['"user"'],
    },
  ];
}

function parse(line: string): Json | undefined {
  try {
    return object(JSON.parse(line));
  } catch {
    return undefined;
  }
}

/** The records of one file that hold one of the store's marks. */
function* records(
  path: string,
  content: string,
  cut: boolean,
  marks: string[],
): Generator<Json> {
  if (path.endsWith(".json")) {
    const messages = parse(content)?.messages;
    if (Array.isArray(messages))
      for (const m of messages) if (object(m)) yield m as Json;
    return;
  }
  // A file read from its end starts mid-line.
  let start = cut ? content.indexOf("\n") + 1 : 0;
  while (start < content.length) {
    let end = content.indexOf("\n", start);
    if (end === -1) end = content.length;
    if (end - start <= MAX_LINE) {
      const line = content.slice(start, end);
      if (marks.some((mark) => line.includes(mark))) {
        const record = parse(line);
        if (record) yield record;
      }
    }
    start = end + 1;
  }
}

type ListedStore = {
  files: Found[];
  status: DirReadStatus;
  reason?: string;
  truncated: boolean;
};

const listFiles = (store: Store, limits: ReadLimits): ListedStore => {
  const walked = findFilesWithStatus(store.root, store.want, store.skipDirs);
  if (walked.status !== "ok")
    return {
      files: [],
      status: walked.status,
      ...(walked.reason ? { reason: walked.reason } : {}),
      truncated: false,
    };
  const recent = walked.files
    .filter((f) => f.mtimeMs >= limits.since)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return {
    files: recent.slice(0, limits.maxFiles),
    status: "ok",
    truncated: walked.truncated || recent.length > limits.maxFiles,
  };
};

/** A file's first line says who drove the session: keep that when cut. */
function readHead(path: string, store: Store, state: State): void {
  const head = readBytes(path, 1024 * 1024)?.toString("utf8") ?? "";
  const end = head.indexOf("\n");
  const record = end === -1 ? undefined : parse(head.slice(0, end));
  if (record) store.turn(record, state);
}

function readStore(
  store: Store,
  listed: ListedStore,
  limits: ReadLimits,
  share: number,
): HarnessRead & { bytes: number } {
  if (listed.status !== "ok") {
    return {
      harness: store.harness,
      turns: [],
      files: 0,
      bytes: 0,
      status: listed.status,
      ...(listed.reason ? { reason: listed.reason } : {}),
    };
  }
  const turns: Turn[] = [];
  let budget = share;
  let read = 0;
  let partial = listed.truncated;
  for (const file of listed.files) {
    if (budget <= 0) {
      partial = true;
      break;
    }
    const max = Math.min(limits.maxFileBytes, budget);
    const cut = file.size > max;
    if (cut) partial = true;
    // A cut JSON document cannot be parsed.
    if (cut && file.path.endsWith(".json")) continue;
    const bytes = readBytes(file.path, max, "end");
    if (!bytes) continue;
    budget -= bytes.length;
    read++;
    const state: State = { session: `${store.harness}:${file.path}` };
    if (cut) readHead(file.path, store, state);
    const content = bytes.toString("utf8");
    for (const record of records(file.path, content, cut, store.marks)) {
      const found =
        store.harness === "opentraces"
          ? openTraces(record, state)
          : [store.turn(record, state)];
      for (const turn of found) {
        if (!turn || (turn.at !== undefined && turn.at < limits.since))
          continue;
        turns.push({
          at: file.mtimeMs,
          ...turn,
          session: state.session,
        });
      }
    }
  }
  return {
    harness: store.harness,
    turns,
    files: read,
    bytes: share - budget,
    status: turns.length ? "read" : "empty",
    ...(partial ? { partial: true } : {}),
  };
}

type Database = {
  exec: (sql: string) => void;
  prepare: (sql: string) => { all: (...v: number[]) => unknown[] };
  close: () => void;
};

function errInfo(err: unknown): {
  code?: string;
  errcode?: number;
  message: string;
} {
  if (!err || typeof err !== "object")
    return { message: typeof err === "string" ? err : "" };
  const e = err as { code?: unknown; errcode?: unknown; message?: unknown };
  return {
    code: typeof e.code === "string" ? e.code : undefined,
    errcode: typeof e.errcode === "number" ? e.errcode : undefined,
    message: typeof e.message === "string" ? e.message : "",
  };
}

function classifySqliteError(err: unknown): {
  status: Exclude<SourceReadStatus, "read" | "empty">;
  reason: string;
} {
  const { code, errcode, message } = errInfo(err);
  if (
    code === "ERR_UNKNOWN_BUILTIN_MODULE" ||
    code === "ERR_MODULE_NOT_FOUND" ||
    code === "MODULE_NOT_FOUND"
  ) {
    return { status: "unsupported", reason: "node:sqlite unavailable" };
  }
  // SQLITE_BUSY (5), SQLITE_LOCKED (6), or extended codes (5 | (n << 8)).
  if (
    (errcode !== undefined &&
      ((errcode & 0xff) === 5 || (errcode & 0xff) === 6)) ||
    /\bSQLITE_(?:BUSY|LOCKED)\b|database is locked|database table is locked/i.test(
      message,
    )
  ) {
    return { status: "locked", reason: "database is busy (SQLITE_BUSY)" };
  }
  if (
    code === "EACCES" ||
    code === "EPERM" ||
    /\bSQLITE_(?:CANTOPEN|PERM|AUTH)\b|permission denied/i.test(message)
  ) {
    return { status: "denied", reason: "permission denied" };
  }
  return { status: "error", reason: "failed to read sqlite database" };
}

/** OpenCode keeps its sessions in SQLite; reports locked/denied/unsupported explicitly. */
async function openCode(
  home: string,
  env: Record<string, string | undefined>,
  limits: ReadLimits,
): Promise<HarnessRead> {
  const data = env.XDG_DATA_HOME?.trim() || join(home, ".local", "share");
  const path = join(data, "opencode", "opencode.db");
  try {
    const dirStat = lstatSync(dirname(path));
    const fileStat = lstatSync(path);
    if (!dirStat.isDirectory() || !fileStat.isFile())
      return { harness: "opencode", turns: [], files: 0, status: "missing" };
  } catch (err) {
    const { code } = errInfo(err);
    if (code === "EACCES" || code === "EPERM")
      return {
        harness: "opencode",
        turns: [],
        files: 0,
        status: "denied",
        reason: "permission denied",
      };
    return { harness: "opencode", turns: [], files: 0, status: "missing" };
  }
  let sqlite: typeof import("node:sqlite");
  try {
    sqlite = await import("node:sqlite");
  } catch (err) {
    const info = classifySqliteError(err);
    return { harness: "opencode", turns: [], files: 0, ...info };
  }
  let db: Database | undefined;
  try {
    const openDb = new sqlite.DatabaseSync(path, {
      readOnly: true,
    }) as unknown as Database;
    db = openDb;
    // Fail fast on active exclusive locks instead of hanging the caller.
    try {
      openDb.exec("PRAGMA busy_timeout = 0");
    } catch {
      // Some read-only snapshots ignore PRAGMA busy_timeout; proceed to query.
    }
    const query = (directory: string, joinClause: string) =>
      openDb
        .prepare(
          `select m.session_id, m.time_created, substr(m.data, 1, 32768) as data${directory}
           from session_message m${joinClause}
           where m.type = 'user' and m.time_created >= ?
           order by m.time_created desc limit 2000`,
        )
        .all(limits.since) as Json[];
    let rows: Json[];
    try {
      rows = query(
        ", s.directory",
        " left join session_v2 s on s.id = m.session_id",
      );
    } catch (err) {
      const classified = classifySqliteError(err);
      if (classified.status === "locked" || classified.status === "denied")
        throw err;
      rows = query("", "");
    }
    const turns = rows.flatMap((row) => {
      const turn = made(
        str(parse(str(row.data) ?? "")?.text),
        row.time_created,
        str(row.directory),
      );
      return turn
        ? [{ ...turn, session: `opencode:${String(row.session_id)}` }]
        : [];
    });
    return {
      harness: "opencode",
      turns,
      files: 1,
      status: turns.length ? "read" : "empty",
      ...(rows.length >= 2000 ? { partial: true } : {}),
    };
  } catch (err) {
    const info = classifySqliteError(err);
    return { harness: "opencode", turns: [], files: 0, ...info };
  } finally {
    try {
      db?.close();
    } catch {
      // Closing a failed handle must not mask the classified read status.
    }
  }
}

export async function readHarnesses(
  home: string,
  env: Record<string, string | undefined>,
  limits: ReadLimits,
  selectedHarnesses?: readonly string[],
): Promise<HarnessRead[]> {
  const allow = selectedHarnesses ? new Set(selectedHarnesses) : undefined;
  // Filter BEFORE walking directories or opening SQLite databases.
  const activeStores = stores(home, env).filter(
    (store) => !allow || allow.has(store.harness),
  );
  const found = activeStores.map((store, order) => {
    const listed = listFiles(store, limits);
    const size = listed.files.reduce(
      (n, f) => n + Math.min(f.size, limits.maxFileBytes),
      0,
    );
    return { store, listed, size, order };
  });
  // The smallest stores go first, so what they leave goes to the large ones.
  const reads: HarnessRead[] = [];
  let left = limits.maxTotalBytes;
  const bySize = [...found].sort((a, b) => a.size - b.size);
  for (const [i, { store, listed, order }] of bySize.entries()) {
    const share = Math.floor(left / (bySize.length - i));
    const { bytes, ...read } = readStore(store, listed, limits, share);
    left -= bytes;
    reads[order] = read;
  }
  if (!allow || allow.has("opencode")) {
    reads.push(await openCode(home, env, limits));
  }
  return reads;
}
