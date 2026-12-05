import { z } from "zod";

// Comment anchors (#682). One file on purpose: the Backend may still change
// the shape, so every type and cap lives here.

export const ANCHOR_LIMITS = {
  exact: 1000,
  context: 64,
  path: 256,
  contentHash: 128,
  elementLabel: 160,
} as const;

const version = z.number().int().min(1);
const unit = z.number().min(0).max(1);

export const blockHintSchema = z.strictObject({
  path: z.string().max(ANCHOR_LIMITS.path).optional(),
  line: z.number().int().min(1).optional(),
  page: z.number().int().min(1).optional(),
});

export const noteAnchorSchema = z.strictObject({ kind: z.literal("note") });

export const yjsAnchorSchema = z.strictObject({
  from: z.string().min(1).max(256),
  to: z.string().min(1).max(256),
});

export const textAnchorSchema = z.strictObject({
  kind: z.literal("text"),
  version,
  exact: z.string().min(1).max(ANCHOR_LIMITS.exact),
  prefix: z.string().max(ANCHOR_LIMITS.context),
  suffix: z.string().max(ANCHOR_LIMITS.context),
  block: blockHintSchema.optional(),
  /** Yjs RelativePosition pair (base64) for live collaborative docs (#2535). */
  yjs: yjsAnchorSchema.optional(),
});

export const pinAnchorSchema = z.strictObject({
  kind: z.literal("pin"),
  version,
  page: z.number().int().min(1).optional(),
  x: unit,
  y: unit,
  /** sha256 of the entry the server stamped; null when unknown (a free instance without a digest). */
  contentHash: z.string().min(1).max(ANCHOR_LIMITS.contentHash).nullable(),
});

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

export const elementAnchorSchema = z.strictObject({
  kind: z.literal("element"),
  version,
  path: z.string().min(1).max(ANCHOR_LIMITS.path).regex(elementPath),
  label: elementTextSchema,
  heading: elementTextSchema.optional(),
  x: unit,
  y: unit,
});
export type ElementAnchor = z.infer<typeof elementAnchorSchema>;

export const anchorSchema = z.discriminatedUnion("kind", [
  noteAnchorSchema,
  textAnchorSchema,
  pinAnchorSchema,
  elementAnchorSchema,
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
