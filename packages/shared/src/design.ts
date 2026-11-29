import { z } from "zod";
import { CommentThreadSchema } from "./comments.js";
import { isId } from "./ids.js";

export const DESIGN_PREVIEW = "design/index.html";
export const DESIGN_SOURCE = "design/project.json";
export const DESIGN_ASSET = "design/mark.svg";
export const DESIGN_ELEMENT_HISTORY_LIMIT = 256;
export const DESIGN_BOARDS = ["welcome", "review"] as const;
export const designBoardPath = (board: string) => `design/${board}.html`;
export const DESIGN_FIELDS = {
  "welcome.heading.title": z.string().trim().min(1).max(160),
  "review.heading.title": z.string().trim().min(1).max(160),
  "welcome.action.label": z.string().trim().min(1).max(80),
  "review.action.label": z.string().trim().min(1).max(80),
  "component.button.corner": z.number().int().min(0).max(32),
  "token.spacing": z.number().int().min(4).max(48),
  "asset.mark": z.enum(["sun", "moon"]),
};
export type DesignField = keyof typeof DESIGN_FIELDS;
export const DesignFieldSchema = z.enum(
  Object.keys(DESIGN_FIELDS) as DesignField[],
);
export type DesignValue = string | number;
const Value = z.union([z.string().max(160), z.number().int()]);
const Revision = z.uuid();
const Version = z.number().int().positive().max(999_999_999);
export const DesignLabelSchema = z.string().trim().min(1).max(160);
const Label = DesignLabelSchema;
export const DesignElementIdSchema = z.uuid();
export const designElementField = (id: string) => `element.${id}` as const;
export const designAppearanceField = (id: string) =>
  `appearance.${id}` as const;
export const DesignElementKindSchema = z.enum([
  "heading",
  "text",
  "button",
  "input",
  "rectangle",
  "ellipse",
  "container",
  "image",
]);
export type DesignElementKind = z.infer<typeof DesignElementKindSchema>;
const pixels = (min: number, max: number) => z.number().int().min(min).max(max);
export const DESIGN_IMAGE_MAX_BYTES = 12 * 1024;
export const DESIGN_IMAGE_MAX_SIDE = 8192;
export const DESIGN_IMAGE_MAX_PIXELS = 32_000_000;
const LegacyDesignImageSchema = z
  .string()
  .max((DESIGN_IMAGE_MAX_BYTES * 4) / 3 + 24)
  .regex(
    /^data:image\/(?:png;base64,iVBORw0KGgo|jpeg;base64,\/9j\/|webp;base64,UklGR)[A-Za-z0-9+/]*={0,2}$/,
  );
export const DesignImagePathSchema = z
  .string()
  .regex(/^design\/assets\/[a-f0-9]{64}\.(png|jpg|webp)$/);
export const DesignImageSchema = z.union([
  LegacyDesignImageSchema,
  DesignImagePathSchema,
]);
const Color = z.string().regex(/^#[\da-f]{6}$/i);
export const DesignArtboardBackgroundSchema = z.union([
  z.literal("transparent"),
  Color,
]);
const DesignStyleNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);
const DesignStyleSchema = z.strictObject({
  width: pixels(1, 4096).optional(),
  height: pixels(1, 4096).optional(),
  widthMode: z.enum(["fixed", "fill", "hug"]).optional(),
  heightMode: z.enum(["fixed", "fill", "hug"]).optional(),
  gap: pixels(0, 256).optional(),
  padding: pixels(0, 256).optional(),
  radius: pixels(0, 256).optional(),
  fontSize: pixels(8, 160).optional(),
  fill: Color.optional(),
  color: Color.optional(),
  direction: z.enum(["row", "column"]).optional(),
  wrap: z.boolean().optional(),
  align: z.enum(["start", "center", "end", "stretch"]).optional(),
  justify: z.enum(["start", "center", "end", "space-between"]).optional(),
});
export const DesignStylesSchema = z
  .record(DesignStyleNameSchema, DesignStyleSchema)
  .refine(
    (styles) => Object.keys(styles).length <= 32,
    "Use up to 32 shared styles.",
  );
export const DesignAppearanceSchema = DesignStyleSchema.extend({
  style: DesignStyleNameSchema.optional(),
  image: DesignImageSchema.optional(),
  asset: z.enum(["sun", "moon"]).optional(),
});
export type DesignAppearance = z.infer<typeof DesignAppearanceSchema>;
export function resolveDesignAppearance(
  appearance?: DesignAppearance | null,
  styles?: z.infer<typeof DesignStylesSchema> | null,
) {
  return appearance?.style && styles
    ? { ...styles[appearance.style], ...appearance }
    : appearance;
}

export function designMark(asset: "sun" | "moon") {
  const shape =
    asset === "sun"
      ? '<circle cx="24" cy="24" r="13"/>'
      : '<path d="M37 30A16 16 0 0 1 18 11a16 16 0 1 0 19 19Z"/>';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="#2350d0">${shape}</svg>`;
}

export const DESIGN_POSITION_LIMIT = 100_000;
const Coordinate = z
  .number()
  .int()
  .min(-DESIGN_POSITION_LIMIT)
  .max(DESIGN_POSITION_LIMIT);
export const DesignLayerPlacementSchema = z.strictObject({
  mode: z.literal("free"),
  x: Coordinate,
  y: Coordinate,
});
export type DesignLayerPlacement = z.infer<typeof DesignLayerPlacementSchema>;

export function designFreeSizingIssue(appearance?: DesignAppearance | null) {
  for (const axis of ["width", "height"] as const) {
    const mode = appearance?.[`${axis}Mode`];
    if (mode === "fill") return { axis, reason: "design_free_fill" } as const;
    if (mode === "fixed" && appearance?.[axis] === undefined)
      return { axis, reason: "design_free_fixed_size" } as const;
  }
}

export function designElementStyles(
  kind: DesignElementKind,
  appearance?: DesignAppearance | null,
  parentDirection?: "row" | "column",
  placement?: DesignLayerPlacement,
) {
  if (placement) parentDirection = undefined;
  const shape = kind === "rectangle" || kind === "ellipse";
  const {
    width = shape ? 96 : kind === "image" ? 64 : undefined,
    height = shape ? 64 : undefined,
    widthMode,
    heightMode,
    gap = kind === "container" ? 12 : undefined,
    padding = kind === "container" ? 12 : undefined,
    radius,
    fontSize,
    fill = shape ? "#dbe5ff" : undefined,
    color,
    direction,
    wrap,
    align,
    justify,
  } = appearance ?? {};
  const grow =
    (parentDirection === "row" && widthMode === "fill") ||
    (parentDirection === "column" && heightMode === "fill");
  const size = (
    mode: typeof widthMode,
    pixels: number | undefined,
    mainAxis: boolean,
  ) =>
    mode === "fill"
      ? mainAxis
        ? "0px"
        : "100%"
      : mode === "hug"
        ? placement
          ? "max-content"
          : "fit-content"
        : pixels === undefined
          ? undefined
          : `${pixels}px`;
  const inlineSize = size(widthMode, width, parentDirection === "row");
  const blockSize = size(heightMode, height, parentDirection === "column");
  return {
    ...(placement && {
      position: "absolute" as const,
      left: `${placement.x}px`,
      top: `${placement.y}px`,
      ...(widthMode === "fixed" && { minWidth: "0px" }),
      ...(heightMode === "fixed" && { minHeight: "0px" }),
    }),
    ...(inlineSize !== undefined && { width: inlineSize }),
    ...(blockSize !== undefined && { height: blockSize }),
    ...(grow && { flexGrow: 1, flexShrink: 1, flexBasis: "0%" }),
    ...(grow && parentDirection === "row" && { minWidth: "0px" }),
    ...(grow && parentDirection === "column" && { minHeight: "0px" }),
    ...(gap !== undefined && { gap: `${gap}px` }),
    ...(padding !== undefined && { padding: `${padding}px` }),
    ...(fontSize !== undefined && { fontSize: `${fontSize}px` }),
    ...(fill && { backgroundColor: fill }),
    ...(color && { color }),
    ...(radius !== undefined
      ? { borderRadius: `${radius}px` }
      : kind === "ellipse"
        ? { borderRadius: "50%" }
        : {}),
    ...(kind === "container" && {
      display: "flex",
      flexDirection: direction ?? "column",
      ...(wrap !== undefined && {
        flexWrap: wrap ? ("wrap" as const) : ("nowrap" as const),
      }),
      alignItems: align ?? "start",
      justifyContent: justify ?? "start",
    }),
  } as const;
}
const Element = z.strictObject({
  id: DesignElementIdSchema,
  kind: DesignElementKindSchema,
  parentId: DesignElementIdSchema.optional(),
  targetBoardId: Revision.optional(),
  placement: DesignLayerPlacementSchema.optional(),
});
export const DESIGN_ARTBOARD_MIN_SIZE = 160;
export const DESIGN_ARTBOARD_MAX_SIZE = 4096;
const Dimension = z
  .number()
  .int()
  .min(DESIGN_ARTBOARD_MIN_SIZE)
  .max(DESIGN_ARTBOARD_MAX_SIZE);
const Artboard = z.strictObject({
  id: Revision,
  name: Label,
  device: z.enum(["desktop", "mobile"]),
  mode: z.literal("authoring").optional(),
  background: DesignArtboardBackgroundSchema.optional().describe(
    "Edge-to-edge Artboard surface: transparent or a six-digit hex color. Existing Artboards without a background retain their legacy surface.",
  ),
  elements: z.array(Element).max(96),
  position: z
    .strictObject({ x: Coordinate, y: Coordinate })
    .optional()
    .describe(
      "Artboard position in Canvas units. Omit for automatic placement.",
    ),
  size: z
    .strictObject({ width: Dimension, height: Dimension })
    .optional()
    .describe(
      "Artboard viewport size in Canvas units. Omit for the device preset.",
    ),
});
const Page = z.strictObject({
  id: Revision,
  name: Label,
  boards: z.array(Artboard).max(12),
});
export const DesignLayoutSchema = z
  .array(Page)
  .max(12)
  .refine((pages) => {
    const boards = pages.flatMap((page) => page.boards);
    const elements = boards.flatMap((board) => board.elements);
    const ids = [...pages, ...boards, ...elements].map(({ id }) => id);
    const boardIds = new Set(boards.map(({ id }) => id));
    return (
      boards.length <= 12 &&
      elements.length <= 96 &&
      new Set(ids).size === ids.length &&
      boards.every(({ elements }) => {
        const containers = new Set<string>();
        return elements.every(({ id, kind, parentId }) => {
          if (parentId && !containers.has(parentId)) return false;
          if (kind === "container") containers.add(id);
          return true;
        });
      }) &&
      elements.every(
        ({ kind, targetBoardId }) =>
          !targetBoardId || (kind === "button" && boardIds.has(targetBoardId)),
      )
    );
  }, "Use unique IDs, up to 12 boards and 96 elements. Parent containers must precede their children on the same board, and button links must target existing boards.");
export type DesignLayout = z.infer<typeof DesignLayoutSchema>;
export const designArtboardPreset = (device: "desktop" | "mobile") =>
  device === "mobile"
    ? { width: 390, height: 532 }
    : { width: 768, height: 432 };
const fieldState = <T extends z.ZodType>(value: T) =>
  z.strictObject({ value, revision: Revision });
export const DesignNativeSchema = z.strictObject({
  layout: fieldState(DesignLayoutSchema),
  styles: fieldState(DesignStylesSchema.nullable()).optional(),
  elements: z.record(DesignElementIdSchema, fieldState(Label.nullable())),
  appearance: z
    .record(
      DesignElementIdSchema,
      fieldState(DesignAppearanceSchema.nullable()),
    )
    .optional(),
});
export const DesignSourceSchema = z.strictObject({
  renderer: z.literal("html-v1"),
  fields: z.strictObject({
    "welcome.heading.title": fieldState(DESIGN_FIELDS["welcome.heading.title"]),
    "review.heading.title": fieldState(DESIGN_FIELDS["review.heading.title"]),
    "welcome.action.label": fieldState(DESIGN_FIELDS["welcome.action.label"]),
    "review.action.label": fieldState(DESIGN_FIELDS["review.action.label"]),
    "component.button.corner": fieldState(
      DESIGN_FIELDS["component.button.corner"],
    ),
    "token.spacing": fieldState(DESIGN_FIELDS["token.spacing"]),
    "asset.mark": fieldState(DESIGN_FIELDS["asset.mark"]),
  }),
  native: DesignNativeSchema.optional(),
});
export type DesignSource = z.infer<typeof DesignSourceSchema>;
export const DesignSnapshotSchema = DesignSourceSchema.extend({
  version: Version,
});
export const DesignHandoffSchema = DesignSnapshotSchema.extend({
  comments: z.array(CommentThreadSchema),
  commentsTruncated: z.boolean(),
});
export const DesignCreateSchema = z.strictObject({
  requestId: Revision,
  title: z.string().trim().min(1).max(160),
  spaceId: z.string().refine(isId).optional(),
  template: z.enum(["sample", "blank"]).optional(),
  styles: DesignStylesSchema.optional(),
  pages: z
    .array(
      Page.extend({
        boards: z
          .array(
            Artboard.extend({
              elements: z
                .array(
                  Element.extend({
                    label: Label.optional(),
                    appearance: DesignAppearanceSchema.omit({
                      image: true,
                    }).optional(),
                  }),
                )
                .max(96),
            }),
          )
          .max(12),
      }),
    )
    .max(12)
    .optional()
    .describe(
      "Author the initial canvas in one call. Use parentId to nest layers. Labels may be omitted for layout and shape layers.",
    ),
});
export const DesignInspectSchema = z.object({
  id: z.string().refine(isId),
  version: Version.optional(),
  includeComments: z.boolean().optional(),
});
const Change = z.strictObject({
  field: z.union([
    DesignFieldSchema,
    z.literal("layout"),
    z.literal("styles"),
    z.templateLiteral(["element.", DesignElementIdSchema]),
    z.templateLiteral(["appearance.", DesignElementIdSchema]),
  ]),
  revision: Revision.nullable(),
  value: z.union([
    Value,
    DesignLayoutSchema,
    DesignAppearanceSchema,
    DesignStylesSchema,
    z.null(),
  ]),
  merge: z
    .literal(true)
    .optional()
    .describe(
      "Merge supplied appearance properties instead of replacing the appearance object.",
    ),
});
export const DesignApplySchema = z.strictObject({
  requestId: Revision,
  baseVersion: Version,
  changes: z.array(Change).min(1).max(193),
  uploads: z
    .record(DesignImagePathSchema, z.string().refine(isId))
    .refine((uploads) => Object.keys(uploads).length <= 96)
    .optional(),
});
export const DesignUndoSchema = z.strictObject({
  requestId: Revision,
  version: Version,
});
export const DesignCommitSchema = z.object({
  format: z.literal("design"),
  id: z.string(),
  version: Version,
  url: z.string(),
});
export const designPath = (id: string) => `/api/v1/artifacts/${id}/design`;
export const DESIGN_CREATE_PATH = "/api/v1/design";
