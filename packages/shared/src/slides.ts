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
export const PresenterNotesSchema = z
  .record(
    z
      .string()
      .min(1)
      .max(128)
      .regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
    z.string().max(PRESENTER_NOTES_LIMITS.perSlideChars),
  )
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
