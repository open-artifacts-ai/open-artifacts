import { type InboxReadBody, InboxReadResultSchema, R } from "@oa/shared";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { failedToast } from "../foryou/api";
import { api } from "./client";
import { beginTriage } from "./inbox-optimistic";
import { inboxSearchKeys } from "./inbox-search";

type Viewed = Exclude<InboxReadBody, { ids: string[] }>;

// Share the bulk editor's ID deduplication and ordered rollback across the
// bell, paginated searches, preset totals and /me, including concurrent views.
function useRead<T>(body: (input: T) => InboxReadBody) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: T) =>
      api.send("POST", R.meInboxRead, body(input), InboxReadResultSchema),
    onMutate: (input) => {
      const target = body(input);
      const lists = inboxSearchKeys.lists();
      if ("ids" in target)
        return {
          edit: beginTriage(qc, lists, { action: "read", itemIds: target.ids }),
          ambiguous: false,
        };
      const fallbackCutoff = target.seenThrough
        ? Date.parse(target.seenThrough)
        : Infinity;
      const byThread = new Map<
        string,
        { cutoff: number; seenCommentIds?: Set<string> }
      >();
      for (const id of target.threadIds ?? []) {
        byThread.set(id, { cutoff: fallbackCutoff });
      }
      if (target.threadId) {
        byThread.set(target.threadId, {
          cutoff: fallbackCutoff,
          ...(target.seenCommentIds?.length
            ? { seenCommentIds: new Set(target.seenCommentIds) }
            : {}),
        });
      }
      for (const entry of target.threads ?? []) {
        const cutoff = entry.seenThrough
          ? Date.parse(entry.seenThrough)
          : fallbackCutoff;
        byThread.set(entry.threadId, {
          cutoff,
          ...(entry.seenCommentIds?.length
            ? { seenCommentIds: new Set(entry.seenCommentIds) }
            : {}),
        });
      }
      let ambiguous = false;
      const edit = beginTriage(
        qc,
        lists,
        { action: "read", artifactId: target.artifactId },
        (item) => {
          if (item.artifact?.id !== target.artifactId) return false;
          const itemAt = Date.parse(item.createdAt);
          if (!byThread.size)
            return item.kind === "share" && itemAt <= fallbackCutoff;
          if (!["mention", "reply", "comment", "decision"].includes(item.kind))
            return false;
          const url = new URL(item.href, location.origin);
          const id = url.searchParams.get("thread");
          const bound = id !== null ? byThread.get(id) : undefined;
          if (!bound) return false;
          if (itemAt < bound.cutoff) return true;
          if (itemAt > bound.cutoff) return false;
          if (!bound.seenCommentIds) return true;
          const commentId = url.searchParams.get("comment");
          if (commentId === null) {
            ambiguous = true;
            return false;
          }
          return bound.seenCommentIds.has(commentId);
        },
      );
      return { edit, ambiguous };
    },
    onError: (error, input, ctx) => {
      ctx?.edit.reconcile();
      if ("ids" in body(input)) failedToast(error);
    },
    onSettled: (res, _error, _input, ctx) =>
      ctx?.edit.finish(!res || res.read > 0 || ctx.ambiguous),
  });
}

export const useMarkRead = () => useRead((ids: string[]) => ({ ids }));
export const useMarkArtifactUpdatesRead = () => useRead((view: Viewed) => view);
