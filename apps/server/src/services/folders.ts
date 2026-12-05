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
  createSealedFolder,
  createSealedPage,
  type FolderLifecycleRow as FolderRow,
  folderName,
  folderTarget,
  MAX_FOLDER_DEPTH,
  MAX_FOLDER_NAME,
  type MakeFolderInput,
  makeFolder,
  PURGE_FOLDER_BATCH,
  PURGE_PASS_QUERIES,
  PURGE_QUERIES,
  purgeFolders,
  RESTORE_ENQUEUE_MAX,
  renameFolder,
  restoreFolder,
  subtreePages,
  trashFolder,
} from "../page-reads/index.js";
