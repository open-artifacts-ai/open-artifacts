/** A safe GFM subset for comment bodies and Library threads (#2338, #6118).
    Pure: the text goes in, a small tree comes out, and the renderer
    (Markdown.tsx) builds React elements from it. Nothing here is HTML, and
    the tree can hold only the node kinds below.

    Supported: **bold**, *italic*, ~~strikethrough~~, `code`, fenced code,
    GFM pipe tables (with column alignment and escaped pipes), bulleted,
    numbered, task (- [x] / - [ ]) and nested lists (bounded depth),
    horizontal rules, block quotes and GitHub alert callouts ([!NOTE], [!TIP],
    [!IMPORTANT], [!WARNING], [!CAUTION]), headings (a bold line), [text](url)
    and bare URLs (linkify's rules: http and https only). Everything else
    stays literal text.

    Cost is bounded: the input is capped, nesting is capped, and every scan
    that can repeat spends from one step budget, so no input is worse than
    linear in the budget. There is no regex with nested quantifiers. */
import { linkify } from "./linkify";

export type AlertKind = "note" | "tip" | "important" | "warning" | "caution";
export type TableAlign = "left" | "center" | "right" | null;

export type Inline =
  | { t: "text"; s: string }
  | { t: "b" | "i" | "s"; c: Inline[] }
  | { t: "code"; s: string }
  | { t: "a"; href: string; label: string };

export interface ListItem {
  c: Inline[];
  checked?: boolean;
  children?: ListBlock[];
}

export type ListBlock = {
  t: "list";
  ordered: boolean;
  start: number;
  items: ListItem[];
};

export type Block =
  | { t: "p" | "h"; c: Inline[] }
  | { t: "pre"; s: string }
  | { t: "hr" }
  | { t: "q"; c: Block[]; alert?: AlertKind }
  | ListBlock
  | {
      t: "table";
      align: TableAlign[];
      header: Inline[][];
      rows: Inline[][][];
    };

/** Past this the rest of the body is shown as plain text. Comments are 2,000 at most. */
export const MAX_INPUT = 5000;
const STEPS = 20000;
const MAX_INLINE_DEPTH = 4;
const MAX_QUOTE_DEPTH = 3;
export const MAX_LIST_DEPTH = 6;
export const MAX_TABLE_CELLS = 1000;

type Ctx = { steps: number; tableCells: number };

// Control, bidi, zero-width and other invisible formatting characters.
const INVISIBLE_RANGES: [number, number][] = [
  [0x0, 0x1f],
  [0x7f, 0x9f],
  [0xad, 0xad],
  [0x34f, 0x34f],
  [0x61c, 0x61c],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x206f],
  [0x3164, 0x3164],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xe0000, 0xe007f], // tag characters
  [0xe0100, 0xe01ef], // variation selectors supplement
];
const hex = (n: number) => `\\u{${n.toString(16)}}`;
const INVISIBLE_SRC = `[${INVISIBLE_RANGES.map(([a, b]) => `${hex(a)}-${hex(b)}`).join("")}]`;
const INVISIBLE = new RegExp(INVISIBLE_SRC, "u");
const INVISIBLE_G = new RegExp(INVISIBLE_SRC, "gu");
const ESCAPABLE = "\\`*_[]()#>-+.!<~|{}";

const isSpace = (c: string | undefined) =>
  c === undefined || c === " " || c === "\n" || c === "\t" || /\s/.test(c);
const isAlnum = (c: string | undefined) => {
  if (c === undefined) return false;
  const n = c.charCodeAt(0);
  if (n < 128)
    return (
      (n >= 48 && n <= 57) || (n >= 65 && n <= 90) || (n >= 97 && n <= 122)
    );
  return /[\p{L}\p{N}]/u.test(c);
};

function runLen(s: string, i: number, ch: string): number {
  let j = i;
  while (s[j] === ch) j++;
  return j - i;
}

/** Index of the next backtick run of exactly `n` at or after `from`, or -1. */
function findCodeClose(s: string, from: number, n: number, ctx: Ctx): number {
  let j = from;
  while (j < s.length) {
    if (--ctx.steps < 0) return -1;
    const k = s.indexOf("`", j);
    if (k < 0) return -1;
    const r = runLen(s, k, "`");
    if (r === n) return k;
    j = k + r;
  }
  return -1;
}

/** The href when `url` is exactly one linkify URL with nothing hidden in it. */
function safeHref(url: string): string | null {
  if (url.length > 2000 || INVISIBLE.test(url) || /\s/.test(url)) return null;
  // Lookalike characters (full-width dots and the like) fold under NFKC.
  if (url.normalize("NFKC") !== url) return null;
  // user@host: the part before the @ reads as the site, the part after is it.
  const auth = url.slice(url.indexOf("//") + 2).split(/[/?#]/, 1)[0] ?? "";
  if (auth.includes("@")) return null;
  const p = linkify(url);
  return p.length === 1 && p[0]?.url && p[0].text === url ? url : null;
}

function looksLikeAddress(word: string): boolean {
  return word.includes("://") || /[\p{L}\p{N}]\.[\p{L}\p{N}]/u.test(word);
}

function parseLink(s: string, i: number, ctx: Ctx): [Inline, number] | null {
  let j = i + 1;
  while (j < s.length && s[j] !== "]" && s[j] !== "[" && s[j] !== "\n") j++;
  if (s[j] !== "]" || s[j + 1] !== "(") return null;
  let k = j + 2;
  let depth = 0;
  for (; k < s.length; k++) {
    if (--ctx.steps < 0) return null;
    const c = s[k];
    if (c === "(") depth++;
    else if (c === ")") {
      if (depth === 0) break;
      depth--;
    } else if (/\s/.test(c ?? "")) return null;
  }
  if (s[k] !== ")") return null;
  const href = safeHref(s.slice(j + 2, k));
  if (!href) return null;
  // Compare the text as it will look: folded, invisibles gone, spaces collapsed.
  let label = s
    .slice(i + 1, j)
    .normalize("NFKC")
    .replace(INVISIBLE_G, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!label) return null;
  // Text that reads as an address (any word with :// or x.y) must be this
  // link's own address, or the address is shown instead.
  if (label !== href && label.split(" ").some(looksLikeAddress)) label = href;
  return [{ t: "a", href, label }, k + 1];
}

function urlAt(s: string, i: number, ctx: Ctx): string | null {
  if (s[i - 1] === "@") return null; // the name of an @-mention
  const head = s.slice(i, i + 8).toLowerCase();
  if (!head.startsWith("http://") && !head.startsWith("https://")) return null;
  // URL_RE stops at whitespace, so the word alone decides it (linear overall).
  let end = i;
  if (ctx.steps <= 0) return null;
  // A URL over 2,000 characters is refused by safeHref anyway.
  while (end < s.length && end - i <= 2001 && !/\s/.test(s[end] as string))
    end++;
  ctx.steps -= end - i;
  if (ctx.steps < 0) return null;
  const first = linkify(s.slice(i, end))[0];
  return first?.url ? safeHref(first.text) : null;
}

function findEmClose(
  s: string,
  from: number,
  ch: string,
  n: number,
  ctx: Ctx,
): number {
  let j = from;
  while (j < s.length) {
    if (--ctx.steps < 0) return -1;
    const c = s[j];
    if (c === "\\") j += 2;
    else if (c === "`") {
      const r = runLen(s, j, "`");
      const close = findCodeClose(s, j + r, r, ctx);
      j = close >= 0 ? close + r : j + r;
    } else if (c === ch) {
      const r = runLen(s, j, ch);
      if (
        r === n &&
        j > from &&
        !isSpace(s[j - 1]) &&
        (ch === "*" || ch === "~" || !isAlnum(s[j + n]))
      )
        return j;
      j += r;
    } else j++;
  }
  return -1;
}

function parseInline(s: string, ctx: Ctx, depth: number): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const flush = () => {
    if (buf) out.push({ t: "text", s: buf });
    buf = "";
  };
  let i = 0;
  while (i < s.length) {
    const ch = s[i] as string;
    if (ch === "\\" && ESCAPABLE.includes(s[i + 1] ?? "\n")) {
      buf += s[i + 1];
      i += 2;
    } else if (ch === "`") {
      const n = runLen(s, i, "`");
      const close = findCodeClose(s, i + n, n, ctx);
      if (close < 0) {
        buf += "`".repeat(n);
        i += n;
        continue;
      }
      flush();
      let code = s.slice(i + n, close);
      if (
        code.length > 2 &&
        code.startsWith(" ") &&
        code.endsWith(" ") &&
        code.trim()
      )
        code = code.slice(1, -1);
      out.push({ t: "code", s: code });
      i = close + n;
    } else if (ch === "[" && s[i - 1] !== "!") {
      const l = parseLink(s, i, ctx);
      if (!l) {
        buf += ch;
        i++;
        continue;
      }
      flush();
      out.push(l[0]);
      i = l[1];
    } else if (ch === "h" || ch === "H") {
      const url = urlAt(s, i, ctx);
      if (!url) {
        buf += ch;
        i++;
        continue;
      }
      flush();
      out.push({ t: "a", href: url, label: url });
      i += url.length;
    } else if (ch === "~") {
      const n = runLen(s, i, "~");
      const canOpen = n === 2 && depth < MAX_INLINE_DEPTH && !isSpace(s[i + 2]);
      const close = canOpen ? findEmClose(s, i + 2, "~", 2, ctx) : -1;
      if (close < 0) {
        buf += "~".repeat(n);
        i += n;
        continue;
      }
      flush();
      const inner = parseInline(s.slice(i + 2, close), ctx, depth + 1);
      out.push({ t: "s", c: inner });
      i = close + 2;
    } else if (ch === "*" || ch === "_") {
      const n = runLen(s, i, ch);
      const canOpen =
        n <= 3 &&
        depth < MAX_INLINE_DEPTH &&
        !isSpace(s[i + n]) &&
        (ch === "*" || !isAlnum(s[i - 1]));
      const close = canOpen ? findEmClose(s, i + n, ch, n, ctx) : -1;
      if (close < 0) {
        buf += ch.repeat(n);
        i += n;
        continue;
      }
      flush();
      const inner = parseInline(s.slice(i + n, close), ctx, depth + 1);
      out.push(
        n === 1
          ? { t: "i", c: inner }
          : n === 2
            ? { t: "b", c: inner }
            : { t: "b", c: [{ t: "i", c: inner }] },
      );
      i = close + n;
    } else {
      buf += ch;
      i++;
    }
  }
  flush();
  return out;
}

const FENCE_OPEN = /^ {0,3}(`{3,})[^`]*$/;
const FENCE_CLOSE = /^ {0,3}(`{3,})[ \t]*$/;
const HEADING = /^ {0,3}#{1,6}[ \t]+(.*)$/;
const QUOTE = /^ {0,3}>/;
const ALERT_HEADER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i;
const LIST_LINE = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const TASK_PREFIX = /^\[([ xX])\](?:[ \t]+(.*)|[ \t]*)$/;
const SEP_CELL = /^:?-{1,}:?$/;

/** CommonMark thematic break (`---`, `***`, `___`, optional internal spaces). */
function isHorizontalRule(line: string): boolean {
  let i = 0;
  let lead = 0;
  while (i < line.length && line[i] === " " && lead < 3) {
    i++;
    lead++;
  }
  if (i >= line.length) return false;
  const ch = line[i];
  if (ch !== "-" && ch !== "*" && ch !== "_") return false;
  let count = 0;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === ch) count++;
    else if (c !== " " && c !== "\t") return false;
  }
  return count >= 3;
}

function indentWidth(prefix: string): number {
  let w = 0;
  for (let i = 0; i < prefix.length; i++) {
    w += prefix[i] === "\t" ? 4 - (w % 4) : 1;
  }
  return w;
}

function leadingIndent(line: string): number {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  return indentWidth(line.slice(0, i));
}

/**
 * Splits a GFM pipe table row into raw cell strings.
 * Preserves `\\` for inline parsing and unescapes `\|` to literal `|`.
 * When `requirePipe` is true (header/separator rows), returns null if the line
 * contains no unescaped pipe. Body rows allow short lines with no pipe (GFM).
 */
function splitTableRow(
  line: string,
  ctx: Ctx,
  requirePipe = true,
): string[] | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (requirePipe && !trimmed.includes("|")) return null;
  if (--ctx.steps < 0) return null;

  let start = 0;
  let end = trimmed.length;
  let hasPipe = false;
  if (trimmed[0] === "|") {
    hasPipe = true;
    start = 1;
  }

  // Strip an unescaped trailing pipe.
  if (end > start && trimmed[end - 1] === "|") {
    let slashes = 0;
    for (let k = end - 2; k >= start && trimmed[k] === "\\"; k--) slashes++;
    if (slashes % 2 === 0) {
      hasPipe = true;
      end--;
    }
  }

  const cells: string[] = [];
  let cur = "";
  for (let i = start; i < end; i++) {
    if (--ctx.steps < 0) return null;
    const ch = trimmed[i] as string;
    if (ch === "\\" && i + 1 < end) {
      const next = trimmed[i + 1] as string;
      if (next === "|") {
        cur += "|";
        i++;
        continue;
      }
      // Keep `\\` (and other escapes) intact so `\\|` splits cleanly and
      // inline parsing handles escapes inside the cell.
      cur += ch + next;
      i++;
      continue;
    }
    if (ch === "|") {
      hasPipe = true;
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (requirePipe && !hasPipe) return null;
  cells.push(cur.trim());
  return cells;
}

/** Parses a GFM table delimiter row into column alignments, or null if invalid. */
function parseTableSeparator(line: string, ctx: Ctx): TableAlign[] | null {
  const cells = splitTableRow(line, ctx);
  if (!cells || cells.length === 0) return null;
  const align: TableAlign[] = [];
  for (const cell of cells) {
    if (!SEP_CELL.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    align.push(
      left && right ? "center" : right ? "right" : left ? "left" : null,
    );
  }
  return align;
}

function isBlockInterrupt(line: string): boolean {
  if (!line.trim()) return true;
  if (leadingIndent(line) >= 4) return true;
  if (FENCE_OPEN.test(line)) return true;
  if (isHorizontalRule(line)) return true;
  if (HEADING.test(line)) return true;
  if (QUOTE.test(line)) return true;
  const lm = LIST_LINE.exec(line);
  if (
    lm &&
    indentWidth(lm[1] ?? "") <= 3 &&
    ((lm[3] ?? "").trim().length > 0 || TASK_PREFIX.test(lm[3] ?? ""))
  )
    return true;
  return false;
}

function extractTask(raw: string): { text: string; checked?: boolean } {
  const tm = TASK_PREFIX.exec(raw);
  if (!tm) return { text: raw };
  return {
    text: tm[2] ?? "",
    checked: tm[1] !== " ",
  };
}

interface RawListItem {
  text: string;
  checked?: boolean;
  children: ListBlock[];
}

function parseList(
  lines: string[],
  startIdx: number,
  baseIndent: number,
  ordered: boolean,
  startNum: number,
  ctx: Ctx,
  depth: number,
): [ListBlock, number] {
  const rawItems: RawListItem[] = [];
  let i = startIdx;

  while (i < lines.length && --ctx.steps >= 0) {
    const cur = lines[i] as string;
    if (!cur.trim()) break;
    if (isHorizontalRule(cur)) break;

    const im = LIST_LINE.exec(cur);
    if (im) {
      const ind = indentWidth(im[1] ?? "");
      const marker = im[2] ?? "";
      const body = im[3] ?? "";
      const itemOrdered = /\d/.test(marker);
      const itemStart = itemOrdered ? Number.parseInt(marker, 10) : 1;

      if (ind > baseIndent) {
        if (rawItems.length === 0) break;
        const parent = rawItems[rawItems.length - 1] as RawListItem;
        if (depth < MAX_LIST_DEPTH) {
          const [child, nextIdx] = parseList(
            lines,
            i,
            ind,
            itemOrdered,
            itemStart,
            ctx,
            depth + 1,
          );
          parent.children.push(child);
          i = nextIdx;
          continue;
        }
        // Depth cap reached: preserve text inside the current item without deeper nesting.
        parent.text += `\n${cur.trim()}`;
        i++;
        continue;
      }

      if (ind < baseIndent) break;

      if (itemOrdered !== ordered) break;

      // Require non-empty item text unless it's a task item like `- [x]`.
      const task = extractTask(body);
      if (task.checked === undefined && !body.trim()) break;
      rawItems.push({
        text: task.text,
        checked: task.checked,
        children: [],
      });
      i++;
      continue;
    }

    // Continuation line for the current list item.
    if (
      rawItems.length > 0 &&
      leadingIndent(cur) >= baseIndent + 2 &&
      !FENCE_OPEN.test(cur) &&
      !QUOTE.test(cur)
    ) {
      const last = rawItems[rawItems.length - 1] as RawListItem;
      if (last.children.length === 0) {
        last.text = last.text ? `${last.text}\n${cur.trim()}` : cur.trim();
        i++;
        continue;
      }
    }
    break;
  }

  const items: ListItem[] = rawItems.map((it) => {
    const node: ListItem = { c: parseInline(it.text, ctx, 0) };
    if (it.checked !== undefined) node.checked = it.checked;
    if (it.children.length > 0) node.children = it.children;
    return node;
  });

  return [{ t: "list", ordered, start: startNum, items }, i];
}

function parseBlocks(lines: string[], ctx: Ctx, qd: number): Block[] {
  const out: Block[] = [];
  let para: string[] = [];
  const flushPara = () => {
    if (para.length)
      out.push({ t: "p", c: parseInline(para.join("\n"), ctx, 0) });
    para = [];
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as string;
    if (!line.trim()) {
      flushPara();
      i++;
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      const len = open[1]?.length ?? 3;
      let j = i + 1;
      let closed = false;
      while (j < lines.length && --ctx.steps >= 0) {
        const c = FENCE_CLOSE.exec(lines[j] as string);
        if (c && (c[1]?.length ?? 0) >= len) {
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        flushPara();
        out.push({ t: "pre", s: lines.slice(i + 1, j).join("\n") });
        i = j + 1;
        continue;
      }
      // No closing fence: the line stays literal text.
      para.push(line);
      i++;
      continue;
    }
    // GFM pipe table: header row + matching delimiter row.
    if (
      line.includes("|") &&
      leadingIndent(line) < 4 &&
      i + 1 < lines.length &&
      ctx.steps > 0 &&
      ctx.tableCells > 0
    ) {
      const nextLine = lines[i + 1] as string;
      const align =
        leadingIndent(nextLine) < 4 && nextLine.includes("|")
          ? parseTableSeparator(nextLine, ctx)
          : null;
      const headerCells = align ? splitTableRow(line, ctx, true) : null;
      if (
        align &&
        headerCells &&
        headerCells.length === align.length &&
        align.length <= ctx.tableCells &&
        align.length <= ctx.steps
      ) {
        flushPara();
        const cols = align.length;
        ctx.tableCells -= cols;
        ctx.steps -= cols;
        const header = headerCells.map((cell) => parseInline(cell, ctx, 0));
        const rows: Inline[][][] = [];
        i += 2;
        while (
          i < lines.length &&
          ctx.steps >= cols &&
          ctx.tableCells >= cols
        ) {
          const rowLine = lines[i] as string;
          if (isBlockInterrupt(rowLine)) break;
          const cells = splitTableRow(rowLine, ctx, false);
          if (!cells) break;
          ctx.tableCells -= cols;
          ctx.steps -= cols;
          const parsedRow: Inline[][] = [];
          for (let col = 0; col < cols; col++) {
            const rawCell = cells[col] ?? "";
            parsedRow.push(rawCell ? parseInline(rawCell, ctx, 0) : []);
          }
          rows.push(parsedRow);
          i++;
        }
        out.push({ t: "table", align, header, rows });
        continue;
      }
    }
    if (isHorizontalRule(line)) {
      flushPara();
      out.push({ t: "hr" });
      i++;
      continue;
    }
    const h = HEADING.exec(line);
    if (h?.[1]?.trim()) {
      flushPara();
      out.push({ t: "h", c: parseInline(h[1].trim(), ctx, 0) });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      flushPara();
      const inner: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] as string)) {
        inner.push((lines[i] as string).replace(/^ {0,3}> ?/, ""));
        i++;
      }
      const alertMatch = ALERT_HEADER.exec((inner[0] ?? "").trim());
      const bodyAfterAlert = alertMatch ? inner.slice(1) : null;
      if (alertMatch && bodyAfterAlert?.some((l) => l.trim())) {
        const alert = (alertMatch[1] ?? "note").toLowerCase() as AlertKind;
        out.push({
          t: "q",
          alert,
          c:
            qd < MAX_QUOTE_DEPTH
              ? parseBlocks(bodyAfterAlert, ctx, qd + 1)
              : [{ t: "p", c: [{ t: "text", s: bodyAfterAlert.join("\n") }] }],
        });
      } else {
        out.push({
          t: "q",
          c:
            qd < MAX_QUOTE_DEPTH
              ? parseBlocks(inner, ctx, qd + 1)
              : [{ t: "p", c: [{ t: "text", s: inner.join("\n") }] }],
        });
      }
      continue;
    }
    const m = LIST_LINE.exec(line);
    const ind = m ? indentWidth(m[1] ?? "") : 0;
    const ordered = m ? /\d/.test(m[2] ?? "") : false;
    const startsAt = m && ordered ? Number.parseInt(m[2] ?? "1", 10) : 1;
    const body = m?.[3] ?? "";
    const hasContent = body.trim().length > 0 || TASK_PREFIX.test(body);
    if (
      m &&
      ind <= 3 &&
      hasContent &&
      !(para.length && ordered && startsAt !== 1)
    ) {
      flushPara();
      const [listBlock, nextIdx] = parseList(
        lines,
        i,
        ind,
        ordered,
        startsAt,
        ctx,
        1,
      );
      if (listBlock.items.length > 0) {
        out.push(listBlock);
        i = nextIdx;
        continue;
      }
    }
    para.push(line);
    i++;
  }
  flushPara();
  return out;
}

export function parseMarkdown(body: string): Block[] {
  const ctx: Ctx = { steps: STEPS, tableCells: MAX_TABLE_CELLS };
  const head = body.slice(0, MAX_INPUT);
  const blocks = parseBlocks(head.replace(/\r\n?/g, "\n").split("\n"), ctx, 0);
  if (body.length > MAX_INPUT)
    blocks.push({ t: "p", c: [{ t: "text", s: body.slice(MAX_INPUT) }] });
  return blocks;
}

/** Inline markup only (no lists, quotes or fences), for text inside a button. */
export function parseInlineOnly(body: string): Inline[] {
  const ctx: Ctx = { steps: STEPS, tableCells: MAX_TABLE_CELLS };
  const out = parseInline(body.slice(0, MAX_INPUT), ctx, 0);
  if (body.length > MAX_INPUT)
    out.push({ t: "text", s: body.slice(MAX_INPUT) });
  return out;
}

/**
 * #2348: the host to show after a link's label on a touch screen, or null when
 * the label is the URL itself or names the link's exact host as a whole domain
 * token (NFKC, case-insensitive, with or without www). "box.com" does not hide
 * x.co, and "x.co.evil.com" does not hide x.co.
 */
export function hostAfterLabel(href: string, label: string): string | null {
  let host: string;
  try {
    host = new URL(href).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
  if (!host || label === href) return null;
  const text = label.normalize("NFKC").toLowerCase();
  const esc = host.normalize("NFKC").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Domain chars are letters, digits, dots and hyphens: a token ends at any other.
  const named = new RegExp(
    `(?<![\\p{L}\\p{N}.-])(?:www\\.)?${esc}(?![\\p{L}\\p{N}-])(?!\\.[\\p{L}\\p{N}])`,
    "u",
  );
  return named.test(text) ? null : host;
}
