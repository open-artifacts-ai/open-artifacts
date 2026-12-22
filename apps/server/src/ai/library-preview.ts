// #5425: the one "write" a Library turn has. It saves nothing: it hands a
// finished page back to the user, who reviews it and chooses Create.
import {
  LIBRARY_DRAFT_MAX,
  type LibraryDraftFormat,
  LibraryDraftFormatSchema,
  type LibrarySlide,
  LibrarySlideSchema,
} from "@oa/shared";
import { z } from "zod";
import type { AiToolDefinition } from "./workers-ai.js";

export const PREVIEW = "preview_page";

export type LibraryDraftBody = {
  format: LibraryDraftFormat;
  title: string;
  content?: string;
  slides?: LibrarySlide[];
};

export const previewHint =
  "Call preview_page with format and title. Doc and HTML need content. Slides need slides: a list of {title, text}, at most 20.";

const Preview = z.object({
  format: LibraryDraftFormatSchema,
  title: z.string().trim().min(1).max(200),
  content: z.string().max(LIBRARY_DRAFT_MAX).optional(),
  slides: z.array(LibrarySlideSchema).min(1).max(20).optional(),
});

export function previewTool(
  formats: readonly LibraryDraftFormat[],
): AiToolDefinition {
  return {
    type: "function",
    function: {
      name: PREVIEW,
      description: `Show the user a finished new page to review. Nothing is saved. ${previewHint} Doc content is Markdown. HTML content is one complete self-contained page.`,
      parameters: {
        type: "object",
        properties: {
          format: { type: "string", enum: [...formats] },
          title: { type: "string", minLength: 1, maxLength: 200 },
          content: { type: "string" },
          slides: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: {
              type: "object",
              properties: {
                title: { type: "string" },
                text: { type: "string" },
              },
              required: ["title", "text"],
              additionalProperties: false,
            },
          },
        },
        required: ["format", "title"],
        additionalProperties: false,
      },
    },
  };
}

/** Null when the call can't be shown, so the model gets one more try. */
export function parsePreview(
  args: unknown,
  formats: readonly LibraryDraftFormat[],
): LibraryDraftBody | null {
  const parsed = Preview.safeParse(args);
  if (!parsed.success) return null;
  const { format, title, content, slides } = parsed.data;
  if (!formats.includes(format)) return null;
  if (format === "slides") return slides ? { format, title, slides } : null;
  return content?.trim() ? { format, title, content } : null;
}

const escapeHtml = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const deckCss =
  "body{margin:0;font:400 28px/1.5 system-ui,sans-serif;background:#fff;color:#15181c}" +
  "section{box-sizing:border-box;width:100vw;min-height:100vh;padding:8vmin;display:flex;flex-direction:column;justify-content:center}" +
  "h1{margin:0 0 .6em;font-size:1.9em;line-height:1.2;letter-spacing:-.02em}" +
  "p{margin:0;white-space:pre-wrap}" +
  "@media(prefers-color-scheme:dark){body{background:#131518;color:#e9ebee}}";

/** What Create publishes. The slides bundle is built here, never by the model. */
export function draftFiles(draft: LibraryDraftBody) {
  if (draft.format !== "slides")
    return { format: draft.format, content: draft.content ?? "" };
  const slides = (draft.slides ?? []).map((s, i) => ({
    id: `s${i + 1}`,
    ...s,
  }));
  return {
    format: "slides" as const,
    entry: "deck.html",
    files: {
      "deck.html": `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(draft.title)}</title><style>${deckCss}</style></head><body>${slides
        .map(
          (s) =>
            `<section data-slide-id="${s.id}"><h1>${escapeHtml(s.title)}</h1><p>${escapeHtml(s.text)}</p></section>`,
        )
        .join("")}</body></html>`,
      "slides.json": JSON.stringify({
        schemaVersion: 1,
        assets: [],
        slides: slides.map((s) => ({ ...s, alt: [] })),
      }),
    },
  };
}
