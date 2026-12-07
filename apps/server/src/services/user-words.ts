import { normalizeEmail } from "@oa/auth-core";
import { type ListUserDecisionsInput, viewerPath } from "@oa/shared";
import { and, type SQL, sql } from "drizzle-orm";
import { type Caller, levelSql } from "../auth/authz.js";
import { isGuestRole } from "../auth/policy.js";
import { notSealedRaw } from "../auth/sealed.js";
import { getDb } from "../db/client.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { logInfo, logWarn } from "../log.js";
import type { StoredActor } from "../runtime/comments-store.js";
import { runtimeStub } from "../runtime/do.js";
import type { AgentAttr } from "./agent-usage.js";
import { matchesAsker } from "./comment-provenance.js";
import { keywords } from "./user-word-keywords.js";
import type { Word } from "./user-word-projection.js";
import {
  isAllowanceError,
  meaningIds,
  pauseRecall,
  RECALL_TOP_K,
  recallBound,
  recallPausedUntil,
  revisionSql,
} from "./user-word-recall.js";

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

/**
 * The keyword list for a ranked query: entries that match at least one term
 * (the last term also as a prefix), best first by how many terms match, then
 * newest. `score` counts matched terms.
 */
function keywordScore(query: string, guest: boolean) {
  const terms = keywords(query).slice(0, 16);
  if (!terms.length) throw new ApiError("bad_request", "q needs a keyword.");
  return sql.join(
    terms.map((term, index) => {
      const match =
        index === terms.length - 1
          ? sql`k.term glob ${term + "*"}`
          : sql`k.term=${term}`;
      return sql`(exists (select 1 from user_words_search k where k.entry_id=w.id and k.guest=${Number(guest)} and ${match}))`;
    }),
    sql` + `,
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

type ListUserDecisionsOptions = ListUserDecisionsInput & {
  kinds?: readonly Word["kind"][];
};
type ScopeOpts = { excludeMemory?: boolean };

function wordScope(
  caller: Caller,
  i: ListUserDecisionsOptions,
  opts?: ScopeOpts,
) {
  if (caller.kind !== "user")
    throw new ApiError("unauthorized", "Sign in first.");
  const guest = isGuestRole(caller.user.role);
  const filters = [
    sql`w.user_id = ${caller.user.id}`,
    sql`artifacts.comments=1`,
    sql`${levelSql(caller)} is not null`,
    ...(i.kinds?.length
      ? [
          sql`w.kind in (${sql.join(
            i.kinds.map((k) => sql`${k}`),
            sql`, `,
          )})`,
        ]
      : []),
    ...(opts?.excludeMemory ? [sql.raw(notSealedRaw())] : []),
  ];
  if (i.artifactId) filters.push(sql`w.artifact_id=${i.artifactId}`);
  if (i.agent) {
    const name = guest ? sql`w.guest_agent` : sql`w.filter_agent`;
    filters.push(sql`${name}=${i.agent}`);
  }
  if (i.since) filters.push(sql`w.at >= ${new Date(i.since).toISOString()}`);
  if (i.before) filters.push(sql`w.at < ${new Date(i.before).toISOString()}`);
  return { caller, guest, filters };
}
type Scope = ReturnType<typeof wordScope>;

/** The selected hits, under the full scope: user, comments on, current access, filters. */
function selectHits(
  env: Env,
  { caller, guest, filters }: Scope,
  extra: { cols?: SQL; join?: SQL; where?: SQL; order: SQL; limit: number },
) {
  return getDb(env).all<
    Hit & { vectorId?: string }
  >(sql`select w.kind, w.artifact_id as artifactId,
    w.thread_id as threadId, w.comment_id as commentId, w.user_id as userId,
    ${guest ? sql`w.guest_question` : sql`w.question`} as question,
    ${guest ? sql`w.guest_option_label` : sql`w.option_label`} as optionLabel,
    nullif(${guest ? sql`w.guest_text` : sql`w.text`}, '') as text, w.option_id as optionId, w.at, w.asker, w.eligible, w.signoff${extra.cols ?? sql``}
    from user_words w join artifacts on artifacts.id=w.artifact_id
    ${extra.join ?? sql``}
    left join spaces on spaces.id=artifacts.space_id
    left join shares on shares.artifact_id=artifacts.id and shares.email=${normalizeEmail(caller.user.email)}
    where ${and(...filters, ...(extra.where ? [extra.where] : []))} order by ${extra.order} limit ${extra.limit}`);
}
const NEWEST = sql`w.at desc,w.artifact_id desc,w.comment_id desc,w.kind desc`;

async function recentKeywordHits(
  env: Env,
  caller: Caller,
  i: ListUserDecisionsOptions,
  opts?: ScopeOpts,
) {
  const scope = wordScope(caller, i, opts);
  const limit = i.limit ?? 25;
  const filters = scope.filters;
  if (i.cursor) {
    const [at, page, comment, kind, ...rest] = i.cursor.split("|");
    if (!at || !page || !comment || !kind || rest.length)
      throw new ApiError("bad_request", "Invalid decisions cursor.");
    filters.push(
      sql`(w.at,w.artifact_id,w.comment_id,w.kind) < (${at},${page},${comment},${kind})`,
    );
  }
  const hits = await selectHits(env, scope, {
    order: NEWEST,
    limit: limit + 1,
  });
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

type Ranked = {
  at: string;
  artifactId: string;
  commentId: string;
  kind: string;
};
const hitKey = (h: Ranked) => `${h.artifactId}|${h.commentId}|${h.kind}`;

/**
 * Reciprocal rank fusion: score = sum of 1 / (k + rank) over the lists an
 * item is in (rank from 1). Ties go newest first, then artifact, comment and
 * kind descending, so the order is stable.
 */
export function fuseRanks<T extends Ranked>(lists: T[][], k = 60): T[] {
  const score = new Map<string, { item: T; score: number }>();
  for (const list of lists)
    list.forEach((item, index) => {
      const key = hitKey(item);
      const entry = score.get(key) ?? { item, score: 0 };
      entry.score += 1 / (k + index + 1);
      score.set(key, entry);
    });
  const cmp = (a: string, b: string) => (a === b ? 0 : a < b ? 1 : -1);
  return [...score.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        cmp(a.item.at, b.item.at) ||
        cmp(a.item.artifactId, b.item.artifactId) ||
        cmp(a.item.commentId, b.item.commentId) ||
        cmp(a.item.kind, b.item.kind),
    )
    .map((e) => e.item);
}

const RANKED_PREFIX = "r.";
const MAX_RANKED = 100;

function rankedOffset(cursor: string | undefined): number {
  if (!cursor) return 0;
  const bad = () => new ApiError("bad_request", "Invalid decisions cursor.");
  if (!cursor.startsWith(RANKED_PREFIX)) throw bad();
  try {
    const b64 = cursor
      .slice(RANKED_PREFIX.length)
      .replace(/-/g, "+")
      .replace(/_/g, "/");
    const o = (JSON.parse(atob(b64)) as { o?: unknown }).o;
    if (
      typeof o !== "number" ||
      !Number.isInteger(o) ||
      o < 0 ||
      o > MAX_RANKED
    )
      throw bad();
    return o;
  } catch (e) {
    throw e instanceof ApiError ? e : bad();
  }
}
function rankedCursor(offset: number): string {
  return (
    RANKED_PREFIX +
    btoa(JSON.stringify({ o: offset }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "")
  );
}

/** The meaning list: vector hits re-read from D1 under the full scope, current text only. */
async function meaningHits(
  env: Env,
  scope: Scope,
  i: ListUserDecisionsInput & { q: string },
): Promise<Hit[]> {
  const ids = await meaningIds(
    env,
    scope.caller.kind === "user" ? scope.caller.user.id : "",
    {
      text: i.q,
      artifactId: i.artifactId,
      agent: i.agent,
      guest: scope.guest,
      sinceMs: i.since ? new Date(i.since).getTime() : undefined,
      beforeMs: i.before ? new Date(i.before).getTime() : undefined,
    },
  );
  if (!ids.length) return [];
  const rows = await selectHits(env, scope, {
    cols: sql`, v.vector_id as vectorId`,
    join: sql`join user_word_vectors v on v.artifact_id=w.artifact_id and v.comment_id=w.comment_id and v.user_id=w.user_id and v.kind=w.kind`,
    where: sql`v.rev=${sql.raw(revisionSql("w"))} and v.vector_id in (select value from json_each(${JSON.stringify(ids)}))`,
    order: NEWEST,
    limit: RECALL_TOP_K,
  });
  const rank = (id: string) => ids.indexOf(id);
  return rows
    .sort((x, y) => rank(x.vectorId ?? "") - rank(y.vectorId ?? ""))
    .map(({ vectorId: _vectorId, ...hit }) => hit);
}

async function rankedHits(
  env: Env,
  caller: Caller,
  i: ListUserDecisionsOptions & { q: string },
  opts?: ScopeOpts,
) {
  const offset = rankedOffset(i.cursor);
  const limit = i.limit ?? 25;
  const scope = wordScope(caller, i, opts);
  const score = keywordScore(i.q, scope.guest);
  const keyword = await selectHits(env, scope, {
    where: sql`(${score}) > 0`,
    order: sql`(${score}) desc, ${NEWEST}`,
    limit: MAX_RANKED,
  });
  let mode: "hybrid" | "keyword" = "keyword";
  let meaning: Hit[] = [];
  const reason = !recallBound(env)
    ? null
    : (await recallPausedUntil(env).catch(() => null)) !== null
      ? "paused"
      : "";
  if (reason === "") {
    try {
      meaning = await meaningHits(env, scope, i);
      mode = "hybrid";
    } catch (e) {
      if (isAllowanceError(e)) await pauseRecall(env).catch(() => undefined);
      logWarn("user_words_recall_fallback", e, { reason: fallbackReason(e) });
    }
  } else if (reason === "paused") {
    logInfo("user_words_recall_fallback", { reason: "paused" });
  } else {
    logInfo("user_words_recall_fallback", { reason: "unbound" });
  }
  const fused = fuseRanks([keyword, meaning]).slice(0, MAX_RANKED);
  const page = fused.slice(offset, offset + limit);
  return {
    hits: page,
    mode,
    nextCursor:
      offset + limit < fused.length ? rankedCursor(offset + limit) : null,
  };
}

function fallbackReason(e: unknown): string {
  if (isAllowanceError(e)) return "allowance";
  return e instanceof Error && e.message === "recall_timeout"
    ? "timeout"
    : "error";
}

export async function listUserDecisions(
  env: Env,
  caller: Caller,
  agent: AgentAttr | null,
  input: ListUserDecisionsOptions,
  opts?: ScopeOpts,
) {
  if (input.q) {
    const { hits, nextCursor, mode } = await rankedHits(
      env,
      caller,
      { ...input, q: input.q },
      opts,
    );
    return {
      entries: hits.map((hit) => entry(env, hit, agent)),
      nextCursor,
      recall: mode,
    };
  }
  const { hits, nextCursor } = await recentKeywordHits(
    env,
    caller,
    input,
    opts,
  );
  return { entries: hits.map((hit) => entry(env, hit, agent)), nextCursor };
}
