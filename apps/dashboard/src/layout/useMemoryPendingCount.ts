import { useFolder, useTopFolders } from "../api/folders";

/**
 * #4383: number of Always-on Memory proposals waiting on the owner. Reads the
 * top-folders query, then the sealed Memory folder's detail meta (the same
 * queries the Memory view runs; those two requests also run on other pages
 * while memory is enabled). No polling: answering an Always-on ask from the
 * viewer invalidates them, otherwise they refresh on window focus.
 * #4446: Always-on also lives in project folders. The sealed root's meta
 * carries each project's pending count (`subfolders[id].alwaysOnPendingCount`),
 * so the rail count includes projects with no extra query or polling loop.
 */
export function useMemoryPendingCount(memoryEnabled: boolean): number {
  const topQ = useTopFolders(undefined, { enabled: memoryEnabled });
  const sealedId = memoryEnabled
    ? topQ.data?.pages.flatMap((p) => p.items).find((f) => f.kind === "sealed")
        ?.id
    : undefined;
  const detailQ = useFolder(sealedId, { enabled: memoryEnabled });
  if (!memoryEnabled) return 0;
  const memory = detailQ.data?.memory;
  if (!memory?.items) return 0;
  const global = Object.values(memory.items).filter(
    (i) => i.alwaysOnPending,
  ).length;
  const projects = Object.values(memory.subfolders ?? {}).reduce(
    (sum, s) => sum + (s.alwaysOnPendingCount ?? 0),
    0,
  );
  return global + projects;
}
