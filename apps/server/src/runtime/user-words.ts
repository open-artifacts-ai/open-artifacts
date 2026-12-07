import { COMMENTS_MAX_TOTAL } from "../services/comment-rules.js";
import { indexedKeywords } from "../services/user-word-keywords.js";
import {
  askingAgent,
  guestWords,
  projectWords,
} from "../services/user-word-projection.js";
import { getComment } from "./comments-store.js";

// Capture inserts, edits, unholds and cascaded thread deletes in the same DO transaction.
export function installWordTriggers(sql: SqlStorage) {
  sql.exec(
    "create table if not exists dirty_words (comment_id text primary key, thread_id text not null)",
  );
  for (const [table, key] of [
    ["comments", "id"],
    ["comment_asks", "comment_id"],
    ["comment_targets", "comment_id"],
  ] as const) {
    for (const event of ["insert", "update", "delete"]) {
      const row = event === "delete" ? "old" : "new";
      const when =
        table !== "comment_targets"
          ? ""
          : event === "update"
            ? "when new.kind='held' and old.state <> new.state"
            : `when ${row}.kind in ('held','mention')`;
      sql.exec(`create trigger if not exists words_${table}_${event} after ${event} on ${table} ${when} begin
        insert or replace into dirty_words values (${row}.${key}, ${row}.thread_id);
        end`);
    }
  }
  sql.exec(`create trigger if not exists words_vote after insert on comment_ask_picks begin
    insert or replace into dirty_words select id, thread_id from comments where id = new.comment_id; end`);
}

async function importedThrough(
  sql: SqlStorage,
  db: D1Database,
  artifactId: string,
) {
  const copy = await db
    .prepare(`select a.created_at, o.imported_through
    from artifacts a left join user_words_copy_origins o on o.artifact_id=a.id
    where a.id=? and (a.copied_from_id is not null or o.artifact_id is not null)`)
    .bind(artifactId)
    .first<{ created_at: number; imported_through: number | null }>();
  if (!copy) return null;
  if (copy.imported_through !== null) return copy.imported_through;
  // The legacy importer filled a fresh comments table in order, at one row per millisecond.
  const { count, last } = sql
    .exec<{ count: number; last: number | null }>(
      `select count(*) as count, max(rowid) as last
    from comments where rowid between 1 and ? and
    created_at = strftime('%Y-%m-%dT%H:%M:%fZ', (? + rowid - 1)/1000.0, 'unixepoch')`,
      COMMENTS_MAX_TOTAL,
      copy.created_at,
    )
    .one();
  const length = last !== null && last === count ? last : COMMENTS_MAX_TOTAL;
  return copy.created_at + length - 1;
}

export async function flushWords(
  sql: SqlStorage,
  db: D1Database,
  artifactId: string,
  maxBatches: number,
) {
  for (let batch = 0; batch < maxBatches; batch++) {
    const dirty = sql
      .exec<{ seq: number; comment_id: string; thread_id: string }>(
        "select rowid as seq, * from dirty_words limit 20",
      )
      .toArray();
    if (!dirty.length) return;
    const rows = dirty.flatMap(({ comment_id, thread_id }) => {
      const c = getComment(sql, thread_id, comment_id);
      if (!c) return [];
      return projectWords(c).map((word) => {
        const guest = guestWords(c, word);
        return {
          ...word,
          // Old copies assigned successive milliseconds starting at page creation.
          // Only legacy plain browser comments need a copy-boundary lookup.
          ambiguousAt:
            word.kind === "typed_comment" && !c.author.typedHere && !c.ask
              ? Date.parse(c.createdAt)
              : null,
          threadId: thread_id,
          commentId: comment_id,
          guest,
          keywords: indexedKeywords(
            word.question,
            [word.optionLabel, word.text].join(" "),
          ),
          guestKeywords: indexedKeywords(
            guest.question,
            [guest.optionLabel, guest.text].join(" "),
          ),
          filterAgent: askingAgent(c.author, word.userId, false),
          guestAgent: askingAgent(c.author, word.userId, true),
          asker: c.author.agent ?? null,
        };
      });
    });
    const cutoff = rows.some((row) => row.ambiguousAt !== null)
      ? await importedThrough(sql, db, artifactId)
      : null;
    const statements = [
      db
        .prepare(
          "delete from user_words where artifact_id=? and comment_id in (select value from json_each(?))",
        )
        .bind(artifactId, JSON.stringify(dirty.map((row) => row.comment_id))),
    ];
    if (rows.length)
      statements.push(
        db
          .prepare(`insert into user_words
      (artifact_id,thread_id,comment_id,kind,user_id,at,question,text,guest_question,guest_text,filter_agent,guest_agent,option_id,asker,eligible,signoff,keywords,guest_keywords,option_label,guest_option_label)
      select ?1, value->>'threadId', value->>'commentId', value->>'kind', value->>'userId',
        value->>'at', value->>'question', value->>'text', value->>'$.guest.question', value->>'$.guest.text',
        value->>'filterAgent', value->>'guestAgent', value->>'optionId', value->>'asker', value->>'eligible', value->>'signoff', value->'keywords', value->'guestKeywords', value->>'optionLabel', value->>'$.guest.optionLabel'
      from json_each(?2) join artifacts a on a.id=?1
      join users u on u.id=value->>'userId' and u.erased_at is null
      where ?3 is null or value->>'ambiguousAt' is null or value->>'ambiguousAt' not between a.created_at and ?3`)
          .bind(artifactId, JSON.stringify(rows), cutoff),
      );
    await db.batch(statements);
    for (const { seq } of dirty)
      sql.exec("delete from dirty_words where rowid=?", seq);
  }
}
