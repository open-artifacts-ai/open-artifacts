import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import type { StoredComment } from "../runtime/comments-store.js";
import { runtimeStub } from "../runtime/do.js";
import { SCRUBBED_VIA } from "../services/agent-display.js";

// #4935. A comment need not generate any Inbox item (in particular the
// owner's own reply). Only the page runtime can tell whether every author
// was an agent. The result is independent of the recipient's read/Done state.
// The live Ask index also includes deciders and members answering for their
// agents. A personal mention passes even during a projection retry.
export const VISIBLE_INBOX_THREAD_SQL = `(
  inbox_items.kind not in ('comment', 'mention', 'reply')
  or inbox_items.thread_id is null
  or json_type(inbox_items.actor, '$.agent') is not 'object'
  or (inbox_items.kind = 'mention' and inbox_items.key like 'person:%')
  or not exists (
    select 1 from inbox_agent_threads t
    where t.artifact_id = inbox_items.artifact_id and t.thread_id = inbox_items.thread_id
      and t.people is not null
      and not exists (select 1 from json_each(t.people) where value = inbox_items.user_id)
  )
  or exists (
    select 1 from artifact_asks a
    where a.artifact_id = inbox_items.artifact_id and a.thread_id = inbox_items.thread_id
      and a.addressee = inbox_items.user_id
  )
)`;

/** Recompute touched threads inside the page DO's serialized comment projection.
 * A missing, deleted or mixed thread loses its proof. Store no comment text. */
export function inboxThreadStatements(
  db: D1Database,
  sql: SqlStorage,
  artifactId: string,
  threadIds: string[],
): D1PreparedStatement[] {
  // Keep explicit addressees even after a withdrawn or replaced card leaves
  // artifact_asks. An agent mention names an agent, never its owner.
  const agentOnly = sql
    .exec<{ id: string; people: string }>(
      `select c.thread_id as id,
       (select json_group_array(person) from (
          select key as person from comment_targets
          where thread_id = c.thread_id and kind = 'person'
          union
          select p.value->>'key' from comment_asks a, json_each(a.addressees) p
          where a.thread_id = c.thread_id and p.value->>'kind' = 'user'
       )) as people
     from comments c
     where c.thread_id in (select value from json_each(?)) and c.deleted_at is null
     group by c.thread_id
     having min(json_type(c.author, '$.agent') is 'object') = 1`,
      JSON.stringify(threadIds),
    )
    .toArray();
  const keep = new Set(agentOnly.map((r) => r.id));
  const drop = threadIds.filter((id) => !keep.has(id));
  const statements: D1PreparedStatement[] = [];
  if (drop.length)
    statements.push(
      stmt(
        db,
        `delete from inbox_agent_threads where artifact_id = ?
          and thread_id in (select value from json_each(?))`,
      ).bind(artifactId, JSON.stringify(drop)),
    );
  if (agentOnly.length)
    statements.push(
      stmt(
        db,
        `insert into inbox_agent_threads (artifact_id, thread_id, people)
          select ?1, value->>'id', value->>'people' from json_each(?2)
          where exists (select 1 from artifacts where id = ?1)
          on conflict (artifact_id, thread_id) do update set people = excluded.people
          where people is not excluded.people`,
      ).bind(artifactId, JSON.stringify(agentOnly)),
    );
  return statements;
}

/** #2018: even a silent reply belongs in recent work. The DO supplies the
 * author, never the client. Only ids and timestamps leave the comment store. */
export function agentCommentStatements(
  db: D1Database,
  artifactId: string,
  changes: {
    commentId: string;
    threadId: string;
    comment: StoredComment | null;
  }[],
): D1PreparedStatement[] {
  const remove: string[] = [];
  const rows = changes.flatMap(({ commentId, threadId, comment }) => {
    const author = comment?.author;
    const agent = author?.agent;
    if (
      !comment ||
      comment.deleted ||
      author?.kind !== "user" ||
      author.origin === "copy" ||
      !agent?.identity ||
      agent.via === SCRUBBED_VIA
    ) {
      remove.push(commentId);
      return [];
    }
    return [
      {
        commentId,
        threadId,
        owner: author.ref,
        identity: agent.identity.identityId,
        at: Date.parse(comment.createdAt),
      },
    ];
  });
  const result: D1PreparedStatement[] = [];
  if (remove.length)
    result.push(
      stmt(
        db,
        `delete from agent_comment_activity where artifact_id = ? and comment_id in (select value from json_each(?))`,
      ).bind(artifactId, JSON.stringify(remove)),
    );
  if (rows.length)
    result.push(
      stmt(
        db,
        `insert or replace into agent_comment_activity (artifact_id, thread_id, comment_id, owner_id, identity_id, created_at)
     select ?1, value->>'threadId', value->>'commentId', u.id, value->>'identity', value->>'at'
     from json_each(?2) join users u on u.id=value->>'owner' and u.erased_at is null
     where exists (select 1 from artifacts where id = ?1)`,
      ).bind(artifactId, JSON.stringify(rows)),
    );
  return result;
}

/** Upgrade only. The partial index empties as the page DOs process each batch. */
export async function backfillInboxThreads(env: Env) {
  const { results } = await stmt(
    env.DB,
    `select artifact_id, thread_id from inbox_agent_threads
      where people is null order by artifact_id, thread_id limit 40`,
  ).all<{ artifact_id: string; thread_id: string }>();
  if (!results.length) {
    await stmt(
      env.DB,
      "delete from settings where key = 'inbox_threads_backfill'",
    ).run();
    return;
  }
  const pages = new Map<string, string[]>();
  for (const { artifact_id, thread_id } of results) {
    const ids = pages.get(artifact_id) ?? [];
    ids.push(thread_id);
    pages.set(artifact_id, ids);
  }
  await Promise.all(
    [...pages]
      .slice(0, 8)
      .map(([id, threads]) =>
        runtimeStub(env, id).backfillInboxThreads(threads),
      ),
  );
}
