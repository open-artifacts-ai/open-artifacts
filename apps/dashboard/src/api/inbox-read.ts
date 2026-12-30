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
        return beginTriage(qc, lists, { action: "read", itemIds: target.ids });
      const threads = new Set(target.threadIds);
      if (target.threadId) threads.add(target.threadId);
      const cutoff = target.seenThrough
        ? Date.parse(target.seenThrough)
        : Infinity;
      return beginTriage(
        qc,
        lists,
        { action: "read", artifactId: target.artifactId },
        (item) => {
          if (
            item.artifact?.id !== target.artifactId ||
            Date.parse(item.createdAt) > cutoff
          )
            return false;
          if (!threads.size) return item.kind === "share";
          if (!["mention", "reply", "comment", "decision"].includes(item.kind))
            return false;
          const id = new URL(item.href, location.origin).searchParams.get(
            "thread",
          );
          return id !== null && threads.has(id);
        },
      );
    },
    onError: (error, input, edit) => {
      edit?.reconcile();
      if ("ids" in body(input)) failedToast(error);
    },
    onSettled: (res, _error, _input, edit) =>
      edit?.finish(!res || res.read > 0),
  });
}

export const useMarkRead = () => useRead((ids: string[]) => ({ ids }));
export const useMarkArtifactUpdatesRead = () => useRead((view: Viewed) => view);
