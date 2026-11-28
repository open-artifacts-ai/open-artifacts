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
const Element = z.strictObject({
  id: DesignElementIdSchema,
  kind: z.enum(["heading", "text", "button"]),
  targetBoardId: Revision.optional(),
});
export const DESIGN_POSITION_LIMIT = 100_000;
const Coordinate = z
  .number()
  .int()
  .min(-DESIGN_POSITION_LIMIT)
  .max(DESIGN_POSITION_LIMIT);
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
  elements: z.array(Element).max(32),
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
      elements.length <= 32 &&
      new Set(ids).size === ids.length &&
      elements.every(
        ({ kind, targetBoardId }) =>
          !targetBoardId || (kind === "button" && boardIds.has(targetBoardId)),
      )
    );
  }, "Use unique IDs, up to 12 boards and 32 elements, and link buttons to existing boards.");
export type DesignLayout = z.infer<typeof DesignLayoutSchema>;
const fieldState = <T extends z.ZodType>(value: T) =>
  z.strictObject({ value, revision: Revision });
export const DesignNativeSchema = z.strictObject({
  layout: fieldState(DesignLayoutSchema),
  elements: z.record(DesignElementIdSchema, fieldState(Label.nullable())),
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
    z.templateLiteral(["element.", DesignElementIdSchema]),
  ]),
  revision: Revision.nullable(),
  value: z.union([Value, DesignLayoutSchema, z.null()]),
});
export const DesignApplySchema = z.strictObject({
  requestId: Revision,
  baseVersion: Version,
  changes: z.array(Change).min(1).max(65),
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
