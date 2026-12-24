import { z } from "zod";

export const DEFAULT_QUICK_CAPTURE_ACCELERATOR = "CommandOrControl+Shift+O";
export const QUICK_CAPTURE_FOLDER_NAME = "Captures";
export const MAX_QUICK_CAPTURE_TEXT_BYTES = 1 * 1024 * 1024; // 1 MB text/url/note
export const MAX_QUICK_CAPTURE_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MB PNG image

const PNG_MAGIC = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const OPAQUE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const SENSITIVE_OR_TRACKING_PARAMS = new Set([
  "access_token",
  "auth",
  "auth_token",
  "authorization",
  "api_key",
  "apikey",
  "code",
  "dclid",
  "fbclid",
  "gclid",
  "id_token",
  "igshid",
  "jwt",
  "key",
  "mc_cid",
  "mc_eid",
  "msclkid",
  "password",
  "passwd",
  "ref_src",
  "ref_url",
  "refresh_token",
  "secret",
  "session",
  "session_id",
  "sessionid",
  "sid",
  "sig",
  "signature",
  "token",
  "x-amz-credential",
  "x-amz-security-token",
  "x-amz-signature",
  "x-goog-credential",
  "x-goog-signature",
]);

/**
 * Validates and scrubs a capture URL for private Markdown headers:
 * - Accepts strictly `http:` or `https:` URLs (no `javascript:`, `file:`, `data:`).
 * - Rejects embedded `user:pass@` credentials.
 * - Strips auth/token and tracking query parameters.
 */
export function sanitizeCaptureUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Capture URL is empty.");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Capture URL must be a valid absolute URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported capture URL protocol "${parsed.protocol}". Only http: and https: are allowed.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("Capture URL must not include credentials.");
  }
  const kept: Array<[string, string]> = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const lower = k.toLowerCase();
    if (lower.startsWith("utm_") || SENSITIVE_OR_TRACKING_PARAMS.has(lower)) {
      continue;
    }
    kept.push([k, v]);
  }
  const next = new URLSearchParams();
  for (const [k, v] of kept) {
    next.append(k, v);
  }
  parsed.search = next.toString();
  if (
    parsed.hash &&
    /(?:access_token|id_token|refresh_token|token|api_key|apikey|secret|jwt|auth|password|sig|signature|code|state|session)=/i.test(
      parsed.hash,
    )
  ) {
    parsed.hash = "";
  }
  return parsed.toString();
}

function encodeMarkdownUrl(url: string): string {
  return (
    url
      .replaceAll("(", "%28")
      .replaceAll(")", "%29")
      .replaceAll("<", "%3C")
      .replaceAll(">", "%3E")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: percent-encode ASCII control chars in Markdown URL destination
      .replace(/[\s\u0000-\u001f\u007f]+/g, (ch) => encodeURIComponent(ch))
  );
}

function utf8ByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function truncateToUtf8Bytes(text: string, maxBytes: number): string {
  if (utf8ByteLength(text) <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes);
  while (end > 0 && utf8ByteLength(text.slice(0, end)) > maxBytes) {
    // Back off proportionally for multi-byte chars.
    const excess = utf8ByteLength(text.slice(0, end)) - maxBytes;
    end = Math.max(0, end - Math.max(1, Math.ceil(excess / 3)));
  }
  // Avoid leaving an unpaired trailing high surrogate.
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return text.slice(0, end);
}

export function formatQuickCaptureAccelerator(
  platform: NodeJS.Platform,
): string {
  return platform === "darwin" ? "Cmd+Shift+O" : "Ctrl+Shift+O";
}

function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_MAGIC.byteLength) return false;
  for (let i = 0; i < PNG_MAGIC.byteLength; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) return false;
  }
  return true;
}

export function normalizeQuickCaptureImage(
  dataUrl: string,
  maxBytes: number = MAX_QUICK_CAPTURE_IMAGE_BYTES,
): Uint8Array {
  const trimmed = dataUrl.trim();
  const prefix = "data:image/png;base64,";
  if (!trimmed.toLowerCase().startsWith(prefix)) {
    throw new Error(
      "Capture image must be a PNG data URL (data:image/png;base64,...).",
    );
  }
  const b64 = trimmed.slice(prefix.length).replace(/\s+/g, "");
  if (!b64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
    throw new Error("Invalid base64 encoding in capture image.");
  }
  const estimated = Math.floor((b64.length * 3) / 4);
  if (estimated > maxBytes + 3) {
    throw new Error(
      `Capture image exceeds the ${(maxBytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB limit.`,
    );
  }
  const buf = Buffer.from(b64, "base64");
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  if (bytes.byteLength === 0) {
    throw new Error("Capture image is empty.");
  }
  if (bytes.byteLength > maxBytes) {
    throw new Error(
      `Capture image exceeds the ${(maxBytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, "")} MB limit (${bytes.byteLength} bytes).`,
    );
  }
  if (!hasPngSignature(bytes)) {
    throw new Error("Capture image payload is not a valid PNG.");
  }
  return bytes;
}

const BaseQuickCaptureFields = {
  title: z.string().trim().min(1).max(200).optional(),
  note: z.string().max(2000).optional(),
  folderId: z.string().regex(OPAQUE_ID_RE).nullable().optional(),
};

const SafeOptionalSourceUrl = z
  .string()
  .min(1)
  .max(4096)
  .transform((raw, ctx) => {
    try {
      return sanitizeCaptureUrl(raw);
    } catch (err) {
      ctx.addIssue({
        code: "custom",
        message: err instanceof Error ? err.message : "Invalid sourceUrl",
      });
      return z.NEVER;
    }
  })
  .optional();

const SafeTextContent = z
  .string()
  .trim()
  .min(1)
  .refine(
    (s) => utf8ByteLength(s) <= MAX_QUICK_CAPTURE_TEXT_BYTES,
    `Capture text exceeds the ${MAX_QUICK_CAPTURE_TEXT_BYTES / (1024 * 1024)} MB UTF-8 byte limit`,
  );

export const QuickCapturePayloadSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("text"),
    content: SafeTextContent,
    sourceUrl: SafeOptionalSourceUrl,
    ...BaseQuickCaptureFields,
  }),
  z.strictObject({
    kind: z.literal("note"),
    content: SafeTextContent,
    sourceUrl: SafeOptionalSourceUrl,
    ...BaseQuickCaptureFields,
  }),
  z.strictObject({
    kind: z.literal("url"),
    content: z
      .string()
      .trim()
      .min(1)
      .max(4096)
      .transform((raw, ctx) => {
        try {
          return sanitizeCaptureUrl(raw);
        } catch (err) {
          ctx.addIssue({
            code: "custom",
            message: err instanceof Error ? err.message : "Invalid capture URL",
          });
          return z.NEVER;
        }
      }),
    ...BaseQuickCaptureFields,
  }),
  z.strictObject({
    kind: z.literal("image"),
    imageDataUrl: z
      .string()
      .min(22)
      .max(Math.ceil((MAX_QUICK_CAPTURE_IMAGE_BYTES * 4) / 3) + 128)
      .refine(
        (val) => val.trim().toLowerCase().startsWith("data:image/png;base64,"),
        "imageDataUrl must be a PNG data URL",
      ),
    sourceUrl: SafeOptionalSourceUrl,
    ...BaseQuickCaptureFields,
  }),
]);

export type QuickCapturePayload = z.infer<typeof QuickCapturePayloadSchema>;

function yamlString(value: string): string {
  const scrubbed = value
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip control and line-separator chars before JSON quoting
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .trim();
  return JSON.stringify(scrubbed);
}

function escapeMarkdownText(text: string): string {
  return text.replace(/([\\`*_[\]<>])/g, "\\$1");
}

/**
 * Formats a text, note, or URL quick capture into private-by-default Markdown
 * with YAML frontmatter preserving source URL, capture timestamp, and kind.
 */
export function buildQuickCaptureMarkdown(
  payload: Exclude<QuickCapturePayload, { kind: "image" }>,
  capturedAt: string = new Date().toISOString(),
): { title: string; markdown: string; sourceUrl: string | null } {
  const sourceUrl =
    payload.kind === "url"
      ? sanitizeCaptureUrl(payload.content)
      : payload.sourceUrl
        ? sanitizeCaptureUrl(payload.sourceUrl)
        : null;

  const fallbackTitle =
    payload.kind === "url" && sourceUrl
      ? new URL(sourceUrl).hostname
      : payload.content.split(/\r?\n/)[0]?.trim().slice(0, 80) ||
        "Quick Capture";
  const title = (payload.title?.trim() || fallbackTitle).slice(0, 200);

  const frontmatter = [
    "---",
    `title: ${yamlString(title)}`,
    `capture_kind: ${payload.kind}`,
    ...(sourceUrl ? [`source_url: ${yamlString(sourceUrl)}`] : []),
    `captured_at: ${yamlString(capturedAt)}`,
    "visibility: private",
    "---",
  ].join("\n");

  const sections = [frontmatter];
  if (payload.note?.trim()) {
    sections.push(
      `> **Note:** ${escapeMarkdownText(payload.note.trim()).replace(/\r?\n/g, "\n> ")}`,
    );
  }
  if (payload.kind === "url" && sourceUrl) {
    const label = sourceUrl.replaceAll("[", "\\[").replaceAll("]", "\\]");
    sections.push(`[${label}](${encodeMarkdownUrl(sourceUrl)})`);
  } else {
    sections.push(payload.content.trim());
  }

  return {
    title,
    markdown: `${sections.join("\n\n")}\n`,
    sourceUrl,
  };
}

export interface ClipboardReaderLike {
  readText?(): string;
  readImage?(): {
    isEmpty(): boolean;
    toDataURL(): string;
  };
}

/**
 * Reads the current OS clipboard into a normalized `QuickCapturePayload`, or
 * returns `null` when empty/unreadable (never throws). Prefers PNG image if
 * non-empty and within the size cap; otherwise classifies single-line http(s)
 * URLs as `kind: "url"` and everything else as `kind: "text"`.
 */
export function readClipboardCapture(
  clipboard: ClipboardReaderLike | undefined,
  maxImageBytes: number = MAX_QUICK_CAPTURE_IMAGE_BYTES,
): QuickCapturePayload | null {
  if (!clipboard) return null;

  if (typeof clipboard.readImage === "function") {
    try {
      const img = clipboard.readImage();
      if (img && !img.isEmpty()) {
        const dataUrl = img.toDataURL();
        normalizeQuickCaptureImage(dataUrl, maxImageBytes);
        return {
          kind: "image",
          imageDataUrl: dataUrl,
        };
      }
    } catch {
      // Fall through to text clipboard if image is empty/invalid/oversized.
    }
  }

  if (typeof clipboard.readText === "function") {
    try {
      const raw = clipboard.readText();
      if (typeof raw !== "string") return null;
      const trimmed = raw.trim();
      if (!trimmed) return null;
      if (utf8ByteLength(trimmed) > MAX_QUICK_CAPTURE_TEXT_BYTES) {
        return {
          kind: "text",
          content: truncateToUtf8Bytes(trimmed, MAX_QUICK_CAPTURE_TEXT_BYTES),
        };
      }
      if (!/[\r\n]/.test(trimmed) && /^https?:\/\//i.test(trimmed)) {
        try {
          const safeUrl = sanitizeCaptureUrl(trimmed);
          return { kind: "url", content: safeUrl };
        } catch {
          // Treat invalid/credentialed URL strings as plain text.
        }
      }
      return { kind: "text", content: trimmed };
    } catch {
      return null;
    }
  }

  return null;
}

export interface GlobalShortcutLike {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
  isRegistered?(accelerator: string): boolean;
}

export type QuickCaptureShortcutStatus =
  | { readonly registered: true; readonly accelerator: string }
  | {
      readonly registered: false;
      readonly accelerator: string;
      readonly reason: "unavailable" | "disabled" | "already-in-use" | "error";
    };

export interface QuickCaptureShortcutControllerOptions {
  readonly accelerator?: string;
  readonly enabled?: boolean;
  readonly onError?: (
    reason: "already-in-use" | "error",
    accelerator: string,
  ) => void;
}

export interface QuickCaptureShortcutController {
  register(): QuickCaptureShortcutStatus;
  unregister(): void;
  dispose(): void;
  reconfigure(opts: {
    accelerator?: string;
    enabled?: boolean;
  }): QuickCaptureShortcutStatus;
  status(): QuickCaptureShortcutStatus;
}

/**
 * Manages the configurable Desktop global quick-capture shortcut
 * (`CommandOrControl+Shift+O` by default). Non-fatal when another app or the OS
 * already owns the accelerator, and cleanly idempotent on unregister/quit.
 */
export function createQuickCaptureShortcutController(
  globalShortcut: GlobalShortcutLike | undefined,
  onTrigger: () => void,
  opts: QuickCaptureShortcutControllerOptions = {},
): QuickCaptureShortcutController {
  let accelerator =
    opts.accelerator?.trim() || DEFAULT_QUICK_CAPTURE_ACCELERATOR;
  let enabled = opts.enabled !== false;
  let activeAccelerator: string | null = null;
  let disposed = false;
  let currentStatus: QuickCaptureShortcutStatus = {
    registered: false,
    accelerator,
    reason: globalShortcut
      ? enabled
        ? "unavailable"
        : "disabled"
      : "unavailable",
  };

  function unregisterCurrent() {
    if (!activeAccelerator || !globalShortcut) return;
    const prev = activeAccelerator;
    activeAccelerator = null;
    try {
      globalShortcut.unregister(prev);
    } catch {
      // Best-effort cleanup on quit or reconfiguration.
    }
  }

  function registerCurrent(): QuickCaptureShortcutStatus {
    unregisterCurrent();
    if (disposed || !enabled) {
      currentStatus = {
        registered: false,
        accelerator,
        reason: "disabled",
      };
      return currentStatus;
    }
    if (!globalShortcut) {
      currentStatus = {
        registered: false,
        accelerator,
        reason: "unavailable",
      };
      return currentStatus;
    }
    try {
      const ok = globalShortcut.register(accelerator, () => {
        if (!disposed) onTrigger();
      });
      if (ok) {
        activeAccelerator = accelerator;
        currentStatus = { registered: true, accelerator };
      } else {
        currentStatus = {
          registered: false,
          accelerator,
          reason: "already-in-use",
        };
        opts.onError?.("already-in-use", accelerator);
      }
    } catch {
      currentStatus = {
        registered: false,
        accelerator,
        reason: "error",
      };
      opts.onError?.("error", accelerator);
    }
    return currentStatus;
  }

  return {
    register: registerCurrent,
    unregister() {
      unregisterCurrent();
      currentStatus = {
        registered: false,
        accelerator,
        reason: disposed || !enabled ? "disabled" : "unavailable",
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unregisterCurrent();
      currentStatus = {
        registered: false,
        accelerator,
        reason: "disabled",
      };
    },
    reconfigure(next) {
      const nextAccel = next.accelerator?.trim();
      if (nextAccel) {
        accelerator = nextAccel;
      }
      if (next.enabled !== undefined) {
        enabled = next.enabled;
      }
      return registerCurrent();
    },
    status() {
      return currentStatus;
    },
  };
}
