import type { Env } from "../env.js";

const unmarkSql = (col: string) =>
  `replace(replace(${col}, char(2), ''), char(3), '')`;
/** The FTS title/description columns, as selected from artifacts. */
const UNMARKED = `${unmarkSql("title")}, ${unmarkSql("description")}`;
export const seedSearchStmt = (
  db: D1Database,
  id: string,
  nativeManifest?: string,
  afterAllocation = false,
) =>
  db
    .prepare(
      `insert into artifact_search (rowid, artifact_id, title, description, body)
       select rowid, id, ${UNMARKED}, '' from artifacts a
       where id = ? and deleted_at is null${
         nativeManifest === undefined
           ? ""
           : ` and a.native_design = 1
             and exists (select 1 from versions v where v.artifact_id = a.id
               and v.version = a.current_version and v.native_design = 1 and v.manifest = ?)`
       }${afterAllocation ? " and changes() > 0" : ""}
         and not exists (select 1 from artifact_search s where s.rowid = a.rowid)`,
    )
    .bind(id, ...(nativeManifest === undefined ? [] : [nativeManifest]));

/** Keeps the FTS title/description in step with a PATCH (body unchanged). */
// page-read-ok: system FTS indexing job
export const syncTitleStmt = (env: Env, id: string, nativeManifest?: string) =>
  env.DB.prepare(
    `update artifact_search set
       title = (select ${unmarkSql("title")} from artifacts where id = ?1),
       description = (select ${unmarkSql("description")} from artifacts where id = ?1)
     where rowid = (select rowid from artifacts a where id = ?1 and deleted_at is null${
       nativeManifest === undefined
         ? ""
         : ` and a.native_design = 1
           and exists (select 1 from versions v where v.artifact_id = a.id
             and v.version = a.current_version and v.native_design = 1 and v.manifest = ?2)`
     })`,
  ).bind(id, ...(nativeManifest === undefined ? [] : [nativeManifest]));

/** Ordinary writer statements: fixed operations, no SQL or native options. */
export const seedPageSearch = (env: Pick<Env, "DB">, id: string) =>
  seedSearchStmt(env.DB, id);
export const syncPageTitle = (env: Env, id: string) => syncTitleStmt(env, id);
