import {
  compareInboxUnreadFirst,
  type InboxBulkBody,
  type InboxBulkResponse,
  type InboxSearchItem,
  type InboxSearchResponse,
  type Me,
} from "@oa/shared";
import type {
  InfiniteData,
  QueryClient,
  QueryKey,
} from "@tanstack/react-query";
import {
  inboxKey,
  invalidateAllInbox,
  snoozeUntilEstimate,
} from "../foryou/api";
import type { Item, List } from "../foryou/contract";
import { qk } from "./queries";

type Search = InboxSearchResponse;
type Results = Search | InfiniteData<Search>;
type Target = Item | InboxSearchItem;
type Batch = {
  ids: Set<string>;
  targets: Map<string, Target>;
  /** All unread cached update item IDs per thread key touched by this batch. */
  cachedUnreadByThread: Map<string, Set<string>>;
  action: InboxBulkBody["action"];
  at: string;
  reconciled?: boolean;
};

/** True when at least one cached unread update in `threadKey` survives this batch. */
function threadStillUnread(b: Batch, threadKey: string | null): boolean {
  if (!threadKey) return false;
  const unreadIds = b.cachedUnreadByThread.get(threadKey);
  if (!unreadIds) return false;
  for (const id of unreadIds) {
    if (!b.ids.has(id)) return true;
  }
  return false;
}

/** Thread key for thread-scoped updates so siblings across caches collapse to 1 badge unit. */
function updateThreadKey(item: Target): string | null {
  if (item.level !== "update" || !item.artifact?.id) return null;
  if (!["mention", "reply", "comment", "decision"].includes(item.kind))
    return null;
  try {
    const thread = new URL(
      item.href,
      typeof location !== "undefined" ? location.origin : "https://oa.local",
    ).searchParams.get("thread");
    return thread ? `${item.artifact.id}\0${thread}` : null;
  } catch {
    return null;
  }
}

// A preset badge has only one row, even when ten selected rows match it.
function matchesPreset(page: Search, item: Target) {
  if (page.scope === "needs_you" && item.level !== "needs_you") return false;
  if (page.scope === "updates" && item.level !== "update") return false;
  if (page.scope === "decisions" && item.kind !== "ask") return false;
  switch (page.parsed.raw.trim()) {
    case "":
    case "is:snoozed":
      return true;
    case "agent:live":
      return "agentState" in item && item.agentState === "live";
    case "type:ask agent:live":
      return (
        item.kind === "ask" &&
        "agentState" in item &&
        item.agentState === "live"
      );
    case "is:approval is:unread":
      return item.urgency === "approval" && !item.readAt;
    case "is:unread":
      return item.readAt === null;
    case "type:reply":
      return item.kind === "reply";
    case "type:mention":
      return item.kind === "mention";
    default:
      return false;
  }
}

function snoozed(item: Target) {
  return "snoozed" in item ? item.snoozed : !!item.later && !item.backFromLater;
}

function eligible(item: Target, action: Batch["action"]) {
  if (action === "withdraw")
    return (
      item.kind === "ask" && "canWithdraw" in item && item.canWithdraw === true
    );
  if (action === "mute_source") return false;
  if (action === "snooze" || action === "unsnooze")
    return (
      item.level === "needs_you" &&
      ["ask", "request"].includes(item.kind) &&
      (action === "snooze" || snoozed(item))
    );
  if (["ask", "request", "role", "machine_update"].includes(item.kind))
    return false;
  if (action === "unread") return !!item.doneAt;
  return !item.doneAt && (action === "done" || item.readAt === null);
}

function updateState<T extends Target>(item: T, b: Batch): T {
  if (b.action === "unread") return { ...item, readAt: null, doneAt: null };
  if (b.action === "done")
    return { ...item, readAt: item.readAt ?? b.at, doneAt: b.at };
  return { ...item, readAt: b.at };
}

function adjust(count: number, change: number) {
  return Math.max(0, count + change);
}

function counts<T extends List["counts"] & { openDecisions?: number }>(
  base: T,
  b: Batch,
): T {
  let needs = 0,
    unread = 0,
    decisions = 0;
  const seenUpdateGroups = new Set<string>();
  for (const [id, item] of b.targets) {
    if (!b.ids.has(id)) continue;
    if (item.level === "update") {
      if (item.kind === "away") continue;
      const threadKey = updateThreadKey(item);
      const groupKey = threadKey ?? id;
      if (seenUpdateGroups.has(groupKey)) continue;
      if (b.action === "unread") {
        seenUpdateGroups.add(groupKey);
        unread++;
      } else if (item.readAt === null && !item.doneAt) {
        if (threadStillUnread(b, threadKey)) continue;
        seenUpdateGroups.add(groupKey);
        unread--;
      }
    } else {
      const delta =
        b.action === "unsnooze" || b.action === "unread"
          ? 1
          : snoozed(item)
            ? 0
            : -1;
      needs += delta;
      if (item.kind === "ask") decisions += delta;
    }
  }
  return {
    ...base,
    needsYou: adjust(base.needsYou, needs),
    unreadUpdates: adjust(base.unreadUpdates, unread),
    ...(base.openDecisions === undefined
      ? {}
      : { openDecisions: adjust(base.openDecisions, decisions) }),
  };
}

function searchResults(data: Results, b: Batch): Results {
  const pages = "pages" in data ? data.pages : [data];
  const loaded = new Set(pages.flatMap((p) => p.items.map((i) => i.id)));
  function edit(page: Search): Search {
    const { is, notIs } = page.parsed.filters;
    const later = is.includes("snoozed");
    const unreadOnly = is.includes("unread") || notIs.includes("read");
    const archived = is.includes("done");
    const removed = new Set<string>();
    const added: InboxSearchItem[] = [];
    const seenUpdateThreads = new Set<string>();
    let live = 0,
      away = 0;
    // Process rows already loaded in this cache first so cross-cache siblings
    // from the same thread never double-decrement a preset's total.
    const orderedTargets = [...b.targets.entries()].sort(
      ([idA], [idB]) => Number(loaded.has(idB)) - Number(loaded.has(idA)),
    );
    for (const [id, item] of orderedTargets) {
      if (!b.ids.has(id)) continue;
      const present = loaded.has(id);
      const threadKey = updateThreadKey(item);
      if (!present && threadKey && seenUpdateThreads.has(threadKey)) continue;
      if (!present && !matchesPreset(page, item)) continue;
      if (threadKey) seenUpdateThreads.add(threadKey);
      let delta = 0;
      if (b.action === "snooze" || b.action === "unsnooze") {
        const toLater = b.action === "snooze";
        if (toLater !== later) {
          if (present || snoozed(item) === later) delta = -1;
        } else if (!present && snoozed(item) !== later) {
          delta = 1;
          if ("scope" in item && page.page === 1 && !page.groups)
            added.push(item);
        }
      } else if (item.level === "update") {
        // A receipt leaves active lists and type filters in place. Only
        // the Unread filter loses a row; Done and restore change lists.
        const removesFromView =
          (b.action === "read" && unreadOnly) ||
          (b.action === "done" && !archived) ||
          (b.action === "unread" && archived);
        if (removesFromView) {
          removed.add(id);
          // Only decrement total when no newer unread sibling keeps the thread active/unread.
          if (b.action === "unread" || !threadStillUnread(b, threadKey)) {
            delta = -1;
          }
        }
      } else if (present || later === snoozed(item)) delta = -1;
      if (delta < 0) removed.add(id);
      if ("liveBucket" in item && item.liveBucket === "away") away += delta;
      else live += delta;
    }
    const editRows = (items: InboxSearchItem[]) =>
      items
        .filter((i) => !removed.has(i.id))
        .map((i) => {
          if (!b.ids.has(i.id)) return i;
          if (b.action === "snooze") {
            const { backFromLater: _back, ...rest } = i;
            return {
              ...rest,
              snoozed: true,
              snoozedUntil: b.at,
              later: { until: b.at, used: true as const },
            };
          }
          if (b.action === "unsnooze") {
            const { later: _later, backFromLater: _back, ...rest } = i;
            return { ...rest, snoozed: false, snoozedUntil: null };
          }
          return updateState(i, b);
        });
    const split = page.splitLiveAway;
    const updated: Search = {
      ...page,
      total: adjust(page.total, live + away),
      items: editRows([...added, ...page.items]).slice(0, page.pageSize),
      ...(split
        ? {
            splitLiveAway: {
              ...split,
              liveCount: adjust(split.liveCount, live),
              awayCount: adjust(split.awayCount, away),
            },
          }
        : {}),
      ...(page.groups
        ? {
            groups: page.groups.flatMap((group) => {
              const items = editRows(group.items);
              return items.length
                ? [
                    {
                      ...group,
                      items,
                      count: items.length,
                      totalInGroup: adjust(
                        group.totalInGroup,
                        items.length - group.items.length,
                      ),
                    },
                  ]
                : [];
            }),
          }
        : {}),
    };
    // Unread first can change the leading row of a group as well as its
    // position among other groups. Use the same order before and after reload.
    if (page.scope === "updates" && page.sort === "unread") {
      if (updated.groups) {
        for (const group of updated.groups)
          group.items.sort(compareInboxUnreadFirst);
        updated.groups.sort((a, b) => {
          const first = a.items[0],
            second = b.items[0];
          return first && second ? compareInboxUnreadFirst(first, second) : 0;
        });
        updated.items = updated.groups.flatMap((group) => group.items);
      } else {
        updated.items.sort(compareInboxUnreadFirst);
      }
    }
    return updated;
  }
  return "pages" in data
    ? { ...data, pages: data.pages.map(edit) }
    : edit(data);
}

function legacy(data: InfiniteData<List>, b: Batch, unreadOnly: boolean) {
  return {
    ...data,
    pages: data.pages.map((page, index) => {
      const keep = (i: Item) => !b.ids.has(i.id);
      const needsYou = page.needsYou.filter(keep);
      const later = page.later.filter(keep);
      if (b.action === "snooze" || b.action === "unsnooze") {
        for (const item of [...page.needsYou, ...page.later]) {
          if (keep(item)) continue;
          const { backFromLater: _back, later: _later, ...rest } = item;
          if (b.action === "snooze")
            later.push({ ...rest, later: { until: b.at, used: true } });
          else needsYou.unshift(rest);
        }
        later.sort((a, c) =>
          (a.later?.until ?? "").localeCompare(c.later?.until ?? ""),
        );
      }
      const updates = page.updates.flatMap((i) =>
        keep(i)
          ? [i]
          : b.action === "done" || unreadOnly || i.kind === "away"
            ? []
            : [updateState(i, b)],
      );
      return {
        ...page,
        needsYou,
        later,
        updates,
        counts: index === 0 ? counts(page.counts, b) : page.counts,
      };
    }),
  };
}

// Keep the original order while concurrent batches settle in either order.
// Replaying only the surviving edits also avoids double-counting shared badges.
type PendingTriage = {
  pending: number;
  refresh: boolean;
  snooze: boolean;
  batches: Batch[];
  replay: Map<QueryKey | Target["level"], () => void>;
};
const pendingTriage = new WeakMap<QueryClient, PendingTriage>();

// A user can mark a row read and then finish it before the receipt settles.
// If the first write fails, Done still consumes the original unread badge.
function replayTriage(state: PendingTriage) {
  const prior = new Map<string, Target>();
  for (const batch of state.batches) {
    for (const [id, item] of batch.targets) {
      if (item.level !== "update") continue;
      const before = prior.get(id) ?? item;
      batch.targets.set(id, before);
      prior.set(id, batch.ids.has(id) ? updateState(before, batch) : before);
    }
  }
  for (const replay of state.replay.values()) replay();
}

// A just-snoozed selection may have left every cached page before Undo.
// A matchQuery write (#5708) names no rows, so `localIds` names the loaded ones.
export type TriageInput = InboxBulkBody & {
  undoItems?: InboxSearchItem[];
  localIds?: string[];
};

export function beginTriage(
  qc: QueryClient,
  lists: QueryKey,
  body: TriageInput,
  matches?: (item: Target) => boolean,
) {
  const state: PendingTriage = pendingTriage.get(qc) ?? {
    pending: 0,
    refresh: false,
    snooze: false,
    batches: [],
    replay: new Map(),
  };
  pendingTriage.set(qc, state);
  state.pending++;
  state.snooze ||=
    body.action === "snooze" ||
    body.action === "unsnooze" ||
    body.action === "withdraw";
  const wanted = new Set(body.itemIds ?? body.localIds);
  const targets = new Map<string, Target>();
  const primaryIds = new Set<string>();
  const siblingToPrimary = new Map<string, string>();
  const threadWatermarks = new Map<string, { atMs: number; id: string }>();
  const isThreadUpdateAction =
    body.action === "read" ||
    body.action === "done" ||
    body.action === "unread";
  function collect(items: Target[]) {
    for (const i of items) {
      if (
        (matches ? matches(i) : wanted.has(i.id)) &&
        eligible(i, body.action)
      ) {
        targets.set(i.id, i);
        primaryIds.add(i.id);
        if (!matches && isThreadUpdateAction) {
          const tk = updateThreadKey(i);
          if (tk) {
            const atMs = Date.parse(i.createdAt);
            const prev = threadWatermarks.get(tk);
            if (
              !prev ||
              atMs > prev.atMs ||
              (atMs === prev.atMs && i.id > prev.id)
            ) {
              threadWatermarks.set(tk, { atMs, id: i.id });
            }
          }
        }
      }
    }
  }
  function collectThreadSiblings(items: Target[]) {
    if (!threadWatermarks.size) return;
    for (const i of items) {
      if (targets.has(i.id) || !eligible(i, body.action)) continue;
      const tk = updateThreadKey(i);
      if (!tk) continue;
      const wm = threadWatermarks.get(tk);
      if (!wm) continue;
      const atMs = Date.parse(i.createdAt);
      if (atMs < wm.atMs || (atMs === wm.atMs && i.id <= wm.id)) {
        targets.set(i.id, i);
        siblingToPrimary.set(i.id, wm.id);
      }
    }
  }
  const b: Batch = {
    action: body.action,
    targets,
    cachedUnreadByThread: new Map(),
    ids: new Set(),
    at:
      body.action === "snooze"
        ? snoozeUntilEstimate(body.until)
        : new Date().toISOString(),
  };
  const first = state.batches.push(b) - 1;
  function stage<T>(
    key: QueryKey,
    base: T,
    apply: (data: T, batch: Batch) => T,
    write: (value: T) => void = (value) => qc.setQueryData(key, value),
    replayKey: QueryKey | Target["level"] = key,
  ) {
    if (!state.replay.has(replayKey)) {
      // A filter first opened during a write has its own starting point.
      state.replay.set(replayKey, () => {
        if (!qc.getQueryState(key)) return;
        const next = state.batches
          .slice(first)
          .reduce(
            (data, batch) => (batch.ids.size ? apply(data, batch) : data),
            base,
          );
        write(next);
      });
    }
    if (b.ids.size) write(apply(base, b));
  }
  const legacyLists = qc.getQueriesData<InfiniteData<List>>({
    queryKey: inboxKey,
  });
  const searches = qc.getQueriesData<Results>({ queryKey: lists });
  for (const [, data] of legacyLists) {
    for (const page of data?.pages ?? [])
      collect([...page.needsYou, ...page.later, ...page.updates]);
  }
  for (const [, data] of searches) {
    if (data)
      for (const page of "pages" in data ? data.pages : [data])
        collect(page.items);
  }
  if (threadWatermarks.size) {
    for (const [, data] of legacyLists) {
      for (const page of data?.pages ?? []) collectThreadSiblings(page.updates);
    }
    for (const [, data] of searches) {
      if (data)
        for (const page of "pages" in data ? data.pages : [data])
          collectThreadSiblings(page.items);
    }
  }
  if (body.action === "unsnooze" && body.undoItems) {
    for (const item of body.undoItems)
      if (wanted.has(item.id)) {
        targets.set(item.id, { ...item, snoozed: true });
        primaryIds.add(item.id);
      }
  }
  const touchedThreads = new Set<string>();
  for (const item of targets.values()) {
    const tk = updateThreadKey(item);
    if (tk) touchedThreads.add(tk);
  }
  if (touchedThreads.size) {
    const recordUnread = (items: Target[]) => {
      for (const i of items) {
        if (
          i.level !== "update" ||
          i.kind === "away" ||
          i.doneAt ||
          i.readAt !== null
        )
          continue;
        const tk = updateThreadKey(i);
        if (!tk || !touchedThreads.has(tk)) continue;
        let set = b.cachedUnreadByThread.get(tk);
        if (!set) {
          set = new Set();
          b.cachedUnreadByThread.set(tk, set);
        }
        set.add(i.id);
      }
    };
    for (const [, data] of legacyLists) {
      for (const page of data?.pages ?? []) recordUnread(page.updates);
    }
    for (const [, data] of searches) {
      if (data)
        for (const page of "pages" in data ? data.pages : [data])
          recordUnread(page.items);
    }
  }
  b.ids = new Set(targets.keys());
  // Page opens often have no matching cache entries. Leave pending refreshes alone.
  function cancelReads() {
    for (const queryKey of [lists, inboxKey, qk.me]) {
      void qc.cancelQueries({
        queryKey,
        exact: queryKey === qk.me,
        predicate: (q) => q.state.data !== undefined,
      });
    }
  }
  if (b.ids.size) cancelReads();
  for (const [key, data] of legacyLists) {
    if (data)
      stage(key, data, (current, batch) =>
        legacy(current, batch, key[1] === "unread"),
      );
  }
  for (const [key, data] of searches) {
    if (data) stage(key, data, searchResults);
  }
  const me = qc.getQueryData<Me>(qk.me);
  // Keep independent baselines: replaying a read receipt must not undo
  // an Ask answer, and replaying a snooze must not undo Mark all read.
  if (me?.inbox && targets.size) {
    const levels = new Set([...targets.values()].map((item) => item.level));
    for (const level of levels) {
      stage(
        qk.me,
        me.inbox,
        counts,
        (inbox) =>
          qc.setQueryData<Me>(qk.me, (current) => {
            if (!current?.inbox) return current;
            const next = { ...current.inbox };
            if (level === "update") next.unreadUpdates = inbox.unreadUpdates;
            else {
              next.needsYou = inbox.needsYou;
              if (inbox.openDecisions !== undefined)
                next.openDecisions = inbox.openDecisions;
            }
            return { ...current, inbox: next };
          }),
        level,
      );
    }
  }
  return {
    reconcile(result?: InboxBulkResponse) {
      if (!b.ids.size) return;
      let confirmedPrimaries = primaryIds.size;
      if (!result?.updated || result.updatedIds) {
        const keptPrimaries = new Set(
          result?.updatedIds?.filter((id) => primaryIds.has(id)),
        );
        confirmedPrimaries = keptPrimaries.size;
        const nextIds = new Set(keptPrimaries);
        for (const [sibId, primId] of siblingToPrimary) {
          if (keptPrimaries.has(primId)) nextIds.add(sibId);
        }
        b.ids = nextIds;
      }
      if (result?.updatedAt) b.at = result.updatedAt;
      const hasSurvivingUnread =
        Boolean(result?.updated) &&
        b.action !== "unread" &&
        [...b.ids].some((id) => {
          const item = targets.get(id);
          return item ? threadStillUnread(b, updateThreadKey(item)) : false;
        });
      b.reconciled =
        !hasSurvivingUnread &&
        (!result || result.updated === confirmedPrimaries) &&
        [...targets.values()].every(
          (item) => item.level === "update" && item.kind !== "away",
        );
      if (!b.reconciled && result?.updated && !result.updatedIds) return;
      // Focus or polling may have started another read since onMutate.
      cancelReads();
      replayTriage(state);
    },
    finish(refresh = true) {
      state.refresh ||= refresh || targets.size > 0;
      if (--state.pending) return;
      pendingTriage.delete(qc);
      if (!state.refresh) return;
      if (!state.batches.every((batch) => batch.reconciled)) {
        invalidateAllInbox(qc, state.snooze);
        return;
      }
      // Visible edits have been confirmed or rolled back. Refresh other filters
      // on their next visit, and only refill pages that have more rows.
      void qc.invalidateQueries({ queryKey: lists, refetchType: "none" });
      void qc.invalidateQueries({ queryKey: inboxKey, refetchType: "none" });
      void qc.invalidateQueries({ queryKey: ["inbox-search", "facets"] });
      void qc.refetchQueries({
        queryKey: lists,
        type: "active",
        predicate: (q) => {
          const data = q.state.data as Results | undefined;
          return (
            !!data && !("pages" in data) && (data.hasMore || data.page > 1)
          );
        },
      });
    },
  };
}
