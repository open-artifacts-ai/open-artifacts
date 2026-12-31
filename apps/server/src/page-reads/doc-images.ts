import { isId, newId } from "@oa/shared";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logError } from "../log.js";

export const DOC_IMAGE_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_BYTES = DOC_IMAGE_MAX_BYTES;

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

/**
 * Validate raw image bytes (non-empty, <= 10 MB, SVG blocked, PNG/JPEG/GIF/WebP
 * magic bytes verified) and store them in R2 under `doc-images/<artifactId>/<imageId>`.
 */
export async function storeDocImageBytes(
  env: Env,
  artifactId: string,
  bytes: Uint8Array,
): Promise<{ imageId: string; key: string; mime: string; size: number }> {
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

  return { imageId, key, mime, size: bytes.length };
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

  const { imageId, mime, size } = await storeDocImageBytes(
    env,
    artifactId,
    bytes,
  );
  return { imageId, mime, size };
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

const DOC_IMAGE_URL_RE =
  /\/api\/v1\/artifacts\/([\w-]+)\/doc\/images\/([\w-]+)/g;
const DOC_IMAGE_SCHEME_RE = /oa-doc-image:\/\/([\w-]+)/g;

function walkDocJsonImages(node: unknown, ids: Set<string>): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walkDocJsonImages(item, ids);
    return;
  }
  const rec = node as Record<string, unknown>;
  if (rec.type === "docImage" && rec.attrs && typeof rec.attrs === "object") {
    const imageId = (rec.attrs as Record<string, unknown>).imageId;
    if (typeof imageId === "string" && isId(imageId)) ids.add(imageId);
  }
  if (Array.isArray(rec.content)) walkDocJsonImages(rec.content, ids);
}

function extractImageIds(sourceId: string, content: string): Set<string> {
  const ids = new Set<string>();
  for (const m of content.matchAll(DOC_IMAGE_URL_RE)) {
    if (m[1] === sourceId && m[2] && isId(m[2])) ids.add(m[2]);
  }
  for (const m of content.matchAll(DOC_IMAGE_SCHEME_RE)) {
    if (m[1] && isId(m[1])) ids.add(m[1]);
  }
  const trimmed = content.trimStart();
  if (trimmed.startsWith("{")) {
    try {
      walkDocJsonImages(JSON.parse(trimmed), ids);
    } catch {
      // Not valid JSON (e.g., markdown starting with '{'); regex scans above suffice.
    }
  }
  return ids;
}

export type ImageIdMap = ReadonlyMap<string, string>;

const COPY_CONCURRENCY = 5;

export async function copyDocImages(
  env: Env,
  sourceId: string,
  newArtifactId: string,
  contents: readonly string[],
): Promise<{ map: ImageIdMap; copiedKeys: string[]; copiedBytes: number }> {
  const ids = new Set<string>();
  for (const c of contents) {
    for (const id of extractImageIds(sourceId, c)) ids.add(id);
  }
  if (ids.size === 0) return { map: new Map(), copiedKeys: [], copiedBytes: 0 };

  const map = new Map<string, string>();
  const copiedKeys: string[] = [];
  let copiedBytes = 0;
  const queue = [...ids];
  let pos = 0;

  async function work() {
    while (pos < queue.length) {
      const imageId = queue[pos++];
      if (!imageId || !isId(imageId)) continue;
      const srcKey = r2Key(sourceId, imageId);
      const obj = await env.FILES.get(srcKey).catch(() => null);
      if (!obj) {
        logError("copy_doc_image_missing", { sourceId, imageId });
        continue;
      }
      const meta = obj.customMetadata;
      if (meta?.artifactId && meta.artifactId !== sourceId) continue;
      const data = new Uint8Array(await obj.arrayBuffer());
      const dstKey = r2Key(newArtifactId, imageId);
      await env.FILES.put(dstKey, data, {
        httpMetadata: {
          contentType:
            obj.httpMetadata?.contentType ?? "application/octet-stream",
        },
        customMetadata: { artifactId: newArtifactId },
      });
      map.set(imageId, imageId);
      copiedKeys.push(dstKey);
      copiedBytes += data.byteLength;
    }
  }

  const workers = Array.from(
    { length: Math.min(COPY_CONCURRENCY, queue.length) },
    () => work(),
  );
  await Promise.all(workers);
  return { map, copiedKeys, copiedBytes };
}

export function rewriteDocImageContent(
  content: string,
  sourceId: string,
  newArtifactId: string,
  map: ImageIdMap,
): string {
  return content.replace(DOC_IMAGE_URL_RE, (match, artId, imgId) => {
    if (artId !== sourceId) return match;
    const newImgId = map.get(imgId);
    if (!newImgId) return match;
    return `/api/v1/artifacts/${newArtifactId}/doc/images/${newImgId}`;
  });
}
