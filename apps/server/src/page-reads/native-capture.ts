import {
  contentTypeFor,
  DesignImagePathSchema,
  LIMITS,
  newId,
} from "@oa/shared";
import { putIdempotent } from "../db/retry.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import {
  checkDesignImageSize,
  validateDesignImage,
} from "../services/design-image.js";
import type { ManifestEntry, Plan } from "../services/manifest.js";
import { utf8Encoder } from "../util/text.js";

type InlineSource = { bytes: Uint8Array } | { text: string; size: number };
async function digestOf(s: InlineSource): Promise<string> {
  const bytes = "text" in s ? utf8Encoder.encode(s.text) : s.bytes;
  const h = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as BufferSource),
  );
  return Array.from(h, (b) => b.toString(16).padStart(2, "0")).join("");
}
const REASON_TEXT: Record<string, string> = {
  invalid_upload:
    "This upload was already used or has expired. Create a new one with create_upload.",
  upload_incomplete:
    "The bytes for this upload have not arrived. PUT the file to the upload url, then publish again.",
  reserved_name:
    "That file name is reserved. Rename the file and publish again.",
  duplicate: "Two files have the same path. Give each file its own path.",
  case_collision:
    "Two paths differ only by letter case. Rename one so they differ by more than case.",
  empty: "No files were given. Pass at least one file in files.",
  invalid_base64:
    "The base64 is not valid. Re-encode the file as standard base64 and publish again.",
  not_reserved:
    "No artifact you can publish to has this id, and it was not reserved for you. Leave id out to create a new artifact, or call create_upload without artifactId to reserve one.",
};
const bad = (path: string, reason: string, message?: string) =>
  new ApiError(
    "bad_request",
    message ??
      REASON_TEXT[reason] ??
      `Invalid file "${path}" (${reason}). Fix that file and publish again.`,
    {
      path,
      reason,
    },
  );
const tooLarge = (path: string, limit: number) =>
  new ApiError(
    "too_large",
    `"${path}" exceeds the ${limit}-byte limit. Split it, or publish a smaller file.`,
    {
      path,
      reason: "too_large",
    },
  );
const inlineSize = (
  s: { bytes: Uint8Array } | { text: string; size: number },
) => ("text" in s ? s.size : s.bytes.length);

type UploadRow = {
  id: string;
  artifact_id: string;
  user_id: string;
  r2_key: string;
  size: number;
  content_type: string;
  path: string;
  consumed: number;
  received_at: number | null;
  digest: string | null;
  expected_sha256: string | null;
};

export async function materializeNative(
  env: Env,
  artifactId: string,
  userId: string,
  plan: Plan,
  /** Record each inline file's digest (hosted: the free storage cap). */
  o: { digest?: boolean } = {},
): Promise<{
  manifest: ManifestEntry[];
  written: string[];
  uploadIds: string[];
}> {
  const ids = plan.files.flatMap((f) =>
    "uploadId" in f.source ? [f.source.uploadId] : [],
  );
  const rows = new Map<string, UploadRow>();
  if (ids.length) {
    const r = await env.DB.prepare(
      "select * from uploads where id in (select value from json_each(?))",
    )
      .bind(JSON.stringify(ids))
      .all<UploadRow>();
    for (const row of r.results) rows.set(row.id, row);
  }
  let total = 0;
  for (const f of plan.files) {
    if ("keep" in f.source) {
      total += f.source.keep.size;
      continue;
    }
    if (!("uploadId" in f.source)) {
      total += inlineSize(f.source);
      continue;
    }
    const row = rows.get(f.source.uploadId);
    if (
      !row ||
      row.artifact_id !== artifactId ||
      row.user_id !== userId ||
      row.consumed !== 0 ||
      row.path !== f.path
    )
      throw bad(f.path, "invalid_upload");
    // null = never PUT; -1 = PUT in flight
    if (row.received_at === null || row.received_at <= 0)
      throw bad(f.path, "upload_incomplete");
    total += row.size;
  }
  if (total > LIMITS.publishBytes) throw tooLarge("files", LIMITS.publishBytes);
  if (plan.format !== "design") throw new Error("native capture only");

  if (plan.format === "design") {
    // This is a logical publish bound, not a physical storage reservation.
    if (!Number.isSafeInteger(total) || total < 0)
      throw bad("files", "invalid_upload");
    for (const { path, source } of plan.files) {
      if (!("uploadId" in source)) continue;
      const row = rows.get(source.uploadId) as UploadRow;
      const hash = path.slice("design/assets/".length, path.lastIndexOf("."));
      if (
        !DesignImagePathSchema.safeParse(path).success ||
        row.digest !== hash ||
        row.expected_sha256 !== hash ||
        row.content_type !== contentTypeFor(path) ||
        !Number.isSafeInteger(row.size) ||
        row.size <= 0
      )
        throw new ApiError(
          "bad_request",
          "The Design image upload must match its path, MIME type and SHA-256.",
          { path },
        );
      checkDesignImageSize(row.size, path);
    }

    const written: string[] = [];
    const manifest: ManifestEntry[] = [];
    try {
      // One image capture at a time, held only through verification and PUT.
      // The signed raw-upload target is never retained in a native manifest.
      for (const { path, source } of plan.files) {
        if ("keep" in source) {
          manifest.push(source.keep);
          continue;
        }
        if ("uploadId" in source) {
          const row = rows.get(source.uploadId) as UploadRow;
          const object = await env.FILES.get(row.r2_key);
          if (!object) throw bad(path, "upload_incomplete");
          if (
            !Number.isSafeInteger(object.size) ||
            object.size <= 0 ||
            object.size > LIMITS.fileBytes ||
            object.size !== row.size ||
            object.httpMetadata?.contentType !== row.content_type
          ) {
            await object.body.cancel().catch(() => {});
            throw bad(path, "upload_incomplete");
          }
          let reader: ReadableStreamDefaultReader<Uint8Array>;
          try {
            reader = object.body.getReader();
          } catch (error) {
            await object.body.cancel().catch(() => {});
            throw error;
          }
          let capture: Uint8Array<ArrayBuffer> | null = null;
          try {
            // Both row and advertised size were bounded before allocation.
            capture = new Uint8Array(row.size);
            let read = 0;
            for (;;) {
              const item = await reader.read();
              if (item.done) break;
              const next = read + item.value.byteLength;
              if (
                next > row.size ||
                next > object.size ||
                next > LIMITS.fileBytes
              )
                throw bad(path, "upload_incomplete");
              capture.set(item.value, read);
              read = next;
            }
            if (read !== row.size || read !== object.size)
              throw bad(path, "upload_incomplete");
            const digest = await digestOf({ bytes: capture });
            if (digest !== row.digest || digest !== row.expected_sha256)
              throw bad(path, "invalid_upload");
            await validateDesignImage(capture, read, row.content_type, path);
            const key = `files/${artifactId}/${newId()}`;
            written.push(key);
            // Exclusive fresh-key ownership is required by putIdempotent's
            // same-bytes retry/size-only recovery contract. No signed URL names it.
            await putIdempotent(env.FILES, key, capture, {
              httpMetadata: { contentType: row.content_type },
            });
            manifest.push({
              path,
              key,
              size: read,
              contentType: row.content_type,
              digest,
            });
          } catch (error) {
            await reader.cancel().catch(() => {});
            throw error;
          } finally {
            capture = null;
            reader.releaseLock();
          }
          continue;
        }
        const key = `files/${artifactId}/${newId()}`;
        const contentType = contentTypeFor(path);
        written.push(key);
        await putIdempotent(
          env.FILES,
          key,
          "text" in source ? source.text : source.bytes,
          { httpMetadata: { contentType } },
        );
        manifest.push({
          path,
          key,
          size: inlineSize(source),
          contentType,
          ...(o.digest ? { digest: await digestOf(source) } : {}),
        });
      }
    } catch (error) {
      // No D1 allocation has been submitted by materialize: only our fresh
      // attempt keys can be cleaned. Unknown post-submit outcomes are the
      // native publisher/copy owner's responsibility; no orphan GC is implied.
      if (written.length)
        await env.FILES.delete(written).catch((cleanupError) =>
          logWarn("design_materialize_cleanup_failed", cleanupError),
        );
      throw error;
    }
    return { manifest, written, uploadIds: ids };
  }

  throw new Error("native capture only");
}
