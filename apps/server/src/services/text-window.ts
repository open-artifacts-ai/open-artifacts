import type { TextSearch, TextWindow } from "@oa/shared";
import { ApiError } from "../http/errors.js";
import { b64urlDecode, b64urlEncode, sha256Hex } from "../util/crypto.js";

// #5664: the one way to read part of a long text. get_artifact on /mcp and in
// the Assistant, and the Assistant's read_scratch, all return these slices.

/** Characters (UTF-16) in one window. */
export const WINDOW_CHARS = 32 * 1024;
/** Characters of matches in one find page, and in one page of stripped text. */
export const FIND_PAGE_CHARS = 8_000;
export const TEXT_FIND_PAGE_CHARS = 4 * 1024;
/** Largest text file that is read inline in full (without slice args) or diffed. */
export const INLINE_TEXT_BYTES = 1024 * 1024;
/** Largest text file that can be searched or read in windows/slices. */
export const SLICE_TEXT_BYTES = 5 * 1024 * 1024;
const CONTEXT_LINES = 3;
/** Most context for a single match, so a minified line stays small. */
const MATCH_CHARS = 1_500;

export type SliceArgs = {
  view?: "raw" | "text";
  startLine?: number;
  maxLines?: number;
  offset?: number;
  cursor?: string;
  find?: string;
};
export type TextSlice = {
  content: string;
  window?: TextWindow;
  matches?: number;
  returnedMatches?: number;
  search?: TextSearch;
  nextCursor?: string;
};
type Source = { id: string; version: number; path: string };
type Cursor = { v: 1; k: "w" | "f"; pos: number; pins: string; hash: string };

const bad = (message: string) => new ApiError("bad_request", message);

/** True when the call asks for part of a text, which needs one to read. */
export const wantsSlice = (args: SliceArgs) =>
  args.startLine !== undefined ||
  args.maxLines !== undefined ||
  args.offset !== undefined ||
  args.cursor !== undefined ||
  args.find !== undefined;

export const notSliceable = (withDownloadHint = true) =>
  bad(
    withDownloadHint
      ? "Only a text file up to 5 MB can be searched or read in parts. Call get_artifact without find, startLine, maxLines, offset, or cursor to get a downloadUrl."
      : "Only a text file up to 5 MB can be searched or read in parts.",
  );

export function checkSliceArgs(args: SliceArgs, includeContent = true) {
  const { startLine, maxLines, offset, cursor, find } = args;
  if (!includeContent && wantsSlice(args))
    throw bad(
      "find, cursor, startLine, maxLines and offset need includeContent",
    );
  if (startLine !== undefined && offset !== undefined)
    throw bad("Pass startLine or offset, not both");
  if (find !== undefined && (startLine ?? offset ?? maxLines) !== undefined)
    throw bad("find cannot be combined with startLine, offset or maxLines");
  if (cursor !== undefined && (startLine ?? offset) !== undefined)
    throw bad("cursor cannot be combined with startLine or offset");
}

const short = async (text: string) => (await sha256Hex(text)).slice(0, 12);

function decodeCursor(raw: string): Partial<Cursor> {
  const bytes = b64urlDecode(raw);
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes ?? undefined));
    if (value && typeof value === "object") return value;
  } catch {
    // Falls through to the refusal.
  }
  throw bad("Invalid cursor");
}

/** `end`, moved back one character when it would split a surrogate pair. */
export function wholeEnd(text: string, end: number) {
  return /[\ud800-\udbff]/.test(text[end - 1] ?? "") &&
    /[\udc00-\udfff]/.test(text[end] ?? "")
    ? end - 1
    : end;
}

/** Offsets where lines start. A final newline does not start another line. */
function lineStarts(text: string) {
  const starts = [0];
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1))
    if (at + 1 < text.length) starts.push(at + 1);
  return starts;
}

export const lineCount = (text: string) => lineStarts(text).length;

/** Index of the line holding `offset`. */
function lineAt(starts: number[], offset: number) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function readWindow(
  text: string,
  starts: number[],
  from: number,
  maxLines: number | undefined,
  view: "raw" | "text",
): { content: string; window: TextWindow } {
  const total = text.length;
  const start = wholeEnd(text, from);
  const first = lineAt(starts, start);
  const limit =
    maxLines === undefined ? total : (starts[first + maxLines] ?? total);
  let end = Math.min(limit, start + WINDOW_CHARS);
  if (end < limit) {
    // Stop at the last whole line, unless this line alone is over the cap.
    const boundary = starts[lineAt(starts, end)];
    end = boundary > start ? boundary : wholeEnd(text, end);
  }
  const last = lineAt(starts, Math.max(start, end - 1));
  const aligned =
    starts[first] === start &&
    (end === total || starts[lineAt(starts, end)] === end);
  return {
    content: text.slice(start, end),
    window: {
      mode: aligned ? "lines" : "chars",
      view,
      startLine: first + 1,
      endLine: last + 1,
      totalLines: starts.length,
      startOffset: start,
      endOffset: end,
      totalChars: total,
      truncated: end - start < total,
      hasMore: end < total,
    },
  };
}

// The one letter whose lowercase form is longer. Offsets must not move.
const fold = (text: string) => text.replaceAll("\u0130", "i").toLowerCase();

function findPage(
  text: string,
  starts: number[],
  find: string,
  from: number,
  view: "raw" | "text",
) {
  const hay = fold(text);
  const needle = fold(find);
  if (!needle)
    return { hits: [] as TextSearch["hits"], matches: 0, next: from };

  /** A match with its context, on whole lines where they are short enough. */
  const around = (at: number) => {
    const last = lineAt(starts, at + needle.length - 1);
    let start = starts[Math.max(0, lineAt(starts, at) - CONTEXT_LINES)];
    let end = starts[last + CONTEXT_LINES + 1] ?? text.length;
    if (end - start > MATCH_CHARS) {
      const before = Math.floor((MATCH_CHARS - needle.length) / 2);
      start = Math.max(start, Math.min(at - before, end - MATCH_CHARS));
      end = wholeEnd(text, Math.min(end, start + MATCH_CHARS));
      if (wholeEnd(text, start) !== start) start += 1;
    }
    return { start, end };
  };

  const budget = view === "text" ? TEXT_FIND_PAGE_CHARS : FIND_PAGE_CHARS;
  const hits: TextSearch["hits"] = [];
  let used = 0;
  let previous = 0;
  let matches = 0;
  let next = from;
  let full = false;
  let current: {
    matchIndex: number;
    matches: number;
    line: number;
    start: number;
    end: number;
  } | null = null;

  const flush = () => {
    if (!current) return;
    used += current.end - current.start;
    previous = current.end;
    hits.push({
      matchIndex: current.matchIndex,
      matches: current.matches,
      line: current.line,
      startLine: lineAt(starts, current.start) + 1,
      endLine: lineAt(starts, current.end - 1) + 1,
      startOffset: current.start,
      endOffset: current.end,
      content: text.slice(current.start, current.end),
    });
    current = null;
  };

  for (
    let at = hay.indexOf(needle);
    at >= 0;
    at = hay.indexOf(needle, at + needle.length)
  ) {
    const index = matches;
    matches += 1;
    if (full || index < from) continue;
    const block = around(at);
    if (current) {
      const end = Math.max(current.end, block.end);
      if (block.start <= current.end && used + end - current.start <= budget) {
        current.end = end;
        current.matches += 1;
        next = index + 1;
        continue;
      }
      flush();
    }
    // Never repeat context the page already shows.
    block.start = Math.max(block.start, Math.min(previous, at));
    if (used + block.end - block.start > budget) {
      full = true;
      continue;
    }
    current = {
      matchIndex: index,
      matches: 1,
      line: lineAt(starts, at) + 1,
      start: block.start,
      end: block.end,
    };
    next = index + 1;
  }
  flush();
  return { hits, matches, next };
}

/**
 * Read one window or one page of matches. `text` is the source as the caller's
 * `view` shows it. A cursor names everything it depends on, so it fails with
 * stale_cursor instead of continuing in a text that changed.
 */
export async function sliceText(
  text: string,
  source: Source,
  args: SliceArgs = {},
): Promise<TextSlice> {
  checkSliceArgs(args);
  const { view = "raw", find } = args;
  const kind = find === undefined ? "w" : "f";
  let cachedHash: Promise<string> | undefined;
  const textHash = () => (cachedHash ??= short(text));
  const pin = async () => ({
    pins: await short(
      JSON.stringify([source.id, source.version, source.path, view, find]),
    ),
    hash: await textHash(),
  });
  const cursorAt = async (pos: number) => {
    const cursor: Cursor = { v: 1, k: kind, pos, ...(await pin()) };
    return b64urlEncode(new TextEncoder().encode(JSON.stringify(cursor)));
  };

  let from = args.offset ?? 0;
  if (args.cursor !== undefined) {
    const { v, k, pos, pins, hash } = decodeCursor(args.cursor);
    const now = await pin();
    if (v !== 1 || k !== kind || pins !== now.pins || hash !== now.hash)
      throw new ApiError(
        "stale_cursor",
        "The page or the request changed since this cursor was issued. Read again without cursor.",
      );
    if (!Number.isSafeInteger(pos) || (pos as number) < 0)
      throw bad("Invalid cursor");
    from = pos as number;
  }

  const starts = lineStarts(text);
  if (find !== undefined) {
    const { hits, matches, next } = findPage(text, starts, find, from, view);
    const hasMore = next < matches;
    return {
      content: hits.map((h) => h.content.replace(/\r?\n$/, "")).join("\n...\n"),
      matches,
      returnedMatches: hits.reduce((n, h) => n + h.matches, 0),
      search: { view, query: find, hasMore, hits },
      ...(hasMore ? { nextCursor: await cursorAt(next) } : {}),
    };
  }

  if (args.startLine !== undefined) {
    if (args.startLine > starts.length)
      throw bad(`startLine is past the end (${starts.length} lines)`);
    from = starts[args.startLine - 1];
  }
  if (from > text.length)
    throw bad(`offset is past the end (${text.length} characters)`);
  if (!wantsSlice(args) && text.length <= WINDOW_CHARS)
    return { content: text };
  const { content, window } = readWindow(
    text,
    starts,
    from,
    args.maxLines,
    view,
  );
  return {
    content,
    window,
    ...(window.hasMore ? { nextCursor: await cursorAt(window.endOffset) } : {}),
  };
}
