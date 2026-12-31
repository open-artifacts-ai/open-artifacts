import { normalizeEmail } from "@oa/auth-core";
import {
  type Format,
  hasSearchCriteria,
  LIMITS,
  type Page,
  type SearchHit,
  type SearchQuery,
  SNIPPET_MARK,
} from "@oa/shared";
import { and, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import {
  authorize,
  type Caller,
  capOfCaller,
  checkListSpace,
  levelSql,
  listFilterSql,
  sealedSql,
} from "../auth/authz.js";
import { commenterPathSql, mergedShareRoleSql } from "../auth/grants.js";
import { notSealedPageSql } from "../auth/sealed.js";
import { billingOn } from "../billing/plan.js";
import { getDb } from "../db/client.js";
import { artifacts, shares, spaces, users } from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import {
  fitItemsToBudget,
  summarizeOversizedArtifact,
} from "../mcp/size-budget.js";
import {
  artifactColumns,
  asksForMeSql,
  attachmentFilterSql,
  decodeLibraryCursor,
  folderRefsBatch,
  folderSubtreeSql,
  isUnifyMarkdownEnabled,
  pageOpeningSql,
  pageVectorSql,
  type SearchCredential,
  searchSlice,
  seedPageSearch,
  stillReadable,
  syncPageTitle,
  withMarkdownUnification,
} from "../page-reads/index.js";
import { NAMES_OWNERS_MAX } from "./agent-faces.js";
import {
  artifactFilterConditions,
  decorate,
  lastAgentFaces,
  lastPublisherSql,
  matchesAgentFilter,
  redact,
  resolveCopiedDescriptions,
  shareCountSql,
  shownLastAgent,
  spaceCols,
  toSummary,
} from "./artifacts.js";
import { isDesignEnabled } from "./design-enabled.js";
import { checkFolderSpace, openFolder } from "./folder-access.js";
import { librarySearchEnabled } from "./library-search.js";

/**
 * The FTS5 table (migration 0000; kept out of schema.ts so drizzle-kit leaves
 * it alone). Rows use rowid = artifacts.rowid.
 */
export const artifactSearch = sqliteTable("artifact_search", {
  rowid: integer("rowid").notNull(),
  artifactId: text("artifact_id").notNull(),
  title: text("title"),
  description: text("description"),
  body: text("body"),
});

const bad = (message: string, path: string) =>
  new ApiError("bad_request", message, { path, reason: "invalid" });

// ------------------------------------------------------------- query syntax

const MAX_TOKENS = 16;
export const MAX_QUERY = 500;
/** C0 controls (NUL, and the SNIPPET_MARK \u0002/\u0003) and DEL. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
const CONTROLS = /[\u0000-\u001f\u007f]/g;
/** The snippet markers, stripped from everything indexed. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: the SNIPPET_MARK characters
const MARKS = /[\u0002\u0003]/g;
export const stripMarks = (s: string) => s.replace(MARKS, "");
/** SQL twin of stripMarks over a column expression. */
const unmarkSql = (col: string) =>
  `replace(replace(${col}, char(2), ''), char(3), '')`;
/** The FTS title/description columns, as selected from artifacts. */
const UNMARKED = `${unmarkSql("title")}, ${unmarkSql("description")}`;
/** unicode61 token characters; a word without any can't match anything. */
const WORDY = /[\p{L}\p{N}]/u;

/**
 * User text → FTS5 MATCH expression, or null if nothing searchable remains.
 * Each whitespace-separated word becomes a quoted phrase (inner `"` doubled),
 * so operators, column filters and `*` are inert; the last gets `*` (prefix).
 * Words are ANDed; at most MAX_TOKENS.
 */
export function sanitizeQuery(q: string): string | null {
  const toks = q
    .split(/\s+/)
    .map((t) => t.replace(CONTROLS, ""))
    .filter((t) => t && WORDY.test(t))
    .slice(0, MAX_TOKENS)
    .map((t) => `"${t.replace(/"/g, '""')}"`);
  if (!toks.length) return null;
  toks[toks.length - 1] += "*";
  return toks.join(" AND ");
}

/** Common English words that would match almost every item. */
const STOP_WORDS = new Set(
  "a an and are as at be but by for from has have i if in into is it its of on or that the their then there these they this to was we were will with you your".split(
    " ",
  ),
);

/**
 * Title + summary → FTS5 MATCH expression that finds close matches: the
 * distinct lower-cased words of both, each a quoted phrase, ORed, at most
 * MAX_TOKENS, no prefix star. Stop words and unsearchable words are dropped.
 * Null if nothing is left.
 */
export function closeMatchQuery(title: string, summary: string): string | null {
  const seen = new Set<string>();
  for (const raw of `${title} ${summary}`.split(/\s+/)) {
    const t = raw.replace(CONTROLS, "").toLowerCase();
    if (!t || !WORDY.test(t)) continue;
    if (STOP_WORDS.has(t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")))
      continue;
    seen.add(t);
    if (seen.size === MAX_TOKENS) break;
  }
  if (!seen.size) return null;
  return [...seen].map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ");
}

/** The list `q` filter: artifacts whose FTS row matches. 400 if empty/too long. */
export function ftsFilter(q: string): SQL {
  const text = q.trim();
  if (text.length > MAX_QUERY)
    throw bad(`q exceeds ${MAX_QUERY} characters`, "q");
  const m = sanitizeQuery(text);
  if (!m) throw bad("q has no searchable words", "q");
  return sql`${artifacts}.rowid in (select rowid from ${artifactSearch} where ${artifactSearch} match ${m})`;
}

// --------------------------------------------------------------- extraction

/** Elements whose content is never indexed, and how each skip ends. */
const SKIP_OPEN = /<!--|<(script|style|noscript|template)\b/gi;
/** Each skipped element's terminator (global: matched from an index). */
const CLOSE: Record<string, RegExp> = {
  script: /<\/script\s*>/gi,
  style: /<\/style\s*>/gi,
  noscript: /<\/noscript\s*>/gi,
  template: /<\/template\s*>/gi,
};
const COMMENT = Symbol("comment");
/**
 * Comments/skipped elements per entry, at most: past this, reading stops
 * (each costs a few regex steps; 100k tiny comments cost ~18 ms, 10k ~1.5 ms).
 */
export const MAX_SKIPS = 10_000;
/**
 * Runs of tags (and the whitespace between) collapse in one match. `[^<>]`
 * keeps it linear on `<a<a<a…` with no `>`.
 */
const TAG = /(?:<[a-zA-Z/!?][^<>]*>\s*)+/g;
/** A partial tag longer than this at a chunk end is treated as text. */
const MAX_CARRY = 8 * 1024;

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};
/** Entities decoded per entry, at most; the rest stay raw (search quality only). */
export const MAX_ENTITIES = 16_000;
const ENTITY = /&(#x[0-9a-f]+|#\d+|[a-z]+);/gi;
function decodeEntity(m: string, e: string): string {
  if (e[0] === "#") {
    const n =
      e[1] === "x" || e[1] === "X"
        ? Number.parseInt(e.slice(2), 16)
        : Number(e.slice(1));
    return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
  }
  return ENTITIES[e.toLowerCase()] ?? m;
}
/** At most MAX_ENTITIES decodes: an entity-dense page cost ~9 ms in one replace. */
function decodeEntities(s: string): string {
  if (s.indexOf("&") < 0) return s;
  let out = "";
  let pos = 0;
  ENTITY.lastIndex = 0;
  for (let n = 0; n < MAX_ENTITIES; n++) {
    const m = ENTITY.exec(s);
    if (!m) break;
    out += s.slice(pos, m.index) + decodeEntity(m[0], m[1] as string);
    pos = ENTITY.lastIndex;
  }
  return out + s.slice(pos);
}

/**
 * Tags out of a text run: each run of tags → " ". One callback-free pass,
 * so inline tags also break words (`qu<b>ar</b>t` → 2 words).
 */
const stripTags = (s: string) => (s.indexOf("<") < 0 ? s : s.replace(TAG, " "));

/**
 * Whitespace runs → one space. Matches only runs that change (2+ chars, or
 * one non-space char): stripped markup is mostly single spaces, and
 * replacing each of those with itself cost ~3× the rest of extraction.
 */
const WS = /\s{2,}|[^\S ]/g;
const collapse = (s: string) => s.replace(WS, " ");

/**
 * Streaming HTML → text. State survives chunk boundaries: inside a comment or
 * a skipped element, input is discarded until its close (only a short tail is
 * kept, to catch a close split across chunks), so no length of skipped content
 * ever reverts to text. Script-data-escaped states are not modelled.
 */
class HtmlText {
  /** The terminator being skipped to (`-->` or `</script`…), or null. */
  private close: RegExp | typeof COMMENT | null = null;
  private carry = "";
  /** Comments and skipped elements opened so far (each costs a few regex steps). */
  private skips = 0;
  /** MAX_SKIPS reached: the rest of the input is ignored. */
  exhausted = false;

  /** Feeds a chunk; returns the text it yields. Index-based: no re-slicing per element. */
  push(chunk: string, final: boolean): string {
    if (this.exhausted) return "";
    const buf = this.carry + chunk;
    this.carry = "";
    let out = "";
    let pos = 0;
    for (;;) {
      if (this.close) {
        let end: number;
        if (this.close === COMMENT) {
          const e = buf.indexOf("-->", pos);
          end = e < 0 ? -1 : e + 3;
        } else {
          this.close.lastIndex = pos;
          const m = this.close.exec(buf);
          end = m ? m.index + m[0].length : -1;
        }
        if (end < 0) {
          // Keep a tail that could start a split terminator.
          if (!final) this.carry = buf.slice(Math.max(pos, buf.length - 16));
          return out;
        }
        pos = end;
        this.close = null;
        out += " ";
      }
      SKIP_OPEN.lastIndex = pos;
      const o = SKIP_OPEN.exec(buf);
      if (!o) {
        let end = buf.length;
        if (!final) {
          // A partial tag (or partial `<!--`/`<script`) at the end waits.
          const lt = buf.lastIndexOf("<");
          if (
            lt >= pos &&
            buf.indexOf(">", lt) < 0 &&
            buf.length - lt <= MAX_CARRY
          )
            end = lt;
        }
        this.carry = buf.slice(end);
        return out + stripTags(buf.slice(pos, end));
      }
      if (o.index > pos) out += stripTags(buf.slice(pos, o.index));
      if (++this.skips > MAX_SKIPS) {
        // Budget spent: drop the rest of the document.
        this.exhausted = true;
        return out;
      }
      const name = o[1];
      this.close = name ? (CLOSE[name.toLowerCase()] ?? COMMENT) : COMMENT;
      pos = o.index + o[0].length;
    }
  }
}

/**
 * Indexing reads and extracts at most this many leading bytes of an entry
 * (the DO alarm's CPU budget); the rest of the document is not indexed.
 */
export const INDEX_INPUT_BYTES = LIMITS.indexTextBytes;

/**
 * Indexable text of an entry, at most LIMITS.searchBodyChars, with SNIPPET_MARK
 * characters stripped. html: markup stripped, script/style/noscript/template
 * and comment content dropped, entities decoded, whitespace collapsed;
 * markdown/code: raw; pdf: "" (the viewer extracts and PUTs it); image: ""
 * (an image is searched by its title and description only, never its bytes).
 * A stream is read until the output reaches the cap, INDEX_INPUT_BYTES bytes
 * have been read (the chunk crossing it is truncated there) or MAX_SKIPS
 * comments/skipped elements were opened, then cancelled; at most
 * MAX_ENTITIES entities are decoded. These bound the CPU per entry (B17).
 *
 * html is regex/indexOf based, not HTMLRewriter: a text handler costs one
 * JS↔native crossing per text chunk, measured at ~500 ms for a 200k-char
 * page (vs ~4 ms here), far over the 10 ms CPU budget.
 */
export async function extractText(
  format: Format,
  body: ReadableStream | string,
): Promise<string> {
  const cap = LIMITS.searchBodyChars;
  if (format === "pdf" || format === "image") {
    if (typeof body !== "string") await body.cancel().catch(() => {});
    return "";
  }
  const html = format === "html";
  const finish = (s: string) =>
    stripMarks(html ? collapse(decodeEntities(s)).trim() : s).slice(0, cap);
  if (typeof body === "string")
    return finish(html ? new HtmlText().push(body, true) : body);
  const h = new HtmlText();
  let out = "";
  let bytes = 0;
  const dec = new TextDecoder();
  const reader = body.getReader();
  for (;;) {
    const stop =
      bytes >= INDEX_INPUT_BYTES ||
      h.exhausted ||
      // Entities only shrink text, so the cap on undecoded text is safe.
      out.length >= (html ? cap * 1.25 : cap);
    const r = stop ? { done: true as const } : await reader.read();
    if (stop) await reader.cancel().catch(() => {});
    let chunk: string;
    if (r.done) chunk = dec.decode();
    else {
      const room = INDEX_INPUT_BYTES - bytes;
      const v = r.value.byteLength > room ? r.value.subarray(0, room) : r.value;
      bytes += v.byteLength;
      chunk = dec.decode(v, { stream: true });
    }
    out += html ? collapse(h.push(chunk, r.done)) : chunk;
    if (r.done) break;
  }
  return finish(out);
}

/** Headings read from one page, at most, and the longest markup of one. */
const MAX_HEADINGS = 400;
const MAX_HEADING_CHARS = 2000;

/** Comments and inert elements out, as HtmlText does, but the tags stay. */
function dropInert(html: string): string {
  let out = "";
  let pos = 0;
  for (let n = 0; n < MAX_SKIPS; n++) {
    SKIP_OPEN.lastIndex = pos;
    const open = SKIP_OPEN.exec(html);
    if (!open) return out + html.slice(pos);
    out += html.slice(pos, open.index);
    const close = open[1] ? CLOSE[open[1].toLowerCase()] : /-->/g;
    if (!close) return out;
    close.lastIndex = open.index + open[0].length;
    const end = close.exec(html);
    if (!end) return out;
    pos = end.index + end[0].length;
  }
  return out;
}

/**
 * The headings of a page's source, in order (#5705): h1 to h6 of HTML, and
 * `#` lines of Markdown outside code fences. Other formats have none. The
 * search table keeps flat text, so the Library index reads these itself.
 */
export function extractHeadings(format: Format, source: string): string[] {
  const out: string[] = [];
  if (format === "html") {
    const html = dropInert(source);
    const open = /<h([1-6])\b[^<>]*>/gi;
    // Counts every opening tag, closed or not, to bound the work.
    for (let n = 0; n < MAX_HEADINGS && open.exec(html); n++) {
      // Look a bounded way ahead, so unclosed headings stay linear.
      const rest = html.slice(
        open.lastIndex,
        open.lastIndex + MAX_HEADING_CHARS,
      );
      const end = rest.search(/<\/h[1-6]\s*>/i);
      if (end >= 0)
        out.push(
          stripMarks(
            collapse(decodeEntities(stripTags(rest.slice(0, end)))),
          ).trim(),
        );
    }
  } else if (format === "markdown" || format === "doc") {
    let fence: string | null = null;
    for (const line of source.split("\n")) {
      const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (mark) {
        if (!fence) fence = mark;
        else if (mark[0] === fence[0] && mark.length >= fence.length)
          fence = null;
        continue;
      }
      const h = fence ? null : /^ {0,3}#{1,6}[ \t]+(.+)$/.exec(line);
      if (h) out.push((h[1] as string).replace(/[ \t]+#+[ \t]*$/, "").trim());
      if (out.length >= MAX_HEADINGS) break;
    }
  }
  return out.filter(Boolean);
}

// ----------------------------------------------------------------- indexing

/**
 * Search indexing is asynchronous (C3): publish, restore and undelete call
 * enqueueIndex, and the artifact's DO runs indexVersionOrThrow from its alarm.
 * Until then the FTS row matches on title/description only (seedSearchStmt
 * gives a new or undeleted artifact a row with an empty body; a new version
 * keeps the previous version's body except on Slides version changes).
 */

/**
 * Replaces the artifact's FTS row (by rowid) with version `version`'s text
 * (skipped when unchanged), if it is still current (live, not superseded): otherwise a no-op. Non-pdf
 * versions are marked text_indexed. A pdf keeps body text a viewer already
 * contributed for this version. Throws on D1/R2/extraction errors (the DO
 * alarm retries).
 */
export { indexPageVersion as indexVersionOrThrow } from "../page-reads/index.js";
export const seedSearchStmt = (db: D1Database, id: string) =>
  seedPageSearch({ DB: db }, id);
export const syncTitleStmt = (env: Env, id: string) => syncPageTitle(env, id);
/**
 * Viewer+ (else 404; a version that doesn't exist → 404). Applies only if the
 * artifact is pdf, `v` is current and not yet text_indexed; otherwise a no-op.
 * One D1 batch, every statement guarded, the flag flipped last: only the
 * first contribution wins.
 */
export async function putExtractedText(
  env: Env,
  caller: Caller,
  id: string,
  v: number,
  text: string,
): Promise<void> {
  const { artifact: a } = await authorize(env, caller, id, "version.text");
  if (v > a.currentVersion) throw new ApiError("not_found", "Not found");
  if (a.format !== "pdf" || v !== a.currentVersion) return;
  const body = stripMarks(text)
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, LIMITS.searchBodyChars);
  // page-read-ok: system FTS indexing job
  const ok = `exists (select 1 from versions where artifact_id = ? and version = ? and text_indexed = 0)
    and exists (select 1 from artifacts where id = ? and current_version = ? and format = 'pdf' and deleted_at is null)`;
  const args = [id, v, id, v] as const;
  // page-read-ok: system FTS indexing job
  await env.DB.batch([
    env.DB.prepare(
      `delete from artifact_search where rowid = (select rowid from artifacts where id = ?) and ${ok}`,
    ).bind(id, ...args),
    env.DB.prepare(
      `insert into artifact_search (rowid, artifact_id, title, description, body)
       select rowid, id, ${UNMARKED}, ? from artifacts where id = ? and ${ok}`,
    ).bind(body, id, ...args),
    env.DB.prepare(
      `update versions set text_indexed = 1 where artifact_id = ? and version = ? and ${ok}`,
    ).bind(id, v, ...args),
  ]);
}

// ------------------------------------------------------------------- search

/** Owner suggestions only exist while at least one live artifact is list-visible. */
export async function searchOwners(
  env: Env,
  who: Caller & { kind: "user" },
  query = "",
  selected?: string,
  opts?: { excludeMemory?: boolean },
) {
  const name = sql<string>`coalesce(nullif(${users.displayName}, ''), nullif(${users.name}, ''), ${users.handle}, 'Member')`;
  const needle = query.replace(/^@/, "").toLowerCase();
  return getDb(env)
    .selectDistinct({ id: users.id, name, handle: users.handle })
    .from(artifacts)
    .innerJoin(users, eq(users.id, artifacts.ownerId))
    .where(
      and(
        listFilterSql(who, "all"),
        eq(artifacts.archived, 0),
        opts?.excludeMemory ? notSealedPageSql() : undefined,
        selected ? inArray(users.id, selected.split(",")) : undefined,
        needle
          ? sql`(instr(lower(${name}), ${needle}) > 0 or instr(lower(${users.handle}), ${needle}) = 1)`
          : undefined,
      ),
    )
    .orderBy(desc(eq(users.id, who.user.id)), sql`lower(${name})`, users.id)
    .limit(16);
}

/** Deepest offset a search cursor may reach (bm25 order isn't keyset-stable). */
export const MAX_OFFSET = 1000;
const B64URL = /^[A-Za-z0-9_-]+$/;

export const encodeOffset = (o: number) =>
  btoa(JSON.stringify({ o }))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** Strict: anything but b64url JSON `{o: 0..MAX_OFFSET}` → 400. */
function decodeOffset(s: string): number {
  const invalid = () => bad("Invalid cursor", "cursor");
  if (!B64URL.test(s) || s.length > 64) throw invalid();
  let v: unknown;
  try {
    v = JSON.parse(atob(s.replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    throw invalid();
  }
  if (!v || typeof v !== "object" || Object.keys(v).length !== 1)
    throw invalid();
  const o = (v as { o?: unknown }).o;
  if (
    typeof o !== "number" ||
    !Number.isSafeInteger(o) ||
    o < 0 ||
    o > MAX_OFFSET
  )
    throw invalid();
  return o;
}

const snip = (col: 1 | 2 | 3) =>
  sql<string>`snippet(${artifactSearch}, ${sql.raw(String(col))}, char(2), char(3), '…', 12)`;

/**
 * The body snippet when it holds a real hit (open, text, close), else the
 * description's, else the title's. Indexed text never contains the markers.
 */
const HIT = new RegExp(
  `${SNIPPET_MARK.open}[^${SNIPPET_MARK.open}${SNIPPET_MARK.close}]+${SNIPPET_MARK.close}`,
);
export function pickSnippet(body: string, desc: string, title: string): string {
  for (const s of [body, desc, title]) if (HIT.test(s)) return s;
  // No real hit: never pass through stray markers.
  return stripMarks(body.trim() || desc.trim() || title.trim());
}

/**
 * Columns of another table in place of the hit's, over exactly the pages the
 * search would return: same joins, same WHERE. Only without words.
 */
export type SearchProjection = {
  /** Typed `never` so the SELECT keeps the hit's row type; the caller casts. Omit to keep normal search hit columns while using the projection's join and order. */
  columns?: never;
  table: SQL;
  on: SQL;
  order: SQL;
};

/**
 * The search SELECT (exported for the EXPLAIN test): FTS MATCH `m` joined to
 * live, visible artifacts (in `spaceId` when given; from the caller's own
 * connection with `agentVia`, agentViaSql) with the caller's level per hit
 * (levelSql), bm25 order, `limit + 1` rows from `offset`.
 */
export function searchQuery(
  env: Env,
  caller: Caller & { kind: "user" },
  m: string | null,
  offset: number,
  limit: number,
  spaceId?: string,
  agentVia?: string,
  /**
   * `folderSpaceId`: the space of `folderId`, set with it. The space check
   * goes inside the subtree set, not the outer filter, so the set drives the
   * query (a space equality outside makes the planner read every live page of
   * the space instead).
   */
  filters: Partial<SearchQuery> & {
    folderSpaceId?: string;
    excludeMemory?: boolean;
    /** #5705: only these pages, on top of every other filter. */
    only?: SQL;
    /** #5706: other columns over the same pages, for Library ranking. */
    project?: SearchProjection;
  } = {},
  designEnabled = true,
  nowMs = Date.now(),
  /** The one whose database ranks and reads together (#5706). */
  db: Pick<ReturnType<typeof getDb>, "select"> = getDb(env),
  unifyMarkdown = false,
) {
  const email = normalizeEmail(caller.user.email);
  // Ties on bm25 break newest first (updatedAt), then by id.
  // bm25 weights follow the FTS column order: artifact_id (unindexed), title,
  // description, body. Title outranks description outranks body (#1554).
  // page-read-ok: fragment the select is built here and completed by the .where(listFilterSql(...)) in the return statement of the same function
  const { project } = filters;
  const base = db
    .select(
      project?.columns ?? {
        a: artifactColumns,
        ownerEmail: users.email,
        lastPub: lastPublisherSql,
        ownerName: users.name,
        ownerDisplayName: users.displayName,
        level: levelSql(caller),
        shareRole: mergedShareRoleSql(email),
        commenterPath: commenterPathSql(email),
        sealed: sealedSql(),
        shareCount: shareCountSql,
        // The joined space, for `space` and `can` (withSpace).
        space: spaceCols(caller),
        // A page found by meaning shows its opening: it has no matching words.
        sb: m ? snip(3) : filters.only ? pageOpeningSql() : sql<string>`''`,
        sd: m ? snip(2) : sql<string>`''`,
        st: m ? snip(1) : sql<string>`''`,
        vector: filters.only ? pageVectorSql() : sql<string | null>`null`,
      },
    )
    .from(artifacts)
    .innerJoin(users, eq(users.id, artifacts.ownerId))
    .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
    .leftJoin(
      shares,
      and(
        eq(shares.artifactId, artifacts.id),
        email ? eq(shares.email, email) : sql`0`,
      ),
    )
    .$dynamic();
  // With `project`, the other table's join stands where the words' would.
  const query =
    m || project
      ? base.innerJoin(
          (project?.table as unknown as typeof artifactSearch) ??
            artifactSearch,
          project?.on ?? sql`${artifacts}.rowid = ${artifactSearch.rowid}`,
        )
      : base;
  return query
    .where(
      and(
        m ? sql`${artifactSearch} match ${m}` : undefined,
        eq(artifacts.archived, 0),
        listFilterSql(caller, filters.scope ?? "all", false, spaceId),
        // #1499: the whole subtree, by the closure table (one uncorrelated set).
        filters.folderId === undefined
          ? undefined
          : folderSubtreeSql(filters.folderId, filters.folderSpaceId ?? ""),
        ...artifactFilterConditions(
          caller,
          { ...filters, agentVia },
          designEnabled,
          unifyMarkdown,
        ),
        filters.excludeMemory ? notSealedPageSql() : undefined,
        // #4339: only pages with an open ask for the caller.
        ...(filters.asks === "for_me" ? asksForMeSql(caller) : []),
        // #4363: attachment-only pages only on request (search() gates it).
        attachmentFilterSql(filters.includeAttachments),
        filters.only,
      ),
    )
    .orderBy(
      ...(project
        ? [project.order]
        : [
            ...(m && filters.sort !== "updated"
              ? [
                  sql`bm25(${artifactSearch}, 0, 10, 5, 1) * (1.0 + 2.0 / (1.0 + MAX(0.0, (${nowMs} - ${sql.raw('"updated_at"')}) / 604800000.0)))`,
                ]
              : []),
            desc(artifacts.updatedAt),
            artifacts.id,
          ]),
    )
    .limit(limit + 1)
    .offset(offset);
}

/**
 * Signed-in only (401). FTS MATCH of the sanitized query, joined to artifacts
 * through listFilterSql(caller, "all") (live, visible rows only; one space
 * with `spaceId`; the caller's own connection with `agentVia`), ordered by
 * bm25 then id, with an offset cursor capped at
 * MAX_OFFSET. With `search.semantic_library` on, a query that reads as
 * language is also matched by meaning (searchSlice).
 */
export async function search(
  env: Env,
  caller: Caller,
  q: string,
  cursor?: string,
  limit = 25,
  spaceId?: string,
  agentVia?: string,
  opts?: Partial<SearchQuery> & {
    maxBytes?: number;
    folderSpaceId?: string;
    excludeMemory?: boolean;
    /** The connection's credential, read again before fused results go out. */
    credential?: SearchCredential;
    /** Optional Worker execution context for cold-isolate vector cache warm-up. */
    ctx?: Pick<ExecutionContext, "waitUntil">;
  },
): Promise<Page<SearchHit>> {
  if (caller.kind !== "user")
    throw new ApiError("unauthorized", "Login required");
  const designOn = await isDesignEnabled(env, caller);
  const { unify: unifyOn } = await isUnifyMarkdownEnabled(
    env,
    caller,
    opts?.ctx,
  );
  if (opts?.format === "design" && !designOn)
    throw new ApiError("not_found", "Design is not enabled on this instance.");
  const m = sanitizeQuery(q);
  if (!m && (q.trim() || !hasSearchCriteria({ ...opts, q, spaceId, agentVia })))
    throw bad("q has no searchable words", "q");
  const library = await librarySearchEnabled(env);
  const libraryCursor =
    library && cursor !== undefined && decodeLibraryCursor(cursor) !== null;
  const offset =
    cursor === undefined || libraryCursor ? 0 : decodeOffset(cursor);
  let sealedFolder = false;
  if (opts?.folderId !== undefined) {
    // #1499: the folder level decides (rule 9); 404 for a folder the caller
    // cannot open. The folder fixes the space, and the search covers its subtree.
    const access = await openFolder(env, caller, opts.folderId, {
      excludeMemory: opts.excludeMemory,
    });
    await checkFolderSpace(env, caller, access, spaceId);
    sealedFolder = access.folder.kind !== "normal";
    // The folder's space is checked inside the subtree set (searchQuery), not
    // as a space filter on every page of the space.
    spaceId = undefined;
    opts = { ...opts, scope: "all", folderSpaceId: access.folder.spaceId };
  } else if (spaceId !== undefined) await checkListSpace(env, caller, spaceId);
  if (opts?.scope === "space" && !spaceId)
    throw bad("space scope requires spaceId", "spaceId");
  if (opts?.scope === "mine" && spaceId && spaceId !== caller.user.id)
    throw bad('scope "mine" is the personal space; use owner=me', "spaceId");
  // Named-agent matches depend on resolved live names. Keep this page within
  // the existing per-request owner lookup budget and resume at the next row.
  const pageSize =
    opts?.agent === undefined ? limit : Math.min(limit, NAMES_OWNERS_MAX);
  const {
    maxBytes: _bytes,
    credential,
    ctx,
    limit: _limit,
    cursor: _cursor,
    ...filters
  } = opts ?? {};
  const slice = await searchSlice(env, caller, {
    library,
    q,
    m,
    cursor,
    offset,
    limit: pageSize,
    scope: [filters, spaceId, agentVia, capOfCaller(caller)],
    mayTrim: opts?.maxBytes !== undefined,
    fusable:
      filters.sort !== "updated" &&
      filters.agent === undefined &&
      filters.asks === undefined &&
      !sealedFolder,
    ctx,
    rows: (m, offset, limit, only, db, project) =>
      searchQuery(
        env,
        caller,
        m,
        offset,
        limit,
        spaceId,
        agentVia,
        only ? { ...opts, only, project } : opts,
        designOn,
        undefined,
        db,
        unifyOn,
      ),
  });
  const page = slice.rows.map(({ r }) => r);
  const lastFaces = await lastAgentFaces(
    env,
    caller,
    page.map((r) => r.lastPub),
  );
  const folderIds = page
    .map((r) => r.a.folderId)
    .filter((id): id is string => id !== null);
  const folderRefsMap =
    folderIds.length > 0 ? await folderRefsBatch(env, caller, folderIds) : null;
  let items: SearchHit[] = [];
  let itemOffsets: number[] = [];
  const copiedPairs: {
    row: { copiedFromId: string | null; description: string | null };
    out: SearchHit;
  }[] = [];
  for (const { r, at, kind } of slice.rows) {
    const { level } = r;
    if (!level) continue;
    const out = toSummary(
      env,
      r.a,
      redact(
        {
          id: r.a.ownerId,
          email: r.ownerEmail,
          name: r.ownerName,
          displayName: r.ownerDisplayName,
        },
        caller,
      ),
      level,
    );
    out.lastAgent = shownLastAgent(
      r.lastPub,
      caller,
      lastFaces,
      billingOn(env),
    );
    if (
      opts?.agent !== undefined &&
      !matchesAgentFilter(r.lastPub, out.lastAgent, opts.agent)
    )
      continue;
    const decorated = decorate(
      env,
      caller,
      out,
      level,
      r.a.spaceId,
      r.space,
      r.shareRole,
      r.space?.rank ?? 0,
      r.commenterPath === 1,
      r.sealed === 1,
    );
    if (decorated.can?.share) decorated.shareCount = r.shareCount;
    if (folderRefsMap && r.a.folderId && r.a.spaceId) {
      const refs = folderRefsMap.get(`${r.a.spaceId}:${r.a.folderId}`);
      if (refs) {
        decorated.folder = refs.ref;
        decorated.folderBreadcrumb = refs.trail;
        if (r.sealed === 1) decorated.folderSealed = true;
      }
    }
    const hit: SearchHit = {
      ...decorated,
      snippet: pickSnippet(
        r.sb ?? "",
        r.sd || (m ? (r.a.description ?? "") : ""),
        r.st ?? "",
      ),
      ...(kind ? { matchKind: kind } : {}),
    };
    copiedPairs.push({ row: r.a, out: hit });
    items.push(hit);
    itemOffsets.push(at);
  }
  await resolveCopiedDescriptions(env, caller, copiedPairs);
  if (unifyOn) {
    await withMarkdownUnification(env, caller, items, opts?.ctx);
  }
  if (slice.fused) {
    // The last read before the answer: nothing is fetched after it.
    const open = await stillReadable(
      env,
      caller,
      items.map((i) => i.id),
      { excludeMemory: opts?.excludeMemory, credential },
    );
    itemOffsets = itemOffsets.filter((_, i) =>
      open.has((items[i] as SearchHit).id),
    );
    items = items.filter((i) => open.has(i.id));
  }
  const nextCursor = slice.next === null ? null : slice.cursor(slice.next);
  if (opts?.maxBytes !== undefined && items.length > 0) {
    const {
      items: kept,
      trimmed,
      oversized,
    } = fitItemsToBudget(items, 96, opts.maxBytes, summarizeOversizedArtifact);
    if (trimmed || oversized) {
      const nextOff = itemOffsets[kept.length - 1] ?? slice.start + kept.length;
      return {
        items: kept,
        nextCursor: trimmed ? slice.cursor(nextOff) : nextCursor,
      };
    }
  }
  return {
    // Built in SearchHitSchema's key order (summary fields, then snippet);
    // validated by the tests, not per hit in production.
    // Rows the policy denies are dropped (belt and braces with listFilterSql).
    items,
    nextCursor,
  };
}
