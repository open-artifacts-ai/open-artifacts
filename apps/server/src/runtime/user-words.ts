import {
  agentCommentStatements,
  inboxThreadStatements,
} from "../page-reads/index.js";
import { isTyped } from "../services/comment-provenance.js";
import { COMMENTS_MAX_TOTAL } from "../services/comment-rules.js";
import { indexedKeywords } from "../services/user-word-keywords.js";
import {
  askFacts,
  askingAgent,
  guestWords,
  projectWords,
} from "../services/user-word-projection.js";
import { getComment, type StoredActor } from "./comments-store.js";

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
  // #4549: a replacing ask changes the replaced one's state (its replacedBy is read from this row).
  sql.exec(`create trigger if not exists words_replaces after insert on comment_asks when new.replaces is not null begin
    insert or replace into dirty_words select id, thread_id from comments where id = new.replaces; end`);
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
    const activity: Parameters<typeof agentCommentStatements>[2] = [];
    const rows = dirty.flatMap(({ comment_id, thread_id }) => {
      const c = getComment(sql, thread_id, comment_id);
      if (!c || c.deleted || c.author.agent)
        activity.push({
          commentId: comment_id,
          threadId: thread_id,
          comment: c,
        });
      if (!c) return [];
      const heldOwnerList = [
        ...new Set(
          (c.held ?? [])
            .filter((h) => h.state === "held" && h.owner)
            .map((h) => h.owner),
        ),
      ].sort();
      const heldOwners = heldOwnerList.length
        ? JSON.stringify(heldOwnerList)
        : null;
      return projectWords(c).map((word) => {
        const guest = guestWords(c, word);
        // #4549: decision rows carry the ask's live state (typed comments do not).
        const facts =
          word.kind === "typed_comment" ? null : askFacts(c, word.userId);
        return {
          ...word,
          askState: facts?.askState ?? null,
          askWas: facts?.was ? JSON.stringify(facts.was) : null,
          askFinal: facts?.final ? JSON.stringify(facts.final) : null,
          heldOwners,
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
    // The dirty queue also covers silent human replies, mentions and deletes.
    // Rebuild whole threads, even when only one of their comments is dirty.
    const threads = inboxThreadStatements(db, sql, artifactId, [
      ...new Set(dirty.map((r) => r.thread_id)),
    ]);
    const statements = [
      ...threads,
      ...agentCommentStatements(db, artifactId, activity),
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
      (artifact_id,thread_id,comment_id,kind,user_id,at,question,text,guest_question,guest_text,filter_agent,guest_agent,option_id,asker,eligible,signoff,keywords,guest_keywords,option_label,guest_option_label,ask_state,ask_was,ask_final,held_owners)
      select ?1, value->>'threadId', value->>'commentId', value->>'kind', value->>'userId',
        value->>'at', value->>'question', value->>'text', value->>'$.guest.question', value->>'$.guest.text',
        value->>'filterAgent', value->>'guestAgent', value->>'optionId', value->>'asker', value->>'eligible', value->>'signoff', value->'keywords', value->'guestKeywords', value->>'optionLabel', value->>'$.guest.optionLabel', value->>'askState', value->>'askWas', value->>'askFinal', value->>'heldOwners'
      from json_each(?2) join artifacts a on a.id=?1
      join users u on u.id=value->>'userId' and u.erased_at is null
      where ?3 is null or value->>'ambiguousAt' is null or value->>'ambiguousAt' not between a.created_at and ?3`)
          .bind(artifactId, JSON.stringify(rows), cutoff),
      );
    try {
      await db.batch(statements);
    } catch (error) {
      // An unrelated word-index rollback must not keep a human reply hidden.
      // These statements are idempotent. Leave the queue intact for the alarm.
      await db.batch(threads).catch(() => {});
      throw error;
    }
    for (const { seq } of dirty)
      sql.exec("delete from dirty_words where rowid=?", seq);
  }
}

/**
 * #3882: pre-fix own-words decisions wrote a plain typed reply in the same thread
 * without `ownWordsMirror: true`, duplicating the `own_words_answer` entry in
 * `user_words`. Mark those legacy mirror replies in the DO so `dirty_words`
 * removes their duplicate `user_words` (and vector) rows without ever touching
 * pre-ask comments or genuine post-fix replies.
 */
export function markLegacyOwnWordsMirrors(sql: SqlStorage): number {
  const picks = sql
    .exec<{
      comment_id: string;
      thread_id: string;
      ask_rowid: number;
      user_id: string;
      at: string;
      own_words: string | null;
    }>(
      `select p.comment_id, c.thread_id, c.rowid as ask_rowid, p.user_id, p.at, p.own_words
       from comment_ask_picks p
       join comments c on c.id = p.comment_id
       where p.decision = 1
       order by p.comment_id, p.seq`,
    )
    .toArray();
  if (!picks.length) return 0;

  const prevByAsk = new Map<
    string,
    { userId: string; ownWords: string | null }
  >();
  const claimed = new Set<string>();
  let marked = 0;

  for (const pick of picks) {
    const prev = prevByAsk.get(pick.comment_id);
    prevByAsk.set(pick.comment_id, {
      userId: pick.user_id,
      ownWords: pick.own_words,
    });
    if (pick.own_words === null) continue;

    // For addToAnswer, `comment_ask_picks.own_words` stores the cumulative
    // newline-joined text while the mirror reply holds only the newly added chunk.
    const chunk =
      prev &&
      prev.userId === pick.user_id &&
      prev.ownWords !== null &&
      pick.own_words.startsWith(`${prev.ownWords}\n`)
        ? pick.own_words.slice(prev.ownWords.length + 1)
        : pick.own_words;

    const candidates = sql
      .exec<{ id: string; author: string; deleted_at: string | null }>(
        `select id, author, deleted_at from comments
         where thread_id = ?1
           and rowid > ?2
           and (body = ?3 or body = ?4)
           and (julianday(created_at) - julianday(?5)) * 86400.0 between -1 and 30
         order by created_at asc, rowid asc`,
        pick.thread_id,
        pick.ask_rowid,
        chunk,
        pick.own_words,
        pick.at,
      )
      .toArray();

    const parsed = candidates.map((row) => ({
      id: row.id,
      deletedAt: row.deleted_at,
      author: JSON.parse(row.author) as StoredActor,
    }));

    // If a mirror reply for this pick is already marked (post-fix write or prior
    // pass, even if later deleted), claim it and never touch any subsequent genuine reply.
    const existing = parsed.find(
      (c) =>
        !claimed.has(c.id) &&
        c.author.kind === "user" &&
        c.author.ref === pick.user_id &&
        c.author.ownWordsMirror === true,
    );
    if (existing) {
      claimed.add(existing.id);
      continue;
    }

    const legacy = parsed.find(
      (c) =>
        c.deletedAt === null &&
        !claimed.has(c.id) &&
        c.author.ref === pick.user_id &&
        isTyped(c.author),
    );
    if (!legacy) continue;

    claimed.add(legacy.id);
    sql.exec(
      "update comments set author = ? where id = ?",
      JSON.stringify({ ...legacy.author, ownWordsMirror: true }),
      legacy.id,
    );
    marked++;
  }
  return marked;
}
