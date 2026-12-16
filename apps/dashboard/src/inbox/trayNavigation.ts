import { type InboxSearchItem, viewerPath } from "@oa/shared";
import { safePath } from "../foryou/model";

export type TrayTarget = {
  id: string;
  v?: number;
  thread?: string;
  comment?: string;
};

export function resolveItemHref(item: InboxSearchItem): string {
  return (
    safePath(item.href) ?? (item.artifact ? viewerPath(item.artifact.id) : "/")
  );
}

function target(
  id: string | null,
  params: URLSearchParams,
  version?: string | null,
): TrayTarget | null {
  if (!id || !/^[\w-]+$/.test(id)) return null;
  const v = version ? Number(version) : undefined;
  if (v !== undefined && (!Number.isSafeInteger(v) || v < 1)) return null;
  return {
    id,
    v,
    thread: params.get("thread") || undefined,
    comment: params.get("comment") || undefined,
  };
}

export function trayTarget(search: string) {
  const params = new URLSearchParams(search);
  return target(params.get("open"), params, params.get("openVersion"));
}

// The resolved notification URL owns both IDs. A role handoff, machine
// update, or other non-Viewer destination keeps its existing behavior.
export function rowTarget(item: InboxSearchItem) {
  if (item.kind === "role" && item.role) return null;
  const href = resolveItemHref(item);
  const match = /^\/a\/([\w-]+)(?:\/v\/(\d+))?\/?(?:\?|$)/.exec(href);
  return match?.[1]
    ? target(match[1], new URL(href, location.origin).searchParams, match[2])
    : null;
}

function setFocus(params: URLSearchParams, next?: TrayTarget) {
  params.delete("thread");
  params.delete("comment");
  if (next?.thread) params.set("thread", next.thread);
  if (next?.comment) params.set("comment", next.comment);
  return params.size ? `?${params}` : "";
}

export function inboxHref(search: string, next?: TrayTarget) {
  const params = new URLSearchParams(search);
  if (next) params.set("open", next.id);
  else params.delete("open");
  if (next?.v) params.set("openVersion", String(next.v));
  else params.delete("openVersion");
  return `/inbox${setFocus(params, next)}`;
}

export function fullPageHref(next: TrayTarget) {
  return viewerPath(next.id, next.v) + setFocus(new URLSearchParams(), next);
}

export function trayQueue(rows: readonly InboxSearchItem[]) {
  return rows.flatMap((item) => {
    const to = rowTarget(item);
    return to ? [{ ...to, row: item.id, title: item.artifact?.title }] : [];
  });
}
