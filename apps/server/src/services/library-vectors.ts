/**
 * Exact float32 ranking of a workspace's own page vectors (#5706). Pure: it
 * runs inside WorkspaceDbDO on hosted and in the Worker on D1. It sees only
 * rows the caller's access query already picked.
 */

export type LibraryRankSpec = {
  /** The query vector. */
  query: number[];
  /** Vectors of another encoder cannot be compared with it. */
  model: string;
  prefix: string;
  /** Null: no floor. */
  minScore: number | null;
  topK: number;
};

/** Pages with a vector, per install. */
export const LIBRARY_MAX_PAGES = 10_000;

/** What stands for the ranked IDs in the statement that reads their pages. */
export const RANKED_SLOT = "oa:ranked";

/** Unit length, as the bytes that are stored; null for another size. */
export function encodeVector(
  values: ArrayLike<number>,
  dims: number,
): ArrayBuffer | null {
  if (values.length !== dims) return null;
  const out = Float32Array.from(values);
  let sum = 0;
  for (const v of out) sum += v * v;
  const norm = Math.sqrt(sum);
  if (!Number.isFinite(norm) || norm === 0) return null;
  for (let i = 0; i < dims; i++) out[i] = (out[i] as number) / norm;
  return out.buffer;
}

/** A BLOB is an ArrayBuffer from SQLite and a byte array from D1. */
type Blob = ArrayBuffer | ArrayBufferView | number[] | null;

/** The bytes of a BLOB at offset 0, or null for any other value. */
function bytesOf(blob: Blob): ArrayBuffer | null {
  if (blob instanceof ArrayBuffer) return blob;
  if (ArrayBuffer.isView(blob))
    return new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength).slice()
      .buffer;
  return Array.isArray(blob) ? Uint8Array.from(blob).buffer : null;
}

/**
 * Take one candidate at a time, so memory stays at the best `topK`. `result`
 * is their vector IDs, best first, or null when any candidate has no vector of
 * this model: the list would miss it, so the shared index has to answer.
 */
export function libraryRanking(spec: LibraryRankSpec) {
  const dims = spec.query.length;
  const encoded = encodeVector(spec.query, dims);
  const query = encoded ? new Float32Array(encoded) : new Float32Array(dims);
  const floor = spec.minScore ?? Number.NEGATIVE_INFINITY;
  let best: { id: string; score: number }[] = [];
  // A query nothing compares with must not read as "no matches".
  let complete = encoded !== null && spec.topK > 0;
  const trim = () => {
    best.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
    best = best.slice(0, spec.topK);
  };
  return {
    add(id: string, blob: Blob, model: string | null, size: number | null) {
      const buffer = bytesOf(blob);
      if (
        model !== spec.model ||
        size !== dims ||
        buffer?.byteLength !== dims * 4
      ) {
        complete = false;
        return;
      }
      if (!id.startsWith(spec.prefix)) return;
      const row = new Float32Array(buffer);
      let score = 0;
      for (let i = 0; i < dims; i++)
        score += (row[i] as number) * (query[i] as number);
      if (!Number.isFinite(score) || score < floor) return;
      best.push({ id, score });
      if (best.length >= spec.topK * 2) trim();
    },
    get complete() {
      return complete;
    },
    result(): string[] | null {
      if (!complete) return null;
      trim();
      return best.map((h) => h.id);
    },
  };
}
