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
 * Keeps the longest non-empty prefix of `items` whose compact JSON fits inside
 * `budgetBytes` (including `wrapperBytes` for the surrounding object/fields).
 * Always keeps at least one item when `items` is non-empty so pagination never
 * stalls on a single oversized item.
 */
export function fitItemsToBudget<T>(
  items: readonly T[],
  wrapperBytes: number,
  budgetBytes: number = MCP_DEFAULT_JSON_BUDGET_BYTES,
): { items: T[]; trimmed: boolean } {
  if (items.length <= 1) return { items: [...items], trimmed: false };
  let used = wrapperBytes + utf8Bytes(JSON.stringify(items[0]));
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
  };
}
