import type { OnBehalfOf } from "@oa/auth-core/sharing";
import { LIMITS } from "@oa/shared";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";

const headers = { "cache-control": "private, no-store" };
const missing = () => new ApiError("not_found", "Not found");

// Generated thumbnails share an R2 key across versions. A later capture,
// version change or client replacement must invalidate the old preview.
function previewPath(obj: R2Object | null, version: number) {
  if (
    obj?.customMetadata?.by !== "server" ||
    obj.customMetadata.v !== String(version) ||
    obj.httpMetadata?.contentType !== "image/webp" ||
    obj.size < 12 ||
    obj.size > LIMITS.thumbnailBytes ||
    !/^[a-f0-9]{32}$/i.test(obj.etag)
  )
    return null;
  return `pdf-preview-${obj.etag}.webp`;
}

/**
 * Called only after checking the grant against the current PDF version.
 * The wire manifest exposes a server capture instead of a native PDF.
 * Never kick off a capture, return the original, or serve historical bytes.
 */
export async function servePdfPreview(
  env: Env,
  p: OnBehalfOf,
  version: number,
): Promise<Response> {
  const key = `thumbs/${p.artifact}.webp`;
  if (p.op === "read") {
    const obj = await env.FILES.head(key);
    const path = previewPath(obj, version);
    const file =
      path && obj
        ? { path, type: "image/webp", size: obj.size }
        : { path: "unavailable.pdf", type: "application/pdf", size: 0 };
    return Response.json(
      { version, entry: file.path, files: [file] },
      { headers },
    );
  }
  if (p.op !== "file" || p.version !== version || !p.path) throw missing();
  const obj = await env.FILES.get(key);
  if (!obj || previewPath(obj, version) !== p.path) {
    await obj?.body.cancel();
    throw missing();
  }
  return new Response(obj.body, {
    headers: { ...headers, "content-type": "application/octet-stream" },
  });
}
