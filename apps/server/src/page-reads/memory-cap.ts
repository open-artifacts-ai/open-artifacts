import { MEMORY_LIMITS } from "@oa/shared";
import { ApiError } from "../http/errors.js";
import { sealedRaw } from "./sealed.js";

/**
 * #1218: the scope cap is a CHECK (memory_scope_cap) on memory_scopes. Every
 * write that can grow a sealed scope appends scopeCapStatements to its own D1
 * batch, so the CHECK aborts that whole batch when the folder's live bytes
 * pass the cap. SQLite names a failed constraint by its name.
 */
export const isScopeCap = (e: unknown): boolean =>
  /CHECK constraint failed:?\s*memory_scope_cap/i.test(
    String((e as Error)?.message),
  );

/** The refusal for a restore or undelete that would overfill a memory scope. */
export const scopeFullRefusal = (what: string): ApiError =>
  new ApiError(
    "memory_full",
    `This memory scope is full, so ${what} would put it over its size limit. Forget or shrink an item in it first.`,
  );

/**
 * The scope byte cap the memory_scope_cap CHECK enforces (one number for both
 * scopes, so global and project must agree). An item count past the limit
 * reports one byte more, which the CHECK then refuses.
 */
export const SCOPE_CAP_BYTES = Math.max(
  MEMORY_LIMITS.globalBytes,
  MEMORY_LIMITS.projectBytes,
);

/**
 * The two statements that keep a sealed scope's byte total honest, appended
 * AFTER the write statements of one batch: make the scope row, then recompute
 * its bytes from the folder's live rows. They find the folder from the page's
 * id when they run, and do nothing when the page is not in a sealed folder.
 */
export const scopeCapStatements = (
  db: D1Database,
  artifactId: string,
): [D1PreparedStatement, D1PreparedStatement] => {
  const sealedFolder = `(select a.folder_id from artifacts a
      where a.id = ?1 and ${sealedRaw("a")})`;
  // page-read-ok: writer the scope's byte total, recomputed in the writing batch from the folder's own live rows; emits nothing
  return [
    db
      .prepare(
        `insert or ignore into memory_scopes (folder_id, bytes)
         select a.folder_id, 0 from artifacts a
          where a.id = ?1 and ${sealedRaw("a")}`,
      )
      .bind(artifactId),
    db
      .prepare(
        `update memory_scopes set bytes = coalesce((
           select case
             when count(*) > ${MEMORY_LIMITS.scopeItems} then ${SCOPE_CAP_BYTES + 1}
             else coalesce(sum(length(cast(a.title as blob)) + length(cast(coalesce(a.description, '') as blob))
               + coalesce((select sum(json_extract(e.value, '$.size')) from json_each(v.manifest) e
                            where json_extract(e.value, '$.path') = 'memory.md'), 0)), 0)
           end
             from artifacts a join versions v on v.artifact_id = a.id and v.version = a.current_version
            where a.folder_id = memory_scopes.folder_id and a.deleted_at is null), 0)
         where folder_id = ${sealedFolder}`,
      )
      .bind(artifactId),
  ];
};
