// #1218: the runtime half of the memory guard. src/mcp/memory-guard.ts only
// classifies calls (and imports nothing); this file decides, from the one
// thing that marks memory: the folder's kind. A page is a memory item when its
// folder is sealed, a memory folder when its kind is sealed. Nothing else (tag,
// title, column, table, KV key, reserved space) stands in for it.

import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import type { MemoryPredicate } from "../mcp/memory-guard.js";

const exists = async (
  env: unknown,
  sql: string,
  id: string,
): Promise<boolean> =>
  (await (env as Env).DB.prepare(sql).bind(id).first()) !== null;

export const memoryPredicate: MemoryPredicate = {
  // Trashed rows count: a sealed page stays sealed, so undelete is guarded too.
  isMemoryArtifact: (env, id) =>
    exists(
      env,
      "select 1 from artifacts a join folders f on f.id = a.folder_id where a.id = ?1 and f.kind = 'sealed'",
      id,
    ),
  isMemoryFolder: (env, id) =>
    exists(env, "select 1 from folders where id = ?1 and kind = 'sealed'", id),
};

/**
 * Throws when any id is a memory item: memory_folder (403) to its owner,
 * not_found to anyone else (no existence oracle through a secondary target).
 */
export async function refuseMemoryWrite(
  env: Env,
  callerId: string | null,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  const { results } = await env.DB.prepare(
    `select a.space_id = ?1 as own from artifacts a
       join folders f on f.id = a.folder_id
      where f.kind = 'sealed' and a.id in (select value from json_each(?2))`,
  )
    .bind(callerId, JSON.stringify(ids))
    .all<{ own: number }>();
  if (results.length === 0) return;
  if (results.some((r) => r.own === 1))
    throw new ApiError(
      "memory_folder",
      "This page is a memory item. Only the memory connection's save_memory and forget_memory change it.",
    );
  throw new ApiError("not_found", "Not found");
}
