// #5708 Slice 2, design 8XEtSP8EBb9fPXMf v1: Gmail-style "Select all matching".
import {
  INBOX_BULK_MATCH_MAX_ITEMS,
  type InboxBulkAction,
  type InboxBulkResponse,
  type InboxSearchScope,
} from "@oa/shared";
import type { Ref } from "react";
import { ApiClientError } from "../api/client";

/** Every row matching the view, minus the ones unticked since. */
export type MatchSelection = {
  /** The exact total this selection was made against. */
  total: number;
  excluded: ReadonlySet<string>;
};

const fmt = (n: number) => n.toLocaleString("en-US");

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
    </div>
  );
}

export const matchProgress = (count: number) =>
  `Updating ${fmt(count)} ${count === 1 ? "item" : "items"}…`;

export function matchResult(res: InboxBulkResponse) {
  const parts = [`${fmt(res.updated)} updated`];
  if (res.skipped) parts.push(`${fmt(res.skipped)} skipped`);
  if (!res.remaining) return parts.join(" · ");
  parts.push(`${fmt(res.remaining)} not reached`);
  const cap = INBOX_BULK_MATCH_MAX_ITEMS;
  // Done and Snooze leave the view, so a second pass reaches new rows.
  // Read and unread rows stay, and the server takes the newest first again.
  const more =
    res.action === "done" || res.action === "snooze"
      ? `One action covers ${cap} items. Select all again for the rest.`
      : `One action covers the newest ${cap} items.`;
  return `${parts.join(" · ")}. ${more}`;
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
