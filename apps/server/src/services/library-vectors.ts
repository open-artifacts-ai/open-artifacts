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

/** A BLOB is an ArrayBuffer from SQLite, a byte array from D1, or hex text from hex(vector). */
type Blob = ArrayBuffer | ArrayBufferView | number[] | string | null;

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function decodeHex(hex: string, expectedBytes: number): ArrayBuffer | null {
  if (hex.length !== expectedBytes * 2) return null;
  const out = new Uint8Array(expectedBytes);
  for (let i = 0; i < expectedBytes; i++) {
    const hi = hexNibble(hex.charCodeAt(i * 2));
    const lo = hexNibble(hex.charCodeAt(i * 2 + 1));
    if (hi < 0 || lo < 0) return null;
    out[i] = (hi << 4) | lo;
  }
  return out.buffer;
}

/** The bytes of a BLOB at offset 0, or null for any other value. */
function bytesOf(blob: Blob, expectedBytes: number): ArrayBuffer | null {
  if (typeof blob === "string") return decodeHex(blob, expectedBytes);
  if (blob instanceof ArrayBuffer) return blob;
  if (ArrayBuffer.isView(blob))
    return new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength).slice()
      .buffer;
  return Array.isArray(blob) ? Uint8Array.from(blob).buffer : null;
}

/**
 * Take one candidate at a time, so memory stays at the best `topK`. `result`
 * is their vector IDs, best first. A candidate with no vector of this model
 * is left out: another encoder's numbers cannot be compared, and keyword
 * search still finds the page.
 */
export function libraryRanking(spec: LibraryRankSpec) {
  const dims = spec.query.length;
  const encoded = encodeVector(spec.query, dims);
  const query = encoded ? new Float32Array(encoded) : new Float32Array(dims);
  const floor = spec.minScore ?? Number.NEGATIVE_INFINITY;
  let best: { id: string; score: number }[] = [];
  const trim = () => {
    best.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
    best = best.slice(0, spec.topK);
  };
  return {
    add(id: string, blob: Blob, model: string | null, size: number | null) {
      const buffer = bytesOf(blob, dims * 4);
      if (
        !encoded ||
        model !== spec.model ||
        size !== dims ||
        buffer?.byteLength !== dims * 4 ||
        !id.startsWith(spec.prefix)
      )
        return;
      const row = new Float32Array(buffer);
      let score = 0;
      for (let i = 0; i < dims; i++)
        score += (row[i] as number) * (query[i] as number);
      if (!Number.isFinite(score) || score < floor) return;
      best.push({ id, score });
      if (best.length > spec.topK * 2) trim();
    },
    result(): string[] {
      trim();
      return best.map((h) => h.id);
    },
  };
}
