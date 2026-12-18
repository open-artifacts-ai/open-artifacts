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
  validateDesignR2Image,
} from "../services/design-image.js";
import type { ManifestEntry, Plan } from "../services/manifest.js";
import {
  badFile as bad,
  digestOf,
  type InlineSource,
  fileTooLarge as tooLarge,
} from "../services/publish-file.js";

const inlineSize = (s: InlineSource) => ("text" in s ? s.size : s.bytes.length);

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
          const key = `files/${artifactId}/${newId()}`;
          written.push(key);
          // One-shot stream into an exclusively owned key. R2 verifies the
          // digest; FixedLengthStream bounds the byte count without a whole
          // image allocation. Both started branches settle before cleanup.
          const stream = new FixedLengthStream(row.size);
          const abort = new AbortController();
          const checksum = Uint8Array.from(row.digest!.match(/../g)!, (hex) =>
            Number.parseInt(hex, 16),
          );
          const copying = object.body.pipeTo(stream.writable, {
            signal: abort.signal,
          });
          const putting = Promise.resolve()
            .then(() =>
              env.FILES.put(key, stream.readable, {
                sha256: checksum.buffer,
                httpMetadata: { contentType: row.content_type },
              }),
            )
            .catch((error: unknown) => {
              abort.abort(error);
              throw error;
            });
          const [put, copy] = await Promise.allSettled([putting, copying]);
          const failures = [put, copy].flatMap((result) =>
            result.status === "rejected" ? [result.reason] : [],
          );
          if (failures.length) {
            const digestFailure = failures.find(
              (error) =>
                error instanceof Error && /\(10037\)$/.test(error.message),
            );
            if (digestFailure) {
              const error = bad(path, "invalid_upload");
              error.cause = digestFailure;
              throw error;
            }
            const unique = [...new Set(failures)];
            throw unique.length === 1
              ? unique[0]
              : new AggregateError(unique, "design_image_capture_failed");
          }
          if (put.status !== "fulfilled" || !put.value)
            throw bad(path, "upload_incomplete");
          const captured = put.value;
          const digest = captured.checksums.sha256;
          if (
            captured.size !== row.size ||
            !digest ||
            Array.from(new Uint8Array(digest), (byte) =>
              byte.toString(16).padStart(2, "0"),
            ).join("") !== row.digest
          )
            throw bad(path, "invalid_upload");
          // Validate the captured object, never re-read the mutable signed
          // upload key. The fresh key has no external writer or signed URL.
          const read = await env.FILES.get(key, {
            onlyIf: { etagMatches: captured.etag },
          });
          if (!read || !("body" in read)) throw bad(path, "upload_incomplete");
          if (read.size !== row.size) {
            await read.body.cancel().catch(() => {});
            throw bad(path, "upload_incomplete");
          }
          await validateDesignR2Image(read, row.content_type, path);
          manifest.push({
            path,
            key,
            size: row.size,
            contentType: row.content_type,
            digest: row.digest!,
          });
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
