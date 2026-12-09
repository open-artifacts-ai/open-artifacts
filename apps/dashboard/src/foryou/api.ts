/**
 * For you's client (#2512) on OA Backend's inbox contract (R.meInbox*;
 * items read one at a time, ./contract). The bell reads Me.inbox; the list loads when it opens, and
 * Updates page on with `cursor` ("Show more").
 */
import {
  BusRoleProposalDecidedSchema,
  type InboxMute,
  type InboxMuteBody,
  InboxMuteSchema,
  type InboxMutes,
  InboxMutesSchema,
  InboxReadResultSchema,
  type Me,
  type NotificationPrefs,
  NotificationPrefsSchema,
  R,
} from "@oa/shared";
import {
  type InfiniteData,
  type QueryClient,
  type QueryKey,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { api } from "../api/client";
import { DashboardMeSchema } from "../api/contract";
import { errorCopy } from "../api/errorCopy";
import { qk } from "../api/queries";
import { toast } from "../layout/toast";
import {
  type List as Inbox,
  type Item as InboxItem,
  ListSchema as InboxSchema,
  LaterItemSchema,
} from "./contract";
import { countsOf } from "./model";

export const inboxKey = ["inbox"] as const;
export const inboxUnreadKey = ["inbox", "unread"] as const;
const inboxSearchListsKey = ["inbox-search", "list"] as const;
const inboxSearchFacetsKey = ["inbox-search", "facets"] as const;
/** How often the bell's counts (and an open list) refresh while the tab is visible. */
export const INBOX_REFRESH_MS = 60_000;

type Pages = InfiniteData<Inbox, string | null>;

/** The pages as one list: Needs you, Later and the counts come with the first page; Updates run on. */
export function flatInbox(d: InfiniteData<Inbox, unknown>): Inbox | undefined {
  const [first] = d.pages;
  if (!first) return undefined;
  return {
    ...first,
    updates: d.pages.flatMap((p) => p.updates),
    cursor: d.pages.at(-1)?.cursor ?? null,
  };
}

/**
 * The bell's counts: Me.inbox, refetched on focus and every minute while the
 * tab is visible (never in the background). /me carries the counts; there is
 * no separate count route.
 */
export const useInboxCounts = (enabled: boolean) =>
  useQuery({
    queryKey: qk.me,
    queryFn: ({ signal }) => api.get(R.me, DashboardMeSchema, signal),
    enabled,
    // Focus always asks again; the app's other /me reads keep their 60 s.
    staleTime: 0,
    refetchOnMount: false,
    refetchOnWindowFocus: true,
    refetchInterval: INBOX_REFRESH_MS,
    refetchIntervalInBackground: false,
  });

const syncMe = (qc: QueryClient, counts: Inbox["counts"]) =>
  qc.setQueryData<Me>(qk.me, (me) =>
    me?.inbox ? { ...me, inbox: counts } : me,
  );

/** The open list: the first page and any shown with "Show more"; it refreshes like the bell while open. */
export function useInbox(open: boolean, opts?: { unreadOnly?: boolean }) {
  const qc = useQueryClient();
  const unreadOnly = opts?.unreadOnly === true;
  const q = useInfiniteQuery({
    queryKey: unreadOnly ? inboxUnreadKey : inboxKey,
    initialPageParam: null as string | null,
    queryFn: async ({ signal, pageParam }) => {
      const sp = new URLSearchParams();
      if (unreadOnly) sp.set("unread", "1");
      if (pageParam) sp.set("cursor", pageParam);
      const qs = sp.toString();
      const page = await api.get(
        qs ? `${R.meInbox}?${qs}` : R.meInbox,
        InboxSchema,
        signal,
      );
      // The first page's counts are the freshest: the bell follows them.
      if (!pageParam) syncMe(qc, page.counts);
      return page;
    },
    getNextPageParam: (last) => last.cursor ?? undefined,
    enabled: open,
    refetchInterval: open ? INBOX_REFRESH_MS : false,
    refetchIntervalInBackground: false,
  });
  return { ...q, inbox: q.data ? flatInbox(q.data) : undefined };
}

/**
 * Every page through `f` (index 0 is the first) across all cached inbox queries
 * (`["inbox"]` and `["inbox", "unread"]`). The counts move by what changed in
 * the loaded pages, from the server's own counts: they also cover items not
 * loaded (Needs you is capped, Updates page on), so they are never recounted here.
 */
function editPages(
  qc: QueryClient,
  f: (p: Inbox, i: number) => Inbox,
  opts?: { clearAllUnread?: boolean },
) {
  const entries = qc.getQueriesData<Pages>({ queryKey: inboxKey });
  let syncedCounts: Inbox["counts"] | null = null;
  for (const [key, cur] of entries) {
    if (!cur?.pages[0]) continue;
    const tally = (pages: Inbox[]) =>
      countsOf({
        needsYou: pages[0]?.needsYou ?? [],
        updates: pages.flatMap((p) => p.updates),
      });
    const pages = cur.pages.map(f);
    const was = tally(cur.pages);
    const now = tally(pages);
    const base = cur.pages[0].counts;
    const counts = {
      needsYou: Math.max(0, base.needsYou + now.needsYou - was.needsYou),
      unreadUpdates: opts?.clearAllUnread
        ? 0
        : Math.max(
            0,
            base.unreadUpdates + now.unreadUpdates - was.unreadUpdates,
          ),
    };
    qc.setQueryData<Pages>(key, {
      ...cur,
      pages: pages.map((p, i) => (i === 0 ? { ...p, counts } : p)),
    });
    if (!syncedCounts) syncedCounts = counts;
  }
  if (syncedCounts) {
    syncMe(qc, syncedCounts);
  } else if (opts?.clearAllUnread) {
    qc.setQueryData<Me>(qk.me, (me) =>
      me?.inbox ? { ...me, inbox: { ...me.inbox, unreadUpdates: 0 } } : me,
    );
  }
}

function invalidateAllInbox(qc: QueryClient) {
  void qc.invalidateQueries({ queryKey: inboxKey });
  void qc.invalidateQueries({ queryKey: inboxSearchListsKey });
  void qc.invalidateQueries({ queryKey: inboxSearchFacetsKey });
  void qc.invalidateQueries({ queryKey: qk.me, exact: true });
}

/**
 * Changes the cached list (and Me.inbox, the bell) at once; a failure puts
 * it back, and the settle refetch makes the server's record the truth.
 */
const useEdit = <V, T>(
  send: (v: V) => Promise<T>,
  edit?: (page: Inbox, v: V) => Inbox,
  failed?: (e: unknown) => void,
  opts?: { clearAllUnread?: boolean },
) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: send,
    onMutate: async (v: V) => {
      if (!edit) return { prev: undefined, me: undefined };
      await qc.cancelQueries({ queryKey: inboxKey });
      const prev: [QueryKey, Pages | undefined][] = qc.getQueriesData<Pages>({
        queryKey: inboxKey,
      });
      const me = qc.getQueryData<Me>(qk.me);
      editPages(qc, (p) => edit(p, v), opts);
      return { prev, me };
    },
    onError: (e, _v, ctx) => {
      if (ctx?.prev) {
        for (const [key, data] of ctx.prev) qc.setQueryData(key, data);
      }
      if (ctx?.me) qc.setQueryData(qk.me, ctx.me);
      failed?.(e);
    },
    onSettled: () => {
      invalidateAllInbox(qc);
    },
  });
};

const readNow = (x: InboxItem) =>
  x.readAt === null ? { ...x, readAt: new Date().toISOString() } : x;

/** A write here that failed: the app's error copy, never silence. */
export const failedToast = (e: unknown) =>
  toast({ title: errorCopy(e, "Couldn't save that."), tone: "danger" });

export const useMarkRead = () =>
  useEdit(
    (ids: string[]) => api.send("POST", R.meInboxRead, { ids }),
    (p, ids) => ({
      ...p,
      updates: p.updates.map((x) => (ids.includes(x.id) ? readNow(x) : x)),
    }),
    failedToast,
  );

export const useReadAll = () =>
  useEdit(
    () => api.send("POST", R.meInboxReadAll, undefined),
    (p) => ({ ...p, updates: p.updates.map(readNow) }),
    failedToast,
    { clearAllUnread: true },
  );

const threadParamOf = (href: string): string | null => {
  try {
    return new URL(href, "https://x.invalid").searchParams.get("thread");
  } catch {
    return null;
  }
};

/**
 * Marks unread comment/reply updates read for a viewed artifact (and optional
 * visible thread IDs) when viewing the artifact page. Only refetches inbox
 * queries when the server actually cleared at least one item.
 */
export const useMarkArtifactUpdatesRead = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: {
      artifactId: string;
      threadId?: string;
      threadIds?: string[];
    }) => api.send("POST", R.meInboxRead, v, InboxReadResultSchema),
    onMutate: async (v) => {
      await qc.cancelQueries({ queryKey: inboxKey });
      const prev: [QueryKey, Pages | undefined][] = qc.getQueriesData<Pages>({
        queryKey: inboxKey,
      });
      const me = qc.getQueryData<Me>(qk.me);
      const threadSet =
        v.threadId !== undefined || v.threadIds !== undefined
          ? new Set([
              ...(v.threadId ? [v.threadId] : []),
              ...(v.threadIds ?? []),
            ])
          : null;
      editPages(qc, (p) => ({
        ...p,
        updates: p.updates.map((x) => {
          if (x.readAt !== null || x.artifact?.id !== v.artifactId) return x;
          if (threadSet) {
            const tid = threadParamOf(x.href);
            if (!tid || !threadSet.has(tid)) return x;
          }
          return readNow(x);
        }),
      }));
      return { prev, me };
    },
    onError: (_e, _v, ctx) => {
      if (ctx?.prev) {
        for (const [key, data] of ctx.prev) qc.setQueryData(key, data);
      }
      if (ctx?.me) qc.setQueryData(qk.me, ctx.me);
    },
    onSuccess: (res) => {
      if (res === undefined || res.read > 0) {
        invalidateAllInbox(qc);
      }
    },
  });
};

/** The browser's IANA zone, so "morning" is 08:00 where the person is (#2762). */
const laterBody = (
  until: "hour" | "morning",
): { until: "hour" | "morning"; timeZone?: string } => {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return timeZone ? { until, timeZone } : { until };
};

/** Put off once: the server answers the deferred item, which joins Later. A failure puts the row back and says so. */
export const useLater = () => {
  const qc = useQueryClient();
  return useEdit(
    async (v: { id: string; until: "hour" | "morning" }) => {
      const moved = await api.send(
        "POST",
        R.meInboxLater(v.id),
        laterBody(v.until),
        LaterItemSchema,
      );
      editPages(qc, (p, i) =>
        i === 0 && moved
          ? { ...p, later: [...p.later.filter((x) => x.id !== v.id), moved] }
          : p,
      );
      return moved;
    },
    (p, v) => ({ ...p, needsYou: p.needsYou.filter((x) => x.id !== v.id) }),
    failedToast,
  );
};

/** A mute stops push only: the row stays. */
export const useMute = () => {
  const qc = useQueryClient();
  return useEdit(async (v: InboxMuteBody): Promise<InboxMute | null> => {
    // An older server answers 204 with no body: the mute is then the `{ kind, id }` sent, when it was one.
    const m: InboxMute | undefined = await api.send(
      "POST",
      R.meInboxMutes,
      v,
      InboxMuteSchema,
    );
    void qc.invalidateQueries({ queryKey: ["inbox-mutes"] });
    return m ?? ("id" in v ? { kind: v.kind, id: v.id, name: "" } : null);
  });
};

/** An answered (or gone) ask leaves the list at once; the next fetch confirms it. */
export const useDropItem = () => {
  const qc = useQueryClient();
  return (id: string) => {
    editPages(qc, (p) => ({
      ...p,
      needsYou: p.needsYou.filter((x) => x.id !== id),
    }));
    void qc.invalidateQueries({ queryKey: inboxKey });
    void qc.invalidateQueries({ queryKey: qk.me, exact: true });
  };
};

export const prefsKey = ["notification-prefs"] as const;
export const mutesKey = ["inbox-mutes"] as const;

export const usePrefs = (enabled: boolean) =>
  useQuery({
    queryKey: prefsKey,
    queryFn: ({ signal }) =>
      api.get(R.meNotificationPrefs, NotificationPrefsSchema, signal),
    enabled,
  });

/** The caller's zone, from the browser: "morning" and quiet hours are in it. */
export const browserTimeZone = () =>
  Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** PUT the whole prefs, shown at once; a failure puts them back. */
export const useSavePrefs = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (p: NotificationPrefs) =>
      api.send("PUT", R.meNotificationPrefs, p, NotificationPrefsSchema),
    onMutate: async (p) => {
      await qc.cancelQueries({ queryKey: prefsKey });
      const prev = qc.getQueryData<NotificationPrefs>(prefsKey);
      qc.setQueryData(prefsKey, p);
      return { prev };
    },
    onError: (_e, _p, ctx) => {
      if (ctx?.prev) qc.setQueryData(prefsKey, ctx.prev);
    },
    onSuccess: (p) => qc.setQueryData(prefsKey, p),
  });
};

export const useMutes = (enabled: boolean) =>
  useQuery({
    queryKey: mutesKey,
    queryFn: ({ signal }) => api.get(R.meInboxMutes, InboxMutesSchema, signal),
    enabled,
  });

/** Unmute an agent or a page (the mute toast's Undo; Settings' list). */
export const useUnmute = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (m: { kind: "agent" | "page"; id: string }) =>
      api.send("DELETE", R.meInboxMute(m.kind, m.id), undefined),
    onMutate: async (m) => {
      await qc.cancelQueries({ queryKey: mutesKey });
      const prev = qc.getQueryData<InboxMutes>(mutesKey);
      if (prev)
        qc.setQueryData<InboxMutes>(mutesKey, {
          items: prev.items.filter(
            (x) => !(x.kind === m.kind && x.id === m.id),
          ),
        });
      return { prev };
    },
    onError: (_e, _m, ctx) => {
      if (ctx?.prev) qc.setQueryData(mutesKey, ctx.prev);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: mutesKey }),
  });
};

/** #2921: unmute what a body names (a thread agent), when the page has no mute id. */
export const useUnmuteBy = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (b: InboxMuteBody) =>
      api.send("DELETE", R.meInboxMutes, b, undefined),
    onSettled: () => qc.invalidateQueries({ queryKey: mutesKey }),
  });
};

/**
 * #3132: the answer on a handover card (POST R.busRoleProposal). The card's own
 * error line says why a refusal happened (it stays on the card); on any
 * outcome the inbox, the bell and the roles list are read again, so the card
 * goes (or says what changed).
 */
export const useDecideRoleProposal = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (v: { id: string; decision: "confirm" | "reject" }) =>
      api.send(
        "POST",
        R.busRoleProposal(v.id),
        { decision: v.decision },
        BusRoleProposalDecidedSchema,
      ),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: inboxKey });
      void qc.invalidateQueries({ queryKey: qk.me, exact: true });
      void qc.invalidateQueries({ queryKey: qk.busRoles });
    },
  });
};
