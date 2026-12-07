import type { Env } from "../env.js";
import { logWarn } from "../log.js";
import { runtimeStub } from "../runtime/do.js";

export { listUserDecisions } from "../page-reads/index.js";
export { fuseRanks } from "./user-word-recall.js";

const RETRY_PREFIX = "user_words_retry:";
const BACKFILL_BATCH = 8;

/** Scan each page once, then cycle through unfinished pages, one comment batch per page per tick. */
export async function backfillUserWords(env: Env, marker: string) {
  // Older markers can point partway through the first page in the batch.
  const cursor = JSON.parse(marker) as {
    artifactId: string;
    after: number | null;
    retry?: boolean;
  };
  const { results } = cursor.retry
    ? await env.DB.prepare(
        "select substr(key, length(?1)+1) as id, cast(value as integer) as offset from settings where key glob ?2 and key > ?3 order by key limit ?4",
      )
        .bind(
          RETRY_PREFIX,
          RETRY_PREFIX + "*",
          RETRY_PREFIX + cursor.artifactId,
          BACKFILL_BATCH,
        )
        .all<{ id: string; offset?: number }>()
    : await env.DB.prepare(
        cursor.after !== null
          ? "select id from artifacts where id >= ? order by id limit ?"
          : "select id from artifacts where id > ? order by id limit ?",
      )
        .bind(cursor.artifactId, BACKFILL_BATCH)
        .all<{ id: string; offset?: number }>();
  const writes: D1PreparedStatement[] = [];
  const current =
    "exists (select 1 from settings where key='user_words_backfill' and value=?)";
  for (const { id, offset } of results) {
    let after: number | null =
      offset ?? (id === cursor.artifactId ? (cursor.after ?? 0) : 0);
    try {
      after = await runtimeStub(env, id).backfillWords(after);
    } catch (error) {
      logWarn("user_words_backfill_page_failed", {
        artifactId: id,
        code: error instanceof Error ? error.name : "error",
      });
    }
    if (after !== null)
      writes.push(
        env.DB.prepare(
          `insert or replace into settings (key,value) select ?,? where ${current}`,
        ).bind(RETRY_PREFIX + id, String(after), marker),
      );
    else if (cursor.retry)
      writes.push(
        env.DB.prepare(`delete from settings where key=? and ${current}`).bind(
          RETRY_PREFIX + id,
          marker,
        ),
      );
  }
  if (cursor.retry && !cursor.artifactId && !results.length) {
    writes.push(
      env.DB.prepare(
        "delete from settings where key='user_words_backfill' and value=?",
      ).bind(marker),
    );
  } else {
    const full = results.length === BACKFILL_BATCH;
    const next = {
      artifactId: full ? results[results.length - 1]!.id : "",
      after: null,
      retry: cursor.retry || !full,
      // Retry passes wrap around; distinguish them even at the same cursor.
      revision: crypto.randomUUID(),
    };
    writes.push(
      env.DB.prepare(
        "update settings set value=? where key='user_words_backfill' and value=?",
      ).bind(JSON.stringify(next), marker),
    );
  }
  // Persist the outstanding offsets and move the cursor together, only for the tick that still owns it.
  await env.DB.batch(writes);
}
