import type { Env } from "../env.js";

// #4263 importKey reads: the owner's artifact bound to a key, and the keys of
// a set of pages. Writes (the key is bound by the create insert) are in
// version-writes.ts. Only the owner's own keys are ever read.

/** The owner's artifact bound to `importKey`, trashed or not. */
export async function artifactByImportKey(
  env: Env,
  ownerId: string,
  importKey: string,
): Promise<{ id: string; trashed: boolean } | null> {
  const row = await env.DB.prepare(
    "select id, deleted_at from artifacts where owner_id = ? and import_key = ?",
  )
    .bind(ownerId, importKey)
    .first<{ id: string; deleted_at: number | null }>();
  return row ? { id: row.id, trashed: row.deleted_at !== null } : null;
}

/** id → importKey for those of `ids` that `ownerId` owns and bound a key to. */
export async function importKeysOf(
  env: Env,
  ownerId: string,
  ids: string[],
): Promise<Map<string, string>> {
  const { results } = await env.DB.prepare(
    "select id, import_key from artifacts where owner_id = ? and import_key is not null and id in (select value from json_each(?))",
  )
    .bind(ownerId, JSON.stringify(ids))
    .all<{ id: string; import_key: string }>();
  return new Map(results.map((r) => [r.id, r.import_key]));
}
