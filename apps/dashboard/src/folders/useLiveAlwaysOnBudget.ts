import {
  type ArtifactSummary,
  ArtifactSummarySchema,
  type FolderMemoryMeta,
  R,
} from "@oa/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { api } from "../api/client";
import { fk, useFolder } from "../api/folders";
import { qk } from "../api/queries";

/** #4335: the live Global Always-on budget an open proposal card measures against. */
export type LiveAlwaysOnBudget = {
  currentAlwaysOnChars: number;
  maxAlwaysOnChars: number;
};

/**
 * The sealed Global Memory root a memory page sits in, or undefined for a
 * project memory page or a page outside Memory. Always-on rules are global
 * only, so their proposals live on pages directly in the root.
 */
export function globalMemoryRootOf(
  artifact: ArtifactSummary | undefined,
): string | undefined {
  const folder = artifact?.folder;
  if (!artifact?.folderSealed || !folder) return undefined;
  return folder.parentId === null ? folder.id : undefined;
}

/**
 * The live budget from the Global Memory folder's metadata. The proposed
 * item's own always-on line is left out, as the server's confirmation leaves
 * it out (`a.id <> proposal.artifact_id`), so a re-proposed rule never counts
 * twice.
 */
export function liveAlwaysOnBudgetOf(
  meta: FolderMemoryMeta | undefined,
  artifactId: string,
): LiveAlwaysOnBudget | undefined {
  if (meta?.scope !== "global") return undefined;
  let current = meta.alwaysOnChars;
  const self = meta.items?.[artifactId];
  if (self?.alwaysOn && self.chars !== undefined) {
    // alwaysOnChars = sum(chars) + (count - 1) newlines.
    current =
      meta.alwaysOnCount > 1 ? Math.max(0, current - self.chars - 1) : 0;
  }
  return {
    currentAlwaysOnChars: current,
    maxAlwaysOnChars: meta.alwaysOnLimit,
  };
}

/**
 * #4335: reads the live Global Always-on char count for an open always-on
 * proposal card from the React Query cache (the Memory root's folder detail,
 * the same query the Memory folder meter draws). Returns `live` undefined
 * while loading, for a page outside the Global Memory root, or when disabled;
 * the card then falls back to its stored snapshot.
 *
 * `invalidate` refetches the live budget; call it after a card commits, so
 * every other open card recomputes at once. An edit of the page itself (a new
 * version or title) refetches it too.
 */
export function useLiveAlwaysOnBudget(
  artifactId: string,
  enabled: boolean,
): {
  live: LiveAlwaysOnBudget | undefined;
  invalidate: () => Promise<void>;
} {
  const qc = useQueryClient();
  const artifact = useQuery({
    enabled,
    queryKey: qk.artifact(artifactId),
    queryFn: ({ signal }) =>
      api.get(R.artifact(artifactId), ArtifactSummarySchema, signal),
  });
  const rootId = enabled ? globalMemoryRootOf(artifact.data) : undefined;
  const folder = useFolder(rootId, { enabled: Boolean(rootId) });
  const live = rootId
    ? liveAlwaysOnBudgetOf(folder.data?.memory, artifactId)
    : undefined;

  const invalidate = useCallback(
    () =>
      qc.invalidateQueries({
        queryKey: rootId ? fk.detail(rootId) : ["folders", "detail"],
      }),
    [qc, rootId],
  );

  // Global memory edited (this page's version or title changed): refetch.
  const edit = artifact.data
    ? `${artifact.data.currentVersion}:${artifact.data.title}`
    : undefined;
  const lastEdit = useRef(edit);
  useEffect(() => {
    if (edit === undefined) return;
    const prev = lastEdit.current;
    lastEdit.current = edit;
    if (prev !== undefined && prev !== edit) void invalidate();
  }, [edit, invalidate]);

  return { live, invalidate };
}
