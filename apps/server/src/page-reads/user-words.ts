import type { Env } from "../env.js";
import { runtimeStub } from "../runtime/do.js";

/** #3882: one-shot bounded batch per tick to mark and remove pre-fix own-words mirror duplicates. */
export async function dedupLegacyUserWords(env: Env, cursor: string) {
  const { results } = await env.DB.prepare(
    "select distinct artifact_id as id from user_words where kind = 'own_words_answer' and artifact_id > ? order by artifact_id limit 8",
  )
    .bind(cursor)
    .all<{ id: string }>();
  let last: string | null = null;
  let pending = false;
  for (const { id } of results) {
    const outcome = await runtimeStub(env, id).dedupLegacyMirrors();
    if (!outcome.complete) {
      pending = true;
      break;
    }
    last = id;
  }
  if (last !== null && (pending || results.length === 8)) {
    await env.DB.prepare(
      "update settings set value=? where key='user_words_mirror_backfill' and value=?",
    )
      .bind(last, cursor)
      .run();
  } else if (!pending) {
    await env.DB.prepare(
      "delete from settings where key='user_words_mirror_backfill' and value=?",
    )
      .bind(cursor)
      .run();
  }
}
