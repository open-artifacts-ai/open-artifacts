import { normalizeEmail } from "@oa/auth-core";
import { type ListUserDecisionsInput, viewerPath } from "@oa/shared";
import { and, type SQL, sql } from "drizzle-orm";
import type { Caller } from "../auth/authz.js";
import { isGuestRole } from "../auth/policy.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { logInfo, logWarn } from "../log.js";
import type { MemoryCredential } from "../mcp/memory-auth.js";
import type { StoredActor } from "../runtime/comments-store.js";
import type { AgentAttr } from "../services/agent-usage.js";
import { matchesAsker } from "../services/comment-provenance.js";
import { queryKeywords } from "../services/user-word-keywords.js";
import type { Word } from "../services/user-word-projection.js";
import {
  fallbackReason,
  fuseRanks,
  isAllowanceError,
  meaningIds,
  pauseRecall,
  RECALL_MIN_SCORE,
  RECALL_TOP_K,
  type Recall,
  RecallPaused,
  recallAccess,
  revisionSql,
  withQueryVector,
} from "../services/user-word-recall.js";
import { pageDb } from "./db.js";
import {
  callerNow,
  commentsReadableSql,
  sameUserSql,
  sqlFromGuard,
} from "./guard.js";
import { notSealedRaw } from "./sealed.js";

// Each term gets one vote, including all its inflections and any final
// prefix. Separate EXISTS probes preserve the (entry_id,guest,term) index.
function keywordProbes(query: string, guest: boolean, exactId?: string) {
  const probe = (condition: SQL) =>
    sql`exists (select 1 from user_words_search k where k.entry_id=w.id and k.guest=${guest ? sql`1` : sql`0`} and ${condition})`;
  if (exactId) return [probe(sql`k.term = ${exactId}`)];
  const terms = queryKeywords(query);
  if (!terms.length) throw new ApiError("bad_request", "q needs a keyword.");
  return terms.map(({ forms, prefix }) => {
    const exact = forms.filter((f) => !prefix || !f.startsWith(prefix)).sort();
    const checks: SQL[] = [];
    if (prefix)
      checks.push(
        probe(sql`k.term >= ${prefix} and k.term < ${`${prefix}\u{10ffff}`}`),
      );
    // One covering-index range per family. Enumerating IN (json_each(...))
    // re-reads every form per candidate. Folded tokens never contain '|'.
    if (exact.length)
      checks.push(
        probe(
          exact.length === 1
            ? sql`k.term = ${exact[0]}`
            : sql`k.term between ${exact[0]} and ${exact.at(-1)}
                and instr(${`|${exact.join("|")}|`}, '|' || k.term || '|') > 0`,
        ),
      );
    return sql`(${sql.join(checks, sql` or `)})`;
  });
}

// The index stores distinct terms, so BM25 has binary term frequency.
// Compute document frequencies and average distinct length *after* ACL,
// guest and request filters. Materialize only keys, length and match bits.
function keywordRanking(from: SQL, probes: SQL[], guest: boolean) {
  const length = guest
    ? sql`json_array_length(w.guest_keywords)`
    : sql`json_array_length(w.keywords)`;
  // With one term IDF is constant. Shorter entries win without a window.
  if (probes.length === 1)
    return sql`${from} and ${probes[0]} > 0 order by ${length}, ${NEWEST}`;
  const flags = probes.map((_, n) => sql.raw(`term${n}`));
  const bits = probes.map((probe, n) => sql`${probe} as ${flags[n]}`);
  const weights = flags.map(
    (flag) =>
      sql`${flag} * ln((count(*) over () + 1.0) / (sum(${flag}) over () + 0.5))`,
  );
  // Standard k1=1.2, b=0.75. The constant numerator cancels for tf=1.
  return sql`from (
    with matches as materialized (
      select w.id, ${length} as len, ${sql.join(bits, sql`, `)} ${from}
    )
    select id, (${sql.join(weights, sql` + `)}) /
      (1.3 + 0.9 * len / max(1, avg(len) over ())) as score from matches
  ) ranked cross join user_words w where w.id=ranked.id and ranked.score > 0
  order by ranked.score desc, ${NEWEST}`;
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
type DecisionOpts = ScopeOpts & { credential?: MemoryCredential };
function wordScope(
  caller: Caller,
  i: ListUserDecisionsOptions,
  opts?: ScopeOpts,
  mask = false,
) {
  if (caller.kind !== "user")
    throw new ApiError("unauthorized", "Sign in first.");
  const guest = mask || isGuestRole(caller.user.role);
  const history = [sql`w.user_id = ${caller.user.id}`];
  if (i.since) history.push(sql`w.at >= ${new Date(i.since).toISOString()}`);
  if (i.before) history.push(sql`w.at < ${new Date(i.before).toISOString()}`);
  const filters = [
    ...history,
    sql`artifacts.comments=1`,
    commentsReadableSql(caller),
    ...(opts?.excludeMemory ? [sql.raw(notSealedRaw())] : []),
  ];
  if (i.kinds?.length)
    filters.push(
      sql`w.kind in (${sql.join(
        i.kinds.map((kind) => sql`${kind}`),
        sql`, `,
      )})`,
    );
  if (i.artifactId) filters.push(sql`w.artifact_id=${i.artifactId}`);
  if (i.agent) {
    const name = guest ? sql`w.guest_agent` : sql`w.filter_agent`;
    filters.push(sql`${name}=${i.agent}`);
  }
  return { caller, guest, history, filters };
}
type Scope = ReturnType<typeof wordScope>;

// Never carry result text or sign-off state across a remote lookup.
type Candidate = Pick<
  Hit,
  "kind" | "at" | "artifactId" | "commentId" | "threadId"
> & {
  wordId: number;
  rev: string;
  vectorId?: string;
};
const RANK_KEYS = sql`w.id as wordId, w.kind, w.at, w.artifact_id as artifactId,
    w.thread_id as threadId, w.comment_id as commentId, ${sql.raw(revisionSql("w"))} as rev`;

/** Rebuild the scope immediately before releasing any rows. The last SQL
 * statement also pins the member, role and credential across the two reads. */
async function liveDecisionScope(
  env: Env,
  was: Caller,
  i: ListUserDecisionsOptions,
  opts?: DecisionOpts,
) {
  if (was.kind !== "user") throw new ApiError("unauthorized", "Sign in first.");
  const who = await callerNow(env, was);
  if (who?.kind !== "user" || who.user.email !== was.user.email) return null;
  const scope = wordScope(who, i, opts, isGuestRole(was.user.role));
  scope.filters.push(
    sameUserSql(who),
    sql`exists (select 1 from users u where u.id=${who.user.id} and u.email=${who.user.email})`,
  );
  if (opts?.credential) {
    // Both modules depend on the MCP server, which imports page reads.
    const { memoryReadCredentialGuardSql, verifyMemoryReadCredential } =
      await import("../mcp/memory-auth.js");
    const { liveMemoryMemberGuard } = await import("./memory.js");
    const workspace = { allowWorkspace: true };
    try {
      await verifyMemoryReadCredential(
        env,
        who.user.id,
        opts.credential,
        workspace,
      );
    } catch (e) {
      if (e instanceof ApiError && e.code === "unauthorized") return null;
      throw e;
    }
    const credential = memoryReadCredentialGuardSql(
      env,
      who.user.id,
      opts.credential,
      workspace,
    );
    scope.filters.push(
      sqlFromGuard(liveMemoryMemberGuard(env, who.user.id, credential)),
    );
  }
  return scope;
}

/** The selected hits, under the full scope: user, comments on, current access, filters. */
function selectHits<T = Hit>(
  env: Env,
  { caller, guest, filters }: Scope,
  extra: {
    candidates?: SQL;
    probes?: SQL[];
    cols?: SQL;
    rankOnly?: boolean;
    order?: SQL;
    join?: SQL;
    where?: SQL;
    limit: number;
  },
) {
  const from = sql`from ${extra.candidates ?? sql``}user_words w join artifacts on artifacts.id=w.artifact_id
    ${extra.join ?? sql``}
    left join spaces on spaces.id=artifacts.space_id
    left join shares on shares.artifact_id=artifacts.id and shares.email=${normalizeEmail(caller.user.email)}
    where ${and(...filters, ...(extra.where ? [extra.where] : []))}`;
  const fields = extra.rankOnly
    ? RANK_KEYS
    : sql`w.kind, w.artifact_id as artifactId,
    w.thread_id as threadId, w.comment_id as commentId, w.user_id as userId,
    ${guest ? sql`w.guest_question` : sql`w.question`} as question,
    ${guest ? sql`w.guest_option_label` : sql`w.option_label`} as optionLabel,
    nullif(${guest ? sql`w.guest_text` : sql`w.text`}, '') as text, w.option_id as optionId, w.at, w.asker, w.eligible, w.signoff`;
  return pageDb(env).all<T>(sql`select ${fields}${extra.cols ?? sql``}
    ${extra.probes ? keywordRanking(from, extra.probes, guest) : sql`${from} order by ${extra.order ?? NEWEST}`} limit ${extra.limit}`);
}
const NEWEST = sql`w.at desc,w.artifact_id desc,w.comment_id desc,w.kind desc`;

function beforeCursor(cursor: string) {
  const [at, page, comment, kind, ...rest] = cursor.split("|");
  if (!at || !page || !comment || !kind || rest.length)
    throw new ApiError("bad_request", "Invalid decisions cursor.");
  return sql`(w.at,w.artifact_id,w.comment_id,w.kind) < (${at},${page},${comment},${kind})`;
}

async function recentKeywordHits(
  env: Env,
  caller: Caller,
  i: ListUserDecisionsOptions,
  opts?: DecisionOpts,
) {
  const scope = await liveDecisionScope(env, caller, i, opts);
  if (!scope) return { hits: [], nextCursor: null };
  const limit = i.limit ?? 25;
  const filters = scope.filters;
  if (i.cursor) filters.push(beforeCursor(i.cursor));
  const hits = await selectHits(env, scope, {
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

const RANKED_PREFIX = "r.";
const MAX_RANKED = 100;
const MAX_KEYWORD_CANDIDATES = 2048;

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
  recall: Recall,
  scope: Scope,
  i: ListUserDecisionsInput & { q: string },
): Promise<Candidate[]> {
  if (scope.caller.kind !== "user") throw new RecallPaused();
  const ids = await withQueryVector(
    recall,
    scope.caller.user.id,
    "list_user_decisions",
    i.q,
    (queryVector) =>
      meaningIds(
        recall,
        scope.caller.kind === "user" ? scope.caller.user.id : "",
        {
          queryVector,
          minScore: RECALL_MIN_SCORE,
          artifactId: i.artifactId,
          agent: i.agent,
          guest: scope.guest,
          sinceMs: i.since ? new Date(i.since).getTime() : undefined,
          beforeMs: i.before ? new Date(i.before).getTime() : undefined,
        },
      ),
  );
  if (!ids.length) return [];
  const rows = await selectHits<Candidate>(env, scope, {
    rankOnly: true,
    cols: sql`, v.vector_id as vectorId`,
    join: sql`join user_word_vectors v on v.artifact_id=w.artifact_id and v.comment_id=w.comment_id and v.user_id=w.user_id and v.kind=w.kind`,
    where: sql`v.rev=${sql.raw(revisionSql("w"))} and v.vector_id in (select value from json_each(${JSON.stringify(ids)}))`,
    limit: RECALL_TOP_K,
  });
  const rank = (id: string) => ids.indexOf(id);
  return rows.sort((x, y) => rank(x.vectorId ?? "") - rank(y.vectorId ?? ""));
}

async function rankedHits(
  env: Env,
  caller: Caller,
  i: ListUserDecisionsOptions & { q: string },
  opts?: DecisionOpts,
) {
  const offset = rankedOffset(i.cursor);
  const limit = i.limit ?? 25;
  const scope = wordScope(caller, i, opts);
  // A standalone issue number is an identifier. Neither prefixes nor
  // semantic neighbors are matches, even when recall is available.
  const exactId = /^#?(\d+)$/.exec(i.q.trim())?.[1];
  const probes = keywordProbes(i.q, scope.guest, exactId);
  // The result limit comes after ranking. Bound the work first, using only
  // the user/date covering index. Carry these IDs into the authorized read
  // so concurrent inserts cannot expand the set between the two statements.
  const candidates = await pageDb(env).get<{ ids: string | null }>(
    sql`select case when count(*) <= ${MAX_KEYWORD_CANDIDATES} then json_group_array(id) end as ids
      from (select w.id from user_words w indexed by user_words_recent
        where ${and(...scope.history)} limit ${MAX_KEYWORD_CANDIDATES + 1})`,
  );
  if (candidates.ids === null)
    throw new ApiError(
      "bad_request",
      `Keyword search covers at most ${MAX_KEYWORD_CANDIDATES} personal entries. Narrow the date range with since or before.`,
    );
  const keyword = await selectHits<Candidate>(env, scope, {
    rankOnly: true,
    candidates: sql`json_each(${candidates.ids}) ids cross join `,
    where: sql`w.id=ids.value`,
    probes,
    limit: MAX_RANKED,
  });
  let mode: "hybrid" | "keyword" = "keyword";
  let meaning: Candidate[] = [];
  const recall = exactId ? undefined : await recallAccess(env);
  if (recall?.mode === "hybrid") {
    try {
      meaning = await meaningHits(env, recall, scope, i);
      mode = "hybrid";
      // Hybrid means the lookup succeeded. Record what actually survived
      // the cutoff and the D1 recheck, without logging any query or IDs.
      logInfo("user_words_recall_candidates", {
        keyword: keyword.length,
        meaning: meaning.length,
      });
    } catch (e) {
      if (isAllowanceError(e)) await pauseRecall(env).catch(() => undefined);
      if (e instanceof RecallPaused)
        logInfo("user_words_recall_fallback", { reason: "paused" });
      else
        logWarn("user_words_recall_fallback", undefined, {
          reason: fallbackReason(e),
        });
    }
  } else if (recall) {
    logInfo("user_words_recall_fallback", { reason: recall.reason });
  }
  const fused = fuseRanks([keyword, meaning]).slice(0, MAX_RANKED);
  // Both lists (including a keyword fallback after an AI failure) are only
  // candidates. Re-read the exact rows under today's ACL before paging. Pin
  // the full key as SQLite can reuse a deleted integer primary key.
  const live = await liveDecisionScope(env, caller, i, opts);
  if (!live || !fused.length) return { hits: [], mode, nextCursor: null };
  const hits = await selectHits(env, live, {
    candidates: sql`json_each(${JSON.stringify(fused)}) ids cross join `,
    where: sql`w.id=json_extract(ids.value,'$.wordId')
      and w.artifact_id=json_extract(ids.value,'$.artifactId')
      and w.thread_id=json_extract(ids.value,'$.threadId')
      and w.comment_id=json_extract(ids.value,'$.commentId')
      and w.kind=json_extract(ids.value,'$.kind')
      and ${sql.raw(revisionSql("w"))}=json_extract(ids.value,'$.rev')
      and (json_extract(ids.value,'$.vectorId') is null or exists (
        select 1 from user_word_vectors v where v.vector_id=json_extract(ids.value,'$.vectorId')
        and v.artifact_id=w.artifact_id and v.comment_id=w.comment_id
        and v.user_id=w.user_id and v.kind=w.kind and v.rev=json_extract(ids.value,'$.rev')
      ))`,
    order: sql`cast(ids.key as integer)`,
    limit: offset + limit + 1,
  });
  return {
    hits: hits.slice(offset, offset + limit),
    mode,
    nextCursor:
      offset + limit < hits.length ? rankedCursor(offset + limit) : null,
  };
}

export async function listUserDecisions(
  env: Env,
  caller: Caller,
  agent: AgentAttr | null,
  input: ListUserDecisionsOptions,
  opts?: DecisionOpts,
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

/** #4549: a decision row with the ask state materialized on it (null on a row from before). */
export type DecisionRow = {
  kind: Word["kind"];
  artifactId: string;
  threadId: string;
  commentId: string;
  question: string | null;
  text: string | null;
  optionLabel: string | null;
  optionId: string | null;
  at: string;
  askState: "live" | "withdrawn" | "replaced" | "agent" | null;
  was: { optionId: string; label: string; at: string } | null;
  final: { by: string; label: string; ownWords: boolean } | null;
};

/**
 * #4549: the caller's newest decision rows (same scope as
 * `listUserDecisions`: their own words, comments on, readable, not sealed
 * when asked) with the ask state each row carries, so Inbox > Decisions needs
 * no Durable Object read. A guest reads the masked labels.
 */
export async function listDecisionRows(
  env: Env,
  caller: Caller,
  input: {
    limit: number;
    kinds: readonly Word["kind"][];
    cursor?: string;
    changed?: boolean;
    pages?: readonly string[];
  },
  opts?: ScopeOpts,
): Promise<DecisionRow[]> {
  const scope = wordScope(caller, input, opts);
  if (input.cursor) scope.filters.push(beforeCursor(input.cursor));
  // Legacy NULL rows still need the bounded thread lookup. All other rows
  // have enough projected state to reject non-live and unchanged asks here.
  scope.filters.push(sql`(w.ask_state is null or w.ask_state = 'live')`);
  if (input.changed !== undefined)
    scope.filters.push(
      input.changed
        ? sql`(w.ask_state is null or w.ask_was is not null)`
        : sql`(w.ask_state is null or w.ask_was is null)`,
    );
  if (input.pages?.length) {
    // page: accepts either an id or part of a title. SQLite only folds ASCII,
    // so leave non-ASCII titles to the exact JS matcher.
    const pages = JSON.stringify(input.pages.map((v) => v.toLowerCase()));
    scope.filters.push(sql`(length(artifacts.title) != length(cast(artifacts.title as blob))
      or exists (select 1 from json_each(${pages}) p
        where lower(w.artifact_id) = p.value or instr(lower(artifacts.title), p.value) > 0))`);
  }
  const hits = (await selectHits(env, scope, {
    cols: sql`, w.ask_state as askState, w.ask_was as askWas, w.ask_final as askFinal`,
    limit: input.limit,
  })) as (Hit & {
    askState: DecisionRow["askState"];
    askWas: string | null;
    askFinal: string | null;
  })[];
  const guest = scope.guest;
  return hits.map((h) => {
    const was = h.askWas
      ? (JSON.parse(h.askWas) as {
          optionId: string;
          label: string;
          guestLabel: string;
          at: string;
        })
      : null;
    const final = h.askFinal
      ? (JSON.parse(h.askFinal) as {
          by: string;
          label: string;
          guestLabel: string;
          ownWords: boolean;
        })
      : null;
    return {
      kind: h.kind,
      artifactId: h.artifactId,
      threadId: h.threadId,
      commentId: h.commentId,
      question: h.question,
      text: h.text,
      optionLabel: h.optionLabel,
      optionId: h.optionId,
      at: h.at,
      askState: h.askState,
      was: was
        ? {
            optionId: was.optionId,
            label: guest ? was.guestLabel : was.label,
            at: was.at,
          }
        : null,
      final: final
        ? {
            by: final.by,
            label: guest ? final.guestLabel : final.label,
            ownWords: final.ownWords,
          }
        : null,
    };
  });
}

/** Erasure keeps the users row. Removing its projection also cascades to keyword rows. */
export const ERASE_USER_WORDS_SQL = "delete from user_words where user_id = ?1";
