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

const blockHintShape = {
  path: z.string().max(ANCHOR_LIMITS.path).optional(),
  line: z.number().int().min(1).optional(),
  page: z.number().int().min(1).optional(),
};
export const blockHintSchema = z.strictObject(blockHintShape);
const blockHintResponseSchema = z.object(blockHintShape);

const noteAnchorShape = { kind: z.literal("note") };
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
};
export const textAnchorSchema = z.strictObject({
  ...textAnchorBaseShape,
  block: blockHintSchema.optional(),
  /** Yjs RelativePosition pair (base64) for live collaborative docs (#2535). */
  yjs: yjsAnchorSchema.optional(),
});

const pinAnchorShape = {
  kind: z.literal("pin"),
  version,
  page: z.number().int().min(1).optional(),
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

export const anchorSchema = z.discriminatedUnion("kind", [
  noteAnchorSchema,
  textAnchorSchema,
  pinAnchorSchema,
  elementAnchorSchema,
]);

/** Forward-compatible anchor schema for API responses: accepts and strips unknown keys. */
export const anchorResponseSchema = z.discriminatedUnion("kind", [
  z.object(noteAnchorShape),
  z.object({
    ...textAnchorBaseShape,
    block: blockHintResponseSchema.optional(),
    yjs: yjsAnchorResponseSchema.optional(),
  }),
  z.object(pinAnchorShape),
  z.object(elementAnchorShape),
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
