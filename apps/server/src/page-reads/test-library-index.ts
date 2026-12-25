import {
  TEST_LIBRARY_INDEX_DEFAULT_TICKS,
  TEST_LIBRARY_INDEX_MAX_TICKS,
  type TestLibraryIndexResult,
} from "@oa/shared";
import type { Env } from "../env.js";
import {
  LIBRARY_SOURCE,
  libraryBound,
  librarySearchEnabled,
} from "../services/library-search.js";
import { testHooksOn } from "../test-hooks/on.js";
import { indexLibrary } from "./library-index.js";
import { drainRecallDeletes } from "./recall-vectors.js";
import { notSealedRaw } from "./sealed.js";

const SWEEP_AGAIN_MS = 24 * 60 * 60 * 1000;

type IndexSnapshot = {
  libVectors: number;
  tracked: number;
  pendingState: number;
  dueNow: number;
  changes: number;
  newChanges: number;
  pendingDeletes: number;
  untracked: number;
};

async function readIndexSnapshot(
  env: Env,
  now: number,
): Promise<IndexSnapshot> {
  // Keep SQL local so release builds (__OA_TEST_HOOKS_ALLOWED__ = false) drop
  // this entire helper when mountTestHooks folds away.
  // page-read-ok: staging-only test hook counting Library index progress; no page content leaves SQL
  const row = await env.DB.prepare(
    `with sw as (
       select value from settings where key = 'library:sweep'
     )
     select
       (select count(*) from recall_vectors where kind = '${LIBRARY_SOURCE}' and lease is null) as libVectors,
       (select count(*) from library_search_state) as tracked,
       (select count(*) from library_search_state where indexed_seq < source_seq) as pendingState,
       (select count(*) from library_search_state where indexed_seq < source_seq and due_at <= ?1) as dueNow,
       (select count(*) from library_search_changes) as changes,
       (select count(*) from library_search_changes c
         where not exists (
           select 1 from library_search_state s
            where s.artifact_id = c.artifact_id and s.indexed_seq < s.source_seq
         )) as newChanges,
       (select count(*) from user_word_vector_deletes d
         join recall_vectors r on r.vector_id = d.vector_id
        where r.kind = '${LIBRARY_SOURCE}') as pendingDeletes,
       (select count(*) from artifacts a
         where a.deleted_at is null and a.archived = 0 and a.attachment_only = 0 and ${notSealedRaw("a")}
           and not exists (select 1 from library_search_state s where s.artifact_id = a.id)
           and not exists (select 1 from library_search_changes c where c.artifact_id = a.id)
           and (
             not exists (select 1 from sw)
             or (substr((select value from sw), 1, 5) <> 'done:' and a.id > (select value from sw))
             or (substr((select value from sw), 1, 5) = 'done:' and (?1 - cast(substr((select value from sw), 6) as integer)) >= ?2)
           )) as untracked`,
  )
    .bind(now, SWEEP_AGAIN_MS)
    .first<IndexSnapshot>();
  return (
    row ?? {
      libVectors: 0,
      tracked: 0,
      pendingState: 0,
      dueNow: 0,
      changes: 0,
      newChanges: 0,
      pendingDeletes: 0,
      untracked: 0,
    }
  );
}

/**
 * Staging-only bounded Library indexer (#5706). Calls the exact production
 * `indexLibrary(env)` in bounded ticks (and `drainRecallDeletes(env)` when
 * retired Library vectors are queued) until drained or `maxTicks` is reached.
 * Fails closed (`null`) when `search.semantic_library` is off or bindings are
 * absent. Dropped from production bundles via `__OA_TEST_HOOKS_ALLOWED__`.
 */
export async function runTestLibraryIndex(
  env: Env,
  maxTicks?: number,
): Promise<TestLibraryIndexResult | null> {
  if (!testHooksOn(env)) throw new Error("Test hooks disabled");
  if (!env.RECALL_INDEX || !libraryBound(env)) return null;
  if (!(await librarySearchEnabled(env, true))) return null;

  const limit = Math.min(
    TEST_LIBRARY_INDEX_MAX_TICKS,
    Math.max(1, Math.trunc(maxTicks ?? TEST_LIBRARY_INDEX_DEFAULT_TICKS)),
  );
  const start = Date.now();
  let ticks = 0;
  let indexed = 0;
  let deleted = 0;
  let remaining = 0;

  while (ticks < limit) {
    const before = await readIndexSnapshot(env, Date.now());
    await indexLibrary(env);
    const afterIndex = await readIndexSnapshot(env, Date.now());
    const tickIndexed = Math.max(0, afterIndex.libVectors - before.libVectors);

    let after = afterIndex;
    let tickDeleted = 0;
    if (afterIndex.pendingDeletes > 0) {
      await drainRecallDeletes(env);
      after = await readIndexSnapshot(env, Date.now());
      tickDeleted = Math.max(0, afterIndex.libVectors - after.libVectors);
    }

    ticks += 1;
    indexed += tickIndexed;
    deleted += tickDeleted;
    remaining = after.pendingState + after.newChanges + after.untracked;

    const progressed =
      tickIndexed > 0 ||
      tickDeleted > 0 ||
      after.tracked > before.tracked ||
      after.changes < before.changes ||
      after.pendingState < before.pendingState ||
      after.dueNow < before.dueNow;
    const moreIndexWork =
      after.dueNow > 0 || after.changes > 0 || after.untracked > 0;
    const moreDeleteWork = tickDeleted > 0 && after.pendingDeletes > 0;
    if (!progressed || (!moreIndexWork && !moreDeleteWork)) break;
  }

  return {
    ok: true,
    ticks,
    indexed,
    deleted,
    remaining,
    durationMs: Math.max(0, Date.now() - start),
  };
}
