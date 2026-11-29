// #3473 P3: Keep default MCP list/read payloads under Antigravity's 10 KiB
// (10,240 B) no-preview offload cliff without breaking explicit pagination
// (`limit`, `cursor`) or `verbose: true`. Zero dependencies so services and
// Durable Objects can share it without import cycles.

const UTF8 = new TextEncoder();

/** UTF-8 byte length of a string (works in both workerd and Node). */
export const utf8Bytes = (s: string): number => UTF8.encode(s).byteLength;

/** Antigravity hard-offloads MCP tool text past 10 KiB with no preview. */
export const MCP_OFFLOAD_CLIFF_BYTES = 10 * 1024;

/**
 * Default JSON payload budget for MCP list/read tools (leaves headroom for the
 * one-line summary + newline prefix in `content[0].text` so total stays <= 10 KiB).
 */
export const MCP_DEFAULT_JSON_BUDGET_BYTES = 9_600;

/** Default page limit for MCP `list_artifacts` and `search_artifacts` when `limit` is omitted. */
export const MCP_DEFAULT_LIST_LIMIT = 10;

/** Default page limit for MCP `artifact_data_list` when `limit` is omitted. */
export const MCP_DEFAULT_DATA_LIST_LIMIT = 25;

/**
 * Clips `s` to at most `maxBytes` UTF-8 bytes without splitting Unicode code
 * points (or UTF-16 surrogate pairs), appending `"..."` when shortened.
 */
export function clipUtf8(s: string, maxBytes: number): string {
  if (utf8Bytes(s) <= maxBytes) return s;
  let out = "";
  let used = 0;
  const limit = Math.max(0, maxBytes - 3);
  for (const ch of s) {
    const b = utf8Bytes(ch);
    if (used + b > limit) break;
    out += ch;
    used += b;
  }
  return `${out}...`;
}

/** Bounded reference returned by default `artifact_data_list` when a single doc exceeds the 10 KiB budget. */
export interface OversizedDataDocSummary {
  id: string;
  updatedAt: string;
  updatedBy: string | null;
  truncated: true;
  bytes: number;
  keyCount: number;
  keys: string[];
}

/** Builds a bounded (< 1.5 KiB) summary/reference for an oversized live-data document. */
export function summarizeOversizedDoc(doc: {
  id: string;
  data: unknown;
  updatedAt: string;
  updatedBy: string | null;
}): OversizedDataDocSummary {
  const allKeys =
    doc.data && typeof doc.data === "object" && !Array.isArray(doc.data)
      ? Object.keys(doc.data as Record<string, unknown>)
      : [];
  return {
    id: doc.id,
    updatedAt: doc.updatedAt,
    updatedBy: doc.updatedBy,
    truncated: true,
    bytes: utf8Bytes(JSON.stringify(doc.data)),
    keyCount: allKeys.length,
    keys: allKeys.slice(0, 16).map((k) => clipUtf8(k, 48)),
  };
}

/**
 * Keeps the longest non-empty prefix of `items` whose compact JSON fits inside
 * `budgetBytes` (including `wrapperBytes` for the surrounding object/fields).
 * When the very first item alone exceeds `budgetBytes` (even for a 1-item list),
 * `summarizeOversized` replaces it with a bounded summary/reference so default
 * responses stay <= 10 KiB and pagination still advances cleanly.
 */
export function fitItemsToBudget<T, S = T>(
  items: readonly T[],
  wrapperBytes: number,
  budgetBytes: number = MCP_DEFAULT_JSON_BUDGET_BYTES,
  summarizeOversized?: (item: T) => S,
): { items: (T | S)[]; trimmed: boolean; oversized: boolean } {
  if (items.length === 0) {
    return { items: [], trimmed: false, oversized: false };
  }
  const firstBytes = utf8Bytes(JSON.stringify(items[0]));
  if (wrapperBytes + firstBytes > budgetBytes) {
    const first = summarizeOversized
      ? summarizeOversized(items[0] as T)
      : (items[0] as T);
    return {
      items: [first],
      trimmed: items.length > 1,
      oversized: true,
    };
  }
  let used = wrapperBytes + firstBytes;
  let kept = 1;
  for (let i = 1; i < items.length; i++) {
    const next = 1 + utf8Bytes(JSON.stringify(items[i])); // "," + item JSON
    if (used + next > budgetBytes) break;
    used += next;
    kept++;
  }
  return {
    items: items.slice(0, kept),
    trimmed: kept < items.length,
    oversized: false,
  };
}
