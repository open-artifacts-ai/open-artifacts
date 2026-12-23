// #5708 Slice 2, design 8XEtSP8EBb9fPXMf v1: Gmail-style "Select all matching".
import {
  INBOX_BULK_MATCH_MAX_ITEMS,
  INBOX_QUERY_TYPE_VALUES,
  type InboxBulkAction,
  type InboxBulkResponse,
  type InboxQueryTypeValue,
  type InboxSearchScope,
  parseInboxQuery,
} from "@oa/shared";
import { type ReactNode, type Ref, useEffect, useRef, useState } from "react";
import { ApiClientError } from "../api/client";
import { isDecisionSearch } from "./searchModel";

/** Every row matching the view, minus the ones unticked since. */
export type MatchSelection = {
  /** The exact total this selection was made against. */
  total: number;
  excluded: ReadonlySet<string>;
};

const fmt = (n: number) => n.toLocaleString("en-US");

const SCOPE_KINDS: Record<InboxSearchScope, readonly InboxQueryTypeValue[]> = {
  all: INBOX_QUERY_TYPE_VALUES,
  needs_you: ["ask", "request", "role"],
  updates: ["mention", "reply", "comment", "share"],
  decisions: ["ask"],
};
const DONE_KINDS: InboxQueryTypeValue[] = [
  "mention",
  "reply",
  "comment",
  "share",
];
const SNOOZE_KINDS: InboxQueryTypeValue[] = ["ask", "request"];

/**
 * What "every match" allows. The view decides, not the rows on this page,
 * which say nothing about the pages not loaded.
 */
export function matchActions(q: string, scope: InboxSearchScope) {
  const { filters } = parseInboxQuery(q);
  const closed = isDecisionSearch(q) || filters.is.includes("done");
  const kinds = SCOPE_KINDS[scope].filter(
    (k) =>
      (!filters.type.length || filters.type.includes(k)) &&
      !filters.notType.includes(k),
  );
  return {
    done: !closed && kinds.some((k) => DONE_KINDS.includes(k)),
    snooze: !closed && kinds.some((k) => SNOOZE_KINDS.includes(k)),
  };
}

/** Whether acted-on rows drop out, so a second pass reaches new ones. */
function leavesView(action: InboxBulkAction, q: string) {
  const { is, notIs } = parseInboxQuery(q).filters;
  if (action === "done") return true;
  if (action === "snooze") return !is.includes("snoozed");
  if (action === "read") return is.includes("unread") || notIs.includes("read");
  return action === "unread" && is.includes("done");
}

/** What the design calls the rows: results for a search, else by tab. */
export function matchNoun(q: string, scope: InboxSearchScope) {
  if (q.trim()) return "results";
  return scope === "updates" ? "updates" : "items";
}

export function MatchBanner({
  total,
  pageCount,
  excluded,
  noun,
  onSelectAll,
  onClear,
  clearRef,
}: {
  total: number;
  /** Rows ticked on this page, for the offer. */
  pageCount: number;
  /** Null while this is still a page selection. */
  excluded: number | null;
  noun: string;
  onSelectAll: () => void;
  onClear: () => void;
  clearRef: Ref<HTMLButtonElement>;
}) {
  return (
    <div
      className="oa-ib-match-banner"
      role="status"
      data-inbox-match-banner=""
    >
      {excluded === null
        ? pageCount === 1
          ? `1 ${noun.slice(0, -1)} on this page is selected.`
          : `All ${fmt(pageCount)} ${noun} on this page are selected.`
        : excluded === 0
          ? `All ${fmt(total)} ${noun} matching this view are selected.`
          : `${fmt(total - excluded)} of ${fmt(total)} ${noun} selected. ${fmt(excluded)} excluded.`}{" "}
      {excluded === null ? (
        <button
          type="button"
          className="oa-ib-match-link"
          onClick={onSelectAll}
        >
          {`Select all ${fmt(total)} ${noun} matching this view`}
        </button>
      ) : (
        <button
          ref={clearRef}
          type="button"
          className="oa-ib-match-link"
          onClick={onClear}
        >
          Clear selection
        </button>
      )}
      {excluded !== null && total - excluded > INBOX_BULK_MATCH_MAX_ITEMS && (
        <span className="oa-ib-match-cap">
          Only the newest {INBOX_BULK_MATCH_MAX_ITEMS} selected items will be
          processed.
        </span>
      )}
    </div>
  );
}

export const matchProgress = (count: number) => {
  const n = Math.min(count, INBOX_BULK_MATCH_MAX_ITEMS);
  return `Updating ${fmt(n)} ${n === 1 ? "item" : "items"}…`;
};

/** The result line, and whether "Select all again" would reach new rows. */
export function matchResult(res: InboxBulkResponse, q: string) {
  const parts = [`${fmt(res.updated)} updated`];
  if (res.skipped) parts.push(`${fmt(res.skipped)} skipped`);
  if (!res.remaining) return { message: parts.join(" · "), again: false };
  parts.push(`${fmt(res.remaining)} not reached`);
  const leaves = leavesView(res.action, q);
  const hint =
    res.action === "read" && !leaves
      ? " Filter by Unread to reach older updates."
      : "";
  return {
    message: `${parts.join(" · ")}.${hint}`,
    again: leaves && res.updated > 0,
  };
}

/** What a recovery did, from the counts the server confirmed. */
export function recoveryResult(
  action: "done" | "unread" | "unsnooze",
  updated: number,
  skipped: number,
) {
  if (action !== "unread" && !skipped) return "Changes undone.";
  const verb = action === "unread" ? "reopened as unread" : "undone";
  const rest = skipped ? ` · ${fmt(skipped)} skipped` : "";
  return `${fmt(updated)} ${verb}${rest}.`;
}

/**
 * On a phone, keeps a match notice in view once its place in the page has
 * scrolled off. The slot holds that place while the notice is pinned.
 */
export function NoticeSlot({
  pin,
  children,
}: {
  pin: boolean;
  children: ReactNode;
}) {
  const slot = useRef<HTMLDivElement>(null);
  const [held, setHeld] = useState<number | null>(null);
  useEffect(() => {
    const el = slot.current;
    if (!pin || !el || typeof IntersectionObserver !== "function") {
      setHeld(null);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        setHeld(entry && !entry.isIntersecting ? el.offsetHeight : null);
      },
      // The sticky app header covers the top of the viewport.
      { rootMargin: "-56px 0px 0px 0px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [pin]);
  const pinned = pin && held !== null;
  return (
    <div
      ref={slot}
      className="oa-ib-notice-slot"
      data-pinned={pinned || undefined}
      style={pinned ? { height: held } : undefined}
    >
      {children}
    </div>
  );
}

/**
 * The action that puts a match write back. Read has none: the server's
 * "unread" only restores Done rows.
 */
export function inverseAction(action: InboxBulkAction) {
  if (action === "done") return "unread";
  if (action === "unread") return "done";
  if (action === "snooze") return "unsnooze";
  return null;
}

/** A 4xx is a refusal. Anything else may or may not have been applied. */
export const isRefusal = (err: unknown): err is ApiClientError =>
  err instanceof ApiClientError && err.status >= 400 && err.status < 500;

export const refusalMessage = (err: ApiClientError) =>
  `${err.status === 429 ? err.message : "Couldn’t apply changes."} Your selection is restored.`;
