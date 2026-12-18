import type { MemberOwnsArtifactsDetails } from "@oa/shared";
import { type SQL, sql } from "drizzle-orm";
import { artifacts } from "../db/schema.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";

/**
 * The sealed rule's SQL (#1499, memory #1218): the one home of every
 * `kind = 'sealed'` literal outside migrations and the sealed folder writer.
 * A page is sealed when its folder has kind = 'sealed' (one column read, not
 * tied to the folder being live: a sealed page stays sealed). A sealed page is
 * readable only by its personal owner and is never public; levelSql and
 * authorize() both apply it, and so do these fragments. test/node
 * sealed-lint.test.ts fails on the literal anywhere else under src.
 */

/** "P is sealed" over the `artifacts` table of a drizzle statement. */
// page-read-ok: fragment the sealed rule itself: reads folders.kind for one page; no words
export const sealedSql = (
  folderId: SQL = sql`${artifacts.folderId}`,
): SQL<number> =>
  sql<number>`exists (select 1 from folders sf where sf.id = ${folderId} and sf.kind = 'sealed')`;

/**
 * A page that is not in a sealed folder: the predicate every list that is not
 * the owner's own personal space carries. UNCORRELATED (one pass over
 * folders_sealed, an ephemeral set), so it plans without a correlated
 * subquery per row; coalesce keeps a null folder_id in.
 */
// page-read-ok: fragment the sealed rule for lists; reads the set of sealed folder ids, no words
export const notSealedPageSql = (): SQL =>
  sql`coalesce(${artifacts.folderId}, '') not in (select sf.id from folders sf where sf.kind = 'sealed')`;

/**
 * The raw-SQL form: the SQL every bulk rewrite of `space_id` or `owner_id`
 * that skips `can()` adds, so a sealed folder's pages never pass to a
 * successor or a shared space. `alias` is the artifacts table or its alias in
 * the statement.
 */
// page-read-ok: fragment the sealed rule for raw SQL; no words
export const notSealedRaw = (alias = "artifacts"): string =>
  `not exists (select 1 from folders sf where sf.id = ${alias}.folder_id and sf.kind = 'sealed')`;

/**
 * A page row a held request or its history may name: not in a sealed folder,
 * unless the person reading is the personal owner of the space it sits in
 * (`viewerId` is a SQL expression for their user id).
 */
export const sealedOkRaw = (alias: string, viewerId: string): string =>
  `(${notSealedRaw(alias)} or ${alias}.space_id = ${viewerId})`;

/** The raw "P is sealed" over a table alias (the positive form of notSealedRaw). */
// page-read-ok: fragment the sealed rule for raw SQL; no words
export const sealedRaw = (alias = "artifacts"): string =>
  `exists (select 1 from folders sf where sf.id = ${alias}.folder_id and sf.kind = 'sealed')`;

/**
 * What a signed-out visitor may be served (rule 12: public surfaces read
 * visibility directly, and this is how): public, live and not sealed (a
 * sealed page is never public, whatever a stray row says). It is exactly
 * `levelSql({ kind: "anonymous" }) is not null` and policy's
 * isPubliclyServable. `alias` is the table's alias in the statement.
 */
export const publicServableRaw = (alias = "artifacts"): string =>
  `${alias}.visibility = 'public' and ${alias}.deleted_at is null and ${notSealedRaw(alias)}`;
/** publicServableRaw for a drizzle statement over `artifacts`. */
export const publicServableSql = (): SQL =>
  sql`${artifacts.visibility} = 'public' and ${artifacts.deletedAt} is null and not ${sealedSql()}`;

/** Earlier names, kept so every importer of the services path still works. */
export const notSealedSql = notSealedRaw;
export const sealedOkSql = sealedOkRaw;

/** Actions whose audit row names its page in `detail.artifactId`, not as its target. */
export const AUDIT_ARTIFACT_DETAIL_ACTIONS = `('ask.approve', 'ask.withdraw', 'ask.replace', 'agent_ask.held', 'agent_ask.allow', 'agent_ask.not_now', 'agent_listens.add', 'agent_listens.remove', 'agent_listens.shorten')`;

/**
 * The audit log shows nothing about Memory (a sealed folder's pages, #1218):
 * no row for any event on a sealed page, so no title, label, count or action
 * about it reaches an audit reader. Applied in VALID_EVENT_SQL.
 */
export const ABOUT_SEALED_AUDIT_SQL = `(e.target_type = 'artifact' and exists (select 1 from artifacts sa where sa.id = e.target_id and ${sealedRaw("sa")}))
  or (e.action in ${AUDIT_ARTIFACT_DETAIL_ACTIONS} and exists (select 1 from artifacts sd where sd.id = json_extract(e.detail, '$.artifactId') and ${sealedRaw("sd")}))`;

/**
 * Deletes every audit row about the page (its own, and the asks and listens
 * that name it): what a sealed page's purge does, so Memory leaves no trace
 * once it is gone. Idempotent; for the purge's own batch.
 */
export const dropAuditOfPage = (
  env: Env,
  artifactId: string,
): D1PreparedStatement =>
  stmt(
    env.DB,
    `delete from audit_events where (target_type = 'artifact' and target_id = ?1)
      or (action in ${AUDIT_ARTIFACT_DETAIL_ACTIONS} and json_extract(detail, '$.artifactId') = ?1)`,
  ).bind(artifactId);

/** Returns the subset of `ids` that sit in a sealed folder. */
export async function sealedArtifactIds(
  env: Env,
  ids: string[],
): Promise<Set<string>> {
  const sealed = new Set<string>();
  for (let i = 0; i < ids.length; i += 80) {
    const chunk = ids.slice(i, i + 80);
    const ph = chunk.map(() => "?").join(", ");
    const { results } = await stmt(
      env.DB,
      `select a.id from artifacts a where a.id in (${ph}) and not ${notSealedRaw("a")}`,
    )
      .bind(...chunk)
      .all<{ id: string }>();
    for (const r of results) sealed.add(r.id);
  }
  return sealed;
}

const ERASE_COUNTS_ALL_SQL = `select
    (select count(*) from artifacts where space_id = ?1 and deleted_at is null) as live,
    (select count(*) from artifacts where space_id = ?1 and deleted_at is not null) as deleted`;

/**
 * Live/deleted artifact counts for a personal space, excluding sealed pages
 * (memory, #1218): the ones a transfer can move.
 */
export const ERASE_COUNTS_TRANSFERABLE_SQL = `select
    (select count(*) from artifacts a where a.space_id = ?1 and a.deleted_at is null and ${notSealedRaw("a")}) as live,
    (select count(*) from artifacts a where a.space_id = ?1 and a.deleted_at is not null and ${notSealedRaw("a")}) as deleted`;

/**
 * 409 member_owns_artifacts while their personal space holds anything
 * (`transferableOnly`: anything a transfer could move, sealed pages left out).
 */
export async function checkNothingLeft(
  env: Env,
  id: string,
  transferableOnly = false,
): Promise<void> {
  const c = await stmt(
    env.DB,
    transferableOnly ? ERASE_COUNTS_TRANSFERABLE_SQL : ERASE_COUNTS_ALL_SQL,
  )
    .bind(id)
    .first<MemberOwnsArtifactsDetails>();
  const details: MemberOwnsArtifactsDetails = {
    live: c?.live ?? 0,
    deleted: c?.deleted ?? 0,
  };
  if (details.live + details.deleted > 0)
    throw new ApiError(
      "member_owns_artifacts",
      "Transfer their artifacts first",
      details,
    );
}

/** The most work one erase call does; a person with more finishes on a retry. */
export type SealedPurgeLimits = { pages: number; folders: number };
export const SEALED_PURGE_LIMITS: SealedPurgeLimits = {
  pages: 200,
  // Three statements per folder in one D1 batch.
  folders: 50,
};

/**
 * Erasing a removed person takes their sealed folders with them (memory,
 * #1218): no transfer ever moves those pages, so without this a person holding
 * only Memory could never be erased.
 */
export async function purgeSealed(
  env: Env,
  userId: string,
  purgePage: (env: Env, id: string) => Promise<boolean>,
  limits: SealedPurgeLimits = SEALED_PURGE_LIMITS,
): Promise<boolean> {
  const { results } = await stmt(
    env.DB,
    `select a.id from artifacts a where a.space_id = ?1
      and ${sealedRaw("a")}
      limit ?2`,
  )
    .bind(userId, limits.pages)
    .all<{ id: string }>();
  // Pages have independent vector, file and runtime fences. Bound concurrent
  // I/O and settle the entire group before a retry or any folder removal.
  const width = 4;
  for (let i = 0; i < results.length; i += width) {
    const group = await Promise.allSettled(
      results.slice(i, i + width).map((r) => purgePage(env, r.id)),
    );
    const failure = group.find((r) => r.status === "rejected");
    if (failure) throw failure.reason;
    if (group.some((r) => r.status === "fulfilled" && !r.value)) return false;
  }
  if (results.length >= limits.pages) return false;
  const { results: fs } = await stmt(
    env.DB,
    `select id from folders where space_id = ?1 and kind = 'sealed'
      order by depth desc limit ?2`,
  )
    .bind(userId, limits.folders)
    .all<{ id: string }>();
  if (!fs.length) return true;
  await env.DB.batch(
    fs.flatMap(({ id }) => [
      stmt(
        env.DB,
        `delete from share_rows where resource_kind = 'folder' and resource_id = ?1
          and not exists (select 1 from artifacts where folder_id = ?1)
          and not exists (select 1 from folders where parent_id = ?1)`,
      ).bind(id),
      stmt(
        env.DB,
        `delete from folder_paths where folder_id = ?1
          and not exists (select 1 from artifacts where folder_id = ?1)
          and not exists (select 1 from folders where parent_id = ?1)`,
      ).bind(id),
      stmt(
        env.DB,
        `delete from folders where id = ?1
          and not exists (select 1 from artifacts where folder_id = ?1)
          and not exists (select 1 from folders where parent_id = ?1)`,
      ).bind(id),
    ]),
  );
  const left = await stmt(
    env.DB,
    "select 1 as x from folders where space_id = ?1 and kind = 'sealed' limit 1",
  )
    .bind(userId)
    .first();
  return !left;
}

/** SQL for Hub public FTS search, enforcing publicServableRaw("a"). */
export const HUB_FTS_HITS_SQL = `with e as (
        select json_extract(value, '$.id') as id, json_extract(value, '$.s') as s,
               json_extract(value, '$.pin') as pin, json_extract(value, '$.o') as o
          from json_each(?1)),
      elig as (
        select a.rowid as rid, a.id as id, e.s as slug, min(e.o) as o
          from e join artifacts a on a.id = e.id
         where ${publicServableRaw("a")}
           and (e.pin is null or e.pin = a.current_version)
         group by a.id)
     select elig.id, elig.slug,
        snippet(artifact_search, 3, char(2), char(3), '…', 12) as sb,
        snippet(artifact_search, 2, char(2), char(3), '…', 12) as sd,
        snippet(artifact_search, 1, char(2), char(3), '…', 12) as st
      from artifact_search join elig on elig.rid = artifact_search.rowid
      where artifact_search match ?2
      order by bm25(artifact_search, 0, 10, 5, 1), elig.id
      limit ?3`;
