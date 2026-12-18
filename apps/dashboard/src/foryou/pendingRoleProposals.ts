import type {
  BusRoles,
  InboxSearchItem,
  InboxSearchResponse,
  Me,
} from "@oa/shared";
import {
  type InfiniteData,
  type QueryClient,
  useQueryClient,
} from "@tanstack/react-query";
import { useCallback, useSyncExternalStore } from "react";
import type { List as Inbox } from "./contract";

export type PendingRoleProposal = {
  id: string;
  decision: "confirm" | "reject";
  /** True once mutationFn has claimed and dispatched the POST for this proposal. */
  started: boolean;
  /** Snapshot of the search item if known when clicked (used for truncated preset count queries). */
  searchItem?: InboxSearchItem;
};

type PendingStore = {
  entries: Map<string, PendingRoleProposal>;
  snapshot: ReadonlyMap<string, PendingRoleProposal>;
  listeners: Set<() => void>;
};

const EMPTY_PENDING: ReadonlyMap<string, PendingRoleProposal> = new Map();
const stores = new WeakMap<QueryClient, PendingStore>();

function getOrCreateStore(qc: QueryClient): PendingStore {
  let store = stores.get(qc);
  if (!store) {
    store = {
      entries: new Map(),
      snapshot: EMPTY_PENDING,
      listeners: new Set(),
    };
    stores.set(qc, store);
  }
  return store;
}

function publish(store: PendingStore) {
  store.snapshot =
    store.entries.size === 0 ? EMPTY_PENDING : new Map(store.entries);
  for (const listener of store.listeners) {
    listener();
  }
}

function subscribePendingRoleProposals(
  qc: QueryClient,
  listener: () => void,
): () => void {
  const store = getOrCreateStore(qc);
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

export function getPendingRoleProposals(
  qc: QueryClient,
): ReadonlyMap<string, PendingRoleProposal> {
  return stores.get(qc)?.snapshot ?? EMPTY_PENDING;
}

/**
 * Marks a proposal decision as in-flight for `qc`.
 * Returns `false` if this proposal already has a decision in flight (blocks duplicates).
 */
export function tryBeginPendingRoleProposal(
  qc: QueryClient,
  id: string,
  decision: "confirm" | "reject",
  searchItem?: InboxSearchItem,
): boolean {
  const store = getOrCreateStore(qc);
  if (store.entries.has(id)) return false;
  store.entries.set(id, { id, decision, started: false, searchItem });
  publish(store);
  return true;
}

/**
 * Claims the single in-flight POST for `id` inside `mutationFn`.
 * Returns `false` if a POST for `id` was already dispatched.
 */
export function claimPendingRoleProposal(
  qc: QueryClient,
  id: string,
  decision: "confirm" | "reject",
): boolean {
  const store = getOrCreateStore(qc);
  const existing = store.entries.get(id);
  if (!existing) {
    store.entries.set(id, { id, decision, started: true });
    publish(store);
    return true;
  }
  if (existing.started) return false;
  existing.started = true;
  return true;
}

/** Removes a settled proposal from the QueryClient-scoped pending set. */
export function endPendingRoleProposal(qc: QueryClient, id: string): boolean {
  const store = stores.get(qc);
  if (!store?.entries.delete(id)) return false;
  publish(store);
  return true;
}

/** Reactively subscribes to the QueryClient-scoped pending role proposals map. */
export function usePendingRoleProposals(): ReadonlyMap<
  string,
  PendingRoleProposal
> {
  const qc = useQueryClient();
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      subscribePendingRoleProposals(qc, onStoreChange),
    [qc],
  );
  const getSnapshot = useCallback(() => getPendingRoleProposals(qc), [qc]);
  return useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_PENDING);
}

/** True while a decision POST for `proposalId` is in flight (survives RoleCard remounts). */
export function useIsRoleProposalPending(proposalId: string): boolean {
  return usePendingRoleProposals().has(proposalId);
}

export function matchesSearchPreset(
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

export function editSearchPage(
  page: InboxSearchResponse,
  matches: (item: InboxSearchItem) => boolean,
  matchedItems: Map<string, InboxSearchItem>,
  opts?: { onlyCountOutsideWhenTruncated?: boolean },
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

  const shownCount = Math.max(
    page.items.length,
    page.groups?.reduce((n, g) => n + g.items.length, 0) ?? 0,
  );
  const canCountOutside =
    !opts?.onlyCountOutsideWhenTruncated || page.total > shownCount;
  if (canCountOutside) {
    for (const [id, item] of matchedItems) {
      if (removedIds.has(id)) continue;
      if (!matchesSearchPreset(page, item)) continue;
      recordRemoved(item);
    }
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

function isPendingRoleItem(
  item: { id: string; role?: { proposalId: string } | null },
  pending: ReadonlyMap<string, PendingRoleProposal>,
): boolean {
  if (item.role?.proposalId && pending.has(item.role.proposalId)) return true;
  if (item.id.startsWith("role:")) {
    return pending.has(item.id.slice("role:".length));
  }
  return false;
}

/** Filters in-flight role proposals out of a SearchableInbox page and its counts. */
export function filterInboxSearchResponse(
  page: InboxSearchResponse,
  pending: ReadonlyMap<string, PendingRoleProposal>,
): InboxSearchResponse {
  if (pending.size === 0) return page;
  const matchedItems = new Map<string, InboxSearchItem>();
  for (const entry of pending.values()) {
    if (entry.searchItem) {
      matchedItems.set(entry.searchItem.id, entry.searchItem);
    }
  }
  return editSearchPage(
    page,
    (item) => isPendingRoleItem(item, pending),
    matchedItems,
    { onlyCountOutsideWhenTruncated: true },
  );
}

/** Filters in-flight role proposals out of legacy /me/inbox pages and counts. */
export function filterLegacyInboxPages(
  data: InfiniteData<Inbox, string | null>,
  pending: ReadonlyMap<string, PendingRoleProposal>,
): InfiniteData<Inbox, string | null> {
  if (pending.size === 0) return data;
  let changed = false;
  const pages = data.pages.map((page, i) => {
    const needsYou = page.needsYou.filter(
      (x) => !isPendingRoleItem(x, pending),
    );
    const later = page.later.filter((x) => !isPendingRoleItem(x, pending));
    const removedNeeds = page.needsYou.length - needsYou.length;
    const removedLater = page.later.length - later.length;
    if (removedNeeds === 0 && removedLater === 0) return page;
    changed = true;
    return {
      ...page,
      needsYou,
      later,
      counts:
        i === 0 && removedNeeds > 0
          ? {
              ...page.counts,
              needsYou: Math.max(0, page.counts.needsYou - removedNeeds),
            }
          : page.counts,
    };
  });
  return changed ? { ...data, pages } : data;
}

/** Adjusts `/me` inbox badge count while role proposal decisions are in flight. */
export function filterMeInbox(
  me: Me,
  pending: ReadonlyMap<string, PendingRoleProposal>,
): Me {
  if (pending.size === 0 || !me.inbox) return me;
  return {
    ...me,
    inbox: {
      ...me.inbox,
      needsYou: Math.max(0, me.inbox.needsYou - pending.size),
    },
  };
}

/** Filters in-flight role proposals (and previews confirmed role changes) in Agents > Roles. */
export function filterBusRoles(
  data: BusRoles,
  pending: ReadonlyMap<string, PendingRoleProposal>,
): BusRoles {
  if (pending.size === 0) return data;
  let roles = data.roles;
  const proposals = data.proposals.filter((proposal) => {
    const entry = pending.get(proposal.id);
    if (!entry) return true;
    if (entry.decision === "confirm" && proposal.roleId) {
      if (proposal.action === "clear") {
        roles = roles.filter((r) => r.id !== proposal.roleId);
      } else if (proposal.agentId) {
        const nextAgentId = proposal.agentId;
        roles = roles.map((r) => {
          if (r.id !== proposal.roleId) return r;
          const { awayHolder: _away, ...rest } = r;
          return {
            ...rest,
            agentId: nextAgentId,
            holderName: proposal.agentName,
            vacant: false,
          };
        });
      }
    }
    return false;
  });
  if (proposals.length === data.proposals.length && roles === data.roles) {
    return data;
  }
  return { ...data, roles, proposals };
}
