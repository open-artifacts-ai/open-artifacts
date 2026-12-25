import { z } from "zod";

// Comment anchors (#682). One file on purpose: the Backend may still change
// the shape, so every type and cap lives here.

export const ANCHOR_LIMITS = {
  exact: 1000,
  context: 64,
  path: 256,
  contentHash: 128,
  elementLabel: 160,
  blockId: 96,
} as const;

/** Safe, deterministic or author-supplied block anchor ID (`data-oa-id`). */
export const BLOCK_ID_RE = /^[a-zA-Z0-9._:-]{1,96}$/;
export const blockIdSchema = z.string().regex(BLOCK_ID_RE);

const version = z.number().int().min(1);
const unit = z.number().min(0).max(1);
const finiteUnit = z.number().finite().min(0).max(1);

/** Strict caps for freehand drawing comment anchors on images and PDFs (#1468). */
export const DRAWING_LIMITS = {
  maxStrokes: 20,
  maxPointsPerStroke: 250,
  maxTotalPoints: 1000,
  maxBytes: 16_384,
  maxPage: 100_000,
  maxDimension: 100_000,
  quote: 200,
} as const;

/** Safe semantic stroke palette tokens (never raw CSS or SVG values, #1468). */
export const DRAWING_STROKE_COLORS = [
  "amber",
  "red",
  "blue",
  "green",
  "purple",
  "ink",
] as const;
export type DrawingStrokeColor = (typeof DRAWING_STROKE_COLORS)[number];
export const drawingStrokeColorSchema = z.enum(DRAWING_STROKE_COLORS);

/** Safe semantic stroke width tokens (never raw CSS/SVG units, #1468). */
export const DRAWING_STROKE_WIDTHS = ["thin", "medium", "thick"] as const;
export type DrawingStrokeWidth = (typeof DRAWING_STROKE_WIDTHS)[number];
export const drawingStrokeWidthSchema = z.enum(DRAWING_STROKE_WIDTHS);

export const DEFAULT_DRAWING_COLOR: DrawingStrokeColor = "amber";
export const DEFAULT_DRAWING_WIDTH: DrawingStrokeWidth = "medium";

/** Exact approved strings from spec fQDxUvo2UJanZTDy (Wording, #1468). */
export const DRAWING_STRINGS = {
  tool: "Draw",
  done: "Done",
  undo: "Undo",
  cancel: "Cancel",
  hint: "Draw on the page",
  marker: "Drawing",
  imageChanged: "The image changed since this was placed.",
  pdfPageChanged: "This page changed since this was placed.",
} as const;

/** A normalized point `[x, y]` in `[0, 1] x [0, 1]` (x: fraction of width, y: from top). */
export const drawingPointSchema = z.tuple([finiteUnit, finiteUnit]);
export type DrawingPoint = z.infer<typeof drawingPointSchema>;

const drawingStrokeShape = {
  points: z
    .array(drawingPointSchema)
    .min(1)
    .max(DRAWING_LIMITS.maxPointsPerStroke),
  color: drawingStrokeColorSchema,
  width: drawingStrokeWidthSchema,
};
export const drawingStrokeSchema = z.strictObject(drawingStrokeShape);
const drawingStrokeResponseSchema = z.object(drawingStrokeShape);
export type DrawingStroke = z.infer<typeof drawingStrokeSchema>;

/** Client-submitted stroke: `color` and `width` default to `"amber"` and `"medium"`. */
export const drawingStrokeInputSchema = z.strictObject({
  points: drawingStrokeShape.points,
  color: drawingStrokeColorSchema.default(DEFAULT_DRAWING_COLOR),
  width: drawingStrokeWidthSchema.default(DEFAULT_DRAWING_WIDTH),
});
export type DrawingStrokeInput = z.input<typeof drawingStrokeInputSchema>;

const drawingDim = z.number().finite().gt(0).max(DRAWING_LIMITS.maxDimension);
const drawingDimensionsShape = {
  width: drawingDim,
  height: drawingDim,
};
export const drawingDimensionsSchema = z.strictObject(drawingDimensionsShape);
const drawingDimensionsResponseSchema = z.object(drawingDimensionsShape);
export type DrawingDimensions = z.infer<typeof drawingDimensionsSchema>;

/** Optional nearest text quote on a drawing anchor (plain single-line text, no controls). */
export const drawingQuoteSchema = z
  .string()
  .trim()
  .min(1)
  .max(DRAWING_LIMITS.quote)
  .regex(/^[^\p{Cc}\p{Cf}\u2028\u2029]+$/u);

const drawingUtf8Encoder = new TextEncoder();

/** Total number of coordinate points across all strokes in a drawing anchor. */
export function drawingPointCount(
  strokes: readonly { points: readonly unknown[] }[],
): number {
  let total = 0;
  for (const s of strokes) total += s.points.length;
  return total;
}

/** UTF-8 byte length of a serialized drawing anchor payload. */
export function drawingPayloadBytes(anchor: unknown): number {
  return drawingUtf8Encoder.encode(JSON.stringify(anchor)).byteLength;
}

function validateDrawingCaps(
  val: { strokes: readonly { points: readonly unknown[] }[] },
  ctx: z.RefinementCtx,
): void {
  if (drawingPointCount(val.strokes) > DRAWING_LIMITS.maxTotalPoints) {
    ctx.addIssue({
      code: "custom",
      path: ["strokes"],
      message: `Drawing exceeds ${DRAWING_LIMITS.maxTotalPoints} total points`,
    });
  }
  if (drawingPayloadBytes(val) > DRAWING_LIMITS.maxBytes) {
    ctx.addIssue({
      code: "custom",
      path: [],
      message: `Drawing anchor exceeds ${DRAWING_LIMITS.maxBytes} bytes`,
    });
  }
}

const blockHintShape = {
  path: z.string().max(ANCHOR_LIMITS.path).optional(),
  line: z.number().int().min(1).optional(),
  page: z.number().int().min(1).optional(),
};
export const blockHintSchema = z.strictObject(blockHintShape);
const blockHintResponseSchema = z.object(blockHintShape);

/** Safe suggestion ID pairing a comment thread with an inline Doc suggestion (#4142). */
export const SUGGESTION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const suggestionIdSchema = z.string().regex(SUGGESTION_ID_RE);

/** Safe slide ID pairing a comment thread with a slide in `slides.json` (#4232). */
export const SLIDE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
export const slideIdSchema = z.string().regex(SLIDE_ID_RE);

/** Safe slide canvas element ID (`data-oa-el-id`) keeping element targets unambiguous (#4232). */
export const SLIDE_ELEMENT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const slideElementIdSchema = z.string().regex(SLIDE_ELEMENT_ID_RE);

/** Most text a tracked slide edit carries on either side (matches the canvas text cap, #4232). */
export const SLIDE_EDIT_TEXT_MAX = 4000;
/** Canvas element label shown on a slide suggestion card (#4232). */
export const SLIDE_EDIT_LABEL_MAX = 160;

const slideEditPct = z.number().min(0).max(100);
const slideEditBoxSchema = z.strictObject({
  x: slideEditPct,
  y: slideEditPct,
  w: slideEditPct,
  h: slideEditPct,
});
const slideEditColorSchema = z.string().regex(/^#[0-9a-f]{6}$/);
const slideEditTextSchema = z.string().max(SLIDE_EDIT_TEXT_MAX);

/**
 * A tracked Slides canvas edit proposed in Suggesting mode (#4232 Slice 3).
 * It rides on a note thread (`slideId` + `elementId` + `suggestionId`) so the
 * shared Comments & Suggestions rail can show Accept / Reject.
 */
export const slideEditSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("text"),
    label: z.string().max(SLIDE_EDIT_LABEL_MAX),
    before: slideEditTextSchema,
    after: slideEditTextSchema,
  }),
  z.strictObject({
    op: z.literal("box"),
    label: z.string().max(SLIDE_EDIT_LABEL_MAX),
    before: slideEditBoxSchema,
    after: slideEditBoxSchema,
  }),
  z.strictObject({
    op: z.literal("color"),
    label: z.string().max(SLIDE_EDIT_LABEL_MAX),
    before: slideEditColorSchema.nullable(),
    after: slideEditColorSchema,
  }),
  z.strictObject({
    op: z.literal("delete"),
    label: z.string().max(SLIDE_EDIT_LABEL_MAX),
    before: slideEditTextSchema,
  }),
]);
export type SlideEdit = z.infer<typeof slideEditSchema>;

const noteAnchorShape = {
  kind: z.literal("note"),
  /** Optional suggestion ID pairing this thread with an inline tracked suggestion (#4142). */
  suggestionId: suggestionIdSchema.optional(),
  /** Optional stable slide ID from `slides.json` keeping thread targets intact across reorders (#4232). */
  slideId: slideIdSchema.optional(),
  /** Optional stable slide canvas element ID (`data-oa-el-id`) for element-anchored Ask Agent (#4232). */
  elementId: slideElementIdSchema.optional(),
  /** Optional tracked slide canvas edit (Suggesting mode); needs `suggestionId`, `slideId` and `elementId` (#4232). */
  slideEdit: slideEditSchema.optional(),
};
export const noteAnchorSchema = z.strictObject(noteAnchorShape);

/** Canonical, padded base64; the server additionally checks the Yjs wire format. */
const relativePosition = z
  .string()
  .min(4)
  .max(256)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/)
  .refine((s) => {
    try {
      return btoa(atob(s)) === s;
    } catch {
      return false;
    }
  });
const yjsAnchorShape = { from: relativePosition, to: relativePosition };
export const yjsAnchorSchema = z.strictObject(yjsAnchorShape);
const yjsAnchorResponseSchema = z.object(yjsAnchorShape);

const textAnchorBaseShape = {
  kind: z.literal("text"),
  version,
  exact: z.string().min(1).max(ANCHOR_LIMITS.exact),
  prefix: z.string().max(ANCHOR_LIMITS.context),
  suffix: z.string().max(ANCHOR_LIMITS.context),
  /** Optional stable block anchor ID (`data-oa-id`) for fallback across v1 -> v2 edits (#3999). */
  blockId: blockIdSchema.optional(),
};
export const textAnchorSchema = z.strictObject({
  ...textAnchorBaseShape,
  block: blockHintSchema.optional(),
  /** Yjs RelativePosition pair (base64) for live collaborative docs (#2535). */
  yjs: yjsAnchorSchema.optional(),
  /** Native Design target. The quote is the label when the comment was made. */
  elementId: z.uuid().optional(),
});

const pinAnchorShape = {
  kind: z.literal("pin"),
  version,
  page: z.number().int().min(1).optional(),
  /**
   * #4540: a Design artboard pin. `x` and `y` are then fractions of that
   * board, so moving or resizing the board carries the pin with it. Only on
   * Design pages with `design.html_artboards` on; the server checks the board.
   */
  artboardId: z.uuid().optional(),
  x: unit,
  y: unit,
  /** sha256 of the entry the server stamped; null when unknown (a free instance without a digest). */
  contentHash: z.string().min(1).max(ANCHOR_LIMITS.contentHash).nullable(),
};
export const pinAnchorSchema = z.strictObject(pinAnchorShape);

// A child path made of tag names and positive sibling indices, or a simple ID.
const segment = "[a-z][a-z0-9-]*(?::nth-of-type\\([1-9][0-9]{0,5}\\))?";
const elementPath = new RegExp(
  `^(?:#[A-Za-z_][A-Za-z0-9_-]*|${segment})(?: ?> ?${segment})*$`,
);
const elementTextSchema = z
  .string()
  .min(1)
  .max(ANCHOR_LIMITS.elementLabel)
  .regex(/^[^<>\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u)
  .refine((s) => s.trim().length > 0);

const elementAnchorShape = {
  kind: z.literal("element"),
  version,
  path: z.string().min(1).max(ANCHOR_LIMITS.path).regex(elementPath),
  label: elementTextSchema,
  heading: elementTextSchema.optional(),
  x: unit,
  y: unit,
};
export const elementAnchorSchema = z.strictObject(elementAnchorShape);
export type ElementAnchor = z.infer<typeof elementAnchorSchema>;

const drawingAnchorBaseShape = {
  kind: z.literal("drawing"),
  version,
  /** 1-indexed PDF page number: required for PDFs, rejected on images. */
  page: z.number().int().min(1).max(DRAWING_LIMITS.maxPage).optional(),
  /** sha256 of the entry the server stamped; null when unknown (free instance without a digest). */
  contentHash: z.string().min(1).max(ANCHOR_LIMITS.contentHash).nullable(),
  /** Optional nearest text quote when there is one (e.g. nearby PDF text). */
  quote: drawingQuoteSchema.optional(),
};

export const drawingAnchorSchema = z
  .strictObject({
    ...drawingAnchorBaseShape,
    strokes: z.array(drawingStrokeSchema).min(1).max(DRAWING_LIMITS.maxStrokes),
    dimensions: drawingDimensionsSchema.optional(),
  })
  .superRefine(validateDrawingCaps);
export type DrawingAnchor = z.infer<typeof drawingAnchorSchema>;

/** Client-submitted drawing anchor: `version` and `contentHash` are optional; server stamps both. */
export const drawingAnchorInputSchema = z
  .strictObject({
    kind: z.literal("drawing"),
    version: version.optional(),
    page: drawingAnchorBaseShape.page,
    strokes: z
      .array(drawingStrokeInputSchema)
      .min(1)
      .max(DRAWING_LIMITS.maxStrokes),
    contentHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    dimensions: drawingDimensionsSchema.optional(),
    quote: drawingQuoteSchema.optional(),
  })
  .superRefine(validateDrawingCaps);
export type DrawingAnchorInput = z.input<typeof drawingAnchorInputSchema>;

export type DrawingDriftFormat = "image" | "pdf";
export type DrawingDriftReason = "content_hash" | "dimensions";
export type DrawingDrift = {
  changed: boolean;
  reason: DrawingDriftReason | null;
  /** Exact spec copy when changed, else null. */
  message: string | null;
};

/** Exact spec message when the underlying image or PDF page changed (#1468). */
export function drawingChangedMessage(format: DrawingDriftFormat): string {
  return format === "image"
    ? DRAWING_STRINGS.imageChanged
    : DRAWING_STRINGS.pdfPageChanged;
}

/**
 * Detects whether the artifact version or page changed since a drawing anchor
 * was placed (#1468). Checks authoritative entry `contentHash` first, then
 * recorded page/image `dimensions` (when known on both sides). Unknown hashes
 * or dimensions never falsely claim a change.
 */
export function detectDrawingDrift(
  anchor: Pick<DrawingAnchor, "contentHash" | "dimensions">,
  current: {
    contentHash?: string | null;
    dimensions?: DrawingDimensions | null;
  },
  format: DrawingDriftFormat,
): DrawingDrift {
  if (
    anchor.contentHash &&
    current.contentHash &&
    anchor.contentHash !== current.contentHash
  ) {
    return {
      changed: true,
      reason: "content_hash",
      message: drawingChangedMessage(format),
    };
  }
  if (
    anchor.dimensions &&
    current.dimensions &&
    (anchor.dimensions.width !== current.dimensions.width ||
      anchor.dimensions.height !== current.dimensions.height)
  ) {
    return {
      changed: true,
      reason: "dimensions",
      message: drawingChangedMessage(format),
    };
  }
  return { changed: false, reason: null, message: null };
}

export const anchorSchema = z.discriminatedUnion("kind", [
  noteAnchorSchema,
  textAnchorSchema,
  pinAnchorSchema,
  elementAnchorSchema,
  drawingAnchorSchema,
]);

/** Forward-compatible anchor schema for API responses: accepts and strips unknown keys. */
export const anchorResponseSchema = z.discriminatedUnion("kind", [
  z.object(noteAnchorShape),
  z.object({
    ...textAnchorBaseShape,
    elementId: z.uuid().optional(),
    block: blockHintResponseSchema.optional(),
    yjs: yjsAnchorResponseSchema.optional(),
  }),
  z.object(pinAnchorShape),
  z.object(elementAnchorShape),
  z.object({
    ...drawingAnchorBaseShape,
    strokes: z
      .array(drawingStrokeResponseSchema)
      .min(1)
      .max(DRAWING_LIMITS.maxStrokes),
    dimensions: drawingDimensionsResponseSchema.optional(),
  }),
]);

/** A selection as the frame reports it: the shell adds the version it is viewing. */
export const selectionAnchorSchema = textAnchorSchema.omit({ version: true });
export type SelectionAnchor = z.infer<typeof selectionAnchorSchema>;

export type BlockHint = z.infer<typeof blockHintSchema>;
export type YjsAnchor = z.infer<typeof yjsAnchorSchema>;
export type NoteAnchor = z.infer<typeof noteAnchorSchema>;
export type TextAnchor = z.infer<typeof textAnchorSchema>;
export type PinAnchor = z.infer<typeof pinAnchorSchema>;
export type Anchor = z.infer<typeof anchorSchema>;
