import { type SQL, sql } from "drizzle-orm";
import { artifacts } from "../db/schema.js";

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
export const notSealedRaw = (alias: string): string =>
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
export const sealedRaw = (alias: string): string =>
  `exists (select 1 from folders sf where sf.id = ${alias}.folder_id and sf.kind = 'sealed')`;

/** The kind word of a sealed folder, and the folder kinds: the one TypeScript home of the literal. */
export const SEALED_KIND = "sealed" as const;
export type FolderKind = "normal" | typeof SEALED_KIND;
export const isSealedKind = (kind: string): boolean => kind === SEALED_KIND;

/** The raw "this folder row is sealed" over a folders alias (or `folders` itself): a folder test, not a page read. */
export const sealedKindRaw = (alias: string): string =>
  `${alias}.kind = '${SEALED_KIND}'`;

/** Earlier names, kept so every importer of the services path still works. */
export const notSealedSql = notSealedRaw;
export const sealedOkSql = sealedOkRaw;
