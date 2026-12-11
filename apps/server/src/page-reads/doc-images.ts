import { isId, newId } from "@oa/shared";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";

const MAX_BYTES = 10 * 1024 * 1024; // 10 MB

const MAGIC: ReadonlyArray<{ mime: string; bytes: readonly number[] }> = [
  { mime: "image/png", bytes: [0x89, 0x50, 0x4e, 0x47] },
  { mime: "image/jpeg", bytes: [0xff, 0xd8, 0xff] },
  { mime: "image/gif", bytes: [0x47, 0x49, 0x46, 0x38] },
  { mime: "image/webp", bytes: [0x52, 0x49, 0x46, 0x46] }, // RIFF
];

function detectMime(header: Uint8Array): string | null {
  for (const m of MAGIC) {
    if (m.bytes.every((b, i) => header[i] === b)) {
      if (m.mime === "image/webp") {
        if (
          header.length >= 12 &&
          header[8] === 0x57 &&
          header[9] === 0x45 &&
          header[10] === 0x42 &&
          header[11] === 0x50
        )
          return m.mime;
        return null;
      }
      return m.mime;
    }
  }
  return null;
}

function isSvg(header: Uint8Array): boolean {
  const text = new TextDecoder()
    .decode(header.slice(0, 256))
    .trimStart()
    .toLowerCase();
  return (
    text.startsWith("<svg") || text.startsWith("<?xml") || text.includes("<svg")
  );
}

function r2Key(artifactId: string, imageId: string): string {
  return `doc-images/${artifactId}/${imageId}`;
}

export async function uploadDocImage(
  env: Env,
  artifactId: string,
  req: Request,
): Promise<{ imageId: string; mime: string; size: number }> {
  if (!req.body) throw new ApiError("bad_request", "No body");

  let bytes: Uint8Array;
  const ct = req.headers.get("content-type") ?? "";
  if (ct.includes("multipart/form-data")) {
    const form = await req.formData();
    const file = form.get("file");
    if (!(file instanceof File))
      throw new ApiError("bad_request", "Missing file field");
    if (file.size > MAX_BYTES)
      throw new ApiError("too_large", "Image must be under 10 MB", {
        reason: "too_large",
      });
    bytes = new Uint8Array(await file.arrayBuffer());
  } else {
    const len = req.headers.get("content-length");
    if (len !== null && Number(len) > MAX_BYTES)
      throw new ApiError("too_large", "Image must be under 10 MB", {
        reason: "too_large",
      });
    bytes = new Uint8Array(await req.arrayBuffer());
  }

  if (bytes.length === 0) throw new ApiError("bad_request", "Empty body");
  if (bytes.length > MAX_BYTES)
    throw new ApiError("too_large", "Image must be under 10 MB", {
      reason: "too_large",
    });

  if (isSvg(bytes))
    throw new ApiError(
      "bad_request",
      "SVG files are blocked for security. Upload PNG, JPEG, WebP, or GIF (max 10 MB).",
      { reason: "svg_blocked" },
    );

  const mime = detectMime(bytes);
  if (!mime)
    throw new ApiError(
      "unsupported_format",
      "Unsupported image format. Upload PNG, JPEG, WebP, or GIF.",
      { reason: "unsupported_format" },
    );

  const imageId = newId();
  const key = r2Key(artifactId, imageId);
  await env.FILES.put(key, bytes, {
    httpMetadata: { contentType: mime },
    customMetadata: { artifactId },
  });

  return { imageId, mime, size: bytes.length };
}

export async function getDocImage(
  env: Env,
  artifactId: string,
  imageId: string,
): Promise<{ body: ReadableStream; mime: string; size: number }> {
  if (!isId(imageId)) throw new ApiError("not_found", "Image not found");
  const key = r2Key(artifactId, imageId);
  const obj = await env.FILES.get(key);
  if (!obj) throw new ApiError("not_found", "Image not found");

  const meta = obj.customMetadata;
  if (meta?.artifactId && meta.artifactId !== artifactId)
    throw new ApiError("not_found", "Not found");

  return {
    body: obj.body,
    mime: obj.httpMetadata?.contentType ?? "application/octet-stream",
    size: obj.size,
  };
}

/**
 * Whether `imageId` is an image uploaded to `artifactId`: the object sits
 * under the artifact's own key and was stamped with it (#4400 S3). An edit_doc
 * image block or a commenter's image suggestion may only name such an image.
 */
export async function docImageExists(
  env: Env,
  artifactId: string,
  imageId: string,
): Promise<boolean> {
  if (!isId(imageId)) return false;
  const head = await env.FILES.head(r2Key(artifactId, imageId));
  if (!head) return false;
  const stamped = head.customMetadata?.artifactId;
  return stamped === undefined || stamped === artifactId;
}
