/**
 * #1499, "The sealed folder": the SQL every bulk rewrite of `space_id` or
 * `owner_id` that skips `can()` adds, so a sealed folder's pages (memory,
 * #1218) never pass to a successor or a shared space. `alias` is the artifacts
 * table or its alias in the statement.
 */
export const notSealedSql = (alias: string): string =>
  `not exists (select 1 from folders sf where sf.id = ${alias}.folder_id and sf.kind = 'sealed')`;

/**
 * A page row a held request or its history may name: not in a sealed folder
 * (memory, #1218), unless the person reading is the personal owner of the
 * space it sits in (`viewerId` is a SQL expression for their user id).
 */
export const sealedOkSql = (alias: string, viewerId: string): string =>
  `(${notSealedSql(alias)} or ${alias}.space_id = ${viewerId})`;
