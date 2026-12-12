import {
  type AppendUploadChunkInput,
  LIMITS,
  type Member,
  type UploadChunkResult,
} from "@oa/shared";
import { callerOf } from "../auth/authz.js";
import { requireFreeStorage } from "../billing/caps.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import {
  chunkParts,
  dropChunk,
  joinedChunks,
  loadChunkUpload,
  purgeUploadChunks,
  putChunk,
} from "../page-reads/index.js";
import { requireReactRuntime } from "./react-runtime.js";
import { putUpload, signUpload } from "./uploads.js";

const notFound = () => new ApiError("not_found", "Not found");
const OVER_CAP = `The file is over ${LIMITS.fileBytes / 1024 / 1024} MB; Open Artifacts takes files up to ${LIMITS.fileBytes / 1024 / 1024} MB.`;
const ALREADY =
  "Upload already received. Create a new one with create_upload to send different bytes.";

/** Decodes a chunk's `data`; the byte count is checked by the caller. */
function decodeChunk(input: AppendUploadChunkInput): Uint8Array<ArrayBuffer> {
  if (input.encoding === "utf8")
    return new TextEncoder().encode(input.data) as Uint8Array<ArrayBuffer>;
  // Strict: standard alphabet, padding only at the end, no whitespace.
  if (input.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(input.data))
    throw new ApiError(
      "bad_request",
      'data is not valid base64. Send standard base64 with padding and no line breaks, or set encoding to "utf8" to send text as is.',
      { path: "data", reason: "invalid_base64" },
    );
  const bin = atob(input.data);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * #4263 append_upload_chunk: one ordered piece of an upload for a client with
 * no shell to curl -T from. Chunks must arrive as index 0, 1, 2 ... (a repeat
 * or a gap is a clean 409 naming the next index). Each chunk is at most
 * LIMITS.uploadChunkBytes decoded; the running total stays within the
 * declared size, or LIMITS.fileBytes when none was declared. `final` joins the
 * chunks into the upload's object (through putUpload, so the size, storage cap
 * and checksum rules are the PUT's), after which publish_artifact takes
 * { uploadId } as for a PUT. Only the upload's creator may append (else 404).
 * Refused while artifacts.react_runtime is off.
 */
export async function appendUploadChunk(
  env: Env,
  user: Member,
  input: AppendUploadChunkInput,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  now = Date.now(),
): Promise<UploadChunkResult> {
  await requireReactRuntime(env, callerOf(user), "append_upload_chunk", ctx);
  const bytes = decodeChunk(input);
  if (bytes.length === 0)
    throw new ApiError("bad_request", "The chunk is empty. Send its bytes.", {
      path: "data",
      reason: "empty_chunk",
    });
  if (bytes.length > LIMITS.uploadChunkBytes)
    throw new ApiError(
      "too_large",
      `A chunk is at most ${LIMITS.uploadChunkBytes / 1024} KiB once decoded. Split it into smaller chunks.`,
      { path: "data", reason: "chunk_too_large" },
    );
  const upload = await loadChunkUpload(env, user.id, input.uploadId);
  // Unknown, someone else's, consumed and expired uploads answer alike.
  if (!upload || upload.createdAt + LIMITS.uploadUrlTtlSec * 1000 <= now)
    throw notFound();
  if (upload.receivedAt !== null) throw new ApiError("conflict", ALREADY);
  // Unsized: the running total against the free storage cap, as the unsized PUT does.
  if (upload.size === 0)
    await requireFreeStorage(env, upload.chunkBytes + bytes.length);
  const cap = upload.size > 0 ? upload.size : LIMITS.fileBytes;
  const r = await putChunk(
    env,
    input.uploadId,
    upload,
    input.index,
    bytes,
    cap,
    now,
  );
  if (!r.ok) {
    if (r.reason === "order")
      throw new ApiError(
        "conflict",
        input.index < r.next
          ? `Chunk ${input.index} was already received. Send chunk ${r.next} next.`
          : `Chunk ${input.index} is out of order. Send chunk ${r.next} next.`,
        { reason: "chunk_order", nextIndex: r.next },
      );
    if (r.reason === "over")
      throw new ApiError(
        upload.size > 0 ? "bad_request" : "too_large",
        upload.size > 0
          ? `The chunks add up to more than the declared size of ${upload.size} bytes.`
          : OVER_CAP,
        { reason: upload.size > 0 ? "over_declared_size" : "too_large" },
      );
    throw new ApiError("conflict", ALREADY);
  }
  const receivedBytes = r.receivedBytes;
  if (input.final !== true)
    return {
      uploadId: input.uploadId,
      index: input.index,
      nextIndex: input.index + 1,
      receivedBytes,
      complete: false,
    };
  try {
    if (upload.size > 0 && receivedBytes !== upload.size)
      throw new ApiError(
        "bad_request",
        `The chunks add up to ${receivedBytes} bytes, not the declared ${upload.size}. Send the rest, or create a new upload without a size.`,
        { reason: "size_mismatch", expected: upload.size },
      );
    const keys = await chunkParts(env, input.uploadId);
    const exp = Math.floor(now / 1000) + 60;
    await putUpload(
      env,
      input.uploadId,
      String(exp),
      await signUpload(env, input.uploadId, exp),
      new Request("http://upload.invalid/", {
        method: "PUT",
        body: joinedChunks(env, keys, receivedBytes),
        headers: { "content-length": String(receivedBytes) },
        duplex: "half",
      } as RequestInit),
      now,
      true,
    );
    await purgeUploadChunks(env, [input.uploadId]);
  } catch (e) {
    // Drop the last chunk so the client can send it (or a corrected one) again.
    if (r.part) await dropChunk(env, input.uploadId, input.index, r.part);
    throw e;
  }
  return {
    uploadId: input.uploadId,
    index: input.index,
    receivedBytes,
    complete: true,
  };
}
