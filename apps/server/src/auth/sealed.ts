export {
  notSealedPageSql,
  notSealedRaw,
  notSealedSql,
  publicServableRaw,
  publicServableSql,
  sealedOkRaw,
  sealedOkSql,
  sealedRaw,
  sealedSql,
} from "../page-reads/index.js";

/** The kind word of a sealed folder, and the folder kinds: the one TypeScript home of the literal. */
export const SEALED_KIND = "sealed" as const;
export type FolderKind = "normal" | typeof SEALED_KIND;
export const isSealedKind = (kind: string): boolean => kind === SEALED_KIND;

/** The raw "this folder row is sealed" over a folders alias (or `folders` itself): a folder test, not a page read. */
export const sealedKindRaw = (alias: string): string =>
  `${alias}.kind = '${SEALED_KIND}'`;
