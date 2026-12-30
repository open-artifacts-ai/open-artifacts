/**
 * Two-origin-safe live preview document builders for Edit Source (#4143 Slice 4, #6118).
 *
 * Security invariants:
 * - HTML preview documents are ALWAYS rendered inside an `<iframe sandbox="allow-scripts">`
 *   WITHOUT `allow-same-origin` or `allow-top-navigation*` (opaque "null" origin).
 * - Markdown preview documents escape 100% of raw HTML and are ALWAYS rendered inside
 *   an `<iframe sandbox="">` (opaque "null" origin AND completely scriptless).
 * - Untrusted HTML/CSS/JS is NEVER inserted into the app origin DOM.
 * - Zero runtime imports from `@oa/shared` so the lazy EditSourcePane chunk stays
 *   isolated from Zod schemas evaluated after `main.tsx`'s `zod-config`.
 */

const escHtml = (s: string): string =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function safeHref(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || hasControlChar(trimmed)) return null;
  if (trimmed.startsWith("#")) return trimmed;
  try {
    const u = new URL(trimmed, "https://preview.invalid");
    if (
      u.protocol === "https:" ||
      u.protocol === "http:" ||
      u.protocol === "mailto:"
    ) {
      return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeRelativeHref(raw: string): string {
  return raw
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/^\.?\//, "");
}

/**
 * Builds an HTML `srcdoc` preview from the entry HTML source plus any edited
 * CSS files in a multi-file HTML bundle so CSS edits reflect live immediately
 * without executing anything on the app origin.
 */
export function buildHtmlPreviewDoc(
  entryHtml: string,
  editedCssFiles: ReadonlyMap<string, string>,
): string {
  if (editedCssFiles.size === 0) return entryHtml;

  const extraStyles: string[] = [];
  let html = entryHtml;

  // Replace matching relative `<link rel="stylesheet" href="...">` tags with inline `<style>`
  // so edits to bundle stylesheets reflect immediately in the opaque srcdoc preview.
  const matched = new Set<string>();
  html = html.replace(/<link\b[^>]*>/gi, (tag) => {
    if (!/\brel\s*=\s*["']?stylesheet["']?/i.test(tag)) return tag;
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(
      tag,
    );
    const rawHref = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "";
    const norm = normalizeRelativeHref(rawHref);
    const css = editedCssFiles.get(norm);
    if (css === undefined) return tag;
    matched.add(norm);
    // Neutralize any closing `</style` sequence inside CSS text.
    const safeCss = css.replace(/<\/style/gi, "<\\/style");
    return `<style data-oa-live-css="${escHtml(norm)}">\n${safeCss}\n</style>`;
  });

  for (const [path, css] of editedCssFiles) {
    if (matched.has(path)) continue;
    const safeCss = css.replace(/<\/style/gi, "<\\/style");
    extraStyles.push(
      `<style data-oa-live-css="${escHtml(path)}">\n${safeCss}\n</style>`,
    );
  }

  if (extraStyles.length === 0) return html;
  const block = extraStyles.join("\n");
  if (/<\/head>/i.test(html)) {
    // Use a callback function so `$&`, `` $` ``, `$'` in user CSS cannot expand surrounding HTML.
    return html.replace(/<\/head>/i, (headClose) => `${block}\n${headClose}`);
  }
  return `${block}\n${html}`;
}

type AlertKind = "note" | "tip" | "important" | "warning" | "caution";
type TableAlign = "left" | "center" | "right" | null;

const ALERT_HEADER = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i;
const ALERT_META: Record<AlertKind, { label: string; icon: string }> = {
  note: {
    label: "Note",
    icon: '<svg class="oa-alert-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="6.25"/><path d="M8 7.5v3.5"/><circle cx="8" cy="5.25" r="0.5" fill="currentColor" stroke="none"/></svg>',
  },
  tip: {
    label: "Tip",
    icon: '<svg class="oa-alert-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 12.25h4"/><path d="M6.5 14h3"/><path d="M5.75 10.5c-.4-.9-1.75-1.75-1.75-3.75a4 4 0 1 1 8 0c0 2-1.35 2.85-1.75 3.75z"/></svg>',
  },
  important: {
    label: "Important",
    icon: '<svg class="oa-alert-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 3.5h11a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H6.5l-3 2.25V12h-1a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1z"/><path d="M8 5.75v2.75"/><circle cx="8" cy="10.25" r="0.5" fill="currentColor" stroke="none"/></svg>',
  },
  warning: {
    label: "Warning",
    icon: '<svg class="oa-alert-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7.14 2.75a1 1 0 0 1 1.72 0l5.4 9.25A1 1 0 0 1 13.4 13.5H2.6a1 1 0 0 1-.86-1.5z"/><path d="M8 6v3.25"/><circle cx="8" cy="11.25" r="0.5" fill="currentColor" stroke="none"/></svg>',
  },
  caution: {
    label: "Caution",
    icon: '<svg class="oa-alert-icon" viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="5.2 2 10.8 2 14 5.2 14 10.8 10.8 14 5.2 14 2 10.8 2 5.2"/><path d="M8 5.25v3.5"/><circle cx="8" cy="10.75" r="0.5" fill="currentColor" stroke="none"/></svg>',
  },
};

const LIST_LINE = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const TASK_PREFIX = /^\[([ xX])\](?:[ \t]+(.*)|[ \t]*)$/;
const SEP_CELL = /^:?-{1,}:?$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FOOTNOTE_DEF = /^ {0,3}\[\^([^\s\]]+)\]:[ \t]*(.*)$/;
const ASCII_PUNCT = new Set(Array.from("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~"));
const MAX_LIST_DEPTH = 6;
const MAX_QUOTE_DEPTH = 4;
export const MAX_PREVIEW_TABLE_CELLS = 5000;

interface PreviewState {
  defs: Map<string, string>;
  order: string[];
  indexByKey: Map<string, number>;
  refCounts: Map<string, number>;
  tableCells: number;
}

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

function splitTableRow(line: string, requirePipe = true): string[] | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  if (requirePipe && !trimmed.includes("|")) return null;
  let start = 0;
  let end = trimmed.length;
  let hasPipe = false;
  if (trimmed[0] === "|") {
    hasPipe = true;
    start = 1;
  }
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
    const ch = trimmed[i] as string;
    if (ch === "\\" && i + 1 < end) {
      const next = trimmed[i + 1] as string;
      if (next === "|") {
        cur += "|";
        i++;
        continue;
      }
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

function parseTableSeparator(line: string): TableAlign[] | null {
  if (leadingIndent(line) >= 4) return null;
  const cells = splitTableRow(line, true);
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

function isTableTerminator(line: string): boolean {
  if (!line.trim()) return true;
  if (leadingIndent(line) >= 4) return true;
  if (FENCE_OPEN.test(line)) return true;
  if (isHorizontalRule(line)) return true;
  if (/^ {0,3}#{1,6}[ \t]+/.test(line)) return true;
  if (/^ {0,3}>/.test(line)) return true;
  const lm = LIST_LINE.exec(line);
  if (
    lm &&
    indentWidth(lm[1] ?? "") <= 3 &&
    ((lm[3] ?? "").trim().length > 0 || TASK_PREFIX.test(lm[3] ?? ""))
  ) {
    return true;
  }
  return false;
}

function isTableStart(
  lines: string[],
  idx: number,
  state: PreviewState,
): boolean {
  const headerLine = lines[idx] ?? "";
  const sepLine = lines[idx + 1] ?? "";
  if (
    leadingIndent(headerLine) >= 4 ||
    !headerLine.includes("|") ||
    !sepLine.includes("|")
  ) {
    return false;
  }
  const align = parseTableSeparator(sepLine);
  if (!align || align.length > state.tableCells) return false;
  const headers = splitTableRow(headerLine, true);
  return headers !== null && headers.length === align.length;
}

function trimTrailingUrlPunct(raw: string): string {
  let s = raw;
  while (s.length > 0) {
    const last = s[s.length - 1];
    if (last && ".,;:!?".includes(last)) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (s.match(/\(/g) ?? []).length;
      const closes = (s.match(/\)/g) ?? []).length;
      if (closes > opens) {
        s = s.slice(0, -1);
        continue;
      }
    }
    if (last === "]") {
      const opens = (s.match(/\[/g) ?? []).length;
      const closes = (s.match(/\]/g) ?? []).length;
      if (closes > opens) {
        s = s.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return s;
}

function renderInlineMarkdown(raw: string, fn: PreviewState): string {
  let sentinel = "OATOKENSPAN";
  while (raw.includes(sentinel)) sentinel += "X";

  const slots: string[] = [];
  const rawEscapes = new Map<number, string>();
  const stash = (html: string, rawEscapedChar?: string): string => {
    const idx = slots.length;
    slots.push(html);
    if (rawEscapedChar !== undefined) rawEscapes.set(idx, rawEscapedChar);
    return `${sentinel}${idx}END`;
  };
  const restoreRe = new RegExp(`${sentinel}(\\d+)END`, "g");

  // 1. Extract code spans and CommonMark backslash-escaped ASCII punctuation
  // in a single left-to-right pass so escapes work outside code spans and
  // backslashes inside code spans stay verbatim.
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (
      ch === "\\" &&
      i + 1 < raw.length &&
      ASCII_PUNCT.has(raw[i + 1] ?? "")
    ) {
      const next = raw[i + 1] as string;
      out += stash(escHtml(next), next);
      i += 2;
      continue;
    }
    if (ch === "`") {
      let n = 0;
      while (raw[i + n] === "`") n++;
      let j = i + n;
      let close = -1;
      while (j < raw.length) {
        const k = raw.indexOf("`", j);
        if (k < 0) break;
        let r = 0;
        while (raw[k + r] === "`") r++;
        if (r === n) {
          close = k;
          break;
        }
        j = k + r;
      }
      if (close >= 0) {
        let code = raw.slice(i + n, close);
        if (
          code.length > 2 &&
          code.startsWith(" ") &&
          code.endsWith(" ") &&
          code.trim()
        ) {
          code = code.slice(1, -1);
        }
        out += stash(`<code>${escHtml(code)}</code>`);
        i = close + n;
        continue;
      }
      out += "`".repeat(n);
      i += n;
      continue;
    }
    out += ch;
    i++;
  }

  // 2. Angle-bracket autolinks: <https://...>, <http://...>, <mailto:...>
  out = out.replace(
    /<((?:https?:\/\/|mailto:)[^\s<>]+)>/gi,
    (m, href: string) => {
      const clean = safeHref(href);
      if (!clean) return m;
      const isExt = /^https?:\/\//i.test(clean);
      const attrs = isExt ? ' target="_blank" rel="noopener noreferrer"' : "";
      return stash(`<a href="${escHtml(clean)}"${attrs}>${escHtml(clean)}</a>`);
    },
  );

  // 3. Markdown links: [label](href) with balanced parens in href.
  let linked = "";
  let pos = 0;
  while (pos < out.length) {
    const open = out.indexOf("[", pos);
    if (open < 0) {
      linked += out.slice(pos);
      break;
    }
    linked += out.slice(pos, open);
    // Skip footnote references `[^id]` and images `![alt](src)`
    if (out[open + 1] === "^" || (open > 0 && out[open - 1] === "!")) {
      linked += "[";
      pos = open + 1;
      continue;
    }
    const closeBracket = out.indexOf("]", open + 1);
    if (closeBracket < 0 || out[closeBracket + 1] !== "(") {
      linked += "[";
      pos = open + 1;
      continue;
    }
    let k = closeBracket + 2;
    let depth = 0;
    let valid = true;
    for (; k < out.length; k++) {
      const c = out[k];
      if (c === "(") depth++;
      else if (c === ")") {
        if (depth === 0) break;
        depth--;
      } else if (/\s/.test(c ?? "")) {
        valid = false;
        break;
      }
    }
    if (!valid || out[k] !== ")") {
      linked += "[";
      pos = open + 1;
      continue;
    }
    const label = out.slice(open + 1, closeBracket);
    const rawHref = out
      .slice(closeBracket + 2, k)
      .replace(restoreRe, (m, idx: string) => rawEscapes.get(Number(idx)) ?? m);
    const clean = rawHref.includes(sentinel) ? null : safeHref(rawHref);
    if (!clean) {
      linked += escHtml(label);
    } else {
      const isExt = /^https?:\/\//i.test(clean);
      const attrs = isExt ? ' target="_blank" rel="noopener noreferrer"' : "";
      linked += stash(
        `<a href="${escHtml(clean)}"${attrs}>${formatMarks(escHtml(label))}</a>`,
      );
    }
    pos = k + 1;
  }

  // 4. Bare GFM autolink literals: https://... and http://...
  let text = escHtml(linked);
  text = text.replace(/https?:\/\/[^\s<>"']+/gi, (match) => {
    const trimmed = trimTrailingUrlPunct(match);
    const tail = match.slice(trimmed.length);
    const unescaped = trimmed.replace(/&amp;/g, "&");
    const clean = safeHref(unescaped);
    if (!clean) return match;
    return `${stash(`<a href="${escHtml(clean)}" target="_blank" rel="noopener noreferrer">${escHtml(clean)}</a>`)}${tail}`;
  });

  // 5. Footnote references: [^id]
  if (fn.defs.size > 0) {
    text = text.replace(/\[\^([^\s\]]+)\]/g, (m, key: string) => {
      if (!fn.defs.has(key)) return m;
      let num = fn.indexByKey.get(key);
      if (num === undefined) {
        num = fn.order.length + 1;
        fn.order.push(key);
        fn.indexByKey.set(key, num);
      }
      const count = fn.refCounts.get(key) ?? 0;
      fn.refCounts.set(key, count + 1);
      const refId = count === 0 ? `fnref${num}` : `fnref${num}:${count}`;
      return stash(
        `<sup class="footnote-ref"><a href="#fn${num}" id="${refId}">[${num}]</a></sup>`,
      );
    });
  }

  // 6. Emphasis & strikethrough
  text = formatMarks(text);

  // 7. Restore stashed inline code spans, escaped punctuation, links, and footnote refs.
  for (let pass = 0; pass < 3 && text.includes(sentinel); pass++) {
    text = text.replace(
      restoreRe,
      (_m, idx: string) => slots[Number(idx)] ?? "",
    );
  }
  return text;
}

function formatMarks(text: string): string {
  let s = text;
  // Bold
  s = s.replace(
    /\*\*([^\s*](?:[^*]*?[^\s*])?)\*\*/g,
    (_m, inner: string) => `<strong>${inner}</strong>`,
  );
  s = s.replace(
    /(^|[^\w])__([^\s_](?:[^_]*?[^\s_])?)__(?=$|[^\w])/g,
    (_m, pre: string, inner: string) => `${pre}<strong>${inner}</strong>`,
  );
  // Italic
  s = s.replace(
    /\*([^\s*](?:[^*]*?[^\s*])?)\*/g,
    (_m, inner: string) => `<em>${inner}</em>`,
  );
  s = s.replace(
    /(^|[^\w])_([^\s_](?:[^_]*?[^\s_])?)_(?=$|[^\w])/g,
    (_m, pre: string, inner: string) => `${pre}<em>${inner}</em>`,
  );
  // Strikethrough
  s = s.replace(
    /~~([^\s~](?:[^~]*?[^\s~])?)~~/g,
    (_m, inner: string) => `<del>${inner}</del>`,
  );
  return s;
}

function renderListBlock(
  lines: string[],
  startIdx: number,
  baseIndent: number,
  ordered: boolean,
  startNum: number,
  fn: PreviewState,
  depth: number,
): [string, number] {
  const items: Array<{ text: string; checked?: boolean; children: string[] }> =
    [];
  let i = startIdx;

  while (i < lines.length) {
    const cur = lines[i] ?? "";
    if (!cur.trim() || isHorizontalRule(cur)) break;

    const im = LIST_LINE.exec(cur);
    if (im) {
      const ind = indentWidth(im[1] ?? "");
      const marker = im[2] ?? "";
      const body = im[3] ?? "";
      const itemOrdered = /\d/.test(marker);
      const itemStart = itemOrdered ? Number.parseInt(marker, 10) : 1;

      if (ind > baseIndent) {
        if (items.length === 0) break;
        const parent = items[items.length - 1];
        if (!parent) break;
        if (depth < MAX_LIST_DEPTH) {
          const [childHtml, nextIdx] = renderListBlock(
            lines,
            i,
            ind,
            itemOrdered,
            itemStart,
            fn,
            depth + 1,
          );
          parent.children.push(childHtml);
          i = nextIdx;
          continue;
        }
        parent.text += ` ${cur.trim()}`;
        i++;
        continue;
      }

      if (ind < baseIndent || itemOrdered !== ordered) break;

      const tm = TASK_PREFIX.exec(body);
      if (tm) {
        items.push({
          text: tm[2] ?? "",
          checked: tm[1] !== " ",
          children: [],
        });
      } else {
        items.push({ text: body, children: [] });
      }
      i++;
      continue;
    }

    if (
      items.length > 0 &&
      leadingIndent(cur) >= baseIndent + 2 &&
      !FENCE_OPEN.test(cur) &&
      !/^\s*>/.test(cur)
    ) {
      const last = items[items.length - 1];
      if (last && last.children.length === 0) {
        last.text = last.text ? `${last.text} ${cur.trim()}` : cur.trim();
        i++;
        continue;
      }
    }
    break;
  }

  const tag = ordered ? "ol" : "ul";
  const hasTasks = items.some((it) => it.checked !== undefined);
  const startAttr = ordered && startNum !== 1 ? ` start="${startNum}"` : "";
  const classAttr = hasTasks ? ' class="contains-task-list"' : "";
  const rendered = items
    .map((it) => {
      const inner = renderInlineMarkdown(it.text, fn);
      const kids = it.children.join("");
      if (it.checked !== undefined) {
        const chk = it.checked ? " checked" : "";
        return `<li class="task-list-item"><input class="task-list-item-checkbox" type="checkbox"${chk} disabled /> ${inner}${kids}</li>`;
      }
      return `<li>${inner}${kids}</li>`;
    })
    .join("");
  return [`<${tag}${classAttr}${startAttr}>${rendered}</${tag}>`, i];
}

function renderBlocks(
  lines: string[],
  fn: PreviewState,
  quoteDepth: number,
): string[] {
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const prevI = i;
    const line = lines[i] ?? "";

    // Blank line
    if (/^\s*$/.test(line)) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = FENCE_OPEN.exec(line);
    if (fence?.[1]) {
      const marker = fence[1];
      const lang = (fence[2] ?? "").trim().split(/\s+/)[0] ?? "";
      const body: string[] = [];
      i++;
      while (i < lines.length) {
        const cur = lines[i] ?? "";
        const trimmed = cur.trim();
        if (
          trimmed.startsWith(marker) &&
          trimmed.replaceAll(marker[0] ?? "`", "") === ""
        ) {
          i++;
          break;
        }
        body.push(cur);
        i++;
      }
      out.push(
        `<pre class="oa-code"${lang ? ` data-lang="${escHtml(lang)}"` : ""}><code>${escHtml(body.join("\n"))}</code></pre>`,
      );
      continue;
    }

    // Pipe table (header + separator row)
    if (isTableStart(lines, i, fn)) {
      const headers = splitTableRow(line, true) ?? [];
      const align = parseTableSeparator(lines[i + 1] ?? "") ?? [];
      const cols = align.length;
      fn.tableCells -= cols;
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && fn.tableCells >= cols) {
        const cur = lines[i] ?? "";
        if (isTableTerminator(cur)) {
          break;
        }
        const cells = splitTableRow(cur, false);
        if (!cells) break;
        fn.tableCells -= cols;
        const padded: string[] = [];
        for (let c = 0; c < cols; c++) padded.push(cells[c] ?? "");
        rows.push(padded);
        i++;
      }
      const alignAttr = (c: number) => {
        const a = align[c];
        return a ? ` align="${a}"` : "";
      };
      const thead = headers
        .map((h, c) => `<th${alignAttr(c)}>${renderInlineMarkdown(h, fn)}</th>`)
        .join("");
      const tbody = rows
        .map(
          (r) =>
            `<tr>${r.map((cell, c) => `<td${alignAttr(c)}>${renderInlineMarkdown(cell, fn)}</td>`).join("")}</tr>`,
        )
        .join("");
      out.push(
        `<div class="oa-table-wrap"><table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`,
      );
      continue;
    }

    // Horizontal rule
    if (isHorizontalRule(line)) {
      out.push("<hr />");
      i++;
      continue;
    }

    // ATX Heading
    const heading = /^\s{0,3}(#{1,6})\s+(.*)$/.exec(line);
    if (heading?.[1]) {
      const level = heading[1].length;
      const content = (heading[2] ?? "").replace(/\s+#+\s*$/, "");
      out.push(`<h${level}>${renderInlineMarkdown(content, fn)}</h${level}>`);
      i++;
      continue;
    }

    // Blockquote & GitHub alert callouts
    if (/^\s{0,3}>/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i] ?? "")) {
        quoteLines.push((lines[i] ?? "").replace(/^\s{0,3}> ?/, ""));
        i++;
      }
      const alertMatch = ALERT_HEADER.exec((quoteLines[0] ?? "").trim());
      const alertBody = alertMatch ? quoteLines.slice(1) : null;
      if (alertMatch && alertBody?.some((l) => l.trim())) {
        const kind = (alertMatch[1] ?? "note").toLowerCase() as AlertKind;
        const meta = ALERT_META[kind] ?? ALERT_META.note;
        const innerHtml =
          quoteDepth < MAX_QUOTE_DEPTH
            ? renderBlocks(alertBody, fn, quoteDepth + 1).join("\n")
            : `<p>${renderInlineMarkdown(alertBody.join(" "), fn)}</p>`;
        out.push(
          `<blockquote class="oa-alert oa-alert-${kind}" data-oa-alert="${kind}"><p class="oa-alert-title">${meta.icon}<span>${meta.label}</span></p>${innerHtml}</blockquote>`,
        );
      } else {
        const innerHtml =
          quoteDepth < MAX_QUOTE_DEPTH
            ? renderBlocks(quoteLines, fn, quoteDepth + 1).join("\n")
            : `<p>${renderInlineMarkdown(quoteLines.join(" "), fn)}</p>`;
        out.push(`<blockquote>${innerHtml}</blockquote>`);
      }
      continue;
    }

    // Lists (unordered, ordered, task, nested)
    const lm = LIST_LINE.exec(line);
    if (lm && indentWidth(lm[1] ?? "") <= 3) {
      const ordered = /\d/.test(lm[2] ?? "");
      const startNum = ordered ? Number.parseInt(lm[2] ?? "1", 10) : 1;
      const [listHtml, nextIdx] = renderListBlock(
        lines,
        i,
        indentWidth(lm[1] ?? ""),
        ordered,
        startNum,
        fn,
        1,
      );
      out.push(listHtml);
      i = nextIdx;
      continue;
    }

    // Paragraph (collect consecutive plain lines)
    const para: string[] = [];
    while (
      i < lines.length &&
      !/^\s*$/.test(lines[i] ?? "") &&
      !/^\s{0,3}#{1,6}\s+/.test(lines[i] ?? "") &&
      !/^\s{0,3}>/.test(lines[i] ?? "") &&
      !LIST_LINE.test(lines[i] ?? "") &&
      !FENCE_OPEN.test(lines[i] ?? "") &&
      !isHorizontalRule(lines[i] ?? "") &&
      !isTableStart(lines, i, fn)
    ) {
      para.push(lines[i] ?? "");
      i++;
    }
    if (para.length > 0) {
      out.push(`<p>${renderInlineMarkdown(para.join(" "), fn)}</p>`);
    }
    if (i === prevI) {
      // Explicit forward-progress guard: never hang the tab on any unexpected line.
      out.push(`<p>${renderInlineMarkdown(line, fn)}</p>`);
      i++;
    }
  }

  return out;
}

/**
 * Renders raw Markdown into a self-contained, 100%-HTML-escaped static preview
 * document for an `<iframe sandbox="">` (scriptless opaque origin), matching
 * `@oa/render`'s GFM tables, strikethrough, task lists, footnotes, autolinks,
 * and GitHub alert callouts.
 */
export function buildMarkdownPreviewDoc(
  markdown: string,
  theme: "light" | "dark",
): string {
  // Normalize CR/CRLF and Unicode line/paragraph separators (U+2028/U+2029) so
  // JS `.` regexes never fail on an unsplit line containing Unicode line breaks.
  const allLines = markdown.replace(/\r\n?|\u2028|\u2029/g, "\n").split("\n");
  const out: string[] = [];
  let start = 0;

  // Optional YAML frontmatter at top of file
  if (allLines[0]?.trim() === "---") {
    let end = -1;
    for (let j = 1; j < allLines.length; j++) {
      const l = allLines[j]?.trim();
      if (l === "---" || l === "...") {
        end = j;
        break;
      }
    }
    if (end > 0) {
      const fm = allLines.slice(1, end).join("\n");
      out.push(`<pre class="oa-fm"><code>${escHtml(fm)}</code></pre>`);
      start = end + 1;
    }
  }

  // Extract footnote definitions outside fenced code blocks.
  const fn: PreviewState = {
    defs: new Map(),
    order: [],
    indexByKey: new Map(),
    refCounts: new Map(),
    tableCells: MAX_PREVIEW_TABLE_CELLS,
  };
  const bodyLines: string[] = [];
  let inFenceMarker: string | null = null;
  for (let i = start; i < allLines.length; i++) {
    const line = allLines[i] ?? "";
    if (inFenceMarker) {
      bodyLines.push(line);
      const trimmed = line.trim();
      if (
        trimmed.startsWith(inFenceMarker) &&
        trimmed.replaceAll(inFenceMarker[0] ?? "`", "") === ""
      ) {
        inFenceMarker = null;
      }
      continue;
    }
    const fence = FENCE_OPEN.exec(line);
    if (fence?.[1]) {
      inFenceMarker = fence[1];
      bodyLines.push(line);
      continue;
    }
    const fm = FOOTNOTE_DEF.exec(line);
    if (fm?.[1]) {
      const key = fm[1];
      const parts = [fm[2] ?? ""];
      while (
        i + 1 < allLines.length &&
        leadingIndent(allLines[i + 1] ?? "") >= 2 &&
        (allLines[i + 1] ?? "").trim().length > 0
      ) {
        i++;
        parts.push((allLines[i] ?? "").trim());
      }
      fn.defs.set(key, parts.join(" ").trim());
      continue;
    }
    bodyLines.push(line);
  }

  out.push(...renderBlocks(bodyLines, fn, 0));

  if (fn.order.length > 0) {
    const items = fn.order
      .map((key, idx) => {
        const num = idx + 1;
        const body = renderInlineMarkdown(fn.defs.get(key) ?? "", fn);
        return `<li id="fn${num}" class="footnote-item"><p>${body} <a href="#fnref${num}" class="footnote-backref" aria-label="Back to reference ${num}">&#8617;&#xfe0e;</a></p></li>`;
      })
      .join("");
    out.push(
      `<section class="footnotes"><ol class="footnotes-list">${items}</ol></section>`,
    );
  }

  const isDark = theme === "dark";
  return `<!doctype html>
<html lang="en" data-theme="${isDark ? "dark" : "light"}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  :root {
    color-scheme: ${isDark ? "dark" : "light"};
    --bg: ${isDark ? "#131518" : "#eef0f3"};
    --surface: ${isDark ? "#1c1f23" : "#ffffff"};
    --surface-2: ${isDark ? "#212429" : "#f6f7f9"};
    --divider: ${isDark ? "#2c3037" : "#e0e3e8"};
    --border: ${isDark ? "#3b414a" : "#bec4cd"};
    --border-strong: ${isDark ? "#676e78" : "#848b95"};
    --text: ${isDark ? "#e9ebee" : "#15181c"};
    --text-2: ${isDark ? "#b7bdc6" : "#454c56"};
    --muted: ${isDark ? "#9097a1" : "#5f6670"};
    --accent: ${isDark ? "#a3b8ff" : "#1d45b8"};
    --accent-soft: ${isDark ? "#1f2a4a" : "#e7edfc"};
    --success: ${isDark ? "#6fd08f" : "#157a3a"};
    --success-soft: ${isDark ? "#173022" : "#e3f3e8"};
    --important: ${isDark ? "#b594ff" : "#6d3cc7"};
    --important-soft: ${isDark ? "#291f42" : "#f3ecfe"};
    --warning: ${isDark ? "#e7b44f" : "#8a5a00"};
    --warning-soft: ${isDark ? "#352914" : "#fbf0d9"};
    --danger: ${isDark ? "#ff7f6b" : "#be2f1c"};
    --danger-soft: ${isDark ? "#3a1e1a" : "#fbe7e3"};
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font: 14px/1.6 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  article.oa-doc {
    max-width: 760px;
    margin: 16px auto;
    padding: 20px 22px;
    background: var(--surface);
    border: 1px solid var(--divider);
    border-radius: 8px;
    overflow-wrap: break-word;
  }
  h1, h2, h3, h4, h5, h6 { margin: 1.1em 0 0.45em; line-height: 1.25; font-weight: 600; color: var(--text); }
  h1:first-child, h2:first-child, p:first-child { margin-top: 0; }
  h1 { font-size: 20px; }
  h2 { font-size: 16.5px; }
  h3 { font-size: 14.5px; }
  p { margin: 0 0 0.85em; color: var(--text-2); }
  a { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
  code { font: 12.5px/1.5 ui-monospace, "SF Mono", Menlo, monospace; background: var(--surface-2); border: 1px solid var(--divider); padding: 1px 5px; border-radius: 4px; color: var(--text); overflow-wrap: anywhere; }
  pre { margin: 0 0 1em; padding: 11px 13px; background: var(--surface-2); border: 1px solid var(--divider); border-radius: 6px; overflow-x: auto; }
  pre code { background: transparent; border: 0; padding: 0; }
  pre.oa-fm { font-size: 11.5px; color: var(--muted); }
  blockquote { margin: 0 0 1em; padding: 2px 0 2px 12px; border-left: 3px solid var(--border); color: var(--text-2); }
  blockquote > :last-child { margin-bottom: 0; }
  blockquote.oa-alert {
    padding: 10px 14px;
    border-left: 3px solid var(--alert-fg);
    border-radius: 0 6px 6px 0;
    background: var(--alert-bg);
    color: var(--text);
  }
  blockquote.oa-alert p { color: var(--text); }
  blockquote.oa-alert > p.oa-alert-title {
    display: flex;
    align-items: center;
    gap: 7px;
    margin: 0 0 5px;
    font-size: 13px;
    font-weight: 600;
    line-height: 1.3;
    color: var(--alert-fg);
  }
  .oa-alert-icon { flex: none; width: 15px; height: 15px; }
  blockquote.oa-alert-note { --alert-fg: var(--accent); --alert-bg: var(--accent-soft); }
  blockquote.oa-alert-tip { --alert-fg: var(--success); --alert-bg: var(--success-soft); }
  blockquote.oa-alert-important { --alert-fg: var(--important); --alert-bg: var(--important-soft); }
  blockquote.oa-alert-warning { --alert-fg: var(--warning); --alert-bg: var(--warning-soft); }
  blockquote.oa-alert-caution { --alert-fg: var(--danger); --alert-bg: var(--danger-soft); }
  ul, ol { margin: 0 0 0.9em; padding-left: 1.4em; color: var(--text-2); }
  li { margin: 0.25em 0; }
  li > ul, li > ol { margin: 0.25em 0 0; }
  ul.contains-task-list, ol.contains-task-list { list-style: none; padding-left: 0; }
  li.task-list-item { position: relative; list-style: none; padding-left: 24px; }
  li.task-list-item > input[type="checkbox"] {
    appearance: none;
    position: absolute;
    left: 0;
    top: 0.28em;
    display: grid;
    place-items: center;
    width: 15px;
    height: 15px;
    margin: 0;
    border: 1.5px solid var(--border-strong);
    border-radius: 4px;
    background: var(--surface);
  }
  li.task-list-item > input[type="checkbox"]:checked {
    border-color: var(--text);
    background: var(--text);
  }
  li.task-list-item > input[type="checkbox"]:checked::after {
    content: "";
    width: 4px;
    height: 7.5px;
    margin-top: -1.5px;
    border: solid var(--surface);
    border-width: 0 1.8px 1.8px 0;
    transform: rotate(45deg);
  }
  li.task-list-item:has(> input[type="checkbox"]:checked) { color: var(--muted); }
  hr { border: 0; border-top: 1px solid var(--divider); margin: 16px 0; }
  .oa-table-wrap { width: 100%; max-width: 100%; overflow-x: auto; margin: 0 0 1em; -webkit-overflow-scrolling: touch; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; font-variant-numeric: tabular-nums; }
  th { padding: 7px 14px 7px 0; border-bottom: 1px solid var(--border); color: var(--muted); font-weight: 500; text-align: left; white-space: nowrap; }
  td { padding: 8px 14px 8px 0; border-bottom: 1px solid var(--divider); color: var(--text); vertical-align: top; }
  th:last-child, td:last-child { padding-right: 0; }
  th[align="center"], td[align="center"] { text-align: center; }
  th[align="right"], td[align="right"] { text-align: right; }
  sup.footnote-ref { font-size: 0.72em; line-height: 0; }
  sup.footnote-ref a { text-decoration: none; padding: 0 2px; font-variant-numeric: tabular-nums; }
  section.footnotes { margin-top: 28px; padding-top: 14px; border-top: 1px solid var(--divider); font-size: 12.5px; color: var(--text-2); }
  section.footnotes ol { padding-left: 1.25em; margin: 0; }
  section.footnotes li p { margin: 0; }
  .footnote-backref { margin-left: 4px; text-decoration: none; }
  @media (max-width: 600px) {
    article.oa-doc { margin: 8px; padding: 14px; }
  }
</style>
</head>
<body><article class="oa-doc">${out.join("\n")}</article></body>
</html>`;
}
