import { newId } from "@oa/shared";
import type { Env } from "../env.js";

// #4263 chunked MCP upload storage. The chunks of one upload are R2 parts
// under `<r2_key>.parts/` with one `upload_chunks` row each; the row's primary
// key (upload_id, idx) and the one insert statement below decide order, the
// size cap and write-once, so racing chunks cannot both land. The service
// (services/upload-chunks.ts) owns the rules and the words.

export type ChunkUpload = {
  r2Key: string;
  /** Declared size, or 0 when the server measures. */
  size: number;
  createdAt: number;
  receivedAt: number | null;
  /** Bytes of the chunks stored so far. */
  chunkBytes: number;
};

/** The upload `uploadId` of `userId`, unconsumed; null for any other (404). */
export async function loadChunkUpload(
  env: Env,
  userId: string,
  uploadId: string,
): Promise<ChunkUpload | null> {
  const row = await env.DB.prepare(
    "select r2_key, size, created_at, received_at, (select coalesce(sum(size), 0) from upload_chunks where upload_id = uploads.id) as chunk_bytes from uploads where id = ? and user_id = ? and consumed = 0",
  )
    .bind(uploadId, userId)
    .first<{
      r2_key: string;
      size: number;
      created_at: number;
      received_at: number | null;
      chunk_bytes: number;
    }>();
  return row
    ? {
        r2Key: row.r2_key,
        size: row.size,
        createdAt: row.created_at,
        receivedAt: row.received_at,
        chunkBytes: row.chunk_bytes,
      }
    : null;
}

export type ChunkStored =
  | { ok: true; receivedBytes: number }
  | { ok: false; reason: "order"; next: number }
  | { ok: false; reason: "over"; bytes: number }
  | { ok: false; reason: "closed" };

/** Stores chunk `index` only as the next one, within `cap` bytes in total. */
export async function putChunk(
  env: Env,
  uploadId: string,
  upload: ChunkUpload,
  index: number,
  bytes: Uint8Array<ArrayBuffer>,
  cap: number,
  now: number,
): Promise<ChunkStored & { part?: string }> {
  // A fresh key per attempt: a refused chunk deletes only its own object.
  const part = `${upload.r2Key}.parts/${index}.${newId()}`;
  await env.FILES.put(part, bytes);
  const ins = await env.DB.prepare(
    `insert into upload_chunks (upload_id, idx, r2_key, size, created_at)
     select ?1, ?2, ?3, ?4, ?5
     where (select count(*) from upload_chunks where upload_id = ?1) = ?2
       and (select coalesce(sum(size), 0) from upload_chunks where upload_id = ?1) + ?4 <= ?6
       and exists (select 1 from uploads where id = ?1 and consumed = 0 and received_at is null)`,
  )
    .bind(uploadId, index, part, bytes.length, now, cap)
    .run();
  const st = await env.DB.prepare(
    "select count(*) as n, coalesce(sum(size), 0) as bytes from upload_chunks where upload_id = ?",
  )
    .bind(uploadId)
    .first<{ n: number; bytes: number }>();
  if (ins.meta.changes)
    return { ok: true, receivedBytes: st?.bytes ?? 0, part };
  await env.FILES.delete(part).catch(() => {});
  const n = st?.n ?? 0;
  if (n !== index) return { ok: false, reason: "order", next: n };
  if ((st?.bytes ?? 0) + bytes.length > cap)
    return { ok: false, reason: "over", bytes: st?.bytes ?? 0 };
  return { ok: false, reason: "closed" };
}

/** The part keys of an upload in chunk order. */
export async function chunkParts(
  env: Env,
  uploadId: string,
): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "select r2_key from upload_chunks where upload_id = ? order by idx",
  )
    .bind(uploadId)
    .all<{ r2_key: string }>();
  return results.map((r) => r.r2_key);
}

/**
 * The parts, in order, as one stream of exactly `total` bytes (a fixed-length
 * stream, so R2 takes it without buffering). A missing part aborts it.
 */
export function joinedChunks(
  env: Env,
  keys: string[],
  total: number,
): ReadableStream<Uint8Array> {
  const fixed = new FixedLengthStream(total);
  void (async () => {
    const w = fixed.writable.getWriter();
    try {
      for (const k of keys) {
        const part = await env.FILES.get(k);
        if (!part) throw new Error("upload chunk missing");
        const r = part.body.getReader();
        for (;;) {
          const { done, value } = await r.read();
          if (done) break;
          await w.write(value);
        }
      }
      await w.close();
    } catch (e) {
      await w.abort(e).catch(() => {});
    }
  })();
  return fixed.readable;
}

/** Drops chunk `index` (row and object) so the client can send it again. */
export async function dropChunk(
  env: Env,
  uploadId: string,
  index: number,
  part: string,
): Promise<void> {
  await env.DB.prepare(
    "delete from upload_chunks where upload_id = ? and idx = ?",
  )
    .bind(uploadId, index)
    .run();
  await env.FILES.delete(part).catch(() => {});
}

const R2_DELETE_BATCH = 1000;

/** Deletes the part objects and rows of these uploads (the sweep; a joined upload). */
export async function purgeUploadChunks(
  env: Env,
  uploadIds: string[],
): Promise<void> {
  if (uploadIds.length === 0) return;
  const ids = JSON.stringify(uploadIds);
  const { results } = await env.DB.prepare(
    "select r2_key from upload_chunks where upload_id in (select value from json_each(?))",
  )
    .bind(ids)
    .all<{ r2_key: string }>();
  // R2 deletes at most 1000 keys per call.
  const keys = results.map((r) => r.r2_key);
  for (let i = 0; i < keys.length; i += R2_DELETE_BATCH)
    await env.FILES.delete(keys.slice(i, i + R2_DELETE_BATCH));
  await env.DB.prepare(
    "delete from upload_chunks where upload_id in (select value from json_each(?))",
  )
    .bind(ids)
    .run();
}
