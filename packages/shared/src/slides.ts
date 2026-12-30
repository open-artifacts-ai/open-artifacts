import { z } from "zod";
import { LIMITS } from "./limits.js";
import { normalizePath } from "./paths.js";

export const SLIDES_MANIFEST_PATH = "slides.json";
export const SLIDES_LIMITS = {
  slides: 250,
  manifestBytes: 64 * 1024,
  textChars: 48_000,
} as const;

/** Kept outside the downloadable Slides bundle; only editors may read it. */
export const PRESENTER_NOTES_LIMITS = {
  bytes: 64 * 1024,
  perSlideChars: 8_000,
} as const;
const SLIDE_ID_SCHEMA = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/);

export const PresenterNotesSchema = z
  .record(SLIDE_ID_SCHEMA, z.string().max(PRESENTER_NOTES_LIMITS.perSlideChars))
  .superRefine((notes, ctx) => {
    if (Object.keys(notes).length > SLIDES_LIMITS.slides)
      ctx.addIssue({ code: "custom", message: "Too many speaker notes." });
    if (
      new TextEncoder().encode(JSON.stringify(notes)).byteLength >
      PRESENTER_NOTES_LIMITS.bytes
    )
      ctx.addIssue({
        code: "custom",
        message: "Speaker notes exceed 64 KiB.",
      });
  });
export type PresenterNotes = z.infer<typeof PresenterNotesSchema>;

/** Typed array entry for Slides speaker notes (avoids open additionalProperties maps, #6131). */
export const PresenterNoteEntrySchema = z.strictObject({
  slideId: SLIDE_ID_SCHEMA,
  notes: z.string().max(PRESENTER_NOTES_LIMITS.perSlideChars),
});
export type PresenterNoteEntry = z.infer<typeof PresenterNoteEntrySchema>;

/** Typed list form of presenterNotes with identical limits and duplicate-slideId validation (#6131). */
export const PresenterNotesEntriesSchema = z
  .array(PresenterNoteEntrySchema)
  .max(SLIDES_LIMITS.slides, "Too many speaker notes.")
  .superRefine((entries, ctx) => {
    const seen = new Set<string>();
    const map: Record<string, string> = Object.create(null);
    for (const [index, entry] of entries.entries()) {
      if (seen.has(entry.slideId)) {
        ctx.addIssue({
          code: "custom",
          path: [index, "slideId"],
          message: `Duplicate speaker note for slideId "${entry.slideId}".`,
        });
      } else {
        seen.add(entry.slideId);
        map[entry.slideId] = entry.notes;
      }
    }
    if (
      new TextEncoder().encode(JSON.stringify(map)).byteLength >
      PRESENTER_NOTES_LIMITS.bytes
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Speaker notes exceed 64 KiB.",
      });
    }
  });
export type PresenterNotesEntries = z.infer<typeof PresenterNotesEntriesSchema>;

/** Normalizes presenterNotes / presenterNotesEntries into the canonical PresenterNotes record. */
export function normalizePresenterNotes(input: {
  presenterNotes?: PresenterNotes;
  presenterNotesEntries?: PresenterNotesEntries;
}): PresenterNotes | undefined {
  if (input.presenterNotes !== undefined) return input.presenterNotes;
  if (input.presenterNotesEntries === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const entry of input.presenterNotesEntries) {
    out[entry.slideId] = entry.notes;
  }
  return out;
}

/** Deterministic JSON representation of speaker notes (sorted keys, empty values pruned) for concurrency hashing (#4232). */
export function canonicalPresenterNotesJson(notes: PresenterNotes): string {
  const entries = Object.entries(notes)
    .filter(([, text]) => text.length > 0)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(Object.fromEntries(entries));
}

export const SlidesManifestSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    assets: z.array(z.string()).max(LIMITS.filesPerVersion),
    slides: z
      .array(
        z.strictObject({
          id: z
            .string()
            .min(1)
            .max(128)
            .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
          title: z.string(),
          text: z.string(),
          alt: z.custom<string[]>(
            (value) =>
              Array.isArray(value) &&
              value.every((item) => typeof item === "string"),
            "Use an array of image alt text strings.",
          ),
        }),
      )
      .min(1)
      .max(SLIDES_LIMITS.slides),
  })
  .superRefine((deck, ctx) => {
    const assets = new Set<string>();
    for (const [index, path] of deck.assets.entries()) {
      const normalized = normalizePath(path);
      if (
        !normalized.ok ||
        normalized.path !== path ||
        /^[a-z][a-z\d+.-]*:/i.test(path) ||
        path === SLIDES_MANIFEST_PATH ||
        assets.has(path)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["assets", index],
          message: "Use a unique, normalized relative asset path.",
        });
      }
      assets.add(path);
    }
    const ids = new Set<string>();
    let chars = 0;
    for (const [index, slide] of deck.slides.entries()) {
      if (ids.has(slide.id)) {
        ctx.addIssue({
          code: "custom",
          path: ["slides", index, "id"],
          message: "Use a unique slide ID.",
        });
      }
      ids.add(slide.id);
      for (const value of [slide.title, slide.text, ...slide.alt]) {
        for (const _ of value) chars++;
      }
    }
    if (chars > SLIDES_LIMITS.textChars) {
      ctx.addIssue({
        code: "custom",
        path: ["slides"],
        message: `Slide titles, text and alt contain ${chars} characters. The limit is ${SLIDES_LIMITS.textChars}.`,
      });
    }
  });

export type SlidesManifest = z.infer<typeof SlidesManifestSchema>;

/** Limits for manual Slides bundle editing (`POST /api/v1/artifacts/:id/slides/edit`, #4232). */
export const SLIDES_EDIT_LIMITS = {
  /** Max UTF-8 files modified in a single Slides edit request. */
  maxFiles: 20,
  /** Max bytes per edited UTF-8 file (matches EDIT_MAX_BYTES = 1 MiB for real HTML decks). */
  maxFileBytes: 1024 * 1024,
  /** Max total UTF-8 bytes across all edited files in one request. */
  maxTotalBytes: 1024 * 1024 + 128 * 1024,
  /** Max length of an edit session identifier. */
  maxSessionIdChars: 64,
  /** Max length of optional commit message. */
  maxMessageChars: 200,
} as const;

export const SlidesEditFileSchema = z.strictObject({
  path: z.string().min(1).max(256),
  content: z.string(),
  expectedDigest: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export type SlidesEditFile = z.infer<typeof SlidesEditFileSchema>;

export const SlidesEditInputSchema = z
  .strictObject({
    editSessionId: z
      .string()
      .min(1)
      .max(SLIDES_EDIT_LIMITS.maxSessionIdChars)
      .regex(/^[a-zA-Z0-9_-]+$/),
    expectedVersion: z.number().int().positive(),
    expectedContentHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    expectedNotesHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    files: z
      .array(SlidesEditFileSchema)
      .max(SLIDES_EDIT_LIMITS.maxFiles)
      .optional(),
    presenterNotes: PresenterNotesSchema.optional(),
    message: z.string().max(SLIDES_EDIT_LIMITS.maxMessageChars).optional(),
  })
  .superRefine((value, ctx) => {
    const hasFiles = Array.isArray(value.files) && value.files.length > 0;
    if (!hasFiles && value.presenterNotes === undefined) {
      ctx.addIssue({
        code: "custom",
        message: "Provide at least one edited file or presenterNotes.",
      });
    }
  });
export type SlidesEditInput = z.infer<typeof SlidesEditInputSchema>;

export const SlidesEditResultSchema = z.object({
  id: z.string(),
  version: z.number().int().positive(),
  previousVersion: z.number().int().positive(),
  coalesced: z.boolean(),
  editSessionId: z.string(),
  contentHash: z.string(),
  updatedFiles: z.array(z.string()),
  fileDigests: z.record(z.string(), z.string()),
  presenterNotes: PresenterNotesSchema,
  url: z.string(),
});
export type SlidesEditResult = z.infer<typeof SlidesEditResultSchema>;

/** Idle auto-expiry window for an active Live Presentation session (5 minutes, #5256). */
export const LIVE_PRESENTATION_IDLE_MS = 5 * 60 * 1000;

/** Bounds for Live Presentation control requests and state (#5256). */
export const LIVE_PRESENTATION_LIMITS = {
  /** Max 0-based slide index (native Slides decks allow up to 250 slides). */
  maxIndex: SLIDES_LIMITS.slides - 1,
  /** Max 0-based progressive build step. */
  maxStep: 500,
  /** Max presenter display name length emitted to viewers. */
  maxPresenterNameChars: 120,
} as const;

/**
 * Live Presentation state broadcast on `/events` and returned by
 * `POST /api/v1/artifacts/:id/presentation` (#5256). Never contains speaker notes.
 * `presenterUserId` is omitted on anonymous/public `/events` projections.
 */
export const LivePresentationStateSchema = z.strictObject({
  active: z.boolean(),
  sessionId: z.string().min(1).max(64),
  presenterUserId: z.string().max(128).optional(),
  presenterName: z.string().max(LIVE_PRESENTATION_LIMITS.maxPresenterNameChars),
  version: z.number().int().min(0),
  index: z.number().int().min(0).max(LIVE_PRESENTATION_LIMITS.maxIndex),
  step: z.number().int().min(0).max(LIVE_PRESENTATION_LIMITS.maxStep),
  blank: z.boolean(),
  startedAt: z.number().int().min(0),
  updatedAt: z.number().int().min(0),
  viewerCount: z.number().int().min(0),
});
export type LivePresentationState = z.infer<typeof LivePresentationStateSchema>;

/** Strict request body for `POST /api/v1/artifacts/:id/presentation` (#5256). */
export const LivePresentationActionSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("start"),
    index: z
      .number()
      .int()
      .min(0)
      .max(LIVE_PRESENTATION_LIMITS.maxIndex)
      .default(0),
    step: z
      .number()
      .int()
      .min(0)
      .max(LIVE_PRESENTATION_LIMITS.maxStep)
      .default(0),
    blank: z.boolean().default(false),
  }),
  z.strictObject({
    action: z.literal("sync"),
    sessionId: z.string().min(1).max(64),
    expectedVersion: z.number().int().min(1),
    index: z.number().int().min(0).max(LIVE_PRESENTATION_LIMITS.maxIndex),
    step: z
      .number()
      .int()
      .min(0)
      .max(LIVE_PRESENTATION_LIMITS.maxStep)
      .default(0),
    blank: z.boolean().default(false),
  }),
  z.strictObject({
    action: z.literal("heartbeat"),
    sessionId: z.string().min(1).max(64),
    expectedVersion: z.number().int().min(1),
  }),
  z.strictObject({
    action: z.literal("end"),
    sessionId: z.string().min(1).max(64).optional(),
    expectedVersion: z.number().int().min(1).optional(),
    force: z.boolean().optional(),
  }),
]);
export type LivePresentationAction = z.infer<
  typeof LivePresentationActionSchema
>;

/** Response body for `POST /api/v1/artifacts/:id/presentation` (#5256). */
export const LivePresentationResponseSchema = z.strictObject({
  presentation: LivePresentationStateSchema.nullable(),
});
export type LivePresentationResponse = z.infer<
  typeof LivePresentationResponseSchema
>;
