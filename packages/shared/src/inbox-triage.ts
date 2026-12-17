import { z } from "zod";
import { INBOX_QUERY_MAX_LENGTH, parseInboxQuery } from "./inbox-query.js";

/** Maximum length of a saved inbox filter name (characters after trimming). */
export const INBOX_SAVED_FILTER_NAME_MAX = 64;
/** Maximum length of a saved inbox filter query (matches INBOX_QUERY_MAX_LENGTH). */
export const INBOX_SAVED_FILTER_QUERY_MAX = INBOX_QUERY_MAX_LENGTH;
/** Maximum saved inbox filters allowed per user (#4145 Slice 2). */
export const INBOX_SAVED_FILTERS_MAX = 50;
/** Maximum explicit position value accepted for a saved filter. */
export const INBOX_SAVED_FILTER_POSITION_MAX = 10_000;
/** Maximum inbox items targeted by a single bulk triage request (#4145 Slice 2). */
export const INBOX_BULK_MAX_ITEMS = 50;

const Iso = z.string().datetime({ offset: true });

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional rejection of ASCII control chars in saved filter inputs
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

/** An IANA zone name the runtime knows (e.g. "Europe/Paris"). */
const validZone = (zone: string): boolean => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

const SavedFilterNameSchema = z
  .string()
  .transform((s) => s.trim())
  .pipe(
    z
      .string()
      .min(1, "Filter name is required")
      .max(
        INBOX_SAVED_FILTER_NAME_MAX,
        `Filter name must be at most ${INBOX_SAVED_FILTER_NAME_MAX} characters`,
      )
      .refine(
        (s) => !CONTROL_CHAR_RE.test(s),
        "Filter name contains invalid characters",
      ),
  );

const SavedFilterQuerySchema = z
  .string()
  .transform((s) => s.trim())
  .pipe(
    z
      .string()
      .min(1, "Filter query is required")
      .max(
        INBOX_SAVED_FILTER_QUERY_MAX,
        `Filter query must be at most ${INBOX_SAVED_FILTER_QUERY_MAX} characters`,
      )
      .refine(
        (s) => !CONTROL_CHAR_RE.test(s),
        "Filter query contains invalid characters",
      )
      .superRefine((q, ctx) => {
        const parsed = parseInboxQuery(q);
        if (parsed.truncated || parsed.warnings.length > 0) {
          ctx.addIssue({
            code: "custom",
            message:
              parsed.warnings[0]?.message ??
              "Filter query is invalid or exceeds query limits",
          });
          return;
        }
        if (parsed.tokens.length === 0) {
          ctx.addIssue({
            code: "custom",
            message: "Filter query must contain at least one filter or term",
          });
        }
      }),
  );

const SavedFilterPositionSchema = z
  .number()
  .int()
  .min(0)
  .max(INBOX_SAVED_FILTER_POSITION_MAX);

export const InboxSavedFilterSchema = z.object({
  id: z.string(),
  name: z.string(),
  query: z.string(),
  position: z.number().int().min(0),
  createdAt: Iso,
  updatedAt: Iso,
});
export type InboxSavedFilter = z.infer<typeof InboxSavedFilterSchema>;

export const InboxSavedFiltersResponseSchema = z.object({
  filters: z.array(InboxSavedFilterSchema),
});
export type InboxSavedFiltersResponse = z.infer<
  typeof InboxSavedFiltersResponseSchema
>;

export const InboxSavedFilterCreateBodySchema = z.strictObject({
  name: SavedFilterNameSchema,
  query: SavedFilterQuerySchema,
  position: SavedFilterPositionSchema.optional(),
});
export type InboxSavedFilterCreateBody = z.infer<
  typeof InboxSavedFilterCreateBodySchema
>;

export const InboxSavedFilterPatchBodySchema = z
  .strictObject({
    name: SavedFilterNameSchema.optional(),
    query: SavedFilterQuerySchema.optional(),
    position: SavedFilterPositionSchema.optional(),
  })
  .refine(
    (b) =>
      b.name !== undefined || b.query !== undefined || b.position !== undefined,
    "At least one of name, query, or position is required",
  );
export type InboxSavedFilterPatchBody = z.infer<
  typeof InboxSavedFilterPatchBodySchema
>;

// --------------------------------------------------------------- Bulk triage

export const INBOX_BULK_ACTIONS = [
  "done",
  "read",
  "unread",
  "snooze",
  "unsnooze",
  "mute_source",
  "withdraw",
] as const;
export const InboxBulkActionSchema = z.enum(INBOX_BULK_ACTIONS);
export type InboxBulkAction = z.infer<typeof InboxBulkActionSchema>;

export const INBOX_SNOOZE_PRESETS = [
  "hour",
  "morning",
  "1h",
  "4h",
  "tomorrow",
  "next_week",
] as const;
export const InboxSnoozePresetSchema = z.enum(INBOX_SNOOZE_PRESETS);
export type InboxSnoozePreset = z.infer<typeof InboxSnoozePresetSchema>;

export const InboxSnoozeUntilSchema = z.union([InboxSnoozePresetSchema, Iso]);
export type InboxSnoozeUntil = z.infer<typeof InboxSnoozeUntilSchema>;

const BulkTargetFields = {
  itemIds: z
    .array(z.string().min(1).max(128))
    .min(1, "itemIds must contain at least 1 item")
    .max(
      INBOX_BULK_MAX_ITEMS,
      `itemIds must contain at most ${INBOX_BULK_MAX_ITEMS} items`,
    )
    .optional(),
  artifactId: z.string().min(1).max(64).optional(),
};

const requireExactlyOneTarget = (
  b: { itemIds?: string[]; artifactId?: string },
  ctx: z.RefinementCtx,
): void => {
  const hasItems = b.itemIds !== undefined;
  const hasArtifact = b.artifactId !== undefined;
  if (hasItems === hasArtifact) {
    ctx.addIssue({
      code: "custom",
      message: "Specify exactly one of itemIds or artifactId",
    });
  }
};

export const InboxBulkBodySchema = z
  .discriminatedUnion("action", [
    z.strictObject({
      action: z.literal("done"),
      ...BulkTargetFields,
    }),
    z.strictObject({
      action: z.literal("read"),
      ...BulkTargetFields,
    }),
    z.strictObject({
      action: z.literal("unread"),
      ...BulkTargetFields,
    }),
    z.strictObject({
      action: z.literal("snooze"),
      until: InboxSnoozeUntilSchema,
      timeZone: z
        .string()
        .min(1)
        .max(64)
        .refine(validZone, "Unknown time zone")
        .optional(),
      ...BulkTargetFields,
    }),
    z.strictObject({
      action: z.literal("unsnooze"),
      ...BulkTargetFields,
    }),
    z.strictObject({
      action: z.literal("withdraw"),
      ...BulkTargetFields,
    }),
    z.strictObject({
      action: z.literal("mute_source"),
      /** Optional mute source kind override ("page" default, or "agent" to mute agent actors). */
      muteKind: z.enum(["page", "agent"]).optional(),
      ...BulkTargetFields,
    }),
  ])
  .superRefine(requireExactlyOneTarget);
export type InboxBulkBody = z.infer<typeof InboxBulkBodySchema>;

export const InboxBulkResponseSchema = z.object({
  ok: z.literal(true),
  action: InboxBulkActionSchema,
  updated: z.number().int().min(0),
  skipped: z.number().int().min(0),
  /** Changed targets for partial batches, for precise Undo or rollback. */
  updatedIds: z.array(z.string()).max(INBOX_BULK_MAX_ITEMS).optional(),
  /** Server time applied by a successful Read or Done batch. */
  updatedAt: Iso.optional(),
});
export type InboxBulkResponse = z.infer<typeof InboxBulkResponseSchema>;
