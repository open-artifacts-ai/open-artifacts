import { SEMANTIC_LIBRARY_FLAG } from "@oa/shared";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { logWarn } from "../log.js";
import {
  embedTexts,
  isAllowanceError,
  nextMidnightUtc,
  RECALL_DIMENSIONS,
  RECALL_DOCUMENT_PREFIX,
  RECALL_MODEL,
  RECALL_QUERY_PREFIX,
  recallBound,
} from "./user-word-recall.js";

/**
 * Library search by meaning (#5705), next to the keyword list: what one page
 * is summarized to, which queries ask for meaning, how both lists are fused,
 * and the Library's own quotas. It shares the model and the index with Memory
 * recall and nothing else: no counter, pause or limit here is read or written
 * by Memory, and none of Memory's is touched here. page-reads/library-index.ts
 * owns the page reads, the vectors and the access checks.
 */

/** The `s` metadata of every Library vector. Memory uses "word" and "page". */
export const LIBRARY_SOURCE = "lib";
export const LIBRARY_VECTOR_PREFIX = "l:";
/**
 * The meaning list has this long before the keyword list stands alone.
 * Raised from 350 ms after live HQ telemetry showed 14/14 timeouts at 350 ms
 * (12 in embed, 2 in query), leaving semantic search unused.
 */
export const LIBRARY_DEADLINE_MS = 1500;
/** Results fused from each list. */
export const LIBRARY_WINDOW = 100;
/**
 * The lowest cosine similarity that counts as a match. It starts at the floor
 * measured for this model and size on recorded decisions (#4726), where
 * unrelated questions reached 0.7544. Recalibrate on judged Library queries
 * before the flag goes on for everyone.
 */
export const LIBRARY_MIN_SCORE = 0.76;

// ------------------------------------------------------------------ quotas

/**
 * Embedded pages per install per UTC day. Imports and backfill may use five
 * sixths (2,560), so a 1,000-page import finishes the same day with room for
 * another, and 512 stay for people's and agents' edits (Leo's pick of
 * 2026-12-23, "Faster dedicated import capacity").
 */
export const LIBRARY_DAILY_LIMIT = 3072;
export const LIBRARY_DAILY_QUERIES = 384;
const USER_DAILY_QUERIES = 64;
const USER_MINUTE_QUERIES = 10;
export const LIBRARY_PAUSE_KEY = "library:paused_until";
export const LIBRARY_COUNTERS = {
  docs: "lib:embed:docs",
  bulk: "lib:embed:bulk",
  queries: "lib:embed:queries",
} as const;

export function libraryDailyLimits(env: Env): { docs: number; bulk: number } {
  const raw = env.LIBRARY_DAILY_LIMIT?.trim();
  let docs = LIBRARY_DAILY_LIMIT;
  if (raw) {
    const n = Number(raw);
    // A value nobody can read stops indexing, as for RECALL_DAILY_LIMIT.
    docs = /^\d+$/.test(raw) && Number.isSafeInteger(n) ? n : 0;
    if (env.HOSTED === "1") docs = Math.min(docs, LIBRARY_DAILY_LIMIT);
  }
  return { docs, bulk: Math.floor((docs * 5) / 6) };
}

/** Out of quota, paused or fenced for a purge. Never a reason to retry now. */
export class LibraryPaused extends Error {}

type Reservation = { key: string; n: number; limit: number; day: string };

// One statement grants all of a call's limits or none of them, so a refused
// daily limit never spends the minute one and concurrent calls cannot pass
// together. A counter from a later day or minute refuses a late caller.
const RESERVE = `insert into counters(key,n,day)
  select i.value->>'$.key',i.value->>'$.n',i.value->>'$.day' from json_each(?1) i
  where not exists (select 1 from settings where key='recall:purge')
    and not exists (select 1 from settings where key='${LIBRARY_PAUSE_KEY}'
      and (cast(value as integer)>?2 or value='' or value glob '*[^0-9]*'))
    and not exists (select 1 from json_each(?1) l left join counters c on c.key=l.value->>'$.key'
      where (l.value->>'$.n')>(l.value->>'$.limit') or c.day>(l.value->>'$.day')
        or (c.day=(l.value->>'$.day') and c.n+(l.value->>'$.n')>(l.value->>'$.limit')))
  on conflict(key) do update set
    n=case when counters.day=excluded.day then counters.n+excluded.n else excluded.n end,
    day=excluded.day
  returning key`;

async function reserve(
  env: Env,
  wanted: Reservation[],
  now: number,
): Promise<void> {
  const rows = wanted.filter((r) => r.n > 0);
  let granted: number;
  try {
    granted = (
      await env.DB.prepare(RESERVE).bind(JSON.stringify(rows), now).all()
    ).results.length;
  } catch (e) {
    // Accounting that cannot be read never grants a call.
    logWarn("library_budget_failed", e);
    throw new LibraryPaused();
  }
  if (granted !== rows.length) throw new LibraryPaused();
}

const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

/** Embed page summaries. Every input counts, retries too; none is refunded. */
export async function embedLibraryPages(
  env: Env,
  texts: string[],
  bulk: number,
  now: number,
): Promise<number[][]> {
  const day = utcDay(now);
  const limits = libraryDailyLimits(env);
  await reserve(
    env,
    [
      { key: LIBRARY_COUNTERS.docs, n: texts.length, limit: limits.docs, day },
      { key: LIBRARY_COUNTERS.bulk, n: bulk, limit: limits.bulk, day },
    ],
    now,
  );
  return embedTexts(
    env,
    texts.map((t) => RECALL_DOCUMENT_PREFIX + t),
  );
}

/** One query unit per identity across sessions, tokens and tools. */
export async function reserveLibraryQuery(
  env: Env,
  userId: string,
  now: number,
): Promise<void> {
  const day = utcDay(now);
  const minute = new Date(now).toISOString().slice(0, 16);
  await reserve(
    env,
    [
      {
        key: `lib:minute:${userId}`,
        n: 1,
        limit: USER_MINUTE_QUERIES,
        day: minute,
      },
      { key: `lib:day:${userId}`, n: 1, limit: USER_DAILY_QUERIES, day },
      {
        key: LIBRARY_COUNTERS.queries,
        n: 1,
        limit: LIBRARY_DAILY_QUERIES,
        day,
      },
    ],
    now,
  );
}

export async function embedLibraryQuery(
  env: Env,
  q: string,
): Promise<number[]> {
  const [vector] = await embedTexts(env, [RECALL_QUERY_PREFIX + q]);
  return vector as number[];
}

/** Stops Library work only; Memory keeps its own pause. */
export async function pauseLibrary(env: Env, until: number): Promise<void> {
  await env.DB.prepare(
    "insert into settings(key,value) values(?1,?2) on conflict(key) do update set value=excluded.value",
  )
    .bind(LIBRARY_PAUSE_KEY, String(until))
    .run();
}

/** The account's daily AI allowance is spent: pause until it resets. */
export async function pauseIfAllowance(
  env: Env,
  e: unknown,
  now: number,
): Promise<boolean> {
  if (!isAllowanceError(e)) return false;
  await pauseLibrary(env, nextMidnightUtc(now)).catch(() => undefined);
  return true;
}

// -------------------------------------------------------------------- gate

/**
 * `search.semantic_library`, for the install and never one member, so cron
 * and search always agree. `fresh` waits for a current flag value (cron).
 */
export async function librarySearchEnabled(
  env: Env,
  fresh = false,
): Promise<boolean> {
  const flags = await runtimeFlags(
    env,
    flagUserOf({ kind: "anonymous" }),
    undefined,
    fresh ? { allowStale: false } : undefined,
  );
  return flags[SEMANTIC_LIBRARY_FLAG] === true;
}

export const libraryBound = recallBound;

// ------------------------------------------------------------------ queries

const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/gu;
const PLAIN_WORD = /^\p{L}[\p{L}\p{M}'’-]*$/u;
const EDGE_PUNCTUATION = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

/**
 * Does the query read as language, so that meaning can help? At least two
 * plain words, and at least half of all words plain. One word, a quoted
 * phrase, an ID, a path, a version or an issue number is a literal lookup:
 * keywords answer it better and faster.
 */
export function isNaturalLanguage(q: string): boolean {
  if (/["“”]/.test(q)) return false;
  if ((q.match(UNSPACED)?.length ?? 0) >= 4) return true;
  const words = q
    .split(/\s+/)
    .map((w) => ({ raw: w, core: w.replace(EDGE_PUNCTUATION, "") }))
    .filter((w) => w.core);
  // The edges matter: "#5705" and "/docs" are identifiers, "why?" is a word.
  const plain = words.filter(
    (w) => PLAIN_WORD.test(w.core) && !/^[#/@$._~-]/.test(w.raw),
  );
  return plain.length >= 2 && plain.length * 2 >= words.length;
}

/** Titles and queries compared for an exact match. */
export const normalizeTitle = (s: string) =>
  s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

// ------------------------------------------------------------------- fusion

export type MatchKind = "keyword" | "semantic" | "hybrid";
type Candidate = { id: string; title: string; updatedAt: number };

/**
 * Reciprocal rank fusion, k = 60: a page scores 1 / (60 + rank) in each list
 * it is in. Pages titled exactly as the query come first, in keyword order.
 * Ties go to the better keyword rank, then the newest, then the ID.
 */
export function fuseLibrary(
  q: string,
  keyword: Candidate[],
  semantic: Candidate[],
): { id: string; kind: MatchKind }[] {
  const wanted = normalizeTitle(q);
  const byId = new Map<
    string,
    { c: Candidate; k: number; s: number; pinned: boolean }
  >();
  const add = (list: Candidate[], key: "k" | "s") =>
    list.forEach((c, i) => {
      const e = byId.get(c.id) ?? {
        c,
        k: Number.POSITIVE_INFINITY,
        s: Number.POSITIVE_INFINITY,
        pinned: normalizeTitle(c.title) === wanted,
      };
      e[key] = Math.min(e[key], i + 1);
      byId.set(c.id, e);
    });
  add(keyword, "k");
  add(semantic, "s");
  // 1 / (60 + Infinity) is 0: a list the page is not in adds nothing.
  const score = (e: { k: number; s: number }) =>
    1 / (60 + e.k) + 1 / (60 + e.s);
  const order = (a: number, b: number) => (a === b ? 0 : a < b ? -1 : 1);
  return [...byId.values()]
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        (a.pinned && b.pinned ? order(a.k, b.k) : 0) ||
        score(b) - score(a) ||
        order(a.k, b.k) ||
        b.c.updatedAt - a.c.updatedAt ||
        (a.c.id < b.c.id ? -1 : 1),
    )
    .map((e) => ({
      id: e.c.id,
      kind: !Number.isFinite(e.s)
        ? "keyword"
        : Number.isFinite(e.k)
          ? "hybrid"
          : "semantic",
    }));
}

// ------------------------------------------------------------- page summary

const PARTS = { title: 200, description: 300, headings: 500, total: 1600 };
const HEADING_MAX = 120;
const HEADING_SEPARATOR = " · ";

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
/** At most `max` UTF-16 units, never half of a surrogate pair. */
export function cut(s: string, max: number): string {
  if (s.length <= max) return s;
  const end = /[\uD800-\uDBFF]/.test(s[max - 1] ?? "") ? max - 1 : max;
  return s.slice(0, end).trimEnd();
}

/**
 * Headings that fit `max`, spread over the page: the first and the last stay,
 * then evenly spaced ones between them. A repeated heading counts once.
 */
export function sampleHeadings(headings: string[], max: number): string {
  const seen = new Set<string>();
  const all: string[] = [];
  for (const h of headings) {
    const text = cut(squash(h), HEADING_MAX);
    const key = text.toLowerCase();
    if (!text || seen.has(key)) continue;
    seen.add(key);
    all.push(text);
  }
  for (let n = Math.min(all.length, max); n > 1; n--) {
    const picked = Array.from(
      { length: n },
      (_, i) => all[Math.round((i * (all.length - 1)) / (n - 1))],
    ).join(HEADING_SEPARATOR);
    if (picked.length <= max) return picked;
  }
  return cut(all[0] ?? "", max);
}

/**
 * The one text a page is embedded as: title, description, a sample of its
 * headings and its opening, from text the page already has. Deterministic,
 * nothing is generated. Room a short part leaves goes to the opening.
 */
export function pageSummary(p: {
  title: string;
  description: string | null;
  headings: string[];
  body: string;
}): string {
  const head = [
    cut(squash(p.title), PARTS.title),
    cut(squash(p.description ?? ""), PARTS.description),
    sampleHeadings(p.headings, PARTS.headings),
  ].filter(Boolean);
  const room = PARTS.total - head.reduce((n, s) => n + s.length + 1, 0);
  // Whitespace only shrinks, so a bounded slice is enough to fill the room.
  const opening = cut(squash(p.body.slice(0, room * 4)), room);
  return [...head, opening].filter(Boolean).join("\n");
}

/** Changes whenever the same page must be embedded again. */
const SUMMARY_REVISION = 1;
export async function summaryHash(summary: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(
      JSON.stringify([
        SUMMARY_REVISION,
        RECALL_MODEL,
        RECALL_DIMENSIONS,
        RECALL_DOCUMENT_PREFIX,
        summary,
      ]),
    ),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}
