import { MAX_FILE_BYTES } from "./constants.ts";

export type ArtifactFormat = "html" | "markdown" | "code" | "pdf" | "image";

export interface DetectedFileType {
  format: ArtifactFormat;
  contentType: string;
  extension: string;
}

const EXT_MAP: Record<string, DetectedFileType> = {
  pdf: { format: "pdf", contentType: "application/pdf", extension: "pdf" },
  png: { format: "image", contentType: "image/png", extension: "png" },
  jpg: { format: "image", contentType: "image/jpeg", extension: "jpg" },
  jpeg: { format: "image", contentType: "image/jpeg", extension: "jpeg" },
  gif: { format: "image", contentType: "image/gif", extension: "gif" },
  webp: { format: "image", contentType: "image/webp", extension: "webp" },
  svg: { format: "image", contentType: "image/svg+xml", extension: "svg" },
  md: {
    format: "markdown",
    contentType: "text/markdown; charset=utf-8",
    extension: "md",
  },
  markdown: {
    format: "markdown",
    contentType: "text/markdown; charset=utf-8",
    extension: "markdown",
  },
  csv: {
    format: "code",
    contentType: "text/csv; charset=utf-8",
    extension: "csv",
  },
};

const MIME_MAP: Record<string, DetectedFileType> = {
  "application/pdf": EXT_MAP.pdf,
  "image/png": EXT_MAP.png,
  "image/jpeg": EXT_MAP.jpeg,
  "image/gif": EXT_MAP.gif,
  "image/webp": EXT_MAP.webp,
  "image/svg+xml": EXT_MAP.svg,
  "text/markdown": EXT_MAP.md,
  "text/x-markdown": EXT_MAP.md,
  "text/csv": EXT_MAP.csv,
};

/**
 * Detects whether a URL or Content-Type corresponds to a direct raw-file capture
 * mode (PDF, image, Markdown, CSV). Returns null for normal HTML web pages.
 */
export function detectRawFileType(
  url: string,
  contentType?: string | null,
): DetectedFileType | null {
  if (contentType) {
    const baseMime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (MIME_MAP[baseMime]) {
      return MIME_MAP[baseMime];
    }
  }

  try {
    const pathname = new URL(url).pathname;
    const filename = pathname.slice(pathname.lastIndexOf("/") + 1);
    const dot = filename.lastIndexOf(".");
    if (dot > 0) {
      const ext = filename.slice(dot + 1).toLowerCase();
      if (EXT_MAP[ext]) {
        return EXT_MAP[ext];
      }
    }
  } catch {
    // Ignore invalid URL
  }
  return null;
}

/**
 * Infers a safe filename from a URL and detected file type.
 */
export function deriveFilename(url: string, fallbackExt: string): string {
  try {
    const pathname = new URL(url).pathname;
    const raw = decodeURIComponent(
      pathname.slice(pathname.lastIndexOf("/") + 1),
    ).trim();
    const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_");
    if (cleaned && cleaned !== "." && cleaned !== "..") {
      return cleaned;
    }
  } catch {
    // Fallback below
  }
  return `capture.${fallbackExt}`;
}

/**
 * Enforces the 25 MB single-file upload limit.
 */
export function assertFileSizeWithinLimit(
  byteLength: number,
  label = "File",
  maxBytes = MAX_FILE_BYTES,
): void {
  if (byteLength <= 0) {
    throw new Error(`${label} is empty.`);
  }
  if (byteLength > maxBytes) {
    const mb = (maxBytes / (1024 * 1024)).toFixed(0);
    throw new Error(
      `${label} exceeds the ${mb} MB upload limit (${byteLength} bytes).`,
    );
  }
}

/**
 * Maps a file extension to a reasonable MIME Content-Type for multi-file folder uploads.
 */
export function contentTypeForPath(path: string): string {
  const dot = path.lastIndexOf(".");
  const ext = dot >= 0 ? path.slice(dot + 1).toLowerCase() : "";
  const map: Record<string, string> = {
    html: "text/html; charset=utf-8",
    htm: "text/html; charset=utf-8",
    css: "text/css; charset=utf-8",
    js: "application/javascript; charset=utf-8",
    mjs: "application/javascript; charset=utf-8",
    json: "application/json; charset=utf-8",
    md: "text/markdown; charset=utf-8",
    markdown: "text/markdown; charset=utf-8",
    csv: "text/csv; charset=utf-8",
    txt: "text/plain; charset=utf-8",
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    ico: "image/x-icon",
    woff: "font/woff",
    woff2: "font/woff2",
    ttf: "font/ttf",
    pdf: "application/pdf",
  };
  return map[ext] ?? "application/octet-stream";
}
