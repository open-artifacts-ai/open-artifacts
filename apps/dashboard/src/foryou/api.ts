/**
 * For you's client (#2512) on OA Backend's inbox contract (R.meInbox*;
 * items read one at a time, ./contract). The bell reads Me.inbox; the list loads when it opens, and
 * Updates page on with `cursor` ("Show more").
 */
import {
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

export const inboxKey = ["inbox"] as const;
export const inboxUnreadKey = ["inbox", "unread"] as const;
const inboxSearchListsKey = ["inbox-search", "list"] as const;
const inboxSearchFacetsKey = ["inbox-search", "facets"] as const;
/** How often the bell's counts (and an open list) refresh while the tab is visible. */
export const INBOX_REFRESH_MS = 60_000;

type Pages = InfiniteData<Inbox, string | null>;
type SearchResults = InboxSearchResponse | InfiniteData<InboxSearchResponse>;

function matchesSearchPreset(
  page: InboxSearchResponse,
  item: InboxSearchItem,
): boolean {
  if (page.scope === "needs_you" && item.level !== "needs_you") return false;
  if (page.scope === "updates" && item.level !== "update") return false;
  if (page.scope === "decisions" && item.kind !== "ask") return false;
  switch (page.parsed.raw.trim()) {
    case "":
      return !item.snoozed;
    case "is:snoozed":
      return item.snoozed;
    case "agent:live":
      return !item.snoozed && item.agentState === "live";
    case "type:ask agent:live":
      return !item.snoozed && item.kind === "ask" && item.agentState === "live";
    case "is:approval is:unread":
      return !item.snoozed && item.urgency === "approval" && !item.readAt;
    case "is:unread":
      return item.readAt === null;
    default:
      return false;
  }
}

function editSearchPage(
  page: InboxSearchResponse,
  matches: (item: InboxSearchItem) => boolean,
  matchedItems: Map<string, InboxSearchItem>,
): InboxSearchResponse {
  let removedLive = 0;
  let removedAway = 0;
  const removedIds = new Set<string>();

  const recordRemoved = (item: InboxSearchItem) => {
    if (removedIds.has(item.id)) return;
    removedIds.add(item.id);
    if (item.liveBucket === "away") removedAway++;
    else removedLive++;
  };

  const items = page.items.filter((item) => {
    if (!matches(item)) return true;
    recordRemoved(item);
    return false;
  });

  const groups = page.groups?.flatMap((group) => {
    const nextItems = group.items.filter((item) => {
      if (!matches(item)) return true;
      recordRemoved(item);
      return false;
    });
    if (nextItems.length === 0) return [];
    const diff = group.items.length - nextItems.length;
    if (diff === 0) return [group];
    return [
      {
        ...group,
        items: nextItems,
        count: nextItems.length,
        totalInGroup: Math.max(0, group.totalInGroup - diff),
      },
    ];
  });

  for (const [id, item] of matchedItems) {
    if (removedIds.has(id)) continue;
    if (!matchesSearchPreset(page, item)) continue;
    recordRemoved(item);
  }

  const removed = removedLive + removedAway;
  if (removed === 0) return page;

  const split = page.splitLiveAway;
  return {
    ...page,
    total: Math.max(0, page.total - removed),
    items,
    ...(split
      ? {
          splitLiveAway: {
            ...split,
            liveCount: Math.max(0, split.liveCount - removedLive),
            awayCount: Math.max(0, split.awayCount - removedAway),
          },
        }
      : {}),
    ...(groups ? { groups } : {}),
  };
}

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

/**
 * #3132 / #4835: the answer on a handover card (POST R.busRoleProposal).
 * Optimistically removes the proposal from Inbox (SearchableInbox + legacy)
 * and Agents > Roles at once; rolls back only on non-terminal failure (network
 * error or refusal other than `409 used`/`expired` and `404`). On any outcome
 * every inbox query (lists, facets, legacy, `/me`) and `qk.busRoles` refresh.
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
    onMutate: (v) => {
      qc.removeQueries({ queryKey: roleProposalErrorKey(v.id), exact: true });
      for (const queryKey of [
        inboxKey,
        inboxSearchListsKey,
        qk.me,
        qk.busRoles,
      ]) {
        void qc.cancelQueries({
          queryKey,
          exact: queryKey === qk.me,
          predicate: (q) => q.state.data !== undefined,
        });
      }
      const prevInbox = qc.getQueriesData<Pages>({ queryKey: inboxKey });
      const prevSearch = qc.getQueriesData<SearchResults>({
        queryKey: inboxSearchListsKey,
      });
      const prevMe = qc.getQueryData<Me>(qk.me);
      const prevBusRoles = qc.getQueryData<BusRoles>(qk.busRoles);

      const itemId = `role:${v.id}`;
      const { deltaNeeds } = editPages(qc, (p) => ({
        ...p,
        needsYou: p.needsYou.filter((x) => x.id !== itemId),
        later: p.later.filter((x) => x.id !== itemId),
      }));
      const removedFromSearch = removeFromInboxSearch(
        qc,
        (item) => item.id === itemId || item.role?.proposalId === v.id,
      );
      let removedFromBusRoles = false;
      if (prevBusRoles) {
        const proposal = prevBusRoles.proposals.find((p) => p.id === v.id);
        if (proposal) {
          removedFromBusRoles = true;
          let roles = prevBusRoles.roles;
          if (v.decision === "confirm" && proposal.roleId) {
            if (proposal.action === "clear") {
              roles = roles.filter((r) => r.id !== proposal.roleId);
            } else if (proposal.agentId) {
              roles = roles.map((r) => {
                if (r.id !== proposal.roleId) return r;
                const { awayHolder: _away, ...rest } = r;
                return {
                  ...rest,
                  agentId: proposal.agentId,
                  holderName: proposal.agentName,
                  vacant: false,
                };
              });
            }
          }
          qc.setQueryData<BusRoles>(qk.busRoles, {
            ...prevBusRoles,
            roles,
            proposals: prevBusRoles.proposals.filter((p) => p.id !== v.id),
          });
        }
      }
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
      return { prevInbox, prevSearch, prevMe, prevBusRoles };
    },
    onSuccess: (res) => {
      if (!res) return;
      qc.setQueryData<BusRoles>(qk.busRoles, (cur) => {
        if (!cur) return cur;
        let roles = cur.roles;
        if (res.role) {
          const updated = res.role;
          roles = roles.some((r) => r.id === updated.id)
            ? roles.map((r) => (r.id === updated.id ? updated : r))
            : [...roles, updated];
        } else if (
          res.proposal.action === "clear" &&
          res.proposal.status === "applied" &&
          res.proposal.roleId
        ) {
          roles = roles.filter((r) => r.id !== res.proposal.roleId);
        }
        return {
          ...cur,
          roles,
          proposals: cur.proposals.filter((p) => p.id !== res.proposal.id),
        };
      });
    },
    onError: (e, v, ctx) => {
      if (isTerminalRoleProposalError(e)) return;
      if (ctx?.prevInbox) {
        for (const [key, data] of ctx.prevInbox) qc.setQueryData(key, data);
      }
      if (ctx?.prevSearch) {
        for (const [key, data] of ctx.prevSearch) qc.setQueryData(key, data);
      }
      if (ctx?.prevMe !== undefined) qc.setQueryData(qk.me, ctx.prevMe);
      if (ctx?.prevBusRoles !== undefined)
        qc.setQueryData(qk.busRoles, ctx.prevBusRoles);
      qc.setQueryData(roleProposalErrorKey(v.id), e);
    },
    onSettled: () => {
      invalidateAllInbox(qc);
      void qc.invalidateQueries({ queryKey: qk.busRoles });
    },
  });
};
