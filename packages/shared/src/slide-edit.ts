import { z } from "zod";
import { slideElementIdSchema } from "./anchor.js";

/**
 * #5257: object editing on the real slide frame. The frame measures, previews
 * and proposes; the shell checks every value and is the only one that writes.
 * Positions named `deck` are in the slide's own pixels, `view` in the frame's
 * viewport pixels.
 */
const coord = z.number().finite().min(-100_000).max(100_000);
const extent = z.number().finite().min(0).max(100_000);
const box = z.strictObject({ x: coord, y: coord, w: extent, h: extent });
export type SlideBox = z.infer<typeof box>;

export const SLIDE_EDIT_HEX_RE = /^#[0-9a-f]{6}$/i;
const hex = z.string().regex(SLIDE_EDIT_HEX_RE);
const requestId = z.string().min(1).max(64);
/** `tag:nth-of-type(n)` steps from the slide's page element down to the object. */
export const SLIDE_PATH_RE =
  /^[a-z][a-z0-9-]*:nth-of-type\([1-9]\d{0,4}\)(?: > [a-z][a-z0-9-]*:nth-of-type\([1-9]\d{0,4}\))*$/;
const path = z.string().max(2048).regex(SLIDE_PATH_RE);
const slideIndex = z.number().int().min(0).max(10_000);

/** Smallest box an object can be resized to, in 960-wide deck pixels. */
export const SLIDE_EDIT_MIN = { w: 28, h: 24 } as const;
/** The deck width the design's sizes and positions are written for. */
export const SLIDE_EDIT_BASIS = { w: 960, h: 540 } as const;
export const SLIDE_EDIT_TEXT_PROBE = 160;

export const SLIDE_INSERT_KINDS = ["text", "rectangle", "ellipse"] as const;
export type SlideInsertKind = (typeof SLIDE_INSERT_KINDS)[number];

const PX = "-?\\d{1,6}(?:\\.\\d{1,3})?px";
const px = new RegExp(`^${PX}$`);
const FONT = `(?:"[\\p{L}\\p{N} ._+-]{1,64}"|-?[\\p{L}_][\\p{L}\\p{N}_-]{0,63}(?: [\\p{L}_][\\p{L}\\p{N}_-]{0,63}){0,7})`;
/** One family as a browser reports it: quoted, or plain words. */
export const SLIDE_FONT_RE = new RegExp(`^${FONT}$`, "u");
/** The longest `font-family` a frame may propose. */
export const SLIDE_FONTS_MAX = 240;
/** The only CSS a frame may ask the shell to write, and the values allowed for each. */
export const SLIDE_EDIT_PROPS: Readonly<Record<string, RegExp>> = {
  translate: new RegExp(`^${PX} ${PX}(?: ${PX})?$`),
  width: px,
  height: px,
  color: SLIDE_EDIT_HEX_RE,
  "background-color": SLIDE_EDIT_HEX_RE,
  "font-family": new RegExp(`^${FONT}(?:, ${FONT}){0,9}$`, "u"),
  display: /^inline-block$/,
  flex: /^0 0 auto$/,
  "max-width": /^none$/,
  "max-height": /^none$/,
  "min-width": /^0px$/,
  "min-height": /^0px$/,
  "z-index": /^\d{1,9}$/,
};
export const SlideEditDeclSchema = z
  .strictObject({
    prop: z.string().max(24),
    value: z.string().max(SLIDE_FONTS_MAX),
    important: z.boolean().optional(),
  })
  .refine(
    (d) =>
      Object.hasOwn(SLIDE_EDIT_PROPS, d.prop) &&
      (SLIDE_EDIT_PROPS[d.prop]?.test(d.value) ?? false),
    "unsupported style",
  );
export type SlideEditDecl = z.infer<typeof SlideEditDeclSchema>;

/** Enough to find the same element in the saved file, and to notice when it is not the same. */
export const SlideEditTargetSchema = z.strictObject({
  path,
  tag: z.string().min(1).max(64),
  elId: slideElementIdSchema.nullable(),
  /** The start of the element's text, whitespace collapsed. */
  text: z.string().max(SLIDE_EDIT_TEXT_PROBE),
});
export type SlideEditTarget = z.infer<typeof SlideEditTargetSchema>;

export const SlideEditObjectSchema = SlideEditTargetSchema.extend({
  kind: z.enum(["text", "shape", "image", "graphic"]),
  view: box,
  deck: box,
  color: hex.nullable(),
  can: z.strictObject({
    text: z.boolean(),
    move: z.boolean(),
    size: z.boolean(),
    color: z.boolean(),
  }),
});
export type SlideEditObject = z.infer<typeof SlideEditObjectSchema>;

const oa = z.literal(1);
const nonce = z.string().max(64).optional();

export const SlideInsertSchema = z.strictObject({
  elId: slideElementIdSchema,
  kind: z.enum(SLIDE_INSERT_KINDS),
});

/** Frame to shell. */
export const SLIDE_EDIT_FRAME_MESSAGES = [
  /** This page has a slide deck and can edit its objects. */
  z.strictObject({ oa, nonce, type: z.literal("slideEdit.ready") }),
  z.strictObject({
    oa,
    nonce,
    type: z.literal("slideEdit.state"),
    /** The request this answers; absent when the layout changed by itself. */
    requestId: requestId.optional(),
    slideIndex,
    page: box,
    deck: z.strictObject({ w: extent, h: extent }),
    empty: z.boolean(),
    typing: z.boolean(),
    selected: SlideEditObjectSchema.nullable(),
  }),
  /** The answer to `slideEdit.commit`, `.insert` and `.remove`. */
  z.strictObject({
    oa,
    nonce,
    type: z.literal("slideEdit.change"),
    requestId,
    slideIndex,
    target: SlideEditTargetSchema.nullable(),
    decls: z.array(SlideEditDeclSchema).max(16),
  }),
  z.strictObject({
    oa,
    nonce,
    type: z.literal("slideEdit.thumb"),
    requestId,
    dataUrl: z
      .string()
      .max(400_000)
      .regex(/^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/)
      .nullable(),
  }),
] as const;

/** Shell to frame. The frame obeys these only from the app's own origin. */
export const SLIDE_EDIT_SHELL_MESSAGES = [
  z.strictObject({
    oa,
    type: z.literal("slideEdit.mode"),
    active: z.boolean(),
  }),
  /** Select what is under a point, the object with an id, or nothing. */
  z.strictObject({
    oa,
    type: z.literal("slideEdit.select"),
    requestId,
    at: z.strictObject({ x: coord, y: coord }).optional(),
    elId: slideElementIdSchema.optional(),
  }),
  z.strictObject({
    oa,
    type: z.literal("slideEdit.preview"),
    change: z.union([
      z.strictObject({ op: z.literal("move"), x: coord, y: coord }),
      z.strictObject({
        op: z.literal("size"),
        w: extent,
        h: extent,
        /** The corner being dragged; the opposite one stays put. */
        corner: z.enum(["nw", "ne", "sw", "se"]),
      }),
      z.strictObject({ op: z.literal("color"), color: hex }),
    ]),
  }),
  z.strictObject({ oa, type: z.literal("slideEdit.cancel") }),
  /** Keep the preview and report what to write. `elId` names an object that has no id yet. */
  z.strictObject({
    oa,
    type: z.literal("slideEdit.commit"),
    requestId,
    elId: slideElementIdSchema,
  }),
  z.strictObject({
    oa,
    type: z.literal("slideEdit.insert"),
    requestId,
    object: SlideInsertSchema,
  }),
  z.strictObject({ oa, type: z.literal("slideEdit.remove"), requestId }),
  /** Start typing in the selected text (at a point when given), or stop. */
  z.strictObject({
    oa,
    type: z.literal("slideEdit.text"),
    active: z.boolean(),
    at: z.strictObject({ x: coord, y: coord }).optional(),
  }),
  z.strictObject({
    oa,
    type: z.literal("slideEdit.thumb"),
    requestId,
    index: slideIndex,
  }),
] as const;

const fmt = (n: number) => `${Math.round(n * 100) / 100}px`;

/** Text a new text object starts with. */
export const SLIDE_INSERT_TEXT = "Your text";

/**
 * Inline style for a new object, the same in the live frame and in the file.
 * Sizes come from the design's 960 by 540 deck and scale to this deck.
 */
export function slideInsertStyle(
  kind: SlideInsertKind,
  deck: { w: number; h: number },
): SlideEditInsertStyle {
  // A frame that is not laid out yet measures nothing: use the design's deck.
  const w = deck.w > 0 ? deck.w : SLIDE_EDIT_BASIS.w;
  const h = deck.h > 0 ? deck.h : SLIDE_EDIT_BASIS.h;
  const k = w / SLIDE_EDIT_BASIS.w;
  const b =
    kind === "text"
      ? { x: 240, y: 228, w: 480, h: 88 }
      : { x: 370, y: 160, w: 220, h: 220 };
  // The design's deck is 16 by 9: keep new objects centred on other shapes.
  const dy = (h / k - SLIDE_EDIT_BASIS.h) / 2;
  const base: SlideEditInsertStyle = [
    ["position", "absolute"],
    ["box-sizing", "border-box"],
    ["left", fmt(b.x * k)],
    ["top", fmt((b.y + dy) * k)],
    ["width", fmt(b.w * k)],
    ["height", fmt(b.h * k)],
    ["margin", "0px"],
  ];
  if (kind === "text")
    return [
      ...base,
      ["font-size", fmt(66 * k)],
      ["font-weight", "700"],
      ["line-height", "0.99"],
      ["letter-spacing", "-0.061em"],
      ["white-space", "pre-wrap"],
      ["overflow-wrap", "anywhere"],
    ];
  return [
    ...base,
    ["background-color", "#1743b3"],
    ...(kind === "ellipse"
      ? ([["border-radius", "50%"]] as SlideEditInsertStyle)
      : []),
  ];
}
export type SlideEditInsertStyle = [prop: string, value: string][];
