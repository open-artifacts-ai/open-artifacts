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
