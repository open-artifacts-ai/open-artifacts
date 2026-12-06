import type { Format } from "@oa/shared";
import { and, eq, inArray } from "drizzle-orm";
import { artifacts, shares, spaces } from "../db/schema.js";
import type { Env } from "../env.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";
import { pageDb } from "./db.js";
import { callerShareOn, readableSql } from "./guard.js";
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
): Promise<Map<string, string>> {
  requestCallerOf(who);
  const out = new Map<string, string>();
  const unique = [...new Set(ids)];
  const db = pageDb(env);
  for (let i = 0; i < unique.length; i += 50) {
    const chunk = unique.slice(i, i + 50);
    const rows = await db
      .select({ id: artifacts.id, title: artifacts.title })
      .from(artifacts)
      .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
      .leftJoin(shares, callerShareOn(who))
      .where(and(inArray(artifacts.id, chunk), readableSql(who)));
    for (const r of rows) out.set(r.id, r.title);
  }
  return out;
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
  viewer_status: string | null;
  viewer_epoch: number | null;
  viewer_role: string | null;
  viewer_email: string | null;
};

const PDF_SEALED_COL = `${sealedRaw("a")} as sealed`;
const PDF_VIEWER_COLS =
  "u.status as viewer_status, u.session_epoch as viewer_epoch, u.role as viewer_role, u.email as viewer_email";
const PDF_VIEWER_JOIN = `left join users u on u.id = ?2 and not (
    coalesce((select ds.value from directory_state ds where ds.key = 'sync.state'), '') = 'customer_mismatch'
    and exists (select 1 from identities i where i.user_id = u.id and i.provider = 'google' and i.directory_bound = 1))`;

/**
 * Loads artifact, version, sealed state, and optional bound viewer state in
 * one D1 statement for a verified PDF export capability token (#3996).
 */
export async function loadPdfExportRow(
  env: Env,
  id: string,
  version: number,
  viewerUid: string | null,
): Promise<PdfExportRow | null> {
  return env.DB.prepare(
    `select a.title, a.format, a.visibility, a.deleted_at, ${PDF_SEALED_COL},
       v.format as vformat, ${PDF_VIEWER_COLS}
     from artifacts a join versions v on v.artifact_id = a.id ${PDF_VIEWER_JOIN}
     where a.id = ?1 and v.version = ?3`,
  )
    .bind(id, viewerUid, version)
    .first<PdfExportRow>();
}
