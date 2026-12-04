import { normalizeEmail } from "@oa/auth-core";
import { type ListUserDecisionsInput, viewerPath } from "@oa/shared";
import { and, sql } from "drizzle-orm";
import { type Caller, levelSql } from "../auth/authz.js";
import { isGuestRole } from "../auth/policy.js";
import { getDb } from "../db/client.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import type { StoredActor } from "../runtime/comments-store.js";
import { runtimeStub } from "../runtime/do.js";
import type { AgentAttr } from "./agent-usage.js";
import { matchesAsker } from "./comment-provenance.js";
import { notSealedSql } from "./sealed-sql.js";
import { keywords } from "./user-word-keywords.js";
import type { Word } from "./user-word-projection.js";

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

function keywordFilter(query: string, guest: boolean) {
  const terms = keywords(query).slice(0, 16);
  if (!terms.length) throw new ApiError("bad_request", "q needs a keyword.");
  return sql.join(
    terms.map((term, index) => {
      const match =
        index === terms.length - 1
          ? sql`k.term glob ${term + "*"}`
          : sql`k.term=${term}`;
      return sql`exists (select 1 from user_words_search k where k.entry_id=w.id and k.guest=${Number(guest)} and ${match})`;
    }),
    sql` and `,
  );
}

type Hit = {
  kind: Word["kind"];
  artifactId: string;
  threadId: string;
  commentId: string;
  userId: string;
  question: string | null;
  text: string | null;
  optionLabel: string | null;
  optionId: string | null;
  at: string;
  asker: string | null;
  eligible: number;
  signoff: string | null;
};
function entry(env: Env, hit: Hit, agent: AgentAttr | null) {
  const { asker, eligible, signoff, ...words } = hit;
  const author = asker
    ? (JSON.parse(asker) as StoredActor["agent"])
    : undefined;
  const page = appOrigin(env) + viewerPath(hit.artifactId);
  return {
    ...words,
    yes: !!eligible && matchesAsker(author, agent),
    ...(signoff ? { signoff: JSON.parse(signoff) as Word["signoff"] } : {}),
    url: `${page}?thread=${encodeURIComponent(hit.threadId)}`,
  };
}

async function recentKeywordHits(
  env: Env,
  caller: Caller,
  i: ListUserDecisionsInput,
  opts?: { excludeMemory?: boolean },
) {
  if (caller.kind !== "user")
    throw new ApiError("unauthorized", "Sign in first.");
  const guest = isGuestRole(caller.user.role);
  const limit = i.limit ?? 25;
  const filters = [
    sql`w.user_id = ${caller.user.id}`,
    sql`artifacts.comments=1`,
    sql`${levelSql(caller)} is not null`,
  ];
  if (opts?.excludeMemory)
    filters.push(sql`${sql.raw(notSealedSql("artifacts"))}`);
  if (i.artifactId) filters.push(sql`w.artifact_id=${i.artifactId}`);
  if (i.agent) {
    const name = guest ? sql`w.guest_agent` : sql`w.filter_agent`;
    filters.push(sql`${name}=${i.agent}`);
  }
  if (i.since) filters.push(sql`w.at >= ${new Date(i.since).toISOString()}`);
  if (i.before) filters.push(sql`w.at < ${new Date(i.before).toISOString()}`);
  if (i.q) filters.push(keywordFilter(i.q, guest));
  if (i.cursor) {
    const [at, page, comment, kind, ...rest] = i.cursor.split("|");
    if (!at || !page || !comment || !kind || rest.length)
      throw new ApiError("bad_request", "Invalid decisions cursor.");
    filters.push(
      sql`(w.at,w.artifact_id,w.comment_id,w.kind) < (${at},${page},${comment},${kind})`,
    );
  }
  const hits = await getDb(
    env,
  ).all<Hit>(sql`select w.kind, w.artifact_id as artifactId,
    w.thread_id as threadId, w.comment_id as commentId, w.user_id as userId,
    ${guest ? sql`w.guest_question` : sql`w.question`} as question,
    ${guest ? sql`w.guest_option_label` : sql`w.option_label`} as optionLabel,
    nullif(${guest ? sql`w.guest_text` : sql`w.text`}, '') as text, w.option_id as optionId, w.at, w.asker, w.eligible, w.signoff
    from user_words w join artifacts on artifacts.id=w.artifact_id
    left join spaces on spaces.id=artifacts.space_id
    left join shares on shares.artifact_id=artifacts.id and shares.email=${normalizeEmail(caller.user.email)}
    where ${and(...filters)} order by w.at desc,w.artifact_id desc,w.comment_id desc,w.kind desc limit ${limit + 1}`);
  const page = hits.slice(0, limit);
  const last = page.at(-1);
  return {
    hits: page,
    nextCursor:
      hits.length > limit && last
        ? [last.at, last.artifactId, last.commentId, last.kind].join("|")
        : null,
  };
}

export async function listUserDecisions(
  env: Env,
  caller: Caller,
  agent: AgentAttr | null,
  input: ListUserDecisionsInput,
  opts?: { excludeMemory?: boolean },
) {
  const { hits, nextCursor } = await recentKeywordHits(
    env,
    caller,
    input,
    opts,
  );
  return { entries: hits.map((hit) => entry(env, hit, agent)), nextCursor };
}
