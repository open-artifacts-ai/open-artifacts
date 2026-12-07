import type { Env } from "../env.js";
import { runtimeStub } from "../runtime/do.js";

export { listUserDecisions } from "../page-reads/index.js";
export { fuseRanks } from "./user-word-recall.js";

/** One bounded page batch per tick. Compare-and-swap keeps overlapping ticks from rewinding progress. */
export async function backfillUserWords(env: Env, marker: string) {
  const cursor = JSON.parse(marker) as {
    artifactId: string;
    after: number | null;
  };
  const { results } = await env.DB.prepare(
    cursor.after !== null
      ? "select id from artifacts where id >= ? order by id limit 8"
      : "select id from artifacts where id > ? order by id limit 8",
  )
    .bind(cursor.artifactId)
    .all<{ id: string }>();
  let next: { artifactId: string; after: number | null } | null = null;
  for (const { id } of results) {
    const after = await runtimeStub(env, id).backfillWords(
      id === cursor.artifactId ? (cursor.after ?? 0) : 0,
    );
    next = { artifactId: id, after };
    if (after !== null) break;
  }
  if (next && (next.after !== null || results.length === 8)) {
    await env.DB.prepare(
      "update settings set value=? where key='user_words_backfill' and value=?",
    )
      .bind(JSON.stringify(next), marker)
      .run();
  } else {
    await env.DB.prepare(
      "delete from settings where key='user_words_backfill' and value=?",
    )
      .bind(marker)
      .run();
  }
}
