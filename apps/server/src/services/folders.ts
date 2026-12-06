import type { Caller } from "../auth/authz.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";

/**
 * #1499: the folders surface runs only when the runtime flag
 * `folders.enabled` is on (Quonfig, FLAG_OVERRIDES; off by default in
 * production). Mirrors isPageChatEnabled (#3947): one source of truth for
 * every folder route, artifact/search folderId input and MCP folder tool.
 */
export const isFoldersEnabled = async (
  env: Env,
  caller: Caller,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> =>
  (await runtimeFlags(env, flagUserOf(caller), ctx))["folders.enabled"];

export {
  CONFIRM_TOKEN_TTL_MS,
  createSealedFolder,
  createSealedPage,
  deleteFolderShare,
  type FolderLifecycleRow as FolderRow,
  folderName,
  folderTarget,
  isWideningShareChange,
  listFolderInheritedShares,
  listFolderShares,
  MAX_FOLDER_DEPTH,
  MAX_FOLDER_NAME,
  type MakeFolderInput,
  makeFolder,
  moveArtifactFolder,
  moveFolder,
  PURGE_FOLDER_BATCH,
  PURGE_PASS_QUERIES,
  PURGE_QUERIES,
  purgeFolders,
  putFolderShare,
  RESTORE_ENQUEUE_MAX,
  renameFolder,
  restoreFolder,
  sealedRoot,
  subtreePages,
  trashFolder,
  WIDEN_MAX_FOLDERS,
  WIDEN_MAX_PAGES,
} from "../page-reads/index.js";
