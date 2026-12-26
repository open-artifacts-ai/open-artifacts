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

/**
 * Max cached vectors per self-hosted Worker isolate (~6 MB for 384-d float32).
 * Entries hold ONLY immutable `(generation, vectorId) -> Float32Array` values:
 * never page IDs, titles, text, user IDs, or ACLs (#5706).
 */
export const LOCAL_VECTOR_CACHE_MAX = 4096;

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

const HEX_LUT = new Uint8Array(128).fill(0xff);
for (let i = 0; i < 10; i++) HEX_LUT[48 + i] = i;
for (let i = 0; i < 6; i++) {
  HEX_LUT[65 + i] = 10 + i;
  HEX_LUT[97 + i] = 10 + i;
}

function decodeHexInto(hex: string, out: Uint8Array): boolean {
  const expectedBytes = out.byteLength;
  if (hex.length !== expectedBytes * 2) return false;
  for (let i = 0; i < expectedBytes; i++) {
    const c0 = hex.charCodeAt(i * 2);
    const c1 = hex.charCodeAt(i * 2 + 1);
    if ((c0 | c1) >= 128) return false;
    const hi = HEX_LUT[c0] as number;
    const lo = HEX_LUT[c1] as number;
    if ((hi | lo) > 15) return false;
    out[i] = (hi << 4) | lo;
  }
  return true;
}

/**
 * Decode a hex-encoded float32 vector from D1 into a unit-length Float32Array.
 * Returns null for wrong length, invalid hex, non-finite values, or zero norm.
 */
export function decodeHexVector(
  hex: string,
  dims: number,
): Float32Array | null {
  if (!Number.isInteger(dims) || dims <= 0) return null;
  const bytes = new Uint8Array(dims * 4);
  if (!decodeHexInto(hex, bytes)) return null;
  const floats = new Float32Array(bytes.buffer);
  let sumSq = 0;
  for (let i = 0; i < dims; i++) {
    const v = floats[i] as number;
    if (!Number.isFinite(v)) return null;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm === 0) return null;
  if (Math.abs(norm - 1) > 1e-6) {
    const inv = 1 / norm;
    for (let i = 0; i < dims; i++) floats[i] = (floats[i] as number) * inv;
  }
  return floats;
}

// ------------------------------------------------ self-hosted isolate cache

const localVectorCache = new Map<string, Float32Array>();

const localVectorCacheKey = (generation: string, vectorId: string) =>
  `${generation}\0${vectorId}`;

/**
 * Read an immutable cached vector for `(generation, vectorId)` and refresh its
 * LRU recency. Self-hosted D1 single-tenant path only (never used when
 * `HOSTED === "1"` or `rankedRead` is present).
 */
export function getCachedLocalVector(
  generation: string,
  vectorId: string,
  dims: number,
): Float32Array | undefined {
  const key = localVectorCacheKey(generation, vectorId);
  const hit = localVectorCache.get(key);
  if (!hit) return undefined;
  if (hit.length !== dims) {
    localVectorCache.delete(key);
    return undefined;
  }
  localVectorCache.delete(key);
  localVectorCache.set(key, hit);
  return hit;
}

/** Insert or refresh a decoded vector in the bounded isolate LRU cache. */
export function setCachedLocalVector(
  generation: string,
  vectorId: string,
  vector: Float32Array,
  maxEntries = LOCAL_VECTOR_CACHE_MAX,
): void {
  if (maxEntries <= 0) return;
  const key = localVectorCacheKey(generation, vectorId);
  if (localVectorCache.has(key)) {
    localVectorCache.delete(key);
  }
  while (localVectorCache.size >= maxEntries) {
    const oldest = localVectorCache.keys().next().value;
    if (oldest === undefined) break;
    localVectorCache.delete(oldest);
  }
  localVectorCache.set(key, vector);
}

/** Current entry count of the isolate vector cache (diagnostics & tests). */
export function localVectorCacheSize(): number {
  return localVectorCache.size;
}

/** Clear the isolate vector cache between tests. */
export function clearLocalVectorCacheForTests(): void {
  localVectorCache.clear();
}

/** The bytes of a non-hex BLOB at offset 0, or null for any other value. */
function bytesOf(blob: Exclude<Blob, string>): ArrayBuffer | null {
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
  const expectedBytes = dims * 4;
  const encoded = encodeVector(spec.query, dims);
  const query = encoded ? new Float32Array(encoded) : new Float32Array(dims);
  const floor = spec.minScore ?? Number.NEGATIVE_INFINITY;
  // Reused scratch buffer for hex-encoded D1 vectors so scoring allocates nothing per row.
  const scratchBytes = new Uint8Array(expectedBytes);
  const scratchFloats = new Float32Array(scratchBytes.buffer);
  let best: { id: string; score: number }[] = [];
  const trim = () => {
    best.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
    best = best.slice(0, spec.topK);
  };
  return {
    add(id: string, blob: Blob, model: string | null, size: number | null) {
      if (
        !encoded ||
        blob === null ||
        model !== spec.model ||
        size !== dims ||
        !id.startsWith(spec.prefix)
      )
        return;
      let row: Float32Array;
      if (blob instanceof Float32Array) {
        if (blob.length !== dims) return;
        row = blob;
      } else if (typeof blob === "string") {
        if (!decodeHexInto(blob, scratchBytes)) return;
        row = scratchFloats;
      } else {
        const buffer = bytesOf(blob);
        if (buffer?.byteLength !== expectedBytes) return;
        row = new Float32Array(buffer);
      }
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
