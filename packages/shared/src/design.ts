import { z } from "zod";
import { CommentThreadSchema } from "./comments.js";
import { isId } from "./ids.js";
import { INLINE_EDIT_LIMITS, InlineEditPatchSchema } from "./inline-edit.js";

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
export const DesignOrdinaryLayerSchema = z.strictObject({
  id: DesignElementIdSchema,
  kind: DesignElementKindSchema,
  parentId: DesignElementIdSchema.optional(),
  targetBoardId: Revision.optional(),
  placement: DesignLayerPlacementSchema.optional(),
});
export const DesignInstanceMarkerSchema = z.strictObject({
  id: DesignElementIdSchema,
  kind: z.literal("instance"),
  parentId: DesignElementIdSchema.optional(),
  placement: DesignLayerPlacementSchema.optional(),
});
export const DesignRawLayerSchema = z.discriminatedUnion("kind", [
  DesignOrdinaryLayerSchema,
  DesignInstanceMarkerSchema,
]);
export type DesignOrdinaryLayer = z.infer<typeof DesignOrdinaryLayerSchema>;
export type DesignRawLayer = z.infer<typeof DesignRawLayerSchema>;
export const DesignDefinitionNodeSchema = DesignOrdinaryLayerSchema.extend({
  label: Label,
  appearance: DesignAppearanceSchema.optional(),
});
const InstanceAppearance = DesignAppearanceSchema.pick({
  fill: true,
  color: true,
  radius: true,
  fontSize: true,
});
const Override = z.strictObject({
  label: Label.optional(),
  appearance: InstanceAppearance.optional(),
});
const SizeAxis = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("fixed"), px: pixels(1, 4096) }),
  z.strictObject({ mode: z.literal("hug") }),
  z.strictObject({ mode: z.literal("fill") }),
]);
const RootSize = z.strictObject({
  width: SizeAxis.optional(),
  height: SizeAxis.optional(),
});
function boundedIdMap<T extends z.ZodType>(value: T) {
  return z
    .record(DesignElementIdSchema, value)
    .refine((map) => Object.keys(map).length <= 96, "Use up to 96 entries.");
}
const IdMap = boundedIdMap(DesignElementIdSchema);
const Definition = z.strictObject({
  name: Label,
  nodes: z.array(DesignDefinitionNodeSchema).min(1).max(96),
});
const Instance = z.strictObject({
  definitionId: DesignElementIdSchema,
  layerIds: IdMap,
  overrides: boundedIdMap(Override),
  rootSize: RootSize.optional(),
});
export const DesignComponentsSchema = z.strictObject({
  schemaVersion: z.literal(1),
  definitions: boundedIdMap(Definition),
  instances: boundedIdMap(Instance),
});
export type DesignComponents = z.infer<typeof DesignComponentsSchema>;
export type DesignDefinitionNode = z.infer<typeof DesignDefinitionNodeSchema>;
export type DesignInstance = z.infer<typeof Instance>;
export type DesignInstanceAppearance = z.infer<typeof InstanceAppearance>;
export const DesignResolvedNodeSchema = DesignOrdinaryLayerSchema.extend({
  label: Label,
  appearance: DesignAppearanceSchema.omit({ style: true }).optional(),
  provenance: z
    .strictObject({
      definitionId: DesignElementIdSchema,
      instanceId: DesignElementIdSchema,
      definitionNodeId: DesignElementIdSchema,
    })
    .optional(),
});
export type DesignResolvedNode = z.infer<typeof DesignResolvedNodeSchema>;
export const DESIGN_ARTBOARD_MIN_SIZE = 160;
export const DESIGN_ARTBOARD_MAX_SIZE = 4096;
const Dimension = z
  .number()
  .int()
  .min(DESIGN_ARTBOARD_MIN_SIZE)
  .max(DESIGN_ARTBOARD_MAX_SIZE);
export const DESIGN_HTML_ARTBOARD_MAX_BYTES = 128 * 1024;
export const DESIGN_HTML_TOTAL_MAX_BYTES = 256 * 1024;
export const DESIGN_HTML_LEGACY_ARTBOARD_MAX_BYTES = 48 * 1024;
export const DESIGN_HTML_LEGACY_TOTAL_MAX_BYTES = 96 * 1024;
export const DESIGN_HTML_MAX_BOARDS = 48;
export const DESIGN_PRIMITIVE_MAX_BOARDS = 12;
export const DESIGN_HTML_SHORTHAND_GAP = 80;
export const DESIGN_HTML_LIVE_FRAMES = 12;
export const DesignHtmlPathSchema = z
  .string()
  .regex(/^artboards\/[a-z0-9][a-z0-9-]{0,63}\.html$/);
export type DesignHtmlPath = z.infer<typeof DesignHtmlPathSchema>;
const utf8Bytes = (value: string) => new TextEncoder().encode(value).length;
/** Served, content-addressed HTML file: design/artboards/<sha256>.html. */
export const DesignHtmlBlobPathSchema = z
  .string()
  .regex(/^design\/artboards\/[a-f0-9]{64}\.html$/);
export const DesignHtmlFileRefSchema = z.strictObject({
  file: DesignHtmlBlobPathSchema,
  bytes: z.number().int().min(1).max(DESIGN_HTML_ARTBOARD_MAX_BYTES),
});
export type DesignHtmlFileRef = z.infer<typeof DesignHtmlFileRefSchema>;
/** Change field for one HTML Artboard file: html.<slug> for src artboards/<slug>.html. */
export const DESIGN_HTML_FIELD_PREFIX = "html.";
const HtmlSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
export const designHtmlField = (src: DesignHtmlPath) =>
  `html.${src.slice("artboards/".length, -".html".length)}` as const;
export const designHtmlSrcOf = (field: `html.${string}`) =>
  `artboards/${field.slice(DESIGN_HTML_FIELD_PREFIX.length)}.html` as DesignHtmlPath;
/** Full replacement body. The cap is UTF-16 length here; the server rechecks UTF-8 bytes. */
export const DesignHtmlBodySchema = z
  .string()
  .min(1)
  .max(DESIGN_HTML_ARTBOARD_MAX_BYTES);
/** Surgical leaf-text edits applied on the server to the stored file. */
export const DesignHtmlPatchValueSchema = z.strictObject({
  patches: z
    .array(InlineEditPatchSchema)
    .min(1)
    .max(INLINE_EDIT_LIMITS.maxPatches),
});
export const designHtmlBlobPath = (sha256: string) =>
  `design/artboards/${sha256}.html`;
/** Bytes of distinct bodies; identical bodies are stored once. */
export const designHtmlUniqueBytes = (files: Record<string, string>) => {
  const seen = new Set<string>();
  let sum = 0;
  for (const html of Object.values(files)) {
    if (seen.has(html)) continue;
    seen.add(html);
    sum += utf8Bytes(html);
  }
  return sum;
};
export const DesignHtmlFilesSchema = z
  .record(DesignHtmlPathSchema, z.string())
  .refine(
    (files) => Object.keys(files).length <= DESIGN_HTML_MAX_BOARDS,
    `Use up to ${DESIGN_HTML_MAX_BOARDS} HTML Artboard files.`,
  )
  .refine(
    (files) => Object.values(files).every((html) => html.length > 0),
    "design_html_empty: an HTML Artboard file cannot be empty.",
  )
  .refine(
    (files) =>
      Object.values(files).every(
        (html) => utf8Bytes(html) <= DESIGN_HTML_ARTBOARD_MAX_BYTES,
      ),
    "Each HTML Artboard file must be at most 128 KiB.",
  )
  .refine(
    (files) => designHtmlUniqueBytes(files) <= DESIGN_HTML_TOTAL_MAX_BYTES,
    "HTML Artboard files must total at most 256 KiB.",
  );
export type DesignHtmlFiles = z.infer<typeof DesignHtmlFilesSchema>;
/** Stored in project.json: a legacy inline string or a reference to a content-addressed file. */
export const DesignHtmlStoredSchema = z
  .record(DesignHtmlPathSchema, z.union([z.string(), DesignHtmlFileRefSchema]))
  .refine(
    (files) => Object.keys(files).length <= DESIGN_HTML_MAX_BOARDS,
    `Use up to ${DESIGN_HTML_MAX_BOARDS} HTML Artboard files.`,
  )
  .refine((files) => {
    let inline = 0;
    for (const value of Object.values(files)) {
      if (typeof value !== "string") continue;
      const bytes = utf8Bytes(value);
      if (bytes > DESIGN_HTML_LEGACY_ARTBOARD_MAX_BYTES) return false;
      inline += bytes;
    }
    return inline <= DESIGN_HTML_LEGACY_TOTAL_MAX_BYTES;
  }, "Inline HTML Artboard files must stay within 48 KiB each and 96 KiB in total.")
  .refine((files) => {
    let sum = 0;
    for (const bytes of designHtmlBlobs(files).values()) sum += bytes;
    return sum <= DESIGN_HTML_TOTAL_MAX_BYTES;
  }, "HTML Artboard files must total at most 256 KiB.");
export type DesignHtmlStored = z.infer<typeof DesignHtmlStoredSchema>;
/** Unique referenced files and their sizes. */
export function designHtmlBlobs(
  files?: Record<string, string | DesignHtmlFileRef> | null,
): Map<string, number> {
  const blobs = new Map<string, number>();
  for (const value of Object.values(files ?? {}))
    if (typeof value !== "string") blobs.set(value.file, value.bytes);
  return blobs;
}
export const designHtmlBlobBytes = (
  files?: Record<string, string | DesignHtmlFileRef> | null,
) => [...designHtmlBlobs(files).values()].reduce((sum, n) => sum + n, 0);
/** Bytes of legacy inline values, which render re-emits under the render budget. */
export const designHtmlInlineBytes = (
  files?: Record<string, string | DesignHtmlFileRef> | null,
) =>
  Object.values(files ?? {}).reduce<number>(
    (sum, value) => sum + (typeof value === "string" ? utf8Bytes(value) : 0),
    0,
  );
export const designHtmlFilePath = (src: string) => `design/${src}`;
/** Path the file for an HTML Artboard is served from, relative to the Design's root. */
export const designHtmlServedPath = (
  native: { html?: { value: DesignHtmlStored | null } | undefined } | undefined,
  src: string,
): string | undefined => {
  const value = native?.html?.value?.[src];
  if (value === undefined) return undefined;
  return typeof value === "string" ? designHtmlFilePath(src) : value.file;
};
export const isDesignHtmlArtboard = (board: {
  kind?: string;
  src?: string;
}): board is { kind: "html"; src: DesignHtmlPath } =>
  board.kind === "html" && board.src !== undefined;

const Artboard = z.strictObject({
  id: Revision,
  name: Label,
  device: z.enum(["desktop", "mobile"]),
  mode: z.literal("authoring").optional(),
  background: DesignArtboardBackgroundSchema.optional().describe(
    "Edge-to-edge Artboard surface: transparent or a six-digit hex color. Existing Artboards without a background retain their legacy surface.",
  ),
  kind: z.literal("html").optional(),
  src: DesignHtmlPathSchema.optional().describe(
    "Path of the HTML file for an HTML Artboard, such as artboards/hero.html.",
  ),
  elements: z.array(DesignRawLayerSchema).max(96),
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
  boards: z
    .array(Artboard)
    .max(DESIGN_PRIMITIVE_MAX_BOARDS + DESIGN_HTML_MAX_BOARDS),
});
export const DesignLayoutSchema = z
  .array(Page)
  .max(12)
  .refine((pages) => {
    const boards = pages.flatMap((page) => page.boards);
    const elements = boards.flatMap((board) => board.elements);
    const ids = [...pages, ...boards, ...elements].map(({ id }) => id);
    const boardIds = new Set(boards.map(({ id }) => id));
    const sources = boards.flatMap(({ src }) => (src ? [src] : []));
    return (
      boards.filter(({ kind }) => kind !== "html").length <=
        DESIGN_PRIMITIVE_MAX_BOARDS &&
      boards.filter(({ kind }) => kind === "html").length <=
        DESIGN_HTML_MAX_BOARDS &&
      new Set(sources).size === sources.length &&
      boards.every((board) =>
        board.kind === "html"
          ? board.src !== undefined &&
            board.size !== undefined &&
            board.elements.length === 0
          : board.src === undefined,
      ) &&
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
        (layer) =>
          layer.kind === "instance" ||
          !layer.targetBoardId ||
          (layer.kind === "button" && boardIds.has(layer.targetBoardId)),
      )
    );
  }, "Use unique IDs, up to 12 Artboards plus 48 HTML Artboards and 96 elements. Parent containers must precede their children on the same board, and button links must target existing boards. HTML Artboards need a unique src and a size, and hold no elements.");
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
  components: fieldState(DesignComponentsSchema.nullable()).optional(),
  html: fieldState(DesignHtmlStoredSchema.nullable()).optional(),
});
export type DesignHtmlIssue = {
  reason: "design_html_src_missing" | "design_html_file_orphan";
  src: string;
};
/** Every HTML Artboard src names a file. Orphan files are refused unless `allowOrphans` (a deleted board keeps its file so undo can restore it). */
export function validateDesignHtmlArtboards(
  native: {
    layout: { value: z.infer<typeof DesignLayoutSchema> };
    html?: { value: DesignHtmlStored | null } | undefined;
  },
  options: { allowOrphans?: boolean } = {},
): DesignHtmlIssue | undefined {
  const files = native.html?.value ?? {};
  const used = new Set<string>();
  for (const { boards } of native.layout.value) {
    for (const board of boards) {
      if (!board.src) continue;
      used.add(board.src);
      if (!Object.hasOwn(files, board.src))
        return { reason: "design_html_src_missing", src: board.src };
    }
  }
  if (!options.allowOrphans)
    for (const src of Object.keys(files))
      if (!used.has(src)) return { reason: "design_html_file_orphan", src };
}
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

/** Strip only additive response fields; retain every source validation rule.
 * Source/command schemas remain strict. Walking the fixed schema (not input
 * keys) also handles nested native state without accepting a new write field.
 */
function responseValue(value: unknown, schema: z.core.$ZodType): unknown {
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable)
    return value === undefined || value === null
      ? value
      : responseValue(value, schema.unwrap());
  if (schema instanceof z.ZodObject) {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return value;
    return Object.fromEntries(
      Object.entries(schema.shape)
        .filter(([key]) => Object.hasOwn(value, key))
        .map(([key, child]) => [
          key,
          responseValue(
            (value as Record<string, unknown>)[key],
            child as z.core.$ZodType,
          ),
        ]),
    );
  }
  if (schema instanceof z.ZodArray)
    return Array.isArray(value)
      ? value.map((item) => responseValue(item, schema.element))
      : value;
  if (schema instanceof z.ZodRecord)
    return value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).map(([key, item]) => [
            key,
            responseValue(item, schema.valueType),
          ]),
        )
      : value;
  if (schema instanceof z.ZodUnion) {
    for (const option of schema.options) {
      const stripped = responseValue(value, option);
      if (z.safeParse(option, stripped).success) return stripped;
    }
  }
  return value;
}

/** GET responses tolerate newer additive server fields, including nested state. */
export const DesignSnapshotResponseSchema = z.preprocess(
  (value) => responseValue(value, DesignSnapshotSchema),
  z.object(DesignSnapshotSchema.shape),
);
export const DesignHandoffSchema = DesignSnapshotSchema.extend({
  comments: z.array(CommentThreadSchema),
  commentsTruncated: z.boolean(),
});
export const DesignCreateSchema = z
  .strictObject({
    requestId: Revision,
    title: z.string().trim().min(1).max(160),
    spaceId: z.string().refine(isId).optional(),
    folderId: z.string().refine(isId).optional(),
    folderPath: z.string().max(500).optional(),
    autoFile: z.boolean().optional(),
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
                    DesignOrdinaryLayerSchema.extend({
                      label: Label.optional(),
                      appearance: DesignAppearanceSchema.omit({
                        image: true,
                      }).optional(),
                    }),
                  )
                  .max(96),
              }),
            )
            .max(DESIGN_PRIMITIVE_MAX_BOARDS + DESIGN_HTML_MAX_BOARDS),
        }),
      )
      .max(12)
      .optional()
      .describe(
        "Author the initial canvas in one call. Use parentId to nest layers. Labels may be omitted for layout and shape layers.",
      ),
    files: DesignHtmlFilesSchema.optional().describe(
      "HTML Artboard files keyed by artboards/<slug>.html. Reference each from a page board with kind: html and src.",
    ),
    html: z
      .string()
      .max(256 * 1024)
      .optional()
      .describe(
        "Shorthand for HTML Artboards: top-level <section data-artboard data-name data-width data-height> blocks, optionally with data-x, data-y and data-device. Cannot combine with pages or files.",
      ),
  })
  .refine(
    ({ html, pages, files }) =>
      html === undefined || (pages === undefined && files === undefined),
    "Pass html alone, without pages or files.",
  );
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
    z.templateLiteral([DESIGN_HTML_FIELD_PREFIX, HtmlSlug]),
  ]),
  revision: Revision.nullable(),
  value: z.union([
    Value,
    DesignHtmlBodySchema,
    DesignHtmlPatchValueSchema,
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
const operation = z.strictObject({ componentsRevision: Revision.nullable() });
const structure = operation.extend({ layoutRevision: Revision });
const destination = structure.extend({
  boardId: Revision,
  parentId: DesignElementIdSchema.optional(),
  beforeId: DesignElementIdSchema.optional(),
  layerIds: IdMap,
});
const InstanceIds = z.array(DesignElementIdSchema).min(1).max(96);
const MeasuredPatch = z.strictObject({
  placement: DesignLayerPlacementSchema.nullable().optional(),
  width: pixels(1, 4096).optional(),
  height: pixels(1, 4096).optional(),
});
const MeasuredAction = z.strictObject({
  rootIds: InstanceIds,
  patches: boundedIdMap(MeasuredPatch),
});
export const DesignMeasuredEditSchema = z.discriminatedUnion("kind", [
  MeasuredAction.extend({
    kind: z.literal("group"),
    wrapper: z.strictObject({
      id: DesignElementIdSchema,
      label: Label,
      placement: DesignLayerPlacementSchema.optional(),
      appearance: DesignAppearanceSchema.pick({
        width: true,
        height: true,
        widthMode: true,
        heightMode: true,
        padding: true,
        gap: true,
        direction: true,
        wrap: true,
        align: true,
        justify: true,
      }),
    }),
  }),
  MeasuredAction.extend({
    kind: z.literal("ungroup"),
    wrapperId: DesignElementIdSchema,
  }),
  MeasuredAction.extend({
    kind: z.literal("align"),
    axis: z.enum(["x", "y"]),
    edge: z.enum(["start", "center", "end"]),
  }),
]);
export type DesignMeasuredEdit = z.infer<typeof DesignMeasuredEditSchema>;
export type DesignMeasuredPatch = z.infer<typeof MeasuredPatch>;
export const DesignComponentOpSchema = z.discriminatedUnion("kind", [
  structure.extend({
    kind: z.literal("editMeasuredGeometry"),
    boardId: Revision,
    edit: DesignMeasuredEditSchema,
  }),
  structure.extend({
    kind: z.literal("createFromSelection"),
    boardId: Revision,
    rootLayerId: DesignElementIdSchema,
    definitionId: DesignElementIdSchema,
    name: Label,
    nodeIdsByLayerId: IdMap,
  }),
  destination.extend({
    kind: z.literal("insertInstance"),
    definitionId: DesignElementIdSchema,
    placement: DesignLayerPlacementSchema.optional(),
    rootSize: RootSize.optional(),
  }),
  operation.extend({
    kind: z.literal("updateDefinition"),
    definitionId: DesignElementIdSchema,
    ...Definition.shape,
    addedLayerIdsByInstance: boundedIdMap(IdMap),
    measured: z
      .strictObject({
        layoutRevision: Revision,
        edit: DesignMeasuredEditSchema,
      })
      .optional(),
  }),
  operation.extend({
    kind: z.literal("duplicateDefinition"),
    definitionId: DesignElementIdSchema,
    newDefinitionId: DesignElementIdSchema,
    name: Label,
    nodeIdsByNodeId: IdMap,
  }),
  destination.extend({
    kind: z.literal("duplicateInstance"),
    instanceId: DesignElementIdSchema,
    placement: DesignLayerPlacementSchema.nullable().optional(),
  }),
  operation.extend({
    kind: z.literal("setOverride"),
    instanceId: DesignElementIdSchema,
    nodeId: DesignElementIdSchema,
    values: Override,
  }),
  operation.extend({
    kind: z.literal("resetOverrides"),
    instanceId: DesignElementIdSchema,
    scope: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("instance") }),
      z.strictObject({
        kind: z.literal("member"),
        nodeId: DesignElementIdSchema,
        keys: z
          .array(z.enum(["label", "fill", "color", "radius", "fontSize"]))
          .min(1)
          .max(5)
          .optional(),
      }),
    ]),
  }),
  structure.extend({
    kind: z.literal("setInstanceGeometry"),
    instanceId: DesignElementIdSchema,
    placement: DesignLayerPlacementSchema.nullable().optional(),
    rootSize: z
      .strictObject({
        width: SizeAxis.nullable().optional(),
        height: SizeAxis.nullable().optional(),
      })
      .optional(),
  }),
  structure.extend({
    kind: z.literal("detachInstances"),
    instanceIds: InstanceIds,
  }),
  structure.extend({
    kind: z.literal("removeInstances"),
    instanceIds: InstanceIds,
    enclosure: z
      .strictObject({
        layerIds: InstanceIds.optional(),
        boardIds: z.array(Revision).min(1).max(12).optional(),
        pageIds: z.array(Revision).min(1).max(12).optional(),
      })
      .optional(),
  }),
  operation.extend({
    kind: z.literal("deleteDefinition"),
    definitionId: DesignElementIdSchema,
  }),
]);
export type DesignComponentOp = z.infer<typeof DesignComponentOpSchema>;
export const DesignApplyBaseSchema = z.strictObject({
  requestId: Revision,
  baseVersion: Version,
  uploads: z
    .record(DesignImagePathSchema, z.string().refine(isId))
    .refine((uploads) => Object.keys(uploads).length <= 96)
    .optional(),
});
export const DesignApplyChangesSchema = DesignApplyBaseSchema.extend({
  changes: z.array(Change).min(1).max(193),
});
export type DesignFieldApply = z.infer<typeof DesignApplyChangesSchema>;
export const DesignApplyComponentSchema = DesignApplyBaseSchema.extend({
  componentOp: DesignComponentOpSchema,
});
export const DesignApplySchema = z.union([
  DesignApplyChangesSchema,
  DesignApplyComponentSchema,
]);
export const DesignApplyToolSchema = DesignApplyBaseSchema.extend({
  id: DesignInspectSchema.shape.id,
  changes: DesignApplyChangesSchema.shape.changes.optional(),
  componentOp: DesignComponentOpSchema.optional(),
}).refine(
  ({ changes, componentOp }) =>
    (changes === undefined) !== (componentOp === undefined),
  "Supply exactly one of changes or componentOp.",
);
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
