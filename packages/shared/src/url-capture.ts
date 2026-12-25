import { z } from "zod";
import { IdSchema } from "./schemas.js";

/**
 * URL Quick Capture (#5722, behind `capture.url`).
 * Fetches a public http/https page with SSRF hardening, strips scripts/styles/
 * iframes/hidden/tracking elements, extracts clean reader-mode Markdown with
 * YAML frontmatter, and saves it privately (`Only me`) into the chosen folder
 * (default `Captures`, or Library root when `folderId` is `null`).
 */

export const CAPTURE_URL_LIMITS = {
  /** Maximum accepted URL string length. */
  maxUrlChars: 2048,
  /** Maximum HTTP redirect hops followed manually (each re-checked for SSRF). */
  maxRedirects: 5,
  /** Per-request fetch timeout in milliseconds. */
  timeoutMs: 12_000,
  /** Hard response body cap in bytes before decoding or parsing. */
  maxResponseBytes: 2 * 1024 * 1024,
  /** Maximum characters stored for the converted Markdown body. */
  maxBodyChars: 100_000,
  /** Maximum title length saved on the artifact. */
  maxTitleChars: 200,
  /** Maximum captured URLs per member per UTC hour. */
  hourlyCap: 30,
  /** Maximum captured URLs per member per UTC day. */
  dailyCap: 100,
} as const;

export const CAPTURE_URL_ALLOWED_CONTENT_TYPES = [
  "text/html",
  "application/xhtml+xml",
  "text/markdown",
  "text/x-markdown",
  "text/plain",
  "application/pdf",
] as const;

/** POST /api/v1/capture/url request body. */
export const UrlCaptureInputSchema = z
  .object({
    url: z.string().trim().min(1).max(CAPTURE_URL_LIMITS.maxUrlChars),
    /**
     * Destination folder ID:
     * - omitted (`undefined`): resolve or auto-create top-level `Captures` folder
     * - `null`: save at Library root (`None (Library root)`)
     * - string ID: save in that existing writable folder
     */
    folderId: IdSchema.nullable().optional(),
  })
  .strict();
export type UrlCaptureInput = z.infer<typeof UrlCaptureInputSchema>;

/** POST /api/v1/capture/url/preview request body. */
export const UrlCapturePreviewInputSchema = z
  .object({
    url: z.string().trim().min(1).max(CAPTURE_URL_LIMITS.maxUrlChars),
  })
  .strict();
export type UrlCapturePreviewInput = z.infer<
  typeof UrlCapturePreviewInputSchema
>;

/** POST /api/v1/capture/url/preview response body (no DB/R2 writes). */
export const UrlCapturePreviewSchema = z.object({
  sourceUrl: z.string(),
  sourceDomain: z.string(),
  title: z.string(),
  author: z.string().nullable(),
  kind: z.enum(["page", "pdf"]),
});
export type UrlCapturePreview = z.infer<typeof UrlCapturePreviewSchema>;

/** POST /api/v1/capture/url response body. */
export const UrlCaptureResultSchema = z.object({
  id: z.string(),
  url: z.string(),
  title: z.string(),
  sourceUrl: z.string(),
  sourceDomain: z.string(),
  author: z.string().nullable(),
  publishedAt: z.string().nullable(),
  capturedAt: z.string(),
  folderId: z.string().nullable(),
  folderName: z.string(),
  visibility: z.literal("private"),
  format: z.enum(["markdown", "pdf"]).optional(),
});
export type UrlCaptureResult = z.infer<typeof UrlCaptureResultSchema>;
