import { MAX_FILE_BYTES, MAX_SCREENSHOT_BYTES } from "./constants.ts";
import { sanitizeCaptureSourceUrl } from "./markdown-clipper.ts";

const PNG_MAGIC = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export interface ScreenshotInput {
  /** Base64 PNG data URL from `chrome.tabs.captureVisibleTab`. */
  dataUrl?: string;
  /** Raw PNG bytes (alternative to `dataUrl`). */
  bytes?: Uint8Array;
  /** Source tab URL (`http:`/`https:` only). */
  sourceUrl?: string;
  /** Page title for artifact metadata. */
  pageTitle?: string;
  /** Optional ISO-8601 capture timestamp. */
  capturedAt?: string;
  /** Maximum PNG payload size in bytes (capped at `MAX_FILE_BYTES`). */
  maxBytes?: number;
}

export interface NormalizedScreenshot {
  title: string;
  filename: string;
  contentType: "image/png";
  format: "image";
  bytes: Uint8Array;
  byteLength: number;
  sourceUrl: string | null;
  capturedAt: string;
}

export function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.byteLength) return false;
  for (let i = 0; i < PNG_MAGIC.byteLength; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return false;
  }
  return true;
}

function decodeBase64(b64: string): Uint8Array {
  const cleaned = b64.replace(/\s+/g, "");
  if (!cleaned || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw new Error("Invalid base64 encoding in screenshot payload.");
  }
  const binary = atob(cleaned);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function buildScreenshotFilename(capturedAt: string): string {
  const stamp = capturedAt
    .replace(/[:.]/g, "-")
    .replace(/[^0-9A-Za-z-]/g, "")
    .slice(0, 19);
  return `screenshot-${stamp || "capture"}.png`;
}

/**
 * Validates and normalizes a visible-tab PNG screenshot payload with strict
 * PNG signature verification, `http:`/`https:` source URL sanitization, and
 * byte-size caps.
 */
export function normalizeScreenshotPayload(
  input: ScreenshotInput,
): NormalizedScreenshot {
  const requestedCap = input.maxBytes ?? MAX_SCREENSHOT_BYTES;
  const maxBytes = Math.min(requestedCap, MAX_FILE_BYTES);
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error("Screenshot size cap must be a positive number.");
  }

  let bytes: Uint8Array;
  if (input.bytes) {
    bytes = input.bytes;
  } else if (input.dataUrl !== undefined) {
    const trimmed = input.dataUrl.trim();
    const prefix = "data:image/png;base64,";
    if (!trimmed.toLowerCase().startsWith(prefix)) {
      throw new Error(
        "Screenshot payload must be a PNG data URL (data:image/png;base64,...).",
      );
    }
    const b64 = trimmed.slice(prefix.length);
    // Reject obviously oversized base64 before allocating decoded buffer.
    const estimatedBytes = Math.floor((b64.length * 3) / 4);
    if (estimatedBytes > maxBytes + 3) {
      throw new Error(
        `Screenshot exceeds the ${(maxBytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB limit.`,
      );
    }
    bytes = decodeBase64(b64);
  } else {
    throw new Error("Screenshot payload requires either dataUrl or bytes.");
  }

  if (bytes.byteLength === 0) {
    throw new Error("Screenshot payload is empty.");
  }
  if (bytes.byteLength > maxBytes) {
    throw new Error(
      `Screenshot exceeds the ${(maxBytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB limit (${bytes.byteLength} bytes).`,
    );
  }
  if (!hasPngSignature(bytes)) {
    throw new Error("Screenshot payload is not a valid PNG image.");
  }

  const sourceUrl = input.sourceUrl
    ? sanitizeCaptureSourceUrl(input.sourceUrl)
    : null;
  const capturedAt = input.capturedAt ?? new Date().toISOString();
  const title = (
    input.pageTitle?.trim()
      ? `${input.pageTitle.trim()} (Screenshot)`
      : "Captured Screenshot"
  ).slice(0, 200);

  return {
    title,
    filename: buildScreenshotFilename(capturedAt),
    contentType: "image/png",
    format: "image",
    bytes,
    byteLength: bytes.byteLength,
    sourceUrl,
    capturedAt,
  };
}
