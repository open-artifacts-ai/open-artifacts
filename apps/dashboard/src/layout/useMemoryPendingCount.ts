import { useFolder, useTopFolders } from "../api/folders";

/**
 * #4383: number of Always-on Memory proposals waiting on the owner. Reads the
 * top-folders query, then the sealed Memory folder's detail meta (the same
 * queries the Memory view runs; those two requests also run on other pages
 * while memory is enabled). No polling: answering an Always-on ask from the
 * viewer invalidates them, otherwise they refresh on window focus.
 * Always-on only exists in Global scope, so the sealed root's meta is complete.
 */
export function useMemoryPendingCount(memoryEnabled: boolean): number {
  const topQ = useTopFolders(undefined, { enabled: memoryEnabled });
  const sealedId = memoryEnabled
    ? topQ.data?.pages.flatMap((p) => p.items).find((f) => f.kind === "sealed")
        ?.id
    : undefined;
  const detailQ = useFolder(sealedId, { enabled: memoryEnabled });
  if (!memoryEnabled) return 0;
  const items = detailQ.data?.memory?.items;
  if (!items) return 0;
  return Object.values(items).filter((i) => i.alwaysOnPending).length;
}
