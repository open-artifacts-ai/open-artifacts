// Markdown image source extraction and source-preserving URL rewriting (#6161).
// Uses markdown-it's tokenizer so fenced/indented code blocks, inline code
// spans, HTML blocks, and YAML frontmatter are never touched.
import MarkdownIt, { type Token } from "markdown-it";
import { extractFrontmatter } from "./frontmatter.ts";

/**
 * Strict raster data: image URL matching `packages/render/src/markdown.ts` (#4263):
 * lowercase scheme, PNG/JPEG/GIF/WebP only, `;base64,`, and valid padded base64.
 * Strictly rejects `image/svg+xml`, `text/html`, whitespace, extra params, etc.
 */
export const RASTER_DATA_IMAGE_URL_RE =
  /^data:image\/(?:png|jpeg|gif|webp);base64,(?=[A-Za-z0-9+/])(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const scanMd = MarkdownIt("commonmark", { html: true, linkify: false }).enable([
  "strikethrough",
  "table",
]);
// Accept every image URL so callers can inspect and handle/reject every scheme.
scanMd.validateLink = () => true;

/**
 * Collect all unique image `src` destinations referenced by real Markdown
 * image tokens in `source` (skipping YAML frontmatter, code blocks, and inline
 * code spans). Reference-style images (`![alt][id]`) are resolved automatically.
 */
export function extractMarkdownImageSources(source: string): string[] {
  const { body } = extractFrontmatter(source);
  const tokens = scanMd.parse(body, {});
  const seen = new Set<string>();
  const out: string[] = [];

  const visitInline = (children: Token[] | null) => {
    if (!children) return;
    for (const child of children) {
      if (child.type === "image") {
        const src = child.attrGet("src") ?? "";
        if (src && !seen.has(src)) {
          seen.add(src);
          out.push(src);
        }
      }
      if (child.children) visitInline(child.children);
    }
  };

  for (const tok of tokens) {
    if (tok.type === "inline") visitInline(tok.children);
  }
  return out;
}

/** Build character offsets [start, end) for each 0-based line in `text`. */
function lineOffsets(text: string): Array<{ start: number; end: number }> {
  const lines: Array<{ start: number; end: number }> = [];
  let pos = 0;
  while (pos <= text.length) {
    const nl = text.indexOf("\n", pos);
    if (nl < 0) {
      lines.push({ start: pos, end: text.length });
      break;
    }
    lines.push({ start: pos, end: nl + 1 });
    pos = nl + 1;
  }
  return lines;
}

interface Range {
  start: number;
  end: number;
}

/** Collect character ranges of code/HTML blocks from markdown-it tokens. */
function protectedBlockRanges(body: string): Range[] {
  const tokens = scanMd.parse(body, {});
  const offsets = lineOffsets(body);
  const ranges: Range[] = [];
  for (const tok of tokens) {
    if (
      (tok.type === "fence" ||
        tok.type === "code_block" ||
        tok.type === "html_block") &&
      tok.map
    ) {
      const startLine = tok.map[0];
      const endLine = Math.min(tok.map[1], offsets.length);
      const start = offsets[startLine]?.start;
      const end = offsets[endLine - 1]?.end;
      if (start !== undefined && end !== undefined && end > start) {
        ranges.push({ start, end });
      }
    }
  }
  ranges.sort((a, b) => a.start - b.start);
  return ranges;
}

function lookupReplacement(
  rawDest: string,
  replacements: ReadonlyMap<string, string>,
): string | undefined {
  const direct = replacements.get(rawDest);
  if (direct !== undefined) return direct;
  const normalized = scanMd.normalizeLink(rawDest);
  const byNorm = replacements.get(normalized);
  if (byNorm !== undefined) return byNorm;
  try {
    const decoded = decodeURIComponent(rawDest);
    const byDecoded = replacements.get(decoded);
    if (byDecoded !== undefined) return byDecoded;
  } catch {
    // malformed percent escape
  }
  return undefined;
}

function formatDestForMarkdown(dest: string): string {
  return /[()\s<>]/.test(dest) ? `<${dest}>` : dest;
}

/**
 * Scan from `openBracket` (`[`) to its matching `]`, respecting `\` escapes
 * and inline code spans. Returns the index of the closing `]`, or -1.
 */
function findMatchingBracket(text: string, openBracket: number): number {
  let depth = 0;
  let i = openBracket;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let ticks = 0;
      while (text[i + ticks] === "`") ticks++;
      const close = findClosingTicks(text, i + ticks, ticks);
      if (close >= 0) {
        i = close + ticks;
        continue;
      }
      i += ticks;
      continue;
    }
    if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function findClosingTicks(
  text: string,
  from: number,
  tickCount: number,
): number {
  let i = from;
  while (i < text.length) {
    if (text[i] === "`") {
      let run = 0;
      while (text[i + run] === "`") run++;
      if (run === tickCount) return i;
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

/**
 * Parse a Markdown link/image destination starting at `pos` (after `(` or `:`).
 * Returns the slice `[destStart, destEnd)` (including angle brackets if any)
 * and the raw destination string (without enclosing `<...>`).
 */
function parseDestination(
  text: string,
  pos: number,
  inParens: boolean,
): { start: number; end: number; raw: string } | null {
  let i = pos;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  if (i >= text.length) return null;
  if (text[i] === "<") {
    const start = i;
    i++;
    while (i < text.length) {
      const ch = text[i];
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "\n" || ch === "<") return null;
      if (ch === ">") {
        return { start, end: i + 1, raw: text.slice(start + 1, i) };
      }
      i++;
    }
    return null;
  }
  const start = i;
  let parenDepth = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "\\" && i + 1 < text.length) {
      i += 2;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") break;
    if (inParens) {
      if (ch === "(") {
        parenDepth++;
      } else if (ch === ")") {
        if (parenDepth === 0) break;
        parenDepth--;
      }
    }
    i++;
  }
  if (i === start) return null;
  return { start, end: i, raw: text.slice(start, i) };
}

/**
 * Rewrite Markdown image destinations matching `replacements` while leaving
 * YAML frontmatter, fenced/indented code blocks, HTML blocks, inline code
 * spans, and unmatched URLs completely untouched.
 */
export function rewriteMarkdownImageSources(
  source: string,
  replacements: ReadonlyMap<string, string>,
): string {
  if (replacements.size === 0) return source;
  const { frontmatter, body } = extractFrontmatter(source);
  const protectedRanges = protectedBlockRanges(body);

  let rangeIdx = 0;
  const inProtected = (pos: number): Range | null => {
    while (
      rangeIdx < protectedRanges.length &&
      (protectedRanges[rangeIdx]?.end ?? 0) <= pos
    ) {
      rangeIdx++;
    }
    const r = protectedRanges[rangeIdx];
    return r && pos >= r.start && pos < r.end ? r : null;
  };

  const edits: Array<{ start: number; end: number; text: string }> = [];
  let i = 0;
  let atLineStart = true;

  while (i < body.length) {
    const prot = inProtected(i);
    if (prot) {
      i = prot.end;
      atLineStart = i === 0 || body[i - 1] === "\n";
      continue;
    }

    // Check reference definition at line start: `   [label]: dest`
    if (atLineStart) {
      let j = i;
      let spaces = 0;
      while (j < body.length && body[j] === " " && spaces < 3) {
        j++;
        spaces++;
      }
      if (body[j] === "[") {
        const closeBracket = findMatchingBracket(body, j);
        if (closeBracket > j && body[closeBracket + 1] === ":") {
          let afterColon = closeBracket + 2;
          // Allow optional newline + indent between `:` and destination.
          while (
            afterColon < body.length &&
            (body[afterColon] === " " || body[afterColon] === "\t")
          ) {
            afterColon++;
          }
          if (body[afterColon] === "\n") {
            afterColon++;
            while (
              afterColon < body.length &&
              (body[afterColon] === " " || body[afterColon] === "\t")
            ) {
              afterColon++;
            }
          }
          const dest = parseDestination(body, afterColon, false);
          if (dest) {
            const mapped = lookupReplacement(dest.raw, replacements);
            if (mapped !== undefined) {
              edits.push({
                start: dest.start,
                end: dest.end,
                text: formatDestForMarkdown(mapped),
              });
              i = dest.end;
              atLineStart = false;
              continue;
            }
          }
        }
      }
    }

    const ch = body[i];
    if (ch === "\n") {
      atLineStart = true;
      i++;
      continue;
    }
    atLineStart = false;

    if (ch === "\\") {
      i += 2;
      continue;
    }

    // Skip inline code spans completely.
    if (ch === "`") {
      let ticks = 0;
      while (body[i + ticks] === "`") ticks++;
      const close = findClosingTicks(body, i + ticks, ticks);
      if (close >= 0) {
        i = close + ticks;
        continue;
      }
      i += ticks;
      continue;
    }

    // Inline image: `![alt](dest ...)`
    if (ch === "!" && body[i + 1] === "[") {
      const closeBracket = findMatchingBracket(body, i + 1);
      if (closeBracket > i + 1 && body[closeBracket + 1] === "(") {
        const dest = parseDestination(body, closeBracket + 2, true);
        if (dest) {
          const mapped = lookupReplacement(dest.raw, replacements);
          if (mapped !== undefined) {
            edits.push({
              start: dest.start,
              end: dest.end,
              text: formatDestForMarkdown(mapped),
            });
            i = dest.end;
            continue;
          }
        }
      }
    }

    i++;
  }

  if (edits.length === 0) return source;

  let rewrittenBody = "";
  let cursor = 0;
  for (const edit of edits) {
    rewrittenBody += body.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
  }
  rewrittenBody += body.slice(cursor);

  return frontmatter !== null
    ? `${frontmatter}\n${rewrittenBody}`
    : rewrittenBody;
}
