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

// An unclassifiable shape passes only with a marker on its own statement.
export function listedCte(id: string) {
  // page-read-ok: own-rows a CTE the scan cannot classify, listed on its own statement
  return env.DB.prepare(
    "with t as (select id from artifacts) select a.title from artifacts a join t on t.id = a.id where a.id = ?1",
  ).bind(id);
}

// page-read-ok: system nothing below reads page data, so this marker is stale
export function nothingToList(id: string) {
  return id;
}
