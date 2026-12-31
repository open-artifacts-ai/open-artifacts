import MarkdownIt, {
  type StateBlock,
  type StateInline,
  type Token,
} from "markdown-it";
import {
  defaultMarkdownSerializer,
  MarkdownParser,
  MarkdownSerializer,
  type MarkdownSerializerState,
} from "prosemirror-markdown";
import type { Node as PMNode } from "prosemirror-model";
import {
  extractFrontmatter,
  type FrontmatterMeta,
  isAllowedFrontmatter,
  parseFrontmatterMeta,
} from "./frontmatter.ts";
import { type DocJSON, toDocNode } from "./json.ts";
import {
  cleanChipMentionName,
  cleanDocImageText,
  docSchema,
  isAllowedAlertType,
  isAllowedArtifactId,
  isAllowedExternalImageUrl,
  isAllowedFootnoteLabel,
  isAllowedHref,
  isAllowedIsoDate,
  isAllowedLanguage,
  isAllowedTableAlign,
  isAllowedTitle,
  type TableAlign,
} from "./schema.ts";

/** What a Markdown import changed because the doc cannot hold it. */
export type ImportChangeKind =
  | "html" // raw HTML, block or inline: kept as plain text
  | "table" // legacy kind (GFM tables are now imported natively)
  | "image" // an image: kept as its Markdown source in plain text
  | "footnote" // a footnote definition with an unsupported label: kept as plain text
  | "frontmatter" // oversized or invalid YAML frontmatter stripped from body without metadata storage
  | "heading_level" // legacy kind (H1-H6 are now imported natively)
  | "link" // a link that isn't http(s) or mailto:: kept as plain text
  | "code_language" // a code fence info string that isn't a plain language name: dropped
  | "heading_break" // a line break inside a heading: became a space
  | "mixed_task_list"; // legacy kind (mixed task/bullet lists are now imported natively)

export interface ImportChange {
  kind: ImportChangeKind;
  /** 1-based line in the Markdown source, when known. */
  line: number | null;
  /** The source text that changed, shortened to 80 characters. */
  text: string;
}

export interface MarkdownImport {
  doc: PMNode;
  json: DocJSON;
  changes: ImportChange[];
  /** Leading YAML frontmatter block (`--- ... ---` or `--- ... ...`), if present (#6161). */
  frontmatter: string | null;
  /** Title/description extracted from leading YAML frontmatter, if present (#6161). */
  frontmatterMeta: FrontmatterMeta;
}

export interface MarkdownToDocOptions {
  /**
   * Whether to strip and preserve leading YAML frontmatter (default `true`).
   * Pass `false` for inline/snippet operations such as `edit_doc`.
   */
  frontmatter?: boolean;
}

const FOOTNOTE_DEF_ANY = /^\[\^[^\]\s]+\]:/;
const FOOTNOTE_DEF_VALID = /^\[\^([A-Za-z0-9_-]{1,64})\]:(?:[ \t]|$)/;
const FOOTNOTE_REF_INLINE_RE = /^\[\^([A-Za-z0-9_-]{1,64})\]/;
const TASK_PREFIX = /^\[([ xX])\](?:[ \t]+|$)/;
const ALERT_MARKER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i;
const HTML_BR_RE = /^<br\s*\/?>$/i;

/** Escape inline Markdown metacharacters so chip labels never parse as markup. */
function escapeMarkdownText(text: string): string {
  return text.replace(/[\\`*_[\]<>~&]/g, "\\$&");
}

function short(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > 80 ? `${one.slice(0, 79)}…` : one;
}

function dedentFootnoteLine(line: string): string {
  if (line.startsWith("\t")) return line.slice(1);
  let i = 0;
  while (i < 4 && line[i] === " ") i++;
  return line.slice(i);
}

// Footnote definitions ("[^1]: note") must run before CommonMark's link
// reference rule, otherwise they vanish as reference definitions.
function footnoteDefRule(
  state: StateBlock,
  startLine: number,
  endLine: number,
  silent: boolean,
): boolean {
  if (state.blkIndent > 0 || state.sCount[startLine] - state.blkIndent >= 4)
    return false;
  const start = state.bMarks[startLine] + state.tShift[startLine];
  const line = state.src.slice(start, state.eMarks[startLine]);
  if (!FOOTNOTE_DEF_ANY.test(line)) return false;
  if (silent) return true;
  let next = startLine + 1;
  while (next < endLine) {
    if (state.isEmpty(next)) {
      // A blank line continues the definition only if an indented line follows.
      let after = next + 1;
      while (after < endLine && state.isEmpty(after)) after++;
      if (after < endLine && state.sCount[after] - state.blkIndent >= 4) {
        next = after;
        continue;
      }
      break;
    }
    if (state.sCount[next] - state.blkIndent < 4) break;
    next++;
  }
  const raw = state.getLines(startLine, next, state.blkIndent, false);
  const valid = FOOTNOTE_DEF_VALID.exec(line);
  if (!valid || !isAllowedFootnoteLabel(valid[1])) {
    const token = state.push("oa_footnote_invalid", "", 0);
    token.map = [startLine, next];
    token.content = raw;
    token.block = true;
    state.line = next;
    return true;
  }
  const label = valid[1];
  const firstRemainder = line.slice(valid[0].length);
  const bodyLines = [firstRemainder];
  for (let ln = startLine + 1; ln < next; ln++) {
    if (state.isEmpty(ln)) {
      bodyLines.push("");
    } else {
      const lStart = state.bMarks[ln] + state.blkIndent;
      bodyLines.push(
        dedentFootnoteLine(state.src.slice(lStart, state.eMarks[ln])),
      );
    }
  }
  const token = state.push("oa_footnote_def", "", 0);
  token.map = [startLine, next];
  token.content = bodyLines.join("\n");
  token.meta = { label };
  token.block = true;
  state.line = next;
  return true;
}

function footnoteRefRule(state: StateInline, silent: boolean): boolean {
  if (state.src.charCodeAt(state.pos) !== 0x5b /* [ */) return false;
  if (state.src.charCodeAt(state.pos + 1) !== 0x5e /* ^ */) return false;
  const m = FOOTNOTE_REF_INLINE_RE.exec(state.src.slice(state.pos));
  if (!m) return false;
  if (!silent) {
    const token = state.push("oa_footnote_ref", "", 0);
    token.content = m[0];
    token.meta = { label: m[1] };
  }
  state.pos += m[0].length;
  return true;
}

const md = MarkdownIt("commonmark", { html: true, linkify: true }).enable([
  "strikethrough",
  "table",
  "linkify",
]);
// GFM extended autolink literals: http(s), mailto emails, and www. domains.
// Disable fuzzyLink/fuzzyIP so filenames like README.md never autolink, and
// drop ftp: so only safe http(s)/mailto schemes linkify.
md.linkify.set({ fuzzyLink: false, fuzzyIP: false, fuzzyEmail: true });
md.linkify.add("ftp:", null);
md.linkify.add("www.", {
  validate(text, pos) {
    if (pos >= 5 && /[A-Za-z0-9._-]/.test(text[pos - 5] ?? "")) return 0;
    const tail = text.slice(pos);
    const m = /^([a-zA-Z0-9-]+\.)+[a-zA-Z]{2,}(?:[:/?#][^\s<>"'`\]})]*)?/.exec(
      tail,
    );
    if (!m) return 0;
    return m[0].replace(/[?!.,:*_~]+$/, "").length;
  },
  normalize(match) {
    match.url = `https://${match.url}`;
  },
});
// markdown-it silently refuses javascript: and data: links; accept every href
// here so rewriteInline sees it and reports the link it keeps as plain text.
md.validateLink = () => true;
md.block.ruler.before("reference", "oa_footnote_def", footnoteDefRule, {
  alt: ["paragraph", "reference"],
});
md.inline.ruler.after("escape", "oa_footnote_ref", footnoteRefRule);
const TokenCtor = new md.core.State("", md, {}).Token;

function textToken(content: string, level: number): Token {
  const t = new TokenCtor("text", "", 0);
  t.content = content;
  t.level = level;
  return t;
}

function emptyParagraphTokens(level: number, map: Token["map"]): Token[] {
  const open = new TokenCtor("paragraph_open", "p", 1);
  open.level = level;
  open.block = true;
  open.map = map;
  const inline = new TokenCtor("inline", "", 0);
  inline.level = level + 1;
  inline.block = true;
  inline.content = "";
  inline.map = map;
  inline.children = [];
  const close = new TokenCtor("paragraph_close", "p", -1);
  close.level = level;
  close.block = true;
  return [open, inline, close];
}

// Plain-text paragraphs, one per non-blank line, at the given block level.
function plainParagraphs(text: string, level: number, map: Token["map"]) {
  const out: Token[] = [];
  for (const raw of text.split("\n")) {
    // Leading spaces would read back as an indented code block.
    const line = raw.trim();
    if (line === "") continue;
    const open = new TokenCtor("paragraph_open", "p", 1);
    open.level = level;
    open.block = true;
    open.map = map;
    const inline = new TokenCtor("inline", "", 0);
    inline.level = level + 1;
    inline.block = true;
    inline.content = line;
    inline.map = map;
    inline.children = [textToken(line, 0)];
    const close = new TokenCtor("paragraph_close", "p", -1);
    close.level = level;
    close.block = true;
    out.push(open, inline, close);
  }
  return out;
}

function lineOf(token: Token, lineOffset = 0): number | null {
  return token.map ? token.map[0] + 1 + lineOffset : null;
}

function parseCellAlign(token: Token): TableAlign | null {
  const style = token.attrGet("style") ?? "";
  if (style.includes("center")) return "center";
  if (style.includes("right")) return "right";
  if (style.includes("left")) return "left";
  return null;
}

interface InlineRewriteOpts {
  inHeading: boolean;
  inTableCell: boolean;
  definedFootnotes: ReadonlySet<string>;
  lineOffset: number;
}

function rewriteInline(
  inline: Token,
  changes: ImportChange[],
  opts: InlineRewriteOpts,
): void {
  const children = inline.children;
  if (!children) return;
  const line = lineOf(inline, opts.lineOffset);
  let dropClose = false;
  // A hard break at the very end of a block means nothing: drop it.
  while (children.at(-1)?.type === "hardbreak") children.pop();
  inline.children = children.flatMap((child) => {
    if (child.type === "link_open") {
      const href = child.attrGet("href") ?? "";
      if (
        !isAllowedHref(href) ||
        !isAllowedTitle(child.attrGet("title") ?? null)
      ) {
        changes.push({ kind: "link", line, text: short(href) });
        dropClose = true;
        return [];
      }
    }
    if (child.type === "link_close" && dropClose) {
      dropClose = false;
      return [];
    }
    if (child.type === "oa_footnote_ref") {
      const label = String(child.meta?.label ?? "");
      if (!opts.inHeading && opts.definedFootnotes.has(label)) {
        const ref = new TokenCtor("footnote_ref", "", 0);
        ref.level = child.level;
        ref.meta = { label };
        return [ref];
      }
      return [textToken(child.content, child.level)];
    }
    return [rewriteChild(child)];
  });

  function rewriteChild(child: Token): Token {
    if (child.type === "html_inline") {
      // Inside GFM table cells, <br> / <br/> represents an inline line break.
      if (opts.inTableCell && HTML_BR_RE.test(child.content)) {
        const br = new TokenCtor("hardbreak", "br", 0);
        br.level = child.level;
        return br;
      }
      changes.push({ kind: "html", line, text: short(child.content) });
      return textToken(child.content, child.level);
    }
    if (child.type === "image") {
      const src = child.attrGet("src") ?? "";
      const title = child.attrGet("title");
      const source = `![${child.content}](${src}${title ? ` "${title}"` : ""})`;
      changes.push({ kind: "image", line, text: short(source) });
      return textToken(source, child.level);
    }
    // A heading is one line: a break in a (setext) heading becomes a space.
    if (child.type === "hardbreak" && opts.inHeading) {
      changes.push({
        kind: "heading_break",
        line,
        text: short(inline.content),
      });
      return textToken(" ", child.level);
    }
    return child;
  }
}

function matchingClose(tokens: Token[], open: number): number {
  const closeType = tokens[open].type.replace(/_open$/, "_close");
  for (let i = open + 1; i < tokens.length; i++) {
    if (tokens[i].type === closeType && tokens[i].level === tokens[open].level)
      return i;
  }
  return tokens.length - 1;
}

const DOC_IMAGE_SCHEME = "oa-doc-image://";
const DOC_IMAGE_SRC_RE = /^oa-doc-image:\/\/([\w-]{1,64})$/;

function imageTokenAttrs(
  img: Token,
  caption: string | null,
): Record<string, unknown> | null {
  if (img.type !== "image") return null;
  const rawSrc = img.attrGet("src") ?? "";
  const alt = cleanDocImageText(
    (img.children ?? []).map((c) => c.content).join(""),
  );
  const titleCaption = cleanDocImageText(img.attrGet("title"));
  const finalCaption = caption ?? titleCaption;
  const internal = DOC_IMAGE_SRC_RE.exec(rawSrc);
  if (internal) {
    return {
      imageId: internal[1],
      src: null,
      alt,
      caption: finalCaption,
    };
  }
  if (isAllowedExternalImageUrl(rawSrc)) {
    return {
      imageId: null,
      src: rawSrc,
      alt,
      caption: finalCaption,
    };
  }
  return null;
}

/**
 * Extract caption text from a line of inline tokens that is exactly `*caption*`
 * (plain text and inline code only, matching `#4400` Slice 2).
 */
function parseCaptionLine(lineTokens: Token[]): string | null | undefined {
  if (
    lineTokens.length < 3 ||
    lineTokens[0]?.type !== "em_open" ||
    lineTokens[lineTokens.length - 1]?.type !== "em_close"
  ) {
    return undefined;
  }
  const inner = lineTokens.slice(1, -1);
  if (inner.some((c) => c.type !== "text" && c.type !== "code_inline")) {
    return undefined;
  }
  return cleanDocImageText(inner.map((c) => c.content).join(""));
}

function cloneMarkToken(tok: Token): Token {
  const copy = new TokenCtor(tok.type, tok.tag, tok.nesting);
  copy.level = tok.level;
  copy.attrs = tok.attrs ? tok.attrs.map(([k, v]) => [k, v]) : null;
  copy.meta = tok.meta ? { ...tok.meta } : null;
  return copy;
}

function closingMarkToken(open: Token): Token {
  const closeType = open.type.replace(/_open$/, "_close");
  const close = new TokenCtor(closeType, open.tag, -1);
  close.level = open.level;
  return close;
}

/**
 * Split a paragraph's inline tokens into blocks whenever one or more valid
 * `docImage` tokens (`oa-doc-image://<id>` or safe external `https://` URL)
 * appear — whether standalone, followed by a `*caption*` line, or inline with
 * surrounding text (#4400, #6161). Returns `null` when no token produces a
 * `docImage` node.
 */
function splitParagraphDocImages(
  openTok: Token,
  inlineTok: Token,
  closeTok: Token,
  changes: ImportChange[],
  definedFootnotes: ReadonlySet<string>,
  lineOffset: number,
): Token[] | null {
  const kids = inlineTok.children ?? [];
  if (
    !kids.some((k) => k.type === "image" && imageTokenAttrs(k, null) !== null)
  )
    return null;

  const out: Token[] = [];
  let hasImageNode = false;
  let pending: Token[] = [];
  const openMarks: Token[] = [];
  let trimNextLeadingWs = false;

  const hasVisibleContent = (tokens: Token[]): boolean => {
    for (const t of tokens) {
      if (t.type === "text") {
        if (t.content.trim() !== "") return true;
      } else if (
        t.type === "code_inline" ||
        t.type === "html_inline" ||
        t.type === "image" ||
        t.type === "oa_footnote_ref" ||
        t.type === "footnote_ref"
      ) {
        return true;
      }
    }
    return false;
  };

  const flushParagraph = () => {
    // Strip trailing softbreak/hardbreak right before a split-out image block.
    while (
      pending.length > 0 &&
      (pending[pending.length - 1]?.type === "softbreak" ||
        pending[pending.length - 1]?.type === "hardbreak")
    ) {
      pending.pop();
    }
    // Trim trailing spaces on the last text token before a split-out image.
    for (let k = pending.length - 1; k >= 0; k--) {
      const tok = pending[k];
      if (!tok) break;
      if (tok.type === "text") {
        tok.content = tok.content.replace(/[ \t]+$/, "");
        if (tok.content === "") {
          pending.splice(k, 1);
          continue;
        }
        break;
      }
      if (tok.nesting === 1 || tok.nesting === -1) continue;
      break;
    }

    const withCloses = [
      ...pending,
      ...[...openMarks].reverse().map(closingMarkToken),
    ];
    pending = [];
    if (!hasVisibleContent(withCloses)) return;

    // Trim leading whitespace on the first text token of a split paragraph.
    for (let k = 0; k < withCloses.length; k++) {
      const tok = withCloses[k];
      if (!tok) break;
      if (tok.type === "softbreak" || tok.type === "hardbreak") {
        withCloses.splice(k, 1);
        k--;
        continue;
      }
      if (tok.type === "text") {
        tok.content = tok.content.replace(/^[ \t]+/, "");
        if (tok.content === "") {
          withCloses.splice(k, 1);
          k--;
          continue;
        }
        break;
      }
      if (tok.nesting === 1 || tok.nesting === -1) continue;
      break;
    }
    if (!hasVisibleContent(withCloses)) return;

    const pOpen = new TokenCtor("paragraph_open", "p", 1);
    pOpen.level = openTok.level;
    pOpen.block = true;
    pOpen.map = openTok.map;
    const pInline = new TokenCtor("inline", "", 0);
    pInline.level = inlineTok.level;
    pInline.block = true;
    pInline.map = inlineTok.map;
    pInline.content = withCloses.map((t) => t.content).join("");
    pInline.children = withCloses;
    rewriteInline(pInline, changes, {
      inHeading: false,
      inTableCell: false,
      definedFootnotes,
      lineOffset,
    });
    const pClose = new TokenCtor("paragraph_close", "p", -1);
    pClose.level = closeTok.level;
    pClose.block = true;
    out.push(pOpen, pInline, pClose);
  };

  /**
   * When `img` at index `idx` is alone on its line (preceded by start/break and
   * followed by `softbreak` + `*caption*` to end-of-line), consume the caption.
   */
  const tryConsumeCaption = (
    idx: number,
  ): { caption: string | null; skipTo: number } => {
    const prev = idx > 0 ? kids[idx - 1] : null;
    const atLineStart =
      prev === null || prev.type === "softbreak" || prev.type === "hardbreak";
    if (!atLineStart || openMarks.length > 0)
      return { caption: null, skipTo: idx };
    if (kids[idx + 1]?.type !== "softbreak")
      return { caption: null, skipTo: idx };
    // Collect tokens on the next line up to the next break or end.
    let end = idx + 2;
    while (
      end < kids.length &&
      kids[end]?.type !== "softbreak" &&
      kids[end]?.type !== "hardbreak"
    ) {
      end++;
    }
    const lineTokens = kids.slice(idx + 2, end);
    const parsedCaption = parseCaptionLine(lineTokens);
    if (parsedCaption === undefined) return { caption: null, skipTo: idx };
    return { caption: parsedCaption, skipTo: end - 1 };
  };

  for (let idx = 0; idx < kids.length; idx++) {
    const child = kids[idx];
    if (!child) continue;

    if (child.type === "image") {
      const { caption, skipTo } = tryConsumeCaption(idx);
      const attrs = imageTokenAttrs(child, caption);
      if (attrs) {
        hasImageNode = true;
        flushParagraph();
        const node = new TokenCtor("doc_image", "", 0);
        node.block = true;
        node.level = openTok.level;
        node.map = openTok.map;
        node.meta = attrs;
        out.push(node);
        // Re-open any active inline marks for text following the image.
        pending = openMarks.map(cloneMarkToken);
        trimNextLeadingWs = true;
        idx = skipTo;
        continue;
      }
    }

    if (trimNextLeadingWs) {
      if (child.type === "softbreak" || child.type === "hardbreak") {
        trimNextLeadingWs = false;
        continue;
      }
      if (child.type === "text") {
        const trimmed = child.content.replace(/^[ \t]+/, "");
        trimNextLeadingWs = false;
        if (trimmed === "") continue;
        const copy = textToken(trimmed, child.level);
        pending.push(copy);
        continue;
      }
      if (child.nesting === 0) trimNextLeadingWs = false;
    }

    if (child.nesting === 1) {
      openMarks.push(child);
      pending.push(cloneMarkToken(child));
    } else if (child.nesting === -1) {
      openMarks.pop();
      pending.push(child);
    } else {
      pending.push(child);
    }
  }

  if (!hasImageNode) return null;
  flushParagraph();
  return out;
}

/**
 * If a blockquote begins with a GitHub-style alert tag (`[!NOTE]`, `[!TIP]`,
 * `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`), strip the tag from the first
 * paragraph and return the alert type + whether the first paragraph was tag-only.
 */
function extractBlockquoteAlert(
  tokens: Token[],
  openIdx: number,
): { alert: string; dropFirstParagraph: boolean } | null {
  const pOpen = tokens[openIdx + 1];
  const inline = tokens[openIdx + 2];
  const pClose = tokens[openIdx + 3];
  if (
    pOpen?.type !== "paragraph_open" ||
    inline?.type !== "inline" ||
    pClose?.type !== "paragraph_close"
  ) {
    return null;
  }
  const children = inline.children ?? [];
  if (children.length === 0) return null;
  // Match raw source so an escaped "\[!NOTE]" stays a normal blockquote.
  const firstRawLine = inline.content.split("\n", 1)[0] ?? "";
  const match = ALERT_MARKER_RE.exec(firstRawLine);
  if (!match) return null;
  let breakIdx = children.length;
  for (let k = 0; k < children.length; k++) {
    if (children[k].type === "softbreak" || children[k].type === "hardbreak") {
      breakIdx = k;
      break;
    }
  }
  const alert = match[1].toLowerCase();
  if (!isAllowedAlertType(alert) || alert === null) return null;

  if (breakIdx < children.length) {
    inline.children = children.slice(breakIdx + 1);
    const nl = inline.content.indexOf("\n");
    inline.content = nl >= 0 ? inline.content.slice(nl + 1) : "";
    return { alert, dropFirstParagraph: false };
  }
  // Tag was the entire first paragraph.
  const nextTok = tokens[openIdx + 4];
  const hasMoreBlocks =
    nextTok !== undefined && nextTok.type !== "blockquote_close";
  if (hasMoreBlocks) {
    return { alert, dropFirstParagraph: true };
  }
  inline.children = [];
  inline.content = "";
  return { alert, dropFirstParagraph: false };
}

const TABLE_NO_HEADER_MARKER = "<!-- oa:table-no-header -->";

function rewriteTable(
  tokens: Token[],
  openIdx: number,
  closeIdx: number,
  changes: ImportChange[],
  definedFootnotes: ReadonlySet<string>,
  lineOffset: number,
  headerless = false,
): Token[] {
  const out: Token[] = [tokens[openIdx]];
  for (let j = openIdx + 1; j < closeIdx; j++) {
    const tok = tokens[j];
    if (
      tok.type === "thead_open" ||
      tok.type === "thead_close" ||
      tok.type === "tbody_open" ||
      tok.type === "tbody_close"
    ) {
      continue;
    }
    if (tok.type === "th_open" || tok.type === "td_open") {
      const cellOpen =
        headerless && tok.type === "th_open"
          ? Object.assign(new TokenCtor("td_open", "td", 1), {
              level: tok.level,
              block: tok.block,
              map: tok.map,
              attrs: tok.attrs,
            })
          : tok;
      cellOpen.meta = { textAlign: parseCellAlign(tok) };
      out.push(cellOpen);
      const next = tokens[j + 1];
      if (next?.type === "inline") {
        rewriteInline(next, changes, {
          inHeading: false,
          inTableCell: true,
          definedFootnotes,
          lineOffset,
        });
        const pOpen = new TokenCtor("paragraph_open", "p", 1);
        pOpen.level = tok.level + 1;
        pOpen.block = true;
        pOpen.map = next.map;
        const pClose = new TokenCtor("paragraph_close", "p", -1);
        pClose.level = tok.level + 1;
        pClose.block = true;
        out.push(pOpen, next, pClose);
        j++;
      } else {
        out.push(...emptyParagraphTokens(tok.level + 1, tok.map));
      }
      continue;
    }
    if (headerless && tok.type === "th_close") {
      const cellClose = new TokenCtor("td_close", "td", -1);
      cellClose.level = tok.level;
      cellClose.block = tok.block;
      out.push(cellClose);
      continue;
    }
    out.push(tok);
  }
  out.push(tokens[closeIdx]);
  return out;
}

function rewriteBlocks(
  tokens: Token[],
  changes: ImportChange[],
  definedFootnotes: ReadonlySet<string>,
  inFootnote: boolean,
  lineOffset: number,
): Token[] {
  const out: Token[] = [];
  // Track enclosing container blocks so docImage is promoted wherever the
  // schema permits a block image (doc root, blockquote, and list/task items;
  // when a list/task item starts directly with a docImage, prepend an empty
  // paragraph so `paragraph block*` remains schema-valid).
  const containerStack: { kind: string; childCount: number }[] = [];
  const bumpChild = () => {
    const top = containerStack[containerStack.length - 1];
    if (top) top.childCount++;
  };
  const canPlaceDocImage = (): boolean => {
    if (inFootnote) return false;
    const top = containerStack[containerStack.length - 1];
    if (!top) return true; // doc root
    return top.kind === "blockquote" || top.kind === "list_item";
  };

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (
      t.type === "blockquote_close" ||
      t.type === "list_item_close" ||
      t.type === "task_item_close"
    ) {
      containerStack.pop();
      out.push(t);
      continue;
    }
    if (t.type === "list_item_open" || t.type === "task_item_open") {
      bumpChild();
      containerStack.push({ kind: "list_item", childCount: 0 });
      out.push(t);
      continue;
    }
    const splitImages =
      t.type === "paragraph_open" &&
      tokens[i + 1]?.type === "inline" &&
      tokens[i + 2]?.type === "paragraph_close" &&
      canPlaceDocImage()
        ? splitParagraphDocImages(
            t,
            tokens[i + 1],
            tokens[i + 2],
            changes,
            definedFootnotes,
            lineOffset,
          )
        : null;
    if (splitImages) {
      const top = containerStack[containerStack.length - 1];
      if (
        top?.kind === "list_item" &&
        top.childCount === 0 &&
        splitImages[0]?.type !== "paragraph_open"
      ) {
        out.push(...emptyParagraphTokens(t.level, t.map));
      }
      bumpChild();
      out.push(...splitImages);
      i += 2;
    } else if (
      t.type === "html_block" &&
      t.content.trim() === TABLE_NO_HEADER_MARKER &&
      tokens[i + 1]?.type === "table_open" &&
      tokens[i + 1].level === t.level
    ) {
      bumpChild();
      const tableIdx = i + 1;
      const close = matchingClose(tokens, tableIdx);
      out.push(
        ...rewriteTable(
          tokens,
          tableIdx,
          close,
          changes,
          definedFootnotes,
          lineOffset,
          true,
        ),
      );
      i = close;
    } else if (t.type === "html_block") {
      bumpChild();
      changes.push({
        kind: "html",
        line: lineOf(t, lineOffset),
        text: short(t.content),
      });
      out.push(...plainParagraphs(t.content, t.level, t.map));
    } else if (t.type === "oa_footnote_invalid") {
      bumpChild();
      changes.push({
        kind: "footnote",
        line: lineOf(t, lineOffset),
        text: short(t.content),
      });
      out.push(...plainParagraphs(t.content, t.level, t.map));
    } else if (t.type === "oa_footnote_def") {
      bumpChild();
      const label = String(t.meta?.label ?? "1");
      if (inFootnote || !isAllowedFootnoteLabel(label)) {
        changes.push({
          kind: "footnote",
          line: lineOf(t, lineOffset),
          text: short(t.content),
        });
        out.push(...plainParagraphs(t.content, t.level, t.map));
      } else {
        const innerRaw = t.content.trim()
          ? md.parse(t.content, {})
          : emptyParagraphTokens(0, t.map);
        markTaskLists(innerRaw);
        const inner = rewriteBlocks(
          innerRaw,
          changes,
          definedFootnotes,
          true,
          lineOffset,
        );
        const body = inner.length > 0 ? inner : emptyParagraphTokens(0, t.map);
        const open = new TokenCtor("footnote_def_open", "div", 1);
        open.block = true;
        open.level = t.level;
        open.map = t.map;
        open.meta = { label };
        const close = new TokenCtor("footnote_def_close", "div", -1);
        close.block = true;
        close.level = t.level;
        out.push(open, ...body, close);
      }
    } else if (
      t.type === "fence" &&
      !isAllowedLanguage(t.info.trim() || null)
    ) {
      bumpChild();
      changes.push({
        kind: "code_language",
        line: lineOf(t, lineOffset),
        text: short(t.info),
      });
      t.info = "";
      out.push(t);
    } else if (t.type === "table_open") {
      bumpChild();
      const close = matchingClose(tokens, i);
      out.push(
        ...rewriteTable(
          tokens,
          i,
          close,
          changes,
          definedFootnotes,
          lineOffset,
        ),
      );
      i = close;
    } else if (t.type === "blockquote_open") {
      bumpChild();
      containerStack.push({ kind: "blockquote", childCount: 0 });
      const alertInfo = extractBlockquoteAlert(tokens, i);
      if (alertInfo) {
        t.meta = { alert: alertInfo.alert };
        out.push(t);
        if (alertInfo.dropFirstParagraph) {
          i += 3;
        }
      } else {
        out.push(t);
      }
    } else {
      if (
        t.type === "paragraph_open" ||
        t.type === "heading_open" ||
        t.type === "fence" ||
        t.type === "code_block" ||
        t.type === "hr" ||
        t.type === "bullet_list_open" ||
        t.type === "ordered_list_open"
      ) {
        bumpChild();
      }
      if (t.type === "inline") {
        rewriteInline(t, changes, {
          inHeading: tokens[i - 1]?.type === "heading_open",
          inTableCell: false,
          definedFootnotes,
          lineOffset,
        });
      }
      out.push(t);
    }
  }
  return out;
}

// GitHub task lists: items starting with "[ ]" or "[x]" inside bullet or
// ordered lists. Pure bullet task lists become `taskList`; mixed bullet lists
// stay `bulletList` and ordered lists with task items stay `orderedList`
// (preserving numbering) containing both `taskItem` and `listItem` children.
function markTaskLists(tokens: Token[]): void {
  for (let i = 0; i < tokens.length; i++) {
    const isBullet = tokens[i].type === "bullet_list_open";
    const isOrdered = tokens[i].type === "ordered_list_open";
    if (!isBullet && !isOrdered) continue;
    const close = matchingClose(tokens, i);
    const items: {
      open: number;
      close: number;
      isTask: boolean;
      checked: boolean;
    }[] = [];
    let matched = 0;
    for (let k = i + 1; k < close; k++) {
      const item = tokens[k];
      if (item.type !== "list_item_open" || item.level !== tokens[i].level + 1)
        continue;
      const inline = tokens[k + 2];
      const first = inline?.children?.[0];
      // Match the source, not the text: "\[ \] x" is an escaped plain item.
      const m =
        tokens[k + 1]?.type === "paragraph_open" &&
        first?.type === "text" &&
        TASK_PREFIX.test(first.content)
          ? TASK_PREFIX.exec(inline.content)
          : null;
      if (m) matched++;
      items.push({
        open: k,
        close: matchingClose(tokens, k),
        isTask: !!m,
        checked: m?.[1] !== " " && !!m,
      });
    }
    if (matched === 0) continue;
    if (isBullet && matched === items.length) {
      tokens[i].type = "task_list_open";
      tokens[close].type = "task_list_close";
    }
    for (const item of items) {
      if (!item.isTask) continue;
      tokens[item.open].type = "task_item_open";
      tokens[item.open].meta = { checked: item.checked };
      tokens[item.close].type = "task_item_close";
      const inline = tokens[item.open + 2];
      const first = inline.children?.[0];
      if (first) first.content = first.content.replace(TASK_PREFIX, "");
      inline.content = inline.content.replace(TASK_PREFIX, "");
    }
  }
}

function tokenize(
  source: string,
  changes: ImportChange[],
  lineOffset: number,
): Token[] {
  const raw = md.parse(source, {});
  const definedFootnotes = new Set<string>();
  for (const t of raw) {
    if (t.type === "oa_footnote_def" && isAllowedFootnoteLabel(t.meta?.label)) {
      definedFootnotes.add(t.meta.label);
    }
  }
  markTaskLists(raw);
  return rewriteBlocks(raw, changes, definedFootnotes, false, lineOffset);
}

function parserFor(
  changes: ImportChange[],
  lineOffset: number,
): MarkdownParser {
  const tokenizer = {
    parse: (source: string) => tokenize(source, changes, lineOffset),
  } as unknown as MarkdownIt;
  return new MarkdownParser(docSchema, tokenizer, {
    blockquote: {
      block: "blockquote",
      getAttrs: (tok) => ({
        alert: isAllowedAlertType(tok.meta?.alert) ? tok.meta.alert : null,
      }),
    },
    paragraph: { block: "paragraph" },
    list_item: { block: "listItem" },
    bullet_list: { block: "bulletList" },
    ordered_list: {
      block: "orderedList",
      getAttrs: (tok) => ({ start: Number(tok.attrGet("start") ?? 1) || 1 }),
    },
    task_list: { block: "taskList" },
    task_item: {
      block: "taskItem",
      getAttrs: (tok) => ({ checked: tok.meta?.checked === true }),
    },
    table: { block: "table" },
    tr: { block: "tableRow" },
    th: {
      block: "tableHeader",
      getAttrs: (tok) => ({
        colspan: 1,
        rowspan: 1,
        colwidth: null,
        textAlign: isAllowedTableAlign(tok.meta?.textAlign)
          ? tok.meta.textAlign
          : null,
      }),
    },
    td: {
      block: "tableCell",
      getAttrs: (tok) => ({
        colspan: 1,
        rowspan: 1,
        colwidth: null,
        textAlign: isAllowedTableAlign(tok.meta?.textAlign)
          ? tok.meta.textAlign
          : null,
      }),
    },
    footnote_def: {
      block: "footnoteDef",
      getAttrs: (tok) => ({ label: String(tok.meta?.label ?? "1") }),
    },
    footnote_ref: {
      node: "footnoteRef",
      getAttrs: (tok) => ({ label: String(tok.meta?.label ?? "1") }),
    },
    heading: {
      block: "heading",
      getAttrs: (tok) => ({ level: Number(tok.tag.slice(1)) }),
    },
    code_block: { block: "codeBlock", noCloseToken: true },
    fence: {
      block: "codeBlock",
      getAttrs: (tok) => ({ language: tok.info.trim() || null }),
      noCloseToken: true,
    },
    doc_image: {
      node: "docImage",
      getAttrs: (tok) => ({ ...(tok.meta as Record<string, unknown>) }),
    },
    hr: { node: "horizontalRule" },
    hardbreak: { node: "hardBreak" },
    em: { mark: "italic" },
    strong: { mark: "bold" },
    s: { mark: "strike" },
    link: {
      mark: "link",
      getAttrs: (tok) => ({
        href: tok.attrGet("href") ?? "",
        title: tok.attrGet("title") || null,
      }),
    },
    code_inline: { mark: "code", noCloseToken: true },
  });
}

/**
 * Markdown to a doc. Raw HTML and unsupported schemes become plain text, and
 * `changes` lists each such spot. Leading YAML frontmatter is hidden from the
 * body and preserved in `doc.attrs.frontmatter` for lossless `.md` export
 * (#6161) unless `opts.frontmatter === false`.
 */
export function markdownToDoc(
  source: string,
  opts?: MarkdownToDocOptions,
): MarkdownImport {
  const changes: ImportChange[] = [];
  const normalized = source.replace(/\r\n?/g, "\n");
  const extract = opts?.frontmatter !== false;
  const fm = extract
    ? extractFrontmatter(normalized)
    : { frontmatter: null, body: normalized, lineOffset: 0 };
  let validFm: string | null = null;
  let body = normalized;
  let lineOffset = 0;
  if (fm.frontmatter !== null) {
    // Always strip detected YAML frontmatter from the visible body so oversized
    // frontmatter never leaks as a horizontal rule + raw YAML paragraphs.
    body = fm.body;
    lineOffset = fm.lineOffset;
    if (isAllowedFrontmatter(fm.frontmatter)) {
      validFm = fm.frontmatter;
    } else {
      changes.push({
        kind: "frontmatter",
        line: 1,
        text: short(fm.frontmatter),
      });
    }
  }

  // toDocNode rebuilds the doc: a break carries no marks.
  const parsed = parserFor(changes, lineOffset).parse(body);
  const withFm =
    validFm !== null
      ? docSchema.topNodeType.create({ frontmatter: validFm }, parsed.content)
      : parsed;
  const doc = toDocNode(withFm);
  const frontmatterMeta = validFm !== null ? parseFrontmatterMeta(validFm) : {};
  return {
    doc,
    json: doc.toJSON() as DocJSON,
    changes,
    frontmatter: validFm,
    frontmatterMeta,
  };
}

type ListName = "bulletList" | "taskList" | "orderedList";

// Two lists of the same kind in a row would merge on re-import unless their
// markers differ, so alternate the marker.
// Computed once per parent and kind set: each list's place in its run.
const flips = new WeakMap<PMNode, Map<string, boolean[]>>();

function alternate(parent: PMNode, index: number, kinds: ListName[]): boolean {
  let byKinds = flips.get(parent);
  if (!byKinds) {
    byKinds = new Map();
    flips.set(parent, byKinds);
  }
  const key = kinds.join(",");
  let list = byKinds.get(key);
  if (!list) {
    list = [];
    let flip = false;
    for (let i = 0; i < parent.childCount; i++) {
      flip = kinds.includes(parent.child(i).type.name as ListName)
        ? !flip
        : false;
      // flip is now whether list i is an odd step after the run's start.
      list.push(flip);
    }
    byKinds.set(key, list);
  }
  // Run start: flip=true after the first list means index 0 of run is false.
  return index > 0 ? (list[index - 1] ?? false) : false;
}

const BULLETS: ListName[] = ["bulletList", "taskList"];

function renderBulletLike(
  state: MarkdownSerializerState,
  node: PMNode,
  parent: PMNode,
  index: number,
) {
  const bullet = alternate(parent, index, BULLETS) ? "*" : "-";
  state.renderList(node, "  ", () => `${bullet} `);
}

// atBlockStart is read at runtime but missing from the types.
const lineStart = (state: unknown) => state as { atBlockStart: boolean };

const marks = defaultMarkdownSerializer.marks;

function renderSmartChip(
  state: MarkdownSerializerState,
  node: PMNode,
  inTableCell: boolean,
) {
  const escPipe = (s: string) => (inTableCell ? s.replace(/\|/g, "\\|") : s);
  const attrs = node.attrs as Record<string, unknown>;
  const kind = attrs.kind;
  const label = typeof attrs.label === "string" ? attrs.label.trim() : "";
  if (kind === "agent") {
    const name = cleanChipMentionName(
      label || (typeof attrs.agentKey === "string" ? attrs.agentKey : "Agent"),
    );
    state.text(escPipe(`@${escapeMarkdownText(name || "Agent")}`), false);
    return;
  }
  if (kind === "person") {
    const name = cleanChipMentionName(
      label || (typeof attrs.handle === "string" ? attrs.handle : "Person"),
    );
    state.text(escPipe(`@${escapeMarkdownText(name || "Person")}`), false);
    return;
  }
  if (kind === "artifact") {
    const rawTitle =
      label ||
      (typeof attrs.artifactId === "string" ? attrs.artifactId : "Artifact");
    const safeTitle = escPipe(escapeMarkdownText(rawTitle));
    const artifactId =
      typeof attrs.artifactId === "string" &&
      isAllowedArtifactId(attrs.artifactId)
        ? attrs.artifactId
        : null;
    if (artifactId) {
      state.text(`[${safeTitle}](/a/${encodeURIComponent(artifactId)})`, false);
    } else {
      state.text(rawTitle, true);
    }
    return;
  }
  if (kind === "date") {
    if (typeof attrs.date === "string" && isAllowedIsoDate(attrs.date)) {
      state.text(attrs.date, false);
      return;
    }
    if (label) state.text(label, true);
    return;
  }
  if (label) state.text(label, true);
}

/**
 * CommonMark §6.1 code-span delimiter: choose a backtick fence longer than any
 * run in `text`, and pad with a single space on each side whenever `text`
 * contains backticks or has both a leading and trailing space around non-space
 * content (so CommonMark strips our padding instead of the content's spaces).
 */
function codeSpanFence(parent: PMNode, index: number, side: -1 | 1): string {
  const codeMark = docSchema.marks.code;
  let start = side < 0 ? index : index - 1;
  let end = start;
  while (
    start > 0 &&
    parent.child(start - 1).isText &&
    codeMark.isInSet(parent.child(start - 1).marks)
  ) {
    start--;
  }
  while (
    end + 1 < parent.childCount &&
    parent.child(end + 1).isText &&
    codeMark.isInSet(parent.child(end + 1).marks)
  ) {
    end++;
  }
  let text = "";
  for (let i = start; i <= end; i++) {
    const child = parent.child(i);
    if (child.isText) text += child.text ?? "";
  }
  const ticks = /`+/g;
  let len = 0;
  let m: RegExpExecArray | null = ticks.exec(text);
  while (m !== null) {
    len = Math.max(len, m[0].length);
    m = ticks.exec(text);
  }
  const needsBoundaryPad =
    len > 0 ||
    (text.length >= 2 &&
      text.startsWith(" ") &&
      text.endsWith(" ") &&
      /[^ ]/.test(text));
  const fence = "`".repeat(len + 1);
  if (!needsBoundaryPad) return fence;
  return side < 0 ? `${fence} ` : ` ${fence}`;
}

const commonMarks = {
  link: marks.link,
  bold: marks.strong,
  italic: marks.em,
  strike: {
    open: "~~",
    close: "~~",
    mixable: true,
    expelEnclosingWhitespace: true,
  },
  code: {
    open(
      _state: MarkdownSerializerState,
      _mark: unknown,
      parent: PMNode,
      index: number,
    ) {
      return codeSpanFence(parent, index, -1);
    },
    close(
      _state: MarkdownSerializerState,
      _mark: unknown,
      parent: PMNode,
      index: number,
    ) {
      return codeSpanFence(parent, index, 1);
    },
    escape: false,
  },
  suggestionInsert: {
    open: "",
    close: "",
    mixable: true,
  },
  suggestionDelete: {
    open: "",
    close: "",
    mixable: true,
  },
};

// Dedicated inline serializer for GFM table cells: escapes "|" in both prose,
// links/titles, and code spans, uses `<br>` for line breaks, and keeps cell
// content single-line.
const cellSerializer = new MarkdownSerializer(
  {
    paragraph(state, node, _parent, index) {
      if (index > 0) state.write("<br>");
      state.renderInline(node);
    },
    hardBreak(state, node, parent, index) {
      for (let i = index + 1; i < parent.childCount; i++) {
        const sib = parent.child(i);
        if (sib.type !== node.type && !(sib.isText && !sib.text?.trim())) {
          state.write("<br>");
          return;
        }
      }
    },
    footnoteRef(state, node) {
      state.text(`[^${String(node.attrs.label ?? "1")}]`, false);
    },
    smartChip(state, node) {
      renderSmartChip(state, node, true);
    },
    text(state, node, parent, index) {
      const text = node.text ?? "";
      const next =
        index + 1 < parent.childCount ? parent.child(index + 1) : null;
      const link = docSchema.marks.link;
      const inAutolink = (state as unknown as { inAutolink?: boolean })
        .inAutolink;
      if (docSchema.marks.code.isInSet(node.marks) || inAutolink) {
        // Inside GFM table cells, "|" in code spans or autolinks must be "\|".
        state.text(text.replace(/\|/g, "\\|"), false);
        return;
      }
      if (
        text.endsWith("!") &&
        next &&
        link.isInSet(next.marks) &&
        !link.isInSet(node.marks)
      ) {
        state.text(text.slice(0, -1), true);
        state.text("\\!", false);
        return;
      }
      state.text(text, true);
    },
  },
  {
    ...commonMarks,
    code: {
      ...commonMarks.code,
      // Let nodes.text handle code runs inside table cells so "|" becomes "\|".
      escape: true,
    },
    link: {
      ...marks.link,
      close(state, mark, parent, index) {
        const out =
          typeof marks.link.close === "function"
            ? marks.link.close(state, mark, parent, index)
            : marks.link.close;
        return out.replace(/\|/g, "\\|");
      },
    },
  },
  {
    escapeExtraCharacters: /<|\||&(?=#?[a-zA-Z0-9]+;)|(?<=^\s*\d+)\)/g,
  },
);

function serializeTableCell(cell: PMNode): string {
  return cellSerializer.serialize(cell).replace(/\r?\n/g, " ").trim();
}

function delimiterForAlign(align: unknown): string {
  if (align === "center") return ":---:";
  if (align === "right") return "---:";
  if (align === "left") return ":---";
  return "---";
}

const ESCAPE_EXTRA_CHARACTERS = /<|&(?=#?[a-zA-Z0-9]+;)|(?<=^\s*\d+)\)/g;

/**
 * Escape text identically to `docToMarkdown`'s `MarkdownSerializerState.esc`
 * (including `ESCAPE_EXTRA_CHARACTERS`), so image anchors match `doc.md` 1:1.
 */
export function escapeDocImageAlt(str: string): string {
  return str
    .replace(/[`*\\~[\]_]/g, (m, i: number) =>
      m === "_" &&
      i > 0 &&
      i + 1 < str.length &&
      /\w/.test(str[i - 1] ?? "") &&
      /\w/.test(str[i + 1] ?? "")
        ? m
        : `\\${m}`,
    )
    .replace(ESCAPE_EXTRA_CHARACTERS, "\\$&");
}

/**
 * The single `![alt](dest)` Markdown line `docToMarkdown` writes for a
 * `docImage` node. Shared with Comment / Ask Agent anchors so escaped captions
 * (e.g. `Q1 [net]`) resolve as `exact` against exported `doc.md`.
 */
export function formatDocImageMarkdown(attrs: {
  alt?: string | null;
  caption?: string | null;
  imageId?: string | null;
  src?: string | null;
}): string {
  const { imageId, src } = attrs;
  let dest: string | null = null;
  if (typeof imageId === "string" && imageId) {
    dest = `${DOC_IMAGE_SCHEME}${imageId}`;
  } else if (isAllowedExternalImageUrl(src)) {
    dest = /[()]/.test(src) ? `<${src}>` : src;
  }
  if (!dest) return "";
  const rawAlt =
    (typeof attrs.alt === "string" && attrs.alt) ||
    (typeof attrs.caption === "string" ? attrs.caption : "");
  return `![${escapeDocImageAlt(rawAlt)}](${dest})`;
}

const serializer = new MarkdownSerializer(
  {
    paragraph(state, node) {
      state.renderInline(node);
      state.closeBlock(node);
    },
    heading(state, node) {
      state.write(`${state.repeat("#", node.attrs.level)} `);
      state.renderInline(node, false);
      state.closeBlock(node);
    },
    blockquote(state, node) {
      const alert = node.attrs.alert;
      state.wrapBlock("> ", null, node, () => {
        if (typeof alert === "string" && isAllowedAlertType(alert)) {
          const first = node.firstChild;
          const firstIsEmptyPara =
            first?.type === docSchema.nodes.paragraph &&
            first.content.size === 0;
          if (
            first &&
            (first.type !== docSchema.nodes.paragraph ||
              (firstIsEmptyPara && node.childCount > 1))
          ) {
            state.write(`[!${alert.toUpperCase()}]`);
            state.closeBlock(docSchema.nodes.paragraph.create());
          } else {
            state.write(`[!${alert.toUpperCase()}]\n`);
          }
        }
        state.renderContent(node);
      });
    },
    codeBlock(state, node) {
      const runs = node.textContent.match(/`{3,}/g);
      const fence = runs
        ? `${runs.reduce((a, b) => (b.length > a.length ? b : a))}\``
        : "```";
      state.write(`${fence}${node.attrs.language ?? ""}\n`);
      state.text(node.textContent, false);
      state.write("\n");
      state.write(fence);
      state.closeBlock(node);
    },
    horizontalRule(state, node, parent, index) {
      // A leading thematic break at the very start of a doc without frontmatter
      // uses `***` so re-importing the exported Markdown can never confuse it
      // with a YAML frontmatter opening fence (`---`).
      const leadingRoot =
        parent.type === docSchema.topNodeType &&
        index === 0 &&
        !parent.attrs.frontmatter;
      state.write(leadingRoot ? "***" : "---");
      state.closeBlock(node);
    },
    bulletList: renderBulletLike,
    taskList: renderBulletLike,
    orderedList(state, node, parent, index) {
      const delim = alternate(parent, index, ["orderedList"]) ? ")" : ".";
      const start: number = node.attrs.start ?? 1;
      const width = String(start + node.childCount - 1).length;
      const space = state.repeat(" ", width + 2);
      state.renderList(node, space, (i) => {
        const n = String(start + i);
        return `${state.repeat(" ", width - n.length)}${n}${delim} `;
      });
    },
    listItem(state, node) {
      // A synthetic empty leading paragraph before a docImage (inserted so
      // `paragraph block*` stays schema-valid for `- ![alt](url)`) serializes
      // cleanly as `- ![alt](url)` instead of `- \n\n  ![alt](url)`, which
      // CommonMark would split into an empty item + top-level block.
      if (
        node.childCount >= 2 &&
        node.child(0).type === docSchema.nodes.paragraph &&
        node.child(0).content.size === 0 &&
        node.child(1).type === docSchema.nodes.docImage
      ) {
        for (let i = 1; i < node.childCount; i++) {
          state.render(node.child(i), node, i);
        }
        return;
      }
      state.renderContent(node);
    },
    taskItem(state, node) {
      state.write(node.attrs.checked ? "[x] " : "[ ] ");
      if (
        node.childCount >= 2 &&
        node.child(0).type === docSchema.nodes.paragraph &&
        node.child(0).content.size === 0 &&
        node.child(1).type === docSchema.nodes.docImage
      ) {
        for (let i = 1; i < node.childCount; i++) {
          state.render(node.child(i), node, i);
        }
        return;
      }
      state.renderContent(node);
    },
    table(state, node) {
      const rows: PMNode[] = [];
      let colCount = 0;
      for (let r = 0; r < node.childCount; r++) {
        const row = node.child(r);
        rows.push(row);
        if (row.childCount > colCount) colCount = row.childCount;
      }
      if (rows.length === 0 || colCount === 0) {
        state.closeBlock(node);
        return;
      }
      const aligns: string[] = [];
      for (let c = 0; c < colCount; c++) {
        let align: unknown = null;
        for (const row of rows) {
          if (c < row.childCount && row.child(c).attrs.textAlign) {
            align = row.child(c).attrs.textAlign;
            break;
          }
        }
        aligns.push(delimiterForAlign(align));
      }
      const formatRow = (row: PMNode): string => {
        const cells: string[] = [];
        for (let c = 0; c < colCount; c++) {
          cells.push(
            c < row.childCount ? serializeTableCell(row.child(c)) : "",
          );
        }
        return `| ${cells.join(" | ")} |`;
      };
      const firstRow = rows[0];
      let hasHeaderRow = firstRow.childCount > 0;
      for (let c = 0; c < firstRow.childCount; c++) {
        if (firstRow.child(c).type !== docSchema.nodes.tableHeader) {
          hasHeaderRow = false;
          break;
        }
      }
      const lines: string[] = [
        ...(hasHeaderRow ? [] : [TABLE_NO_HEADER_MARKER]),
        formatRow(firstRow),
        `| ${aligns.join(" | ")} |`,
        ...rows.slice(1).map(formatRow),
      ];
      for (let i = 0; i < lines.length; i++) {
        state.write(lines[i]);
        if (i + 1 < lines.length) state.write("\n");
      }
      state.closeBlock(node);
    },
    footnoteDef(state, node) {
      const label = String(node.attrs.label ?? "1");
      const first = node.firstChild;
      if (
        node.childCount === 1 &&
        first?.type === docSchema.nodes.paragraph &&
        first.content.size === 0
      ) {
        state.write(`[^${label}]:`);
        state.closeBlock(node);
        return;
      }
      state.wrapBlock("    ", `[^${label}]: `, node, () =>
        state.renderContent(node),
      );
    },
    footnoteRef(state, node) {
      state.text(`[^${String(node.attrs.label ?? "1")}]`, false);
    },
    hardBreak(state, node, parent, index) {
      // A break with only breaks or whitespace after it is dropped: the empty
      // line would leave a literal backslash.
      for (let i = index + 1; i < parent.childCount; i++) {
        const sib = parent.child(i);
        if (sib.type !== node.type && !(sib.isText && !sib.text?.trim())) {
          state.write("\\\n");
          return;
        }
      }
    },
    docImage(state, node) {
      // An image still uploading (neither imageId nor safe external https:// src)
      // has no Markdown form.
      const line = formatDocImageMarkdown({
        alt: typeof node.attrs.alt === "string" ? node.attrs.alt : null,
        caption:
          typeof node.attrs.caption === "string" ? node.attrs.caption : null,
        imageId:
          typeof node.attrs.imageId === "string" ? node.attrs.imageId : null,
        src: typeof node.attrs.src === "string" ? node.attrs.src : null,
      });
      if (!line) {
        state.closeBlock(node);
        return;
      }
      state.write(line);
      const caption = String(node.attrs.caption ?? "").trim();
      if (caption) state.write(`\n*${state.esc(caption)}*`);
      state.closeBlock(node);
    },
    smartChip(state, node) {
      renderSmartChip(state, node, false);
    },
    text(state, node, parent, index) {
      const text = node.text ?? "";
      const next =
        index + 1 < parent.childCount ? parent.child(index + 1) : null;
      const link = docSchema.marks.link;
      // Set by the link mark while writing <https://...>; not in the types.
      const inAutolink = (state as unknown as { inAutolink?: boolean })
        .inAutolink;
      // "!" right before a link would turn the link into an image.
      if (
        text.endsWith("!") &&
        !inAutolink &&
        next &&
        link.isInSet(next.marks) &&
        !link.isInSet(node.marks)
      ) {
        state.text(text.slice(0, -1), true);
        state.text("\\!", false);
        return;
      }
      const afterBreak =
        index > 0 && parent.child(index - 1).type === docSchema.nodes.hardBreak;
      if (afterBreak && !inAutolink && text.length > 0) {
        // This text starts a line of the same paragraph: escape it as a line
        // start, keep leading whitespace (the parser strips it) and keep a
        // line of only "=" from becoming a setext heading underline.
        let rest = text;
        const ws = /^[ \t]/.exec(rest);
        if (ws) {
          state.text(ws[0] === " " ? "&#32;" : "&#9;", false);
          rest = rest.slice(1);
          lineStart(state).atBlockStart = false;
        } else {
          lineStart(state).atBlockStart = true;
          if (
            /^=+[ \t]*$/.test(rest) &&
            (!next || next.type === parent.type.schema.nodes.hardBreak)
          ) {
            state.text("\\=", false);
            rest = rest.slice(1);
            lineStart(state).atBlockStart = false;
          }
        }
        if (rest) state.text(rest, true);
        return;
      }
      state.text(text, !inAutolink);
    },
  },
  commonMarks,
  {
    // tightLists is read at runtime but missing from the option types.
    ...({ tightLists: true } as object),
    // Beyond the default escapes: "<" (raw HTML), "&" before an entity, ")"
    // after a number at the start of text ("1) " starts a list).
    escapeExtraCharacters: ESCAPE_EXTRA_CHARACTERS,
  },
);

/** A doc (node or JSON) to Markdown, ending in one newline unless empty. */
export function docToMarkdown(doc: PMNode | DocJSON): string {
  const node = toDocNode(doc);
  const out = serializer.serialize(node).replace(/\s+$/, "");
  const fm =
    typeof node.attrs.frontmatter === "string" &&
    isAllowedFrontmatter(node.attrs.frontmatter)
      ? node.attrs.frontmatter
      : null;
  if (fm !== null) {
    return out === "" ? `${fm}\n` : `${fm}\n\n${out}\n`;
  }
  return out === "" ? "" : `${out}\n`;
}
