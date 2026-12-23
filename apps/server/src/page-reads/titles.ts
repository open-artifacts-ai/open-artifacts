import type { Format } from "@oa/shared";
import { and, eq, inArray } from "drizzle-orm";
import { artifacts, shares, spaces } from "../db/schema.js";
import type { Env } from "../env.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";
import { pageDb } from "./db.js";
import { pageGranteesRaw } from "./grants.js";
import { callerShareOn, commentsReadableSql, readableSql } from "./guard.js";
import { sealedRaw } from "./sealed.js";

/**
 * Titles of the pages in `ids` that `who` may read right now, from the same
 * statement that checks it. A page that is missing, trashed or unreadable is
 * absent from the map, so it answers exactly like a missing one (rule 11).
 * For references to OTHER pages inside a response (a replaced ask, an inbox
 * row): the reference shows a title only when this holds.
 */
export async function readableTitles(
  env: Env,
  who: RequestCaller,
  ids: readonly string[],
  opts?: { comments?: boolean },
): Promise<Map<string, string>> {
  requestCallerOf(who);
  const out = new Map<string, string>();
  const unique = [...new Set(ids)];
  const db = pageDb(env);
  const accessPred = opts?.comments
    ? and(commentsReadableSql(who), eq(artifacts.comments, 1))
    : readableSql(who);
  for (let i = 0; i < unique.length; i += 50) {
    const chunk = unique.slice(i, i + 50);
    const rows = await db
      .select({ id: artifacts.id, title: artifacts.title })
      .from(artifacts)
      .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
      .leftJoin(shares, callerShareOn(who))
      .where(and(inArray(artifacts.id, chunk), accessPred));
    for (const r of rows) out.set(r.id, r.title);
  }
  return out;
}

/**
 * Whether only the caller could have written this page's title (#5431). A
 * rename keeps no author, so it asks who could have made one: the page is not
 * recorded as a copy, nobody else has published to it, and nobody else holds
 * access or was given any in the time the audit log keeps. A folder shared in
 * the same space counts for every page that is or was filed. When unsure it
 * says no, which only costs a confirmation. The caller has already authorized
 * the page.
 */
export async function titleIsOwn(
  env: Env,
  user: { id: string },
  artifactId: string,
): Promise<boolean> {
  // page-read-ok: existence only, on one page the caller has authorized
  const row = await env.DB.prepare(
    `select 1 as ok from artifacts a
      join spaces s on s.id = a.space_id and s.kind = 'personal'
      where a.id = ?1 and a.owner_id = ?2 and a.copied_from_id is null
        and not exists (select 1 from user_words_copy_origins o
          where o.artifact_id = a.id)
        and not exists (select 1 from versions v
          where v.artifact_id = a.id and v.created_by is not a.owner_id)
        and not exists (${pageGranteesRaw("?1")})
        and not exists (select 1 from audit_events e
          where e.target_type = 'artifact' and e.target_id = a.id
            and (e.action in ('artifact.share', 'artifact.transfer')
              or (e.action = 'artifact.move'
                and json_extract(e.detail, '$.from') is not null)))
        and not ((a.folder_id is not null or exists (select 1 from audit_events m
            where m.target_type = 'artifact' and m.target_id = a.id
              and m.action = 'artifact.move'))
          and exists (select 1 from audit_events f
            where f.space_id = a.space_id and f.action = 'folder.share'))`,
  )
    .bind(artifactId, user.id)
    .first();
  return row != null;
}

/**
 * Whether `(artifactId, version)` exists in `versions`. Caller MUST have
 * already authorized `view` on `artifactId` (#3996).
 */
export async function hasArtifactVersion(
  env: Env,
  artifactId: string,
  version: number,
): Promise<boolean> {
  const row = await env.DB.prepare(
    "select 1 as ok from versions where artifact_id = ?1 and version = ?2",
  )
    .bind(artifactId, version)
    .first();
  return row != null;
}

export type PdfExportRow = {
  title: string;
  format: Format;
  visibility: string;
  deleted_at: number | null;
  sealed: number;
  vformat: Format | null;
  entry: string;
};

const PDF_SEALED_COL = `${sealedRaw("a")} as sealed`;

/**
 * Loads artifact, version, entry path, and sealed state in one D1 statement
 * for a verified PDF export capability token (#3996).
 */
export async function loadPdfExportRow(
  env: Env,
  id: string,
  version: number,
): Promise<PdfExportRow | null> {
  return env.DB.prepare(
    `select a.title, a.format, a.visibility, a.deleted_at, ${PDF_SEALED_COL},
       v.format as vformat, v.entry
     from artifacts a join versions v on v.artifact_id = a.id
     where a.id = ?1 and v.version = ?2
       and a.native_design = 0 and v.native_design = 0`,
  )
    .bind(id, version)
    .first<PdfExportRow>();
}
