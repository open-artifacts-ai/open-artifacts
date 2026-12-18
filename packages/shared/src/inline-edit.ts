import { z } from "zod";
import { blockIdSchema } from "./anchor.js";
import { inferFormat, isTextContentType, isTextPath } from "./formats.js";
import { LIMITS } from "./limits.js";
import { isBinaryContentType } from "./sniff.js";

/**
 * Surgical inline text editing contract (#4143).
 *
 * Shared across Slice 1 (REST + surgical patch engine), Slice 2 (iframe
 * contentEditable bridge), and Slice 3 (live multi-editor DO room) so every
 * layer speaks the exact same locator, allowlist, and patch schema.
 */

/** Safe leaf-text HTML tags permitted for surgical inline text patching. */
export const INLINE_EDIT_SAFE_TAGS = [
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "li",
  "td",
  "th",
  "dt",
  "dd",
  "blockquote",
  "figcaption",
  "span",
  "div",
] as const;

export type InlineEditSafeTag = (typeof INLINE_EDIT_SAFE_TAGS)[number];

/** Explicitly forbidden HTML tags (never patchable directly or as an ancestor). */
export const INLINE_EDIT_FORBIDDEN_TAGS = [
  "script",
  "style",
  "svg",
  "canvas",
  "button",
  "input",
  "textarea",
  "select",
  "option",
  "optgroup",
  "fieldset",
  "datalist",
  "output",
  "iframe",
  "object",
  "embed",
  "form",
  "noscript",
  "template",
  "audio",
  "video",
  "source",
  "math",
  "head",
] as const;

export const INLINE_EDIT_LIMITS = {
  /** Max patches in one inline-edit request. */
  maxPatches: 200,
  /** Max UTF-16 code units for a single patch's beforeText or afterText. */
  maxPatchTextChars: 32_768,
  /** Max total combined beforeText + afterText bytes across one request. */
  maxRequestTextBytes: 128 * 1024,
  /** Max structural element path length. */
  maxPathChars: 512,
  /** Max version message length. */
  maxMessageChars: 240,
  /** Max occurrence disambiguator index. */
  maxOccurrence: 10_000,
} as const;

/** Safe opaque edit session ID used to coalesce pauses into 1 version per session. */
export const INLINE_EDIT_SESSION_ID_RE = /^[a-zA-Z0-9._:-]{8,128}$/;

export const InlineEditSessionIdSchema = z
  .string()
  .regex(
    INLINE_EDIT_SESSION_ID_RE,
    "editSessionId must be 8-128 chars of [a-zA-Z0-9._:-]",
  );

/**
 * Structural element path segment syntax: tag name with optional
 * `:nth-of-type(n)` (1-based), or a leading `#id`.
 */
const ELEMENT_PATH_SEGMENT =
  "[a-z][a-z0-9-]*(?::nth-of-type\\([1-9][0-9]{0,5}\\))?";
export const INLINE_EDIT_ELEMENT_PATH_RE = new RegExp(
  `^(?:#[A-Za-z_][A-Za-z0-9_-]*|${ELEMENT_PATH_SEGMENT})(?: ?> ?${ELEMENT_PATH_SEGMENT})*$`,
);

/** Reject NUL bytes in plain-text inline edits. */
const noNul = (s: string) => !s.includes("\u0000");

const patchTextSchema = z
  .string()
  .max(INLINE_EDIT_LIMITS.maxPatchTextChars)
  .refine(noNul, "Text must not contain NUL bytes");

/** Locate an HTML leaf element by its stable `data-oa-id` attribute. */
export const InlineEditOaIdLocatorSchema = z.strictObject({
  kind: z.literal("oa_id"),
  oaId: blockIdSchema,
  occurrence: z
    .number()
    .int()
    .min(0)
    .max(INLINE_EDIT_LIMITS.maxOccurrence)
    .optional(),
});

/** Locate an HTML leaf element by deterministic structural element path. */
export const InlineEditElementPathLocatorSchema = z.strictObject({
  kind: z.literal("element_path"),
  path: z
    .string()
    .min(1)
    .max(INLINE_EDIT_LIMITS.maxPathChars)
    .regex(
      INLINE_EDIT_ELEMENT_PATH_RE,
      "Invalid structural element path syntax",
    ),
  occurrence: z
    .number()
    .int()
    .min(0)
    .max(INLINE_EDIT_LIMITS.maxOccurrence)
    .optional(),
});

/** Markdown block kinds permitted for inline text edits. */
export const INLINE_EDIT_MARKDOWN_BLOCK_KINDS = [
  "heading",
  "paragraph",
  "list_item",
  "blockquote",
  "table_cell",
] as const;

export type InlineEditMarkdownBlockKind =
  (typeof INLINE_EDIT_MARKDOWN_BLOCK_KINDS)[number];

/** Locate an editable Markdown text span outside frontmatter and code fences. */
export const InlineEditMarkdownBlockLocatorSchema = z.strictObject({
  kind: z.literal("markdown_block"),
  /** Optional 1-based line number in the expectedVersion Markdown source. */
  line: z.number().int().min(1).max(1_000_000).optional(),
  /** Optional 0-based occurrence disambiguator among editable matches. */
  occurrence: z
    .number()
    .int()
    .min(0)
    .max(INLINE_EDIT_LIMITS.maxOccurrence)
    .optional(),
  /** Optional Markdown block kind hint. */
  blockKind: z.enum(INLINE_EDIT_MARKDOWN_BLOCK_KINDS).optional(),
});

export const InlineEditLocatorSchema = z.discriminatedUnion("kind", [
  InlineEditOaIdLocatorSchema,
  InlineEditElementPathLocatorSchema,
  InlineEditMarkdownBlockLocatorSchema,
]);

export type InlineEditOaIdLocator = z.infer<typeof InlineEditOaIdLocatorSchema>;
export type InlineEditElementPathLocator = z.infer<
  typeof InlineEditElementPathLocatorSchema
>;
export type InlineEditMarkdownBlockLocator = z.infer<
  typeof InlineEditMarkdownBlockLocatorSchema
>;
export type InlineEditLocator = z.infer<typeof InlineEditLocatorSchema>;

/**
 * Canonical deterministic key for an `InlineEditLocator`.
 * Independent of per-iframe counters or activation history so multiple editors
 * always resolve and coalesce the exact same block.
 */
export function inlineEditLocatorKey(locator: InlineEditLocator): string {
  switch (locator.kind) {
    case "oa_id":
      return `oa_id:${locator.oaId}:${locator.occurrence ?? 0}`;
    case "element_path":
      return `element_path:${locator.path.replace(/\s*>\s*/g, " > ")}:${locator.occurrence ?? 0}`;
    case "markdown_block":
      return `markdown_block:${locator.line ?? ""}:${locator.blockKind ?? ""}:${locator.occurrence ?? 0}`;
  }
}

/**
 * Canonical key for keying dirty leaves in `InlineEditRoom` and client live-leaf caches.
 * Uses `inlineEditLocatorKey(locator)` directly for unambiguous locators (`oa_id`,
 * `element_path`, and line-addressed non-table-cell `markdown_block`) so two editors
 * never collide or duplicate even with different iframe-local `leafId`s.
 * For `table_cell` with a `leafId`, keys by stable row (`line`) + `leafId` WITHOUT
 * mutable `occurrence` so refilling an empty cell never creates two keys for the same
 * cell when its occurrence index shifts.
 * For line-less `markdown_block` with a `leafId`, appends `leafId` so distinct blocks
 * without line numbers never collide.
 */
export function inlineEditRoomLeafKey(
  locator: InlineEditLocator,
  leafId?: string,
): string {
  if (
    locator.kind === "markdown_block" &&
    locator.blockKind === "table_cell" &&
    leafId &&
    leafId.length > 0
  ) {
    return `markdown_block:${locator.line ?? ""}:table_cell:${leafId}`;
  }
  const base = inlineEditLocatorKey(locator);
  if (
    locator.kind === "markdown_block" &&
    locator.line === undefined &&
    leafId &&
    leafId.length > 0
  ) {
    return `${base}:${leafId}`;
  }
  return base;
}

/** One atomic surgical leaf-text patch. */
export const InlineEditPatchSchema = z.strictObject({
  locator: InlineEditLocatorSchema,
  beforeText: patchTextSchema,
  afterText: patchTextSchema,
});

export type InlineEditPatch = z.infer<typeof InlineEditPatchSchema>;

/** Request body for `POST /api/v1/artifacts/:id/inline-edit`. */
export const InlineEditInputSchema = z.strictObject({
  editSessionId: InlineEditSessionIdSchema,
  expectedVersion: z.number().int().min(1),
  patches: z
    .array(InlineEditPatchSchema)
    .min(1)
    .max(INLINE_EDIT_LIMITS.maxPatches),
  message: z
    .string()
    .trim()
    .min(1)
    .max(INLINE_EDIT_LIMITS.maxMessageChars)
    .optional(),
});

export type InlineEditInput = z.infer<typeof InlineEditInputSchema>;

/** Response payload for `POST /api/v1/artifacts/:id/inline-edit`. */
export const InlineEditResultSchema = z.object({
  id: z.string(),
  version: z.number().int().min(1),
  previousVersion: z.number().int().min(1),
  coalesced: z.boolean(),
  editSessionId: InlineEditSessionIdSchema,
  contentHash: z.string().min(1),
  appliedPatches: z.number().int().min(1),
  url: z.string(),
});

export type InlineEditResult = z.infer<typeof InlineEditResultSchema>;

/** Typed failure reasons returned by the surgical patch engine. */
export type InlineEditPatchErrorCode = "conflict" | "rejected";

export type InlineEditPatchErrorReason =
  | "locator_not_found"
  | "ambiguous_locator"
  | "before_text_mismatch"
  | "overlapping_patch"
  | "forbidden_tag"
  | "forbidden_ancestor"
  | "forbidden_namespace"
  | "non_leaf_element"
  | "event_handler_attribute"
  | "non_editable_element"
  | "unsafe_markup"
  | "unpatchable_source_location"
  | "forbidden_region"
  | "invalid_locator_for_format"
  | "empty_before_text";

export interface InlineEditPatchFailure {
  ok: false;
  code: InlineEditPatchErrorCode;
  reason: InlineEditPatchErrorReason;
  patchIndex: number;
  message: string;
  actualText?: string;
  matchCount?: number;
}

export interface InlineEditPatchSuccess {
  ok: true;
  content: string;
  appliedPatches: number;
}

export type InlineEditPatchOutcome =
  | InlineEditPatchSuccess
  | InlineEditPatchFailure;

// ------------------------------------------------------------------ Slice 3: Live Multi-Editor Sync & Presence

/** Limits for the real-time inline-edit WebSocket room (#4143 Slice 3). */
export const INLINE_EDIT_ROOM_LIMITS = {
  /** Max concurrent editor sockets in a single artifact's inline-edit room. */
  maxEditorsPerRoom: 25,
  /** Max concurrent inline-edit sockets per signed-in user in one room. */
  maxSocketsPerEditor: 5,
  /** Sliding 1-second message rate limit per connected socket. */
  maxMessagesPerSec: 30,
  /** Max raw WebSocket frame size (bytes) accepted before JSON parsing. */
  maxWsFrameBytes: 96 * 1024,
  /** Max distinct dirty live leaves held in room memory/KV before flushing. */
  maxLiveLeaves: 500,
  /** Coalesced persistence pause delay (ms) after the last live patch. */
  flushDebounceMs: 1_200,
} as const;

/** Collaborator accent colors (first matches Design of Record `--oa-collab: #0d9488`). */
export const INLINE_EDIT_COLLAB_COLORS = [
  "#0d9488",
  "#7c3aed",
  "#d97706",
  "#db2777",
  "#059669",
  "#2563eb",
  "#dc2626",
  "#0891b2",
] as const;

const leafIdSchema = z
  .string()
  .min(1)
  .max(INLINE_EDIT_LIMITS.maxPathChars + 64);
const editorKeySchema = z.string().min(1).max(64);
const hexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);

/** Live presence snapshot for one connected editor in an InlineEditRoom. */
export const InlineEditEditorPresenceSchema = z.strictObject({
  editorKey: editorKeySchema,
  userId: z.string().min(1).max(64),
  displayName: z.string().min(1).max(80),
  initials: z.string().min(1).max(4),
  color: hexColorSchema,
  focusedLeafId: leafIdSchema.nullable(),
  focusedLocator: InlineEditLocatorSchema.nullable().optional(),
});
export type InlineEditEditorPresence = z.infer<
  typeof InlineEditEditorPresenceSchema
>;

/** One remote collaborator focus cue sent into the sandboxed iframe. */
export const InlineEditRemoteFocusEntrySchema = z.strictObject({
  editorKey: editorKeySchema,
  displayName: z.string().min(1).max(80),
  color: hexColorSchema,
  leafId: leafIdSchema,
  locator: InlineEditLocatorSchema.nullable().optional(),
});
export type InlineEditRemoteFocusEntry = z.infer<
  typeof InlineEditRemoteFocusEntrySchema
>;

/** In-flight live leaf override tracked by InlineEditRoom for late joiners & coalesced saves. */
export const InlineEditLiveLeafSchema = z.strictObject({
  leafId: leafIdSchema,
  locator: InlineEditLocatorSchema,
  baseText: patchTextSchema,
  text: patchTextSchema,
  updatedBy: editorKeySchema,
});
export type InlineEditLiveLeaf = z.infer<typeof InlineEditLiveLeafSchema>;

/** Typed client -> server WebSocket messages for `GET /api/v1/artifacts/:id/inline-edit/ws`. */
export const InlineEditClientMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("focus"),
    leafId: leafIdSchema.nullable(),
    locator: InlineEditLocatorSchema.nullable().optional(),
  }),
  z.strictObject({
    type: z.literal("patch"),
    leafId: leafIdSchema,
    locator: InlineEditLocatorSchema,
    beforeText: patchTextSchema,
    afterText: patchTextSchema,
    clientSeq: z.number().int().min(0).max(1_000_000_000),
  }),
  z.strictObject({
    type: z.literal("flush"),
    requestId: z.string().min(1).max(64).optional(),
  }),
  z.strictObject({
    type: z.literal("ping"),
  }),
]);
export type InlineEditClientMessage = z.infer<
  typeof InlineEditClientMessageSchema
>;

/** Typed server -> client WebSocket messages from `InlineEditRoom`. */
export const InlineEditServerMessageSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("hello"),
    editorKey: editorKeySchema,
    baseVersion: z.number().int().min(1),
    editSessionId: InlineEditSessionIdSchema,
    editors: z
      .array(InlineEditEditorPresenceSchema)
      .max(INLINE_EDIT_ROOM_LIMITS.maxEditorsPerRoom),
    liveLeaves: z
      .array(InlineEditLiveLeafSchema)
      .max(INLINE_EDIT_ROOM_LIMITS.maxLiveLeaves),
  }),
  z.strictObject({
    type: z.literal("presence"),
    editors: z
      .array(InlineEditEditorPresenceSchema)
      .max(INLINE_EDIT_ROOM_LIMITS.maxEditorsPerRoom),
  }),
  z.strictObject({
    type: z.literal("focus"),
    editorKey: editorKeySchema,
    userId: z.string().min(1).max(64),
    displayName: z.string().min(1).max(80),
    initials: z.string().min(1).max(4),
    color: hexColorSchema,
    leafId: leafIdSchema.nullable(),
    locator: InlineEditLocatorSchema.nullable().optional(),
  }),
  z.strictObject({
    type: z.literal("patch"),
    editorKey: editorKeySchema,
    userId: z.string().min(1).max(64),
    leafId: leafIdSchema,
    locator: InlineEditLocatorSchema,
    beforeText: patchTextSchema,
    afterText: patchTextSchema,
    clientSeq: z.number().int().min(0).max(1_000_000_000),
  }),
  z.strictObject({
    type: z.literal("saved"),
    version: z.number().int().min(1),
    previousVersion: z.number().int().min(1),
    coalesced: z.boolean(),
    contentHash: z.string().min(1),
    editSessionId: InlineEditSessionIdSchema,
    /** Per-editor clientSeq values actually persisted in this batch (keyed by editorKey). */
    ackedSeqs: z
      .record(
        editorKeySchema,
        z.array(z.number().int().min(0).max(1_000_000_000)),
      )
      .optional(),
    /** Last persisted text per canonical room leaf key (`inlineEditRoomLeafKey`) in this batch. */
    persistedLeaves: z
      .record(
        z
          .string()
          .min(1)
          .max(INLINE_EDIT_LIMITS.maxPathChars + 256),
        patchTextSchema,
      )
      .optional(),
    /** True when additional dirty leaves remain queued in the room after this chunk saved. */
    hasMoreDirty: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("reset"),
    baseVersion: z.number().int().min(1),
    editSessionId: InlineEditSessionIdSchema,
  }),
  z.strictObject({
    type: z.literal("conflict"),
    currentVersion: z.number().int().min(1),
    message: z.string().min(1).max(300),
  }),
  z.strictObject({
    type: z.literal("flushed"),
    requestId: z.string().min(1).max(64),
    ok: z.boolean(),
    version: z.number().int().min(1).optional(),
    error: z.string().max(300).optional(),
  }),
  z.strictObject({
    type: z.literal("error"),
    code: z.string().min(1).max(64),
    message: z.string().min(1).max(300),
  }),
  z.strictObject({
    type: z.literal("pong"),
  }),
]);
export type InlineEditServerMessage = z.infer<
  typeof InlineEditServerMessageSchema
>;

// ------------------------------------------------------------------ Slice 4: Edit Source Escape Hatch

/** Limits for raw source editing (`POST /api/v1/artifacts/:id/inline-edit/source`, #4143 Slice 4). */
export const INLINE_EDIT_SOURCE_LIMITS = {
  /** Max modified text files submitted in a single source save request. */
  maxFilesPerSave: 32,
  /** Max UTF-8 bytes for a single edited source file. */
  maxFileBytes: 256 * 1024,
  /** Max combined UTF-8 bytes across all files in one source save request. */
  maxTotalBytes: 256 * 1024,
} as const;

/** Known binary file extensions that are always shown read-only in Edit Source. */
const SOURCE_BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "ico",
  "bmp",
  "tiff",
  "tif",
  "heic",
  "heif",
  "pdf",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "mp3",
  "wav",
  "ogg",
  "flac",
  "aac",
  "m4a",
  "mp4",
  "webm",
  "mov",
  "avi",
  "mkv",
  "wasm",
  "zip",
  "gz",
  "gzip",
  "tar",
  "tgz",
  "7z",
  "rar",
  "xz",
  "bz2",
  "sqlite",
  "sqlite3",
  "db",
  "bin",
  "exe",
  "dll",
  "so",
  "dylib",
  "dmg",
  "pkg",
]);

function sourceExtOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

/**
 * Fast metadata heuristic for whether a bundle file is potentially editable as
 * UTF-8 text in Edit Source. Final authority is always UTF-8 byte sniffing via
 * `sniff.ts` (`isUtf8Text` + `detectBinary`).
 */
export function isSourceEditableMetadata(
  path: string,
  contentType: string,
): boolean {
  const ext = sourceExtOf(path);
  if (ext && SOURCE_BINARY_EXTENSIONS.has(ext)) return false;
  if (isBinaryContentType(contentType)) return false;
  if (isTextContentType(contentType)) return true;
  if (ext === "svg") return true;
  const fmt = inferFormat(path);
  if (fmt === "html" || fmt === "markdown" || fmt === "code") return true;
  return isTextPath(path);
}

/** One edited UTF-8 source file submitted to `POST /api/v1/artifacts/:id/inline-edit/source`. */
export const InlineEditSourceFileSchema = z.strictObject({
  path: z.string().min(1).max(LIMITS.pathMaxChars),
  content: z.string().refine(noNul, "Source file must not contain NUL bytes"),
  /** Optional SHA-256 hex digest of this file when loaded; catches concurrent same-version coalesced edits. */
  expectedDigest: z.string().min(1).max(128).optional(),
});
export type InlineEditSourceFile = z.infer<typeof InlineEditSourceFileSchema>;

/** Request body for `POST /api/v1/artifacts/:id/inline-edit/source`. */
export const InlineEditSourceInputSchema = z.strictObject({
  editSessionId: InlineEditSessionIdSchema,
  expectedVersion: z.number().int().min(1),
  /** Optional entry contentHash (SHA-256 hex) observed when source was loaded; catches concurrent coalesced saves at the same version. */
  expectedContentHash: z.string().min(1).max(128).optional(),
  files: z
    .array(InlineEditSourceFileSchema)
    .min(1)
    .max(INLINE_EDIT_SOURCE_LIMITS.maxFilesPerSave),
  message: z
    .string()
    .trim()
    .min(1)
    .max(INLINE_EDIT_LIMITS.maxMessageChars)
    .optional(),
});
export type InlineEditSourceInput = z.infer<typeof InlineEditSourceInputSchema>;

/** Response payload for `POST /api/v1/artifacts/:id/inline-edit/source`. */
export const InlineEditSourceResultSchema = z.object({
  id: z.string(),
  version: z.number().int().min(1),
  previousVersion: z.number().int().min(1),
  coalesced: z.boolean(),
  editSessionId: InlineEditSessionIdSchema,
  contentHash: z.string().min(1),
  updatedFiles: z.array(z.string()).min(1),
  /** Per-file SHA-256 hex digests for every file written by this save, used to advance client conflict guards. */
  fileDigests: z.record(z.string(), z.string().min(1)).optional(),
  url: z.string(),
});
export type InlineEditSourceResult = z.infer<
  typeof InlineEditSourceResultSchema
>;
