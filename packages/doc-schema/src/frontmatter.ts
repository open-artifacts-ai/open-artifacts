// YAML frontmatter extraction, validation, and title/description metadata
// parsing for collaborative Docs (#6161, Leo decision f5ALM41rpYPEbt93:
// strip_preserve_meta — hide from Doc body, preserve raw block in metadata
// for lossless LF-normalized .md export).

/** Exclusive UTF-8 byte upper limit for YAML frontmatter stored in Doc metadata (must be < 64 KiB). */
export const MAX_FRONTMATTER_BYTES = 64 * 1024;
/** @deprecated Alias for `MAX_FRONTMATTER_BYTES`. */
export const MAX_FRONTMATTER_CHARS = MAX_FRONTMATTER_BYTES;

const MAX_META_TITLE_CHARS = 200;
const MAX_META_DESCRIPTION_CHARS = 2000;

const utf8Encoder = new TextEncoder();

const OPEN_DELIM_RE = /^---[ \t]*$/;
const CLOSE_DELIM_RE = /^(?:---|\.\.\.)[ \t]*$/;
const YAML_SEQ_LINE_RE = /^-(?:[ \t]|$)/;
const PLAIN_KEY_FORBIDDEN_START = new Set([
  "#",
  ":",
  "[",
  "]",
  "{",
  "}",
  ",",
  "&",
  "*",
  "!",
  "|",
  ">",
  "'",
  '"',
  "%",
  "@",
  "`",
  "?",
]);
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are stripped from extracted metadata
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are rejected in YAML keys
const HAS_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;
const CONTROL_KEEP_NL_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters excluding newline/tab are stripped from multiline descriptions
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

export interface ExtractedFrontmatter {
  /** Exact LF-normalized raw frontmatter block (`--- ... ---` or `--- ... ...`), or null. */
  frontmatter: string | null;
  /** Remaining Markdown body after the closing frontmatter delimiter. */
  body: string;
  /** Number of lines consumed by the frontmatter block (0 when absent). */
  lineOffset: number;
}

export interface FrontmatterMeta {
  title?: string;
  description?: string;
}

/**
 * Whether a top-level (0-indent) line is a valid YAML mapping entry (`key: ...`),
 * supporting plain keys with internal spaces and Unicode (e.g. `last edited:`,
 * `作者:`) as well as single/double-quoted keys, while rejecting Markdown
 * headings (`# Heading`), URLs (`https://...`), and unkeyed prose.
 */
function isYamlMappingLine(line: string): boolean {
  if (line.length === 0) return false;
  const first = line[0] ?? "";
  if (first === '"') {
    let i = 1;
    while (i < line.length) {
      if (line[i] === "\\") {
        i += 2;
        continue;
      }
      if (line[i] === '"') {
        return /^[ \t]*:(?:[ \t]|$)/.test(line.slice(i + 1));
      }
      i++;
    }
    return false;
  }
  if (first === "'") {
    let i = 1;
    while (i < line.length) {
      if (line[i] === "'") {
        if (line[i + 1] === "'") {
          i += 2;
          continue;
        }
        return /^[ \t]*:(?:[ \t]|$)/.test(line.slice(i + 1));
      }
      i++;
    }
    return false;
  }
  if (
    first === " " ||
    first === "\t" ||
    PLAIN_KEY_FORBIDDEN_START.has(first) ||
    YAML_SEQ_LINE_RE.test(line)
  ) {
    return false;
  }
  // Find the first YAML mapping separator `:` followed by whitespace or EOL.
  let colonIdx = -1;
  for (let i = 1; i < line.length; i++) {
    const ch = line[i];
    if (ch === "#" && (line[i - 1] === " " || line[i - 1] === "\t")) {
      return false;
    }
    if (ch === ":") {
      const next = line[i + 1];
      if (next === undefined || next === " " || next === "\t") {
        colonIdx = i;
        break;
      }
    }
  }
  if (colonIdx <= 0) return false;
  const key = line.slice(0, colonIdx).trimEnd();
  return key.length > 0 && !HAS_CONTROL_CHARS_RE.test(key);
}

/**
 * Verify that the inner lines between `---` and `---`/`...` form a YAML
 * mapping rather than a Markdown heading or prose framed by thematic breaks
 * (e.g. `---\n\n# Introduction\n\n---\n\nBody`).
 */
function looksLikeYamlFrontmatterBody(innerLines: readonly string[]): boolean {
  let hasMapping = false;
  for (const line of innerLines) {
    if (/^[ \t]*$/.test(line)) continue;
    // Indented continuation lines (nested keys, list items, block scalars).
    if (line[0] === " " || line[0] === "\t") continue;
    // Top-level YAML comments (note: a heading `# Intro` without any mapping
    // line still fails because `hasMapping` stays false).
    if (line[0] === "#") continue;
    if (isYamlMappingLine(line)) {
      hasMapping = true;
      continue;
    }
    // Unindented YAML sequence item (`tags:\n- a`) is valid only after a mapping key.
    if (hasMapping && YAML_SEQ_LINE_RE.test(line)) {
      continue;
    }
    return false;
  }
  return hasMapping;
}

/**
 * Detect and split leading YAML frontmatter (`---` ... `---` or `...`),
 * normalizing CRLF to LF and stripping an optional leading UTF-8 BOM.
 * Rejects non-YAML blocks (such as `# Heading` or plain prose between two
 * thematic breaks) so visible content is never swallowed as frontmatter.
 */
export function extractFrontmatter(source: string): ExtractedFrontmatter {
  const normalized = source.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length < 3) {
    return { frontmatter: null, body: normalized, lineOffset: 0 };
  }
  const firstRaw = lines[0] ?? "";
  const first = firstRaw.startsWith("\uFEFF") ? firstRaw.slice(1) : firstRaw;
  if (!OPEN_DELIM_RE.test(first)) {
    return { frontmatter: null, body: normalized, lineOffset: 0 };
  }
  for (let i = 1; i < lines.length; i++) {
    if (CLOSE_DELIM_RE.test(lines[i] ?? "")) {
      const inner = lines.slice(1, i);
      if (!looksLikeYamlFrontmatterBody(inner)) {
        return { frontmatter: null, body: normalized, lineOffset: 0 };
      }
      const fmLines = [first, ...inner, lines[i] ?? "---"];
      const frontmatter = fmLines.join("\n");
      const body = lines.slice(i + 1).join("\n");
      return { frontmatter, body, lineOffset: i + 1 };
    }
  }
  return { frontmatter: null, body: normalized, lineOffset: 0 };
}

/**
 * Whether `value` is null or a structurally complete, bounded YAML frontmatter
 * block (`--- ... ---` or `--- ... ...`) that cannot escape its closing fence.
 */
export function isAllowedFrontmatter(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== "string") return false;
  if (
    value.length === 0 ||
    utf8Encoder.encode(value).byteLength >= MAX_FRONTMATTER_BYTES ||
    value.includes("\u0000") ||
    value.includes("\r")
  ) {
    return false;
  }
  const extracted = extractFrontmatter(value);
  return extracted.frontmatter === value && extracted.body === "";
}

function unescapeDoubleQuotedYaml(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\" || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[++i];
    switch (next) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "\r";
        break;
      case "t":
        out += "\t";
        break;
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      case "/":
        out += "/";
        break;
      case "0":
        out += "\0";
        break;
      case "u": {
        const hex = raw.slice(i + 1, i + 5);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
          i += 4;
        } else {
          out += "\\u";
        }
        break;
      }
      default:
        out += next;
        break;
    }
  }
  return out;
}

function parseQuotedScalar(raw: string): string | null {
  const quote = raw[0];
  if (quote === '"') {
    let i = 1;
    while (i < raw.length) {
      if (raw[i] === "\\") {
        i += 2;
        continue;
      }
      if (raw[i] === '"') {
        const tail = raw.slice(i + 1).trim();
        if (tail === "" || tail.startsWith("#")) {
          return unescapeDoubleQuotedYaml(raw.slice(1, i));
        }
        return null;
      }
      i++;
    }
    return null;
  }
  if (quote === "'") {
    let out = "";
    let i = 1;
    while (i < raw.length) {
      if (raw[i] === "'") {
        if (raw[i + 1] === "'") {
          out += "'";
          i += 2;
          continue;
        }
        const tail = raw.slice(i + 1).trim();
        if (tail === "" || tail.startsWith("#")) {
          return out;
        }
        return null;
      }
      out += raw[i];
      i++;
    }
    return null;
  }
  return null;
}

function stripPlainComment(raw: string): string {
  // In YAML, `#` starts a comment only when preceded by whitespace.
  for (let i = 0; i < raw.length; i++) {
    if (
      raw[i] === "#" &&
      i > 0 &&
      (raw[i - 1] === " " || raw[i - 1] === "\t")
    ) {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}

const BLOCK_SCALAR_RE = /^([|>])([+-]?\d?|\d?[+-]?)(?:[ \t]+#.*)?$/;
const TOP_LEVEL_KEY_RE = /^([A-Za-z0-9_-]+)[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/;

function isNullOrFlowCollection(val: string): boolean {
  const lower = val.toLowerCase();
  if (lower === "" || lower === "null" || lower === "~") return true;
  if (
    (val.startsWith("[") && val.endsWith("]")) ||
    (val.startsWith("{") && val.endsWith("}"))
  ) {
    return true;
  }
  return false;
}

function cleanMetaValue(
  raw: string,
  maxChars: number,
  multiline: boolean,
): string | undefined {
  const cleaned = multiline
    ? raw.replace(CONTROL_KEEP_NL_RE, "").trim()
    : raw.replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxChars
    ? cleaned.slice(0, maxChars).trim()
    : cleaned;
}

/**
 * Extract top-level `title` and `description` scalar fields from a raw YAML
 * frontmatter block (lines between opening `---` and closing `---`/`...`).
 */
export function parseFrontmatterMeta(frontmatter: string): FrontmatterMeta {
  const lines = frontmatter.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length < 3) return {};
  const inner = lines.slice(1, -1);
  const out: FrontmatterMeta = {};

  for (let i = 0; i < inner.length; i++) {
    const line = inner[i] ?? "";
    // Only top-level (indent 0) keys; ignore comments and blank lines.
    if (line === "" || line[0] === " " || line[0] === "\t" || line[0] === "#") {
      continue;
    }
    const m = TOP_LEVEL_KEY_RE.exec(line);
    if (!m) continue;
    const key = m[1]?.toLowerCase();
    if (key !== "title" && key !== "description") continue;
    const rest = (m[2] ?? "").trim();

    let value: string | null = null;
    if (rest.startsWith('"') || rest.startsWith("'")) {
      value = parseQuotedScalar(rest);
    } else if (BLOCK_SCALAR_RE.test(rest)) {
      const bm = BLOCK_SCALAR_RE.exec(rest);
      const folded = bm?.[1] === ">";
      const collected: string[] = [];
      let blockIndent: number | null = null;
      let j = i + 1;
      for (; j < inner.length; j++) {
        const nextLine = inner[j] ?? "";
        if (/^[ \t]*$/.test(nextLine)) {
          collected.push("");
          continue;
        }
        const indentMatch = /^([ ]+)/.exec(nextLine);
        if (!indentMatch) break;
        const indent = indentMatch[1]?.length ?? 0;
        if (blockIndent === null) blockIndent = indent;
        if (indent < blockIndent) break;
        collected.push(nextLine.slice(blockIndent));
      }
      i = j - 1;
      // Drop trailing blank lines from collected block.
      while (collected.length > 0 && collected[collected.length - 1] === "") {
        collected.pop();
      }
      if (collected.length > 0) {
        if (folded) {
          // Fold single newlines to spaces, keep blank lines as paragraph breaks.
          let foldedText = "";
          for (let k = 0; k < collected.length; k++) {
            const cur = collected[k] ?? "";
            if (cur === "") {
              foldedText += "\n";
            } else if (k === 0 || collected[k - 1] === "") {
              foldedText += cur;
            } else {
              foldedText += ` ${cur}`;
            }
          }
          value = foldedText;
        } else {
          value = collected.join("\n");
        }
      }
    } else if (rest !== "") {
      const plain = stripPlainComment(rest);
      if (!isNullOrFlowCollection(plain)) {
        // Support YAML plain scalar continuation lines (indented, not a list/map item).
        const parts = [plain];
        let j = i + 1;
        for (; j < inner.length; j++) {
          const nextLine = inner[j] ?? "";
          if (!/^[ ]+\S/.test(nextLine)) break;
          const trimmed = nextLine.trim();
          if (trimmed.startsWith("#") || trimmed.startsWith("- ")) break;
          parts.push(stripPlainComment(trimmed));
        }
        i = j - 1;
        value = parts.join(" ");
      }
    }

    if (value !== null) {
      if (key === "title" && out.title === undefined) {
        const cleaned = cleanMetaValue(value, MAX_META_TITLE_CHARS, false);
        if (cleaned) out.title = cleaned;
      } else if (key === "description" && out.description === undefined) {
        const cleaned = cleanMetaValue(value, MAX_META_DESCRIPTION_CHARS, true);
        if (cleaned) out.description = cleaned;
      }
    }
  }

  return out;
}
