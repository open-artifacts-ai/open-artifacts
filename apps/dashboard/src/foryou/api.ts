/**
 * For you's client (#2512) on OA Backend's inbox contract (R.meInbox*;
 * items read one at a time, ./contract). The bell reads Me.inbox; the list loads when it opens, and
 * Updates page on with `cursor` ("Show more").
 */
import {
  type BusRoleProposalDecided,
  BusRoleProposalDecidedSchema,
  type BusRoles,
  type InboxMute,
  type InboxMuteBody,
  InboxMuteSchema,
  type InboxMutes,
  InboxMutesSchema,
  type InboxSearchItem,
  type InboxSearchResponse,
  type InboxSnoozeUntil,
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
import { useCallback } from "react";
import { ApiClientError, api } from "../api/client";
import { DashboardMeSchema } from "../api/contract";
import { errorCopy } from "../api/errorCopy";
import { qk } from "../api/queries";
import { decisionsKey } from "../decisions/api";
import { toast } from "../layout/toast";
import {
  type List as Inbox,
  type Item as InboxItem,
  ListSchema as InboxSchema,
  LaterItemSchema,
} from "./contract";
import {
  claimPendingRoleProposal,
  editSearchPage,
  endPendingRoleProposal,
  filterLegacyInboxPages,
  filterMeInbox,
  tryBeginPendingRoleProposal,
  usePendingRoleProposals,
} from "./pendingRoleProposals";

export const inboxKey = ["inbox"] as const;
export const inboxUnreadKey = ["inbox", "unread"] as const;
const inboxSearchListsKey = ["inbox-search", "list"] as const;
const inboxSearchFacetsKey = ["inbox-search", "facets"] as const;
/** How often the bell's counts (and an open list) refresh while the tab is visible. */
export const INBOX_REFRESH_MS = 60_000;

type Pages = InfiniteData<Inbox, string | null>;
type SearchResults = InboxSearchResponse | InfiniteData<InboxSearchResponse>;

function removeFromInboxSearch(
  qc: QueryClient,
  matches: (item: InboxSearchItem) => boolean,
): boolean {
  const entries = qc.getQueriesData<SearchResults>({
    queryKey: inboxSearchListsKey,
  });
  const matchedItems = new Map<string, InboxSearchItem>();
  for (const [, data] of entries) {
    if (!data) continue;
    const pages = "pages" in data ? data.pages : [data];
    for (const page of pages) {
      for (const item of page.items) {
        if (matches(item)) matchedItems.set(item.id, item);
      }
      for (const group of page.groups ?? []) {
        for (const item of group.items) {
          if (matches(item)) matchedItems.set(item.id, item);
        }
      }
    }
  }
  if (matchedItems.size === 0) return false;
  let removedNeedsYou = false;
  for (const item of matchedItems.values()) {
    if (item.level === "needs_you" && !item.snoozed) removedNeedsYou = true;
  }
  for (const [key, data] of entries) {
    if (!data) continue;
    if ("pages" in data) {
      const next: InfiniteData<InboxSearchResponse> = {
        ...data,
        pages: data.pages.map((p) => editSearchPage(p, matches, matchedItems)),
      };
      qc.setQueryData<SearchResults>(key, next);
    } else {
      qc.setQueryData<SearchResults>(
        key,
        editSearchPage(data, matches, matchedItems),
      );
    }
  }
  return removedNeedsYou;
}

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
export const useInboxCounts = (enabled: boolean) => {
  const pending = usePendingRoleProposals();
  const select = useCallback((me: Me) => filterMeInbox(me, pending), [pending]);
  return useQuery({
    queryKey: qk.me,
    queryFn: ({ signal }) => api.get(R.me, DashboardMeSchema, signal),
    select,
    enabled,
    // Focus always asks again; the app's other /me reads keep their 60 s.
    staleTime: 0,
    refetchOnMount: false,
    refetchOnWindowFocus: true,
    refetchInterval: INBOX_REFRESH_MS,
    refetchIntervalInBackground: false,
  });
};

const syncMe = (qc: QueryClient, counts: Inbox["counts"]) =>
  qc.setQueryData<Me>(qk.me, (me) =>
    me?.inbox ? { ...me, inbox: counts } : me,
  );

/** The open list: the first page and any shown with "Show more"; it refreshes like the bell while open. */
export function useInbox(open: boolean, opts?: { unreadOnly?: boolean }) {
  const qc = useQueryClient();
  const pending = usePendingRoleProposals();
  const unreadOnly = opts?.unreadOnly === true;
  const select = useCallback(
    (data: Pages) => filterLegacyInboxPages(data, pending),
    [pending],
  );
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
      if (!pageParam && !signal.aborted) syncMe(qc, page.counts);
      return page;
    },
    getNextPageParam: (last) => last.cursor ?? undefined,
    select,
    enabled: open,
    refetchInterval: open ? INBOX_REFRESH_MS : false,
    refetchIntervalInBackground: false,
  });
  return { ...q, inbox: q.data ? flatInbox(q.data) : undefined };
}

const isCountedUnread = (x: InboxItem) =>
  x.kind !== "away" && x.readAt === null;

/**
 * Every page through `f` (index 0 is the first) across all cached inbox queries
 * (`["inbox"]` and `["inbox", "unread"]`). Deduplicates changed item IDs
 * across caches so marking an older unread item that only exists in the
 * `unreadOnly` popover cache always decrements the bell badge optimistically
 * without double-counting items present in both caches.
 */
function editPages(
  qc: QueryClient,
  f: (p: Inbox, i: number) => Inbox,
  opts?: { clearAllUnread?: boolean },
) {
  const entries = qc.getQueriesData<Pages>({ queryKey: inboxKey });
  const transformed: Array<[QueryKey, Pages, Inbox[]]> = [];
  const addedNeeds = new Set<string>();
  const removedNeeds = new Set<string>();
  const markedUnread = new Set<string>();
  const markedRead = new Set<string>();

  for (const [key, cur] of entries) {
    if (!cur?.pages[0]) continue;
    const pages = cur.pages.map(f);
    transformed.push([key, cur, pages]);

    const prevNeeds = new Set(cur.pages[0].needsYou.map((x) => x.id));
    const nextNeeds = new Set((pages[0]?.needsYou ?? []).map((x) => x.id));
    for (const id of prevNeeds) if (!nextNeeds.has(id)) removedNeeds.add(id);
    for (const id of nextNeeds) if (!prevNeeds.has(id)) addedNeeds.add(id);

    const prevUnread = new Set(
      cur.pages
        .flatMap((p) => p.updates)
        .filter(isCountedUnread)
        .map((x) => x.id),
    );
    const nextUnread = new Set(
      pages
        .flatMap((p) => p.updates)
        .filter(isCountedUnread)
        .map((x) => x.id),
    );
    for (const id of prevUnread) if (!nextUnread.has(id)) markedRead.add(id);
    for (const id of nextUnread) if (!prevUnread.has(id)) markedUnread.add(id);
  }

  const deltaNeeds = addedNeeds.size - removedNeeds.size;
  const deltaUnread = markedUnread.size - markedRead.size;

  const applyDelta = (base: Inbox["counts"]): Inbox["counts"] => ({
    needsYou: Math.max(0, base.needsYou + deltaNeeds),
    unreadUpdates: opts?.clearAllUnread
      ? 0
      : Math.max(0, base.unreadUpdates + deltaUnread),
  });

  for (const [key, cur, pages] of transformed) {
    const base = cur.pages[0]?.counts;
    if (!base) continue;
    const counts = applyDelta(base);
    qc.setQueryData<Pages>(key, {
      ...cur,
      pages: pages.map((p, i) => (i === 0 ? { ...p, counts } : p)),
    });
  }

  qc.setQueryData<Me>(qk.me, (me) =>
    me?.inbox ? { ...me, inbox: applyDelta(me.inbox) } : me,
  );
  return { deltaNeeds, deltaUnread };
}

export function invalidateAllInbox(qc: QueryClient, snoozeChanged = false) {
  if (snoozeChanged) {
    // Invalidating alone leaves old rows visible when reopening a cached
    // filter or page while its refetch is pending.
    for (const queryKey of [
      inboxSearchListsKey,
      inboxSearchFacetsKey,
      inboxKey,
      decisionsKey,
    ]) {
      qc.removeQueries({ queryKey, type: "inactive" });
    }
    void qc.invalidateQueries({ queryKey: decisionsKey });
  }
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
  opts?: { clearAllUnread?: boolean; snoozeChanged?: boolean },
) => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: send,
    onMutate: async (v: V) => {
      if (!edit) return { prev: undefined, me: undefined };
      await Promise.all([
        qc.cancelQueries({ queryKey: inboxKey }),
        qc.cancelQueries({ queryKey: qk.me, exact: true }),
      ]);
      const prev: [QueryKey, Pages | undefined][] = qc.getQueriesData<Pages>({
        queryKey: inboxKey,
      });
      const me = qc.getQueryData<Me>(qk.me);
      editPages(qc, (p) => edit(p, v), opts);
      return { prev, me };
    },
    onError: (e, _v, ctx) => {
      // A refused Mark all read must not undo a concurrent Ask change
      // (or vice versa), or restore unrelated account data.
      const field = opts?.clearAllUnread ? "unreadUpdates" : "needsYou";
      for (const [key, data] of ctx?.prev ?? []) {
        if (!data) continue;
        qc.setQueryData<Pages>(
          key,
          (current) =>
            current && {
              ...current,
              pages: current.pages.map((page, i) => {
                const before = data.pages[i];
                if (!before) return page;
                return {
                  ...page,
                  ...(opts?.clearAllUnread
                    ? { updates: before.updates }
                    : { needsYou: before.needsYou }),
                  counts: { ...page.counts, [field]: before.counts[field] },
                };
              }),
            },
        );
      }
      const before = ctx?.me?.inbox;
      if (before)
        qc.setQueryData<Me>(qk.me, (current) =>
          current?.inbox
            ? {
                ...current,
                inbox: { ...current.inbox, [field]: before[field] },
              }
            : current,
        );
      failed?.(e);
    },
    onSettled: () => {
      invalidateAllInbox(qc, opts?.snoozeChanged);
    },
  });
};

const readNow = (x: InboxItem) =>
  x.readAt === null ? { ...x, readAt: new Date().toISOString() } : x;

/** A write here that failed: the app's error copy, never silence. */
export const failedToast = (e: unknown) =>
  toast({ title: errorCopy(e, "Couldn't save that."), tone: "danger" });

export const useReadAll = () =>
  useEdit(
    () => api.send("POST", R.meInboxReadAll, undefined),
    (p) => ({ ...p, updates: p.updates.map(readNow) }),
    failedToast,
    { clearAllUnread: true },
  );

/** The browser's IANA zone, so "morning" is 08:00 where the person is (#2762). */
const laterBody = (
  until: "hour" | "morning",
): { until: "hour" | "morning"; timeZone?: string } => {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return timeZone ? { until, timeZone } : { until };
};

/** Put off: the server answers the deferred item, which joins Later. A failure puts the row back and says so. */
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
    { snoozeChanged: true },
  );
};

/**
 * When a snooze ends, as the server reckons it (inbox-bulk's presets),
 * on this browser's clock. Only for the row's place until the refetch.
 */
export function snoozeUntilEstimate(
  until: InboxSnoozeUntil,
  now = Date.now(),
): string {
  const at = new Date(now);
  const eight = (days: number) => {
    const t = new Date(at);
    t.setDate(t.getDate() + days);
    t.setHours(8, 0, 0, 0);
    return t.toISOString();
  };
  switch (until) {
    case "hour":
    case "1h":
      return new Date(now + 60 * 60_000).toISOString();
    case "4h":
      return new Date(now + 4 * 60 * 60_000).toISOString();
    case "tomorrow":
      return eight(1);
    case "morning":
      return at.getHours() < 8 ? eight(0) : eight(1);
    case "next_week":
      return eight((8 - at.getDay()) % 7 || 7);
    default:
      return until;
  }
}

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
    const { deltaNeeds } = editPages(qc, (p) => ({
      ...p,
      needsYou: p.needsYou.filter((x) => x.id !== id),
    }));
    const removedFromSearch = removeFromInboxSearch(
      qc,
      (item) => item.id === id,
    );
    if (deltaNeeds === 0 && removedFromSearch) {
      qc.setQueryData<Me>(qk.me, (cur) =>
        cur?.inbox
          ? {
              ...cur,
              inbox: {
                ...cur.inbox,
                needsYou: Math.max(0, cur.inbox.needsYou - 1),
              },
            }
          : cur,
      );
    }
    invalidateAllInbox(qc);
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
    onSuccess: (p, _v, ctx) => {
      qc.setQueryData(prefsKey, p);
      if (ctx?.prev?.interrupt !== p.interrupt) invalidateAllInbox(qc);
    },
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
 * Whether a role-proposal decision error means the proposal is already gone on
 * the server (answered elsewhere, expired, or deleted), so the card should
 * stay dismissed instead of rolling back.
 */
export function isTerminalRoleProposalError(e: unknown): boolean {
  if (!(e instanceof ApiClientError)) return false;
  if (e.status === 404) return true;
  if (e.status === 409) {
    const reason = (e.details as { reason?: unknown } | undefined)?.reason;
    return reason === "used" || reason === "expired";
  }
  return false;
}

export const roleProposalErrorKey = (id: string) =>
  ["bus", "role-proposal-error", id] as const;

/** Persisted non-terminal refusal/failure for a role card (survives rollback remounts). */
export function useRoleProposalError(id: string): unknown {
  const { data } = useQuery<unknown>({
    queryKey: roleProposalErrorKey(id),
    queryFn: () => null,
    enabled: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  return data ?? null;
}

function findCachedRoleSearchItem(
  qc: QueryClient,
  proposalId: string,
): InboxSearchItem | undefined {
  const itemId = `role:${proposalId}`;
  const entries = qc.getQueriesData<SearchResults>({
    queryKey: inboxSearchListsKey,
  });
  for (const [, data] of entries) {
    if (!data) continue;
    const pages = "pages" in data ? data.pages : [data];
    for (const page of pages) {
      for (const item of page.items) {
        if (item.id === itemId || item.role?.proposalId === proposalId) {
          return item;
        }
      }
      for (const group of page.groups ?? []) {
        for (const item of group.items) {
          if (item.id === itemId || item.role?.proposalId === proposalId) {
            return item;
          }
        }
      }
    }
  }
  return undefined;
}

function commitRoleProposalRemoval(
  qc: QueryClient,
  proposalId: string,
  res?: BusRoleProposalDecided,
) {
  for (const queryKey of [inboxKey, inboxSearchListsKey, qk.me, qk.busRoles]) {
    void qc.cancelQueries({
      queryKey,
      exact: queryKey === qk.me,
      predicate: (q) => q.state.data !== undefined,
    });
  }
  const itemId = `role:${proposalId}`;
  const { deltaNeeds } = editPages(qc, (p) => ({
    ...p,
    needsYou: p.needsYou.filter(
      (x) => x.id !== itemId && x.role?.proposalId !== proposalId,
    ),
    later: p.later.filter(
      (x) => x.id !== itemId && x.role?.proposalId !== proposalId,
    ),
  }));
  const removedFromSearch = removeFromInboxSearch(
    qc,
    (item) => item.id === itemId || item.role?.proposalId === proposalId,
  );
  let removedFromBusRoles = false;
  qc.setQueryData<BusRoles>(qk.busRoles, (cur) => {
    if (!cur) return cur;
    const hadProposal = cur.proposals.some((p) => p.id === proposalId);
    if (hadProposal) removedFromBusRoles = true;
    let roles = cur.roles;
    if (res?.role) {
      const updated = res.role;
      roles = roles.some((r) => r.id === updated.id)
        ? roles.map((r) => (r.id === updated.id ? updated : r))
        : [...roles, updated];
    } else if (
      res?.proposal.action === "clear" &&
      res.proposal.status === "applied" &&
      res.proposal.roleId
    ) {
      roles = roles.filter((r) => r.id !== res.proposal.roleId);
    }
    if (!hadProposal && roles === cur.roles) return cur;
    return {
      ...cur,
      roles,
      proposals: cur.proposals.filter((p) => p.id !== proposalId),
    };
  });
  if (deltaNeeds === 0 && (removedFromSearch || removedFromBusRoles)) {
    qc.setQueryData<Me>(qk.me, (cur) =>
      cur?.inbox
        ? {
            ...cur,
            inbox: {
              ...cur.inbox,
              needsYou: Math.max(0, cur.inbox.needsYou - 1),
            },
          }
        : cur,
    );
  }
}

/**
 * #3132 / #4835: the answer on a handover card (POST R.busRoleProposal).
 * Tracks pending proposal IDs in a QueryClient-scoped store so concurrent
 * refetches never resurrect an in-flight card or permit duplicate POSTs.
 * Optimistically filters pending proposals out of Inbox (SearchableInbox +
 * legacy), `/me` badge counts, and Agents > Roles; rolls back only the failed
 * proposal on non-terminal failure (network error or refusal other than
 * `409 used`/`expired` and `404`), preserving concurrent decisions. On any
 * settled outcome every inbox query and `qk.busRoles` refresh.
 */
export const useDecideRoleProposal = () => {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (v: { id: string; decision: "confirm" | "reject" }) => {
      if (!claimPendingRoleProposal(qc, v.id, v.decision)) {
        return undefined;
      }
      return api.send(
        "POST",
        R.busRoleProposal(v.id),
        { decision: v.decision },
        BusRoleProposalDecidedSchema,
      );
    },
    onMutate: (v) => {
      const searchItem = findCachedRoleSearchItem(qc, v.id);
      if (!tryBeginPendingRoleProposal(qc, v.id, v.decision, searchItem)) {
        return { duplicate: true as const };
      }
      qc.removeQueries({ queryKey: roleProposalErrorKey(v.id), exact: true });
      return { duplicate: false as const };
    },
    onSuccess: (res, v, ctx) => {
      if (ctx?.duplicate || !res) return;
      commitRoleProposalRemoval(qc, v.id, res);
      endPendingRoleProposal(qc, v.id);
    },
    onError: (e, v, ctx) => {
      if (ctx?.duplicate) return;
      if (isTerminalRoleProposalError(e)) {
        commitRoleProposalRemoval(qc, v.id);
      } else {
        qc.setQueryData(roleProposalErrorKey(v.id), e);
      }
      endPendingRoleProposal(qc, v.id);
    },
    onSettled: (_res, _err, v, ctx) => {
      if (ctx?.duplicate) return;
      endPendingRoleProposal(qc, v.id);
      invalidateAllInbox(qc);
      void qc.invalidateQueries({ queryKey: qk.busRoles });
    },
  });
};
