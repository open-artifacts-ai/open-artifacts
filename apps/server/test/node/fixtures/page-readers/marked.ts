// Fixture for page-readers-lint.test.ts: markers are per read.
declare const env: {
  DB: { prepare(s: string): { bind(...a: unknown[]): { all(): unknown } } };
};

export function twoReads(id: string) {
  // page-read-ok: writer the first read of the function is listed on its own
  const a = env.DB.prepare(
    "select excerpt from inbox_items where user_id = ?1",
  ).bind(id);
  const b = env.DB.prepare(
    "select excerpt from inbox_items where user_id = ?2",
  ).bind(id);
  return [a, b];
}

// page-read-ok: system nothing below reads page data, so this marker is stale
export function nothingToList(id: string) {
  return id;
}
