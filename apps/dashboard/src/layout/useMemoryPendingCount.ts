import { useFolder, useTopFolders } from "../api/folders";

/**
 * #4383: number of Always-on Memory proposals waiting on the owner. Reuses the
 * queries the Memory view and the folder tree already run (top folders, then
 * the sealed Memory folder's detail meta), so it adds no polling of its own.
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
