import { normalizeEmail } from "@oa/auth-core";
import { isId, type ListQuery, type ListSort } from "@oa/shared";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNull,
  type SQL,
  sql,
} from "drizzle-orm";
import type { Caller } from "../auth/authz.js";
import { artifacts, spaces, userArtifactPins, users } from "../db/schema.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { attachmentFilterSql } from "./attachments.js";
import { listFilterSql } from "./authz-sql.js";
import { pageDb } from "./db.js";
import { folderRankSql, inheritedGrantExistsSql } from "./grants.js";
import { notSealedPageSql } from "./sealed.js";

const B64URL = /^[A-Za-z0-9_-]+$/;
const MAX_TITLE_CURSOR = 2000;
const MAX_TITLE_VALUE = 500;
/** Keep IN (...) hydration chunks well below D1's 100-bind-parameter limit. */
const TITLE_HYDRATE_CHUNK = 40;

let titleBaseCollatorCache: Intl.Collator | undefined;
let titleVariantCollatorCache: Intl.Collator | undefined;
function titleBaseCollator(): Intl.Collator {
  if (!titleBaseCollatorCache) {
    titleBaseCollatorCache = new Intl.Collator("en", { sensitivity: "base" });
  }
  return titleBaseCollatorCache;
}
function titleVariantCollator(): Intl.Collator {
  if (!titleVariantCollatorCache) {
    titleVariantCollatorCache = new Intl.Collator("en", {
      sensitivity: "variant",
    });
  }
  return titleVariantCollatorCache;
}

const invalidCursor = () =>
  new ApiError("bad_request", "Invalid cursor", { path: "cursor" });

function b64urlEncodeUtf8(raw: string): string {
  const bytes = new TextEncoder().encode(raw);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecodeUtf8(s: string, maxLen: number): unknown {
  if (!B64URL.test(s) || s.length > maxLen) throw invalidCursor();
  try {
    const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw invalidCursor();
  }
}

export type ListCursorRow = {
  id: string;
  updatedAt: number;
  createdAt: number;
  title: string;
};

export type TitleCursorRow = {
  id: string;
  title: string;
};

/**
 * Deterministic strict total order for `sort=title`: diacritic- and
 * case-insensitive primary ordering (`alpha` < `Éclair` < `Zeta`), locale
 * variant tie-break, code-unit tie-break, and `id` tie-break.
 */
export function compareTitleCursor(
  a: TitleCursorRow,
  b: TitleCursorRow,
): number {
  const base = titleBaseCollator().compare(a.title, b.title);
  if (base !== 0) return base;
  const variant = titleVariantCollator().compare(a.title, b.title);
  if (variant !== 0) return variant;
  if (a.title !== b.title) return a.title < b.title ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function parseTitleCursor(cursor: string): TitleCursorRow {
  const v = b64urlDecodeUtf8(cursor, MAX_TITLE_CURSOR);
  if (
    !v ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    Object.keys(v).length !== 3 ||
    (v as { s?: unknown }).s !== "title" ||
    typeof (v as { t?: unknown }).t !== "string" ||
    (v as { t: string }).t.length > MAX_TITLE_VALUE ||
    typeof (v as { i?: unknown }).i !== "string" ||
    !isId((v as { i: string }).i)
  ) {
    throw invalidCursor();
  }
  const { t, i } = v as { t: string; i: string };
  return { title: t, id: i };
}

/**
 * Encodes a keyset pagination cursor matching the active list sort order.
 * Default `"updated"` keeps the existing `{ u, i }` base64url JSON shape.
 */
export function encodeListCursor(
  sort: ListSort | undefined,
  row: ListCursorRow,
): string {
  if (sort === "created") {
    return b64urlEncodeUtf8(
      JSON.stringify({ s: "created", c: row.createdAt, i: row.id }),
    );
  }
  if (sort === "title") {
    return b64urlEncodeUtf8(
      JSON.stringify({ s: "title", t: row.title, i: row.id }),
    );
  }
  return b64urlEncodeUtf8(JSON.stringify({ u: row.updatedAt, i: row.id }));
}

/** #3929: the `?pinned=true` keyset cursor: pin time desc, then page id desc. */
export function encodePinnedCursor(pinnedAt: number, id: string): string {
  return b64urlEncodeUtf8(JSON.stringify({ s: "pinned", p: pinnedAt, i: id }));
}

function parsePinnedCursor(cursor: string): { p: number; i: string } {
  const v = b64urlDecodeUtf8(cursor, 200);
  if (
    !v ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    Object.keys(v).length !== 3 ||
    (v as { s?: unknown }).s !== "pinned" ||
    !Number.isSafeInteger((v as { p?: unknown }).p) ||
    typeof (v as { i?: unknown }).i !== "string" ||
    !isId((v as { i: string }).i)
  ) {
    throw invalidCursor();
  }
  const { p, i } = v as { p: number; i: string };
  return { p, i };
}

/**
 * #3929: which pins `?pinned=true` lists: the caller's own, optionally only
 * those at the Library root (pages in no folder). A folder's pins narrow
 * through `q.folderId` like any folder list.
 */
export type PinnedScope = { userId: string; root?: boolean };

/**
 * Returns the keyset WHERE predicate (when `cursor` is provided) and ORDER BY
 * clauses for GET /api/v1/artifacts. Rejects malformed or mismatched-sort
 * cursors with 400 Invalid cursor. When `ids` is supplied (title-sort hydration),
 * narrows to those exact primary keys.
 */
export function listSortSpec(
  sort: ListSort | undefined,
  cursor: string | undefined,
  ids?: readonly string[],
): { cursorCond?: SQL; orderBy: SQL[] } {
  if (ids !== undefined) {
    return {
      cursorCond: ids.length > 0 ? inArray(artifacts.id, [...ids]) : sql`0`,
      orderBy: [asc(artifacts.id)],
    };
  }

  if (sort === "created") {
    let cursorCond: SQL | undefined;
    if (cursor !== undefined) {
      const v = b64urlDecodeUtf8(cursor, 200);
      if (
        !v ||
        typeof v !== "object" ||
        Array.isArray(v) ||
        Object.keys(v).length !== 3 ||
        (v as { s?: unknown }).s !== "created" ||
        !Number.isSafeInteger((v as { c?: unknown }).c) ||
        typeof (v as { i?: unknown }).i !== "string" ||
        !isId((v as { i: string }).i)
      ) {
        throw invalidCursor();
      }
      const { c, i } = v as { c: number; i: string };
      cursorCond = sql`(${artifacts.createdAt} < ${c} or (${artifacts.createdAt} = ${c} and ${artifacts.id} < ${i}))`;
    }
    return {
      cursorCond,
      orderBy: [desc(artifacts.createdAt), desc(artifacts.id)],
    };
  }

  if (sort === "title") {
    let cursorCond: SQL | undefined;
    if (cursor !== undefined) {
      const { title, id } = parseTitleCursor(cursor);
      cursorCond = sql`(lower(${artifacts.title}) > lower(${title}) or (lower(${artifacts.title}) = lower(${title}) and ${artifacts.id} > ${id}))`;
    }
    return {
      cursorCond,
      orderBy: [sql`lower(${artifacts.title}) asc`, asc(artifacts.id)],
    };
  }

  // Default: updated DESC, id DESC (preserves existing { u, i } cursor format).
  let cursorCond: SQL | undefined;
  if (cursor !== undefined) {
    const v = b64urlDecodeUtf8(cursor, 200);
    if (
      !v ||
      typeof v !== "object" ||
      Array.isArray(v) ||
      Object.keys(v).length !== 2 ||
      !Number.isSafeInteger((v as { u?: unknown }).u) ||
      typeof (v as { i?: unknown }).i !== "string" ||
      !isId((v as { i: string }).i)
    ) {
      throw invalidCursor();
    }
    const { u, i } = v as { u: number; i: string };
    cursorCond = sql`(${artifacts.updatedAt} < ${u} or (${artifacts.updatedAt} = ${u} and ${artifacts.id} < ${i}))`;
  }
  return {
    cursorCond,
    orderBy: [desc(artifacts.updatedAt), desc(artifacts.id)],
  };
}

/**
 * Shared list WHERE clauses (visibility, scope, archive, audience, open asks)
 * used by both `listQuery` and title-sort candidate ID reads.
 */
export function listWhereConditions(
  caller: Caller,
  q: ListQuery,
  opts?: { excludeMemory?: boolean },
): (SQL | undefined)[] {
  const me = caller.kind === "user" ? caller.user.id : "";
  const conds: (SQL | undefined)[] = [
    eq(artifacts.archived, q.archived ? 1 : 0),
    listFilterSql(caller, q.scope, q.includeDeleted, q.spaceId, q.folderId),
    // #1218: agents and tokens never list memory items (server-set, not input).
    opts?.excludeMemory ? notSealedPageSql() : undefined,
    // #4363: attachment-only pages stay out of the Library and folder grids
    // unless asked for (services/artifacts.ts list keeps it off while the
    // flag is off).
    attachmentFilterSql(q.includeAttachments),
  ];
  if (q.visibility) conds.push(eq(artifacts.visibility, q.visibility));
  // #4372: the Library root hides only pages filed in a folder the caller can
  // actually open (their personal folders, shared-space folders where they
  // hold a space role, or folders shared with them). A directly shared page
  // filed inside someone else's private folder stays visible on "All".
  if (q.unfiled === true && q.folderId === undefined) {
    if (caller.kind !== "user") {
      conds.push(isNull(artifacts.folderId));
    } else {
      const email = normalizeEmail(caller.user.email);
      const notGuest = caller.user.role !== "guest";
      conds.push(
        sql`(${artifacts.folderId} is null or not (
          coalesce(${artifacts.spaceId}, ${artifacts.ownerId}) = ${me}
          or (${spaces.kind} = 'shared' and (
            exists (select 1 from space_members sm where sm.space_id = ${artifacts.spaceId} and sm.user_id = ${me})
            ${notGuest ? sql`or ${spaces.allMembersRole} is not null` : sql``}
          ))
          ${email ? sql`or coalesce(${folderRankSql(email)}, 0) > 0` : sql``}
        ))`,
      );
    }
  }
  // #3292 S4: "Who can see" audience filter chips (disjoint partition).
  if (q.audience === "team") conds.push(eq(artifacts.visibility, "team"));
  else if (q.audience === "public")
    conds.push(eq(artifacts.visibility, "public"));
  else if (q.audience === "only_me")
    conds.push(
      eq(artifacts.visibility, "private"),
      eq(artifacts.ownerId, me),
      sql`coalesce(${spaces.kind}, 'personal') != 'shared'`,
      sql`not exists (select 1 from shares sc where sc.artifact_id = ${artifacts.id})`,
      sql`not ${inheritedGrantExistsSql()}`,
    );
  else if (q.audience === "shared")
    conds.push(
      eq(artifacts.visibility, "private"),
      sql`(${spaces.kind} = 'shared' or exists (select 1 from shares sc where sc.artifact_id = ${artifacts.id}) or ${inheritedGrantExistsSql()})`,
    );
  // #1623 / #4201 / #4339: open asks addressed to the caller.
  if (wantsAsksForMe(q)) conds.push(...asksForMeSql(caller));
  return conds;
}

/** filter=needs_answer (#1535) and asks=for_me (#4339) are the same filter. */
export const wantsAsksForMe = (q: {
  filter?: "needs_answer";
  asks?: "for_me";
}): boolean => q.filter === "needs_answer" || q.asks === "for_me";

/**
 * #1623 / #4201: pages with an open ask addressed to the caller, only where the
 * caller may read comments. Signed out (no user id) nothing matches.
 */
export function asksForMeSql(caller: Caller): SQL[] {
  if (caller.kind !== "user") return [sql`0`];
  const me = caller.user.id;
  return [
    listFilterSql(caller, "all", false, undefined, undefined, true),
    sql`exists (select 1 from artifact_asks k where k.artifact_id = ${artifacts.id} and k.addressee = ${me} and k.open = 1 and ${artifacts.deletedAt} is null and ${artifacts.comments} = 1)`,
  ];
}

/**
 * Runs one or more keyset-paginated list batches.
 *
 * For `sort === "title"`, SQLite `lower()` is ASCII-only (sorting `Éclair`
 * after `Zeta`), so we fetch only `(id, title)` under the exact guarded WHERE
 * predicate, apply `compareTitleCursor` + keyset cursor filtering in JS, and
 * hydrate only each requested page/batch by primary key in deterministic order.
 */
export async function runListBatches<T extends { a: { id: string } }>(
  env: Env,
  caller: Caller,
  q: ListQuery,
  extraConds: readonly (SQL | undefined)[],
  runQuery: (batchQ: ListQuery, ids?: readonly string[]) => Promise<T[]>,
  onBatch: (
    rows: T[],
    moreInSql: boolean,
    round: number,
    cursorFor: (row: ListCursorRow) => string,
  ) => Promise<{ stop: boolean; nextCursor?: string }>,
  opts?: {
    excludeMemory?: boolean;
    maxRounds?: number;
    batchLimit?: number;
    /** #3929: list the caller's pins, most recently pinned first. */
    pinned?: PinnedScope;
  },
): Promise<(row: ListCursorRow) => string> {
  const maxRounds = opts?.maxRounds ?? 1;
  const batchLimit = opts?.batchLimit ?? q.limit;

  // #3929: the caller's pins under the same guarded WHERE as the list (so a
  // trashed, archived or no longer visible page drops out by itself), in pin
  // order, hydrated by primary key like the title sort.
  if (opts?.pinned) {
    const scope = opts.pinned;
    const after =
      q.cursor !== undefined ? parsePinnedCursor(q.cursor) : undefined;
    const pinnedAtById = new Map<string, number>();
    const cursorFor = (row: ListCursorRow) =>
      encodePinnedCursor(pinnedAtById.get(row.id) ?? 0, row.id);
    const pins = await pageDb(env)
      .select({ id: artifacts.id, at: userArtifactPins.createdAt })
      .from(userArtifactPins)
      .innerJoin(artifacts, eq(artifacts.id, userArtifactPins.artifactId))
      .innerJoin(users, eq(users.id, artifacts.ownerId))
      .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
      .where(
        and(
          eq(userArtifactPins.userId, scope.userId),
          scope.root ? isNull(artifacts.folderId) : undefined,
          after
            ? sql`(${userArtifactPins.createdAt} < ${after.p} or (${userArtifactPins.createdAt} = ${after.p} and ${userArtifactPins.artifactId} < ${after.i}))`
            : undefined,
          ...listWhereConditions(caller, q, opts),
          ...extraConds,
        ),
      )
      .orderBy(
        desc(userArtifactPins.createdAt),
        desc(userArtifactPins.artifactId),
      )
      .limit(batchLimit + 1);
    const moreInSql = pins.length > batchLimit;
    const slice = pins.slice(0, batchLimit);
    for (const r of slice) pinnedAtById.set(r.id, r.at);
    const hydrated: T[] = [];
    for (let i = 0; i < slice.length; i += TITLE_HYDRATE_CHUNK) {
      const chunk = slice.slice(i, i + TITLE_HYDRATE_CHUNK).map((r) => r.id);
      hydrated.push(
        ...(await runQuery(
          { ...q, cursor: undefined, limit: chunk.length },
          chunk,
        )),
      );
    }
    const byId = new Map(hydrated.map((r) => [r.a.id, r]));
    const ordered = slice
      .map((c) => byId.get(c.id))
      .filter((r): r is T => r !== undefined);
    await onBatch(ordered, moreInSql, 0, cursorFor);
    return cursorFor;
  }

  if (q.sort === "title") {
    const after =
      q.cursor !== undefined ? parseTitleCursor(q.cursor) : undefined;
    const candidates = await pageDb(env)
      .select({ id: artifacts.id, title: artifacts.title })
      .from(artifacts)
      .innerJoin(users, eq(users.id, artifacts.ownerId))
      .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
      .where(and(...listWhereConditions(caller, q, opts), ...extraConds));
    const filtered = after
      ? candidates.filter((r) => compareTitleCursor(r, after) > 0)
      : candidates;
    filtered.sort(compareTitleCursor);
    const candidateTitleById = new Map<string, string>(
      filtered.map((r) => [r.id, r.title]),
    );
    const cursorFor = (row: ListCursorRow) =>
      encodeListCursor("title", {
        ...row,
        title: candidateTitleById.get(row.id) ?? row.title,
      });

    let offset = 0;
    for (let round = 0; round < maxRounds; round++) {
      const slice = filtered.slice(offset, offset + batchLimit);
      offset += slice.length;
      const moreInSql = offset < filtered.length;
      if (slice.length === 0) {
        await onBatch([], false, round, cursorFor);
        break;
      }
      const hydrated: T[] = [];
      for (let i = 0; i < slice.length; i += TITLE_HYDRATE_CHUNK) {
        const chunk = slice.slice(i, i + TITLE_HYDRATE_CHUNK).map((r) => r.id);
        const rows = await runQuery(
          { ...q, cursor: undefined, limit: chunk.length },
          chunk,
        );
        hydrated.push(...rows);
      }
      const byId = new Map(hydrated.map((r) => [r.a.id, r]));
      const ordered = slice
        .map((c) => byId.get(c.id))
        .filter((r): r is T => r !== undefined);
      const { stop } = await onBatch(ordered, moreInSql, round, cursorFor);
      if (stop || !moreInSql) break;
    }
    return cursorFor;
  }

  const cursorFor = (row: ListCursorRow) => encodeListCursor(q.sort, row);
  let scanCursor = q.cursor;
  for (let round = 0; round < maxRounds; round++) {
    const raw = await runQuery({
      ...q,
      cursor: scanCursor,
      limit: batchLimit,
    });
    const moreInSql = raw.length > batchLimit;
    const batch = moreInSql ? raw.slice(0, batchLimit) : raw;
    const { stop, nextCursor } = await onBatch(
      batch,
      moreInSql,
      round,
      cursorFor,
    );
    if (stop || !moreInSql) break;
    scanCursor = nextCursor;
  }
  return cursorFor;
}
