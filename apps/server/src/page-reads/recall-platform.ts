import { workspaceDatabase } from "../multitenant/d1.js";
import type { SharedEnv } from "../multitenant/env.js";
import { validInstall } from "../multitenant/namespace.js";
import { tenantIndex } from "../multitenant/vector.js";
import { DELETE_BATCH, drainRecallDeletes } from "./recall-vectors.js";

type Platform = Pick<SharedEnv, "WORKSPACE_DB" | "RECALL_INDEX">;

// Private platform entry points. Never accept physical IDs or a purge request
// from a tenant, and never expose the shared index to an application caller.
function store(base: Platform, installId: string) {
  if (!validInstall(installId)) throw new Error("Invalid workspace identity");
  return {
    DB: workspaceDatabase(base.WORKSPACE_DB, installId),
    RECALL_INDEX:
      base.RECALL_INDEX && tenantIndex(base.RECALL_INDEX, installId),
  };
}

/**
 * Reconcile a bounded page of the platform's historical index inventory.
 * Worker bindings cannot list IDs. The platform supplies only this install's
 * physical IDs. Migration 0118 already registered surviving notes, mappings
 * and pending removals, so unknown IDs represent pre-ledger orphans.
 */
export async function reconcileTenantRecall(
  base: Platform,
  installId: string,
  physicalIds: readonly string[],
) {
  const { DB } = store(base, installId);
  const prefix = `${installId}:`;
  if (
    physicalIds.length > 1000 ||
    physicalIds.some(
      (id) =>
        !id.startsWith(prefix) ||
        id.length > 64 ||
        !/^(?:l|m|w):[a-zA-Z0-9_-]+$/.test(id.slice(prefix.length)),
    )
  )
    throw new Error("Invalid recall inventory");
  const ids = JSON.stringify(physicalIds.map((id) => id.slice(prefix.length)));
  await DB.batch([
    // An inventory match turns a speculative legacy note into a confirmed
    // physical ID, even if the binding is later removed.
    DB.prepare(`insert into recall_vectors(vector_id,physical_id)
      select value,?1 || value from json_each(?2) where true
      on conflict(vector_id) do update set physical_id=excluded.physical_id
      where recall_vectors.physical_id is null`).bind(prefix, ids),
    DB.prepare(`insert or ignore into user_word_vector_deletes(vector_id)
      select vector_id from recall_vectors where artifact_id is null
      and vector_id in (select value from json_each(?))`).bind(ids),
  ]);
}

/**
 * Call before destroying shared SQL, including retained state after a move.
 * Keep the fence even on success. A false result or exception means resume
 * with the same workspace, never advance to storage.deleteAll().
 */
export async function purgeTenantRecall(base: Platform, installId: string) {
  const env = store(base, installId);
  const { DB } = env;
  await DB.batch([
    DB.prepare(
      "insert or ignore into settings(key,value) values('recall:purge','1')",
    ),
    DB.prepare(`insert or ignore into user_word_vector_deletes(vector_id)
      select vector_id from recall_vectors r where not exists (
        select 1 from user_word_vector_deletes d where d.vector_id=r.vector_id
      ) limit ${DELETE_BATCH}`),
  ]);
  return drainRecallDeletes(env, Date.now(), "workspace");
}
