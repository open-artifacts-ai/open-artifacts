import { type MarkSpec, type NodeSpec, Schema } from "prosemirror-model";
import { isAllowedFrontmatter } from "./frontmatter.ts";

// The content set for collaborative docs (#1100, #6117). Node and mark names,
// content expressions and attributes follow Tiptap 3 (StarterKit plus TaskList,
// TaskItem, and GFM tables/alerts/footnotes), so a Tiptap editor and this
// schema read the same Yjs document. The editor must configure Tiptap to match
// the choices made here; test/tiptap.test.ts pins them. y-prosemirror deletes a
// Yjs element this schema cannot read, so drift loses text:
//
// - StarterKit without underline (not in the content set); hardBreak is in it.
// - Heading levels [1, 2, 3, 4, 5, 6].
// - BulletList holds (listItem | taskItem)+ for mixed GFM task lists.
// - Blockquote carries an optional GFM alert attribute (note|tip|important|warning|caution).
// - TaskItem.configure({ nested: true }): task items hold nested blocks, as in
//   GitHub Markdown.
// - Tables (table, tableRow, tableHeader, tableCell) follow prosemirror-tables
//   roles/attrs plus GFM column alignment (`textAlign`).
// - Footnotes (footnoteDef block, footnoteRef inline atom).
// - Code.extend({ excludes: "code" }): inline code keeps its link or bold, so
//   [`api`](https://x) survives a round trip, while excluding itself so
//   y-prosemirror writes `code` (not hashed `code--<hash>`).
//
// No toDOM/parseDOM: this schema renders nowhere and must load in Workers
// without a DOM.

const nodes: Record<string, NodeSpec> = {
  doc: {
    content: "block+",
    attrs: {
      // Raw leading YAML frontmatter preserved in metadata for lossless .md
      // export and hidden from the visible Doc body (#6161).
      frontmatter: { default: null, validate: validateFrontmatter },
    },
  },
  paragraph: { content: "inline*", group: "block" },
  heading: {
    attrs: {
      level: {
        default: 1,
        validate: (value: unknown) => {
          if (
            typeof value !== "number" ||
            !Number.isInteger(value) ||
            value < 1 ||
            value > 6
          )
            throw new RangeError(`Unsupported heading level ${String(value)}`);
        },
      },
    },
    // Not "inline*": a heading is one line in Markdown, so a hardBreak there
    // would be lost on export and re-import. Text is its only inline node
    // otherwise, so "text*" is the same set without the break.
    content: "text*",
    group: "block",
    defining: true,
  },
  blockquote: {
    attrs: {
      alert: { default: null, validate: validateAlertType },
    },
    content: "block+",
    group: "block",
    defining: true,
  },
  codeBlock: {
    attrs: { language: { default: null, validate: validateLanguage } },
    content: "text*",
    marks: "",
    group: "block",
    code: true,
    defining: true,
  },
  horizontalRule: { group: "block" },
  bulletList: { content: "(listItem | taskItem)+", group: "block list" },
  orderedList: {
    attrs: { start: { default: 1, validate: "number" } },
    content: "(listItem | taskItem)+",
    group: "block list",
  },
  listItem: { content: "paragraph block*", defining: true },
  taskList: { content: "taskItem+", group: "block list" },
  taskItem: {
    attrs: { checked: { default: false, validate: "boolean" } },
    content: "paragraph block*",
    defining: true,
  },
  table: {
    content: "tableRow+",
    group: "block",
    tableRole: "table",
    isolating: true,
    attrs: {
      width: { default: "fit", validate: validateTableWidth },
    },
  },
  tableRow: {
    content: "(tableCell | tableHeader)+",
    tableRole: "row",
  },
  tableHeader: {
    content: "paragraph+",
    tableRole: "header_cell",
    isolating: true,
    attrs: {
      colspan: { default: 1, validate: validateTableSpan },
      rowspan: { default: 1, validate: validateTableSpan },
      colwidth: { default: null, validate: validateColwidth },
      textAlign: { default: null, validate: validateTableAlign },
    },
  },
  tableCell: {
    content: "paragraph+",
    tableRole: "cell",
    isolating: true,
    attrs: {
      colspan: { default: 1, validate: validateTableSpan },
      rowspan: { default: 1, validate: validateTableSpan },
      colwidth: { default: null, validate: validateColwidth },
      textAlign: { default: null, validate: validateTableAlign },
    },
  },
  footnoteDef: {
    attrs: {
      label: { default: "1", validate: validateFootnoteLabel },
    },
    content: "block+",
    group: "block",
    defining: true,
  },
  footnoteRef: {
    inline: true,
    group: "inline",
    atom: true,
    selectable: true,
    attrs: {
      label: { default: "1", validate: validateFootnoteLabel },
    },
  },
  text: { group: "inline" },
  // Tiptap's HardBreak (Shift+Enter): an inline line break. Wherever inline
  // content is allowed (paragraphs, headings, so list items and quotes too);
  // never in a heading or a code block (a break carries no marks: toDocNode
  // strips them), where a newline is just text.
  hardBreak: {
    inline: true,
    group: "inline",
    selectable: false,
    linebreakReplacement: true,
  },
  // Inline smart chip (#4142 Slice 3): @Agent, @Person, Doc/Artifact link, or Date.
  // Suggestion tracking lives in node attrs (not marks) because y-prosemirror
  // only preserves marks on Y.XmlText, never on inline Y.XmlElement atoms.
  docImage: {
    group: "block",
    atom: true,
    selectable: true,
    draggable: true,
    attrs: {
      src: { default: null, validate: validateDocImageSrc },
      alt: { default: null, validate: validateDocImageText },
      caption: { default: null, validate: validateDocImageText },
      width: { default: "fit", validate: validateDocImageWidth },
      imageId: { default: null, validate: validateDocImageId },
      // Tracked suggestions on the node itself (#4400 S3), like smartChip:
      // y-prosemirror keeps marks only on text. `caption` suggestions carry
      // the proposed value in `pendingCaption` ("" clears the caption).
      suggestionType: { default: null, validate: validateImageSuggestionType },
      suggestionId: { default: null, validate: validateNullableSuggestionId },
      authorId: { default: null, validate: validateNullableAuthorId },
      authorName: { default: "", validate: validateAuthorName },
      authorKind: { default: "user", validate: validateAuthorKind },
      createdAt: { default: "", validate: validateCreatedAt },
      pendingCaption: { default: null, validate: validateDocImageText },
    },
  },
  smartChip: {
    inline: true,
    group: "inline",
    atom: true,
    selectable: true,
    attrs: {
      kind: { default: "agent", validate: validateChipKind },
      label: { default: "", validate: validateChipLabel },
      agentKey: { default: null, validate: validateChipToken },
      product: { default: null, validate: validateChipMeta },
      appKind: { default: null, validate: validateChipMeta },
      personId: { default: null, validate: validateChipToken },
      handle: { default: null, validate: validateChipMeta },
      artifactId: { default: null, validate: validateArtifactId },
      artifactFormat: { default: null, validate: validateChipFormat },
      date: { default: null, validate: validateIsoDate },
      suggestionType: { default: null, validate: validateChipSuggestionType },
      suggestionId: { default: null, validate: validateNullableSuggestionId },
      authorId: { default: null, validate: validateNullableAuthorId },
      authorName: { default: "", validate: validateAuthorName },
      authorKind: { default: "user", validate: validateAuthorKind },
      createdAt: { default: "", validate: validateCreatedAt },
    },
  },
};

// Order matters for Markdown output: marks open in this order, so code is
// always innermost.
const ALLOWED_HREF =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects
  /^(?:https?|mailto):[^\s\u0000-\u001f\u007f-\u009f<>"`\\]*$/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects
const CONTROL_QUOTE_BACKSLASH = /[\u0000-\u001f\u007f-\u009f"\\]/;

/**
 * Only http:, https: and mailto: links are allowed (scheme is
 * case-insensitive), with no whitespace, control characters or backslash, < > " `.
 */
export function isAllowedHref(href: unknown): href is string {
  return typeof href === "string" && ALLOWED_HREF.test(href);
}

/** A link title is a string without line breaks, control characters, quotes or backslashes. */
export function isAllowedTitle(title: unknown): title is string | null {
  return (
    title === null ||
    (typeof title === "string" && !CONTROL_QUOTE_BACKSLASH.test(title))
  );
}

function validateHref(href: unknown): void {
  if (!isAllowedHref(href)) {
    throw new RangeError("A link must be a plain http:, https: or mailto: URL");
  }
}

function validateTitle(title: unknown): void {
  if (!isAllowedTitle(title)) {
    throw new RangeError(
      "A link title must be text without quotes or line breaks",
    );
  }
}

const LANGUAGE = /^[A-Za-z0-9_+#.-]{1,32}$/;

/** Supported GFM alert callout types on a blockquote node (#6117). */
export const ALERT_TYPES = [
  "note",
  "tip",
  "important",
  "warning",
  "caution",
] as const;
export type AlertType = (typeof ALERT_TYPES)[number];

/** Whether a blockquote `alert` attribute is null or a supported GFM alert type. */
export function isAllowedAlertType(value: unknown): value is AlertType | null {
  return (
    value === null ||
    (typeof value === "string" &&
      (ALERT_TYPES as readonly string[]).includes(value))
  );
}

function validateAlertType(value: unknown): void {
  if (!isAllowedAlertType(value)) {
    throw new RangeError(`Invalid blockquote alert type ${String(value)}`);
  }
}

/** Supported GFM table column alignments (#6117). */
export const TABLE_ALIGNS = ["left", "center", "right"] as const;
export type TableAlign = (typeof TABLE_ALIGNS)[number];

/** Supported Doc table width presets and custom pixel bounds (#6207). */
export const TABLE_WIDTH_PRESETS = ["fit", "wide", "full"] as const;
export type TableWidthPreset = (typeof TABLE_WIDTH_PRESETS)[number];
export type TableWidth = TableWidthPreset | `${number}px`;
export const MIN_TABLE_WIDTH_PX = 80;
export const MAX_TABLE_WIDTH_PX = 4000;

const TABLE_WIDTH_PX_RE = /^([1-9]\d{1,3})px$/;

/** Parse a validated custom table pixel width like `"864px"` into `864`, else null. */
export function parseTableWidthPx(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = TABLE_WIDTH_PX_RE.exec(value);
  if (!m) return null;
  const px = Number(m[1]);
  return px >= MIN_TABLE_WIDTH_PX && px <= MAX_TABLE_WIDTH_PX ? px : null;
}

/** Whether a table `width` attribute is a valid preset or custom pixel width (#6207). */
export function isAllowedTableWidth(value: unknown): value is TableWidth {
  return (
    (typeof value === "string" &&
      (TABLE_WIDTH_PRESETS as readonly string[]).includes(value)) ||
    parseTableWidthPx(value) !== null
  );
}

/** Normalize an unknown/untrusted table width value, falling back to `"fit"` (#6207). */
export function normalizeTableWidth(value: unknown): TableWidth {
  return isAllowedTableWidth(value) ? value : "fit";
}

function validateTableWidth(value: unknown): void {
  if (!isAllowedTableWidth(value)) {
    throw new RangeError(`Invalid table width ${String(value)}`);
  }
}

/** Whether a table cell `textAlign` attribute is null or a supported GFM alignment. */
export function isAllowedTableAlign(
  value: unknown,
): value is TableAlign | null {
  return (
    value === null ||
    (typeof value === "string" &&
      (TABLE_ALIGNS as readonly string[]).includes(value))
  );
}

function validateTableAlign(value: unknown): void {
  if (!isAllowedTableAlign(value)) {
    throw new RangeError(`Invalid table cell alignment ${String(value)}`);
  }
}

function validateTableSpan(value: unknown): void {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 100
  ) {
    throw new RangeError(`Invalid table span ${String(value)}`);
  }
}

function validateColwidth(value: unknown): void {
  if (value === null) return;
  if (
    !Array.isArray(value) ||
    value.length > 100 ||
    value.some((v) => typeof v !== "number" || !Number.isFinite(v) || v <= 0)
  ) {
    throw new RangeError("Invalid table colwidth");
  }
}

const FOOTNOTE_LABEL_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Whether a footnote label is a safe identifier token (#6117). */
export function isAllowedFootnoteLabel(value: unknown): value is string {
  return typeof value === "string" && FOOTNOTE_LABEL_RE.test(value);
}

function validateFootnoteLabel(value: unknown): void {
  if (!isAllowedFootnoteLabel(value)) {
    throw new RangeError(`Invalid footnote label ${String(value)}`);
  }
}

/** A code block language: null, or a short plain name like "ts" or "c++". */
export function isAllowedLanguage(
  language: unknown,
): language is string | null {
  return (
    language === null ||
    (typeof language === "string" && LANGUAGE.test(language))
  );
}

function validateLanguage(language: unknown): void {
  if (!isAllowedLanguage(language)) {
    throw new RangeError("A code block language must be a short plain name");
  }
}

const SUGGESTION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const AUTHOR_ID_RE = /^[\x21-\x7e]{1,128}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;

export const DOC_IMAGE_WIDTH_PRESETS = ["fit", "wide", "full"] as const;
export type DocImageWidthPreset = (typeof DOC_IMAGE_WIDTH_PRESETS)[number];
export type DocImageWidth = DocImageWidthPreset | `${number}px`;
export const MIN_DOC_IMAGE_WIDTH_PX = 80;
export const MAX_DOC_IMAGE_WIDTH_PX = 2000;

const DOC_IMAGE_WIDTH_PX_RE = /^([1-9]\d{1,3})px$/;
const DOC_IMAGE_ID_RE = /^[\w-]{1,64}$/;
const EXTERNAL_IMAGE_URL_RE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects
  /^https:\/\/[^\s\u0000-\u001f\u007f-\u009f<>"`\\]+$/i;
const INTERNAL_DOC_IMAGE_ROUTE_RE =
  /^\/api\/v1\/artifacts\/[\w-]{1,64}\/doc\/images\/[\w-]{1,64}$/;

/**
 * Strictly validates an external `https://` image URL for `docImage` (#6161).
 * Rejects `http:`, `javascript:`, `data:`, `blob:`, `file:`, relative paths,
 * control characters, whitespace, quotes, angle brackets, and backslashes.
 */
export function isAllowedExternalImageUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    return false;
  }
  if (!EXTERNAL_IMAGE_URL_RE.test(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

/**
 * Allowed `docImage.attrs.src`: null, a strictly validated external `https://`
 * URL, or a legacy same-origin internal doc-image route (kept only for backward
 * compatibility with existing nodes carrying `imageId`; renderers never trust it
 * over `imageId`).
 */
export function isAllowedDocImageSrc(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== "string" || value.length > 2048) return false;
  return (
    isAllowedExternalImageUrl(value) || INTERNAL_DOC_IMAGE_ROUTE_RE.test(value)
  );
}

/** Sanitize alt/caption text for `docImage` attrs (no control chars, <= 500 chars). */
export function cleanDocImageText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are replaced with spaces
    /[\u0000-\u001f\u007f-\u009f]/g,
    " ",
  );
  const sliced = cleaned.slice(0, 500);
  return sliced.trim() ? sliced : null;
}

/** Parse a validated custom pixel width like `"240px"` into `240`, else null. */
export function parseDocImageWidthPx(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = DOC_IMAGE_WIDTH_PX_RE.exec(value);
  if (!m) return null;
  const px = Number(m[1]);
  return px >= MIN_DOC_IMAGE_WIDTH_PX && px <= MAX_DOC_IMAGE_WIDTH_PX
    ? px
    : null;
}

/** Whether a docImage `width` attribute is a valid preset or custom pixel width. */
export function isAllowedDocImageWidth(value: unknown): value is DocImageWidth {
  return (
    (typeof value === "string" &&
      (DOC_IMAGE_WIDTH_PRESETS as readonly string[]).includes(value)) ||
    parseDocImageWidthPx(value) !== null
  );
}

function validateFrontmatter(value: unknown): void {
  if (!isAllowedFrontmatter(value))
    throw new RangeError("Invalid doc frontmatter");
}

function validateDocImageSrc(value: unknown): void {
  if (!isAllowedDocImageSrc(value))
    throw new RangeError("Invalid docImage src");
}

function validateDocImageText(value: unknown): void {
  if (
    value !== null &&
    (typeof value !== "string" ||
      value.length > 500 ||
      CONTROL_CHARS_RE.test(value))
  )
    throw new RangeError("Invalid docImage text attribute");
}

function validateDocImageWidth(value: unknown): void {
  if (!isAllowedDocImageWidth(value))
    throw new RangeError("Invalid docImage width");
}

function validateDocImageId(value: unknown): void {
  if (
    value !== null &&
    (typeof value !== "string" || !DOC_IMAGE_ID_RE.test(value))
  )
    throw new RangeError("Invalid docImage imageId");
}

/** Valid suggestionId for suggestionInsert / suggestionDelete marks (#4142). */
export function isAllowedSuggestionId(value: unknown): value is string {
  return typeof value === "string" && SUGGESTION_ID_RE.test(value);
}

/** Valid authorId for suggestion marks (#4142). */
export function isAllowedAuthorId(value: unknown): value is string {
  return typeof value === "string" && AUTHOR_ID_RE.test(value);
}

/** Valid authorName for suggestion marks (#4142). */
export function isAllowedAuthorName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 120 &&
    !CONTROL_CHARS_RE.test(value)
  );
}

/** Valid authorKind for suggestion marks (#4142). */
export function isAllowedAuthorKind(value: unknown): value is "user" | "agent" {
  return value === "user" || value === "agent";
}

/** Valid createdAt ISO timestamp string for suggestion marks (#4142). */
export function isAllowedCreatedAt(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 40 &&
    !CONTROL_CHARS_RE.test(value)
  );
}

function validateSuggestionId(value: unknown): void {
  if (!isAllowedSuggestionId(value))
    throw new RangeError("Invalid suggestionId");
}

function validateAuthorId(value: unknown): void {
  if (!isAllowedAuthorId(value)) throw new RangeError("Invalid authorId");
}

function validateAuthorName(value: unknown): void {
  if (!isAllowedAuthorName(value)) throw new RangeError("Invalid authorName");
}

function validateAuthorKind(value: unknown): void {
  if (!isAllowedAuthorKind(value)) throw new RangeError("Invalid authorKind");
}

function validateCreatedAt(value: unknown): void {
  if (!isAllowedCreatedAt(value)) throw new RangeError("Invalid createdAt");
}

export const SMART_CHIP_NODE = "smartChip" as const;
export const DOC_IMAGE_NODE = "docImage" as const;

/** Plain-text label for a docImage in suggestion cards: its alt/caption text, else "image". */
export function docImageLabel(attrs: Record<string, unknown>): string {
  const alt = typeof attrs.alt === "string" ? attrs.alt.trim() : "";
  if (alt) return alt;
  const caption = typeof attrs.caption === "string" ? attrs.caption.trim() : "";
  if (caption) return caption;
  return "image";
}

export type SmartChipKind = "agent" | "person" | "artifact" | "date";

export interface SmartChipAttrs {
  kind: SmartChipKind;
  label: string;
  agentKey?: string | null;
  product?: string | null;
  appKind?: string | null;
  personId?: string | null;
  handle?: string | null;
  artifactId?: string | null;
  artifactFormat?: string | null;
  date?: string | null;
  suggestionType?: "insert" | "delete" | null;
  suggestionId?: string | null;
  authorId?: string | null;
  authorName?: string;
  authorKind?: "user" | "agent";
  createdAt?: string;
}

const ARTIFACT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const CHIP_FORMAT_RE = /^[a-z0-9_-]{1,32}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const MONTH_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** Valid smartChip kind (#4142 Slice 3). */
export function isAllowedChipKind(value: unknown): value is SmartChipKind {
  return (
    value === "agent" ||
    value === "person" ||
    value === "artifact" ||
    value === "date"
  );
}

/** Valid smartChip display label (up to 200 chars, no control chars). */
export function isAllowedChipLabel(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 200 &&
    !CONTROL_CHARS_RE.test(value)
  );
}

/** Valid smartChip token (agentKey / personId): null or printable ASCII up to 128 chars. */
export function isAllowedChipToken(value: unknown): value is string | null {
  return (
    value === null || (typeof value === "string" && AUTHOR_ID_RE.test(value))
  );
}

/** Valid smartChip metadata string (product / appKind / handle): null or up to 64 chars without control chars. */
export function isAllowedChipMeta(value: unknown): value is string | null {
  return (
    value === null ||
    (typeof value === "string" &&
      value.length <= 64 &&
      !CONTROL_CHARS_RE.test(value))
  );
}

/** Strictly validated artifact id for safe same-origin `/a/<id>` links. */
export function isAllowedArtifactId(value: unknown): value is string | null {
  return (
    value === null || (typeof value === "string" && ARTIFACT_ID_RE.test(value))
  );
}

/** Valid artifact format token on a smartChip (`doc`, `html`, `markdown`, ...). */
export function isAllowedChipFormat(value: unknown): value is string | null {
  return (
    value === null || (typeof value === "string" && CHIP_FORMAT_RE.test(value))
  );
}

/** Strictly validated calendar ISO date `YYYY-MM-DD` (or null). */
export function isAllowedIsoDate(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== "string") return false;
  const m = ISO_DATE_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/** Format an ISO `YYYY-MM-DD` date deterministically (UTC) as e.g. `Dec 9, 2026`. */
export function formatSmartChipDate(iso: string): string {
  const m = ISO_DATE_RE.exec(iso);
  if (!m) return iso;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const mon = MONTH_SHORT[month - 1];
  if (!mon) return iso;
  return `${mon} ${day}, ${year}`;
}

/** Strip a leading `@` from a mention label so rendered/serialized chips never double-prefix. */
export function cleanChipMentionName(raw: string): string {
  return raw.trim().replace(/^@+/, "");
}

/** Human-readable inline text for a smartChip node (used in suggestion summaries and plain text). */
export function smartChipText(attrs: Record<string, unknown>): string {
  const kind = attrs.kind;
  const label = typeof attrs.label === "string" ? attrs.label.trim() : "";
  if (kind === "agent") {
    const name = cleanChipMentionName(
      label || (typeof attrs.agentKey === "string" ? attrs.agentKey : "Agent"),
    );
    return `@${name || "Agent"}`;
  }
  if (kind === "person") {
    const name = cleanChipMentionName(
      label || (typeof attrs.handle === "string" ? attrs.handle : "Person"),
    );
    return `@${name || "Person"}`;
  }
  if (kind === "date") {
    if (typeof attrs.date === "string" && isAllowedIsoDate(attrs.date)) {
      return formatSmartChipDate(attrs.date);
    }
    return label;
  }
  return (
    label ||
    (typeof attrs.artifactId === "string" ? attrs.artifactId : "Artifact")
  );
}

function validateChipKind(value: unknown): void {
  if (!isAllowedChipKind(value)) throw new RangeError("Invalid smartChip kind");
}

function validateChipLabel(value: unknown): void {
  if (!isAllowedChipLabel(value))
    throw new RangeError("Invalid smartChip label");
}

function validateChipToken(value: unknown): void {
  if (!isAllowedChipToken(value))
    throw new RangeError("Invalid smartChip token");
}

function validateChipMeta(value: unknown): void {
  if (!isAllowedChipMeta(value)) throw new RangeError("Invalid smartChip meta");
}

function validateArtifactId(value: unknown): void {
  if (!isAllowedArtifactId(value))
    throw new RangeError("Invalid smartChip artifactId");
}

function validateChipFormat(value: unknown): void {
  if (!isAllowedChipFormat(value))
    throw new RangeError("Invalid smartChip artifactFormat");
}

function validateIsoDate(value: unknown): void {
  if (!isAllowedIsoDate(value)) throw new RangeError("Invalid smartChip date");
}

function validateChipSuggestionType(value: unknown): void {
  if (value !== null && value !== "insert" && value !== "delete") {
    throw new RangeError("Invalid smartChip suggestionType");
  }
}

function validateImageSuggestionType(value: unknown): void {
  if (
    value !== null &&
    value !== "insert" &&
    value !== "delete" &&
    value !== "caption"
  ) {
    throw new RangeError("Invalid docImage suggestionType");
  }
}

function validateNullableSuggestionId(value: unknown): void {
  if (value !== null && !isAllowedSuggestionId(value)) {
    throw new RangeError("Invalid smartChip suggestionId");
  }
}

function validateNullableAuthorId(value: unknown): void {
  if (value !== null && !isAllowedAuthorId(value)) {
    throw new RangeError("Invalid smartChip authorId");
  }
}

const suggestionMarkAttrs = {
  suggestionId: { validate: validateSuggestionId },
  authorId: { validate: validateAuthorId },
  authorName: { default: "", validate: validateAuthorName },
  authorKind: { default: "user", validate: validateAuthorKind },
  createdAt: { default: "", validate: validateCreatedAt },
};

const marks: Record<string, MarkSpec> = {
  link: {
    attrs: {
      href: { validate: validateHref },
      title: { default: null, validate: validateTitle },
    },
    inclusive: false,
  },
  bold: {},
  italic: {},
  strike: {},
  code: { excludes: "code" },
  suggestionInsert: {
    attrs: suggestionMarkAttrs,
    inclusive: false,
    excludes: "suggestionInsert suggestionDelete",
  },
  suggestionDelete: {
    attrs: suggestionMarkAttrs,
    inclusive: false,
    excludes: "suggestionDelete suggestionInsert",
  },
};

export const docSchema = new Schema({ nodes, marks });
