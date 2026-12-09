import { z } from "zod";
import { blockIdSchema } from "./anchor.js";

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
