import {
  type LibraryThread,
  type LibraryThreadPromote,
  LibraryThreadSchema,
  type LibraryThreadSend,
  R,
} from "@oa/shared";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { api } from "./client";

export const libraryThreadQk = ["assistant", "thread"] as const;

/** How often to read while a turn runs, and while an agent's reply is out. */
export const THREAD_BUSY_MS = 1_000;
export const THREAD_PENDING_MS = 8_000;

export const threadBusy = (t: LibraryThread | undefined) =>
  t?.status === "delivered" ||
  t?.status === "working" ||
  !!t?.entries.some((e) => e.status === "queued");

const getThread = (signal?: AbortSignal, before?: number) =>
  api.get(
    before ? `${R.assistantThread}?before=${before}` : R.assistantThread,
    LibraryThreadSchema,
    signal,
  );

export function useLibraryThread(enabled = true) {
  return useQuery({
    queryKey: libraryThreadQk,
    enabled,
    retry: false,
    queryFn: ({ signal }) => getThread(signal),
    refetchInterval: (q) =>
      threadBusy(q.state.data)
        ? THREAD_BUSY_MS
        : q.state.data?.pending.length
          ? THREAD_PENDING_MS
          : false,
  });
}

export const earlierThread = (before: number) => getThread(undefined, before);

const Ok = z.object({ ok: z.boolean() });

export const sendThreadMessage = (input: LibraryThreadSend) =>
  api.send(
    "POST",
    R.assistantThreadMessages,
    input,
    z.object({ id: z.string(), status: z.string() }),
  );
export const stopThread = () =>
  api.send(
    "POST",
    R.assistantThreadStop,
    undefined,
    z.object({ stopped: z.boolean() }),
  );
export const promoteThread = (input: LibraryThreadPromote) =>
  api.send(
    "POST",
    R.assistantThreadPromote,
    input,
    z.object({ id: z.string() }),
  );
export const discardThreadDraft = (target?: {
  draftId: string;
  draftRevision: number;
}) => {
  const qs = target
    ? `?draftId=${encodeURIComponent(target.draftId)}&revision=${target.draftRevision}`
    : "";
  return api.send("DELETE", `${R.assistantThreadDraft}${qs}`, undefined, Ok);
};
export const eraseThread = () =>
  api.send("DELETE", R.assistantThread, undefined, Ok);
export const readThreadUpTo = (seq: number) =>
  api.send("POST", R.assistantThreadRead, { seq }, Ok);
