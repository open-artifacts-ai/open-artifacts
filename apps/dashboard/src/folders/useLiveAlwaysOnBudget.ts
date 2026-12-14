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

/** #4335/#4446: the live Always-on budget (the whole session: this scope plus the scope that loads beside it) an open proposal card measures against. */
export type LiveAlwaysOnBudget = {
  currentAlwaysOnChars: number;
  maxAlwaysOnChars: number;
};

/**
 * #4446: the sealed Memory folder a memory page sits in right now, the Global
 * root or one project folder, or undefined for a page outside Memory. Always-on
 * is budgeted per scope, so an open proposal measures against this folder.
 */
export function memoryScopeFolderOf(
  artifact: ArtifactSummary | undefined,
): { id: string; scope: "global" | "project" } | undefined {
  const folder = artifact?.folder;
  if (!artifact?.folderSealed || !folder) return undefined;
  return {
    id: folder.id,
    scope: folder.parentId === null ? "global" : "project",
  };
}

/**
 * The live session budget from the scope folder's metadata (Global root or project). The proposed
 * item's own always-on line is left out, as the server's confirmation leaves
 * it out (`a.id <> proposal.artifact_id`), so a re-proposed rule never counts
 * twice.
 */
export function liveAlwaysOnBudgetOf(
  meta: FolderMemoryMeta | undefined,
  artifactId: string,
): LiveAlwaysOnBudget | undefined {
  if (meta?.scope !== "global" && meta?.scope !== "project") return undefined;
  // #4446: one budget per session. `alwaysOnChars` is this scope's rules plus
  // `alwaysOnOtherChars` (Global for a project, the largest project for
  // Global), so the card measures the whole session, not one scope.
  const other = meta.alwaysOnOtherChars ?? 0;
  const otherWithSep = other > 0 ? other + 1 : 0;
  // alwaysOnChars = own + (own > 0 && other > 0 ? 1 : 0) + other
  let own =
    meta.alwaysOnCount > 0 ? Math.max(0, meta.alwaysOnChars - otherWithSep) : 0;
  const self = meta.items?.[artifactId];
  if (self?.alwaysOn && self.chars !== undefined) {
    // own = sum(chars) + (count - 1) newlines.
    own = meta.alwaysOnCount > 1 ? Math.max(0, own - self.chars - 1) : 0;
  }
  return {
    currentAlwaysOnChars: own + (own > 0 && other > 0 ? 1 : 0) + other,
    maxAlwaysOnChars: meta.alwaysOnLimit,
  };
}

/**
 * #4335: reads the live Global Always-on char count for an open always-on
 * proposal card from the React Query cache (the Memory root's folder detail,
 * the same query the Memory folder meter draws). Returns `live` undefined
 * while loading, for a page outside Memory, or when disabled;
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
  /** #4446: where the rule loads from the page's current folder; undefined while unknown. */
  scope: "global" | "project" | undefined;
  invalidate: () => Promise<void>;
} {
  const qc = useQueryClient();
  const artifact = useQuery({
    enabled,
    queryKey: qk.artifact(artifactId),
    queryFn: ({ signal }) =>
      api.get(R.artifact(artifactId), ArtifactSummarySchema, signal),
  });
  const scoped = enabled ? memoryScopeFolderOf(artifact.data) : undefined;
  const rootId = scoped?.id;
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

  return { live, scope: scoped?.scope, invalidate };
}
