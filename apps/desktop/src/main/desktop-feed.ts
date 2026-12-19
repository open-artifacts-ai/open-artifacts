import { type DesktopFeedItem, DesktopFeedSchema, R } from "@oa/shared";
import { parseCanonicalArtifactUrl } from "./artifact-tab-match.ts";

export interface FeedAlert {
  title: string;
  body: string;
  open(): void;
  snooze(): void;
}
export type FeedFailure =
  | "network"
  | "invalid-json"
  | "invalid-feed"
  | "processing"
  | `http-${number}`;
export interface FeedHost {
  report?(failure: FeedFailure): void;
  notify(alert: FeedAlert): (() => void) | undefined;
  open(url: string, title: string): void;
  changed(): void;
}

export function notificationText(item: DesktopFeedItem) {
  const actor = item.actor.name;
  const page = item.artifact.title;
  return item.kind === "ask"
    ? { title: `${actor} needs your decision`, body: `${page}: ${item.text}` }
    : {
        title:
          actor +
          (item.kind === "reply" ? " replied on " : " mentioned you on ") +
          page,
        body: item.text,
      };
}

// Feed links are data, never authority to navigate. Keep the thread only
// when it points at the named artifact in the current workspace.
export function artifactUrl(origin: string, id: string, href = `/a/${id}`) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return;
  const url = URL.parse(href, origin);
  if (!url || url.origin !== origin || url.username || url.password) return;
  const canonical = parseCanonicalArtifactUrl(url.href);
  if (!canonical || canonical.origin !== origin || canonical.artifactId !== id)
    return;
  return url.href;
}

export function startDesktopFeed(
  origin: string,
  token: string,
  request: typeof fetch,
  host: FeedHost,
) {
  const abort = new AbortController();
  const asks = new Map<string, DesktopFeedItem>();
  const seen = new Set<string>();
  const alerts = new Map<string, () => void>();
  let cursor: string | undefined;
  let count = 0;
  let snoozedUntil = 0;
  let busy = false;
  function open(item: DesktopFeedItem) {
    const url = artifactUrl(origin, item.artifact.id, item.href);
    if (url && !abort.signal.aborted) host.open(url, item.artifact.title);
  }
  let failure: FeedFailure = "processing";
  async function read(since?: string) {
    const url = new URL(R.desktopFeed, origin);
    if (since) url.searchParams.set("since", since);
    failure = "network";
    const response = await request(url.href, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),
    });
    failure = `http-${response.status}`;
    if (response.status === 404) {
      if (!abort.signal.aborted) host.report?.(failure);
      return null;
    }
    if (!response.ok) throw new Error("Feed unavailable");
    failure = "invalid-json";
    const json = await response.json();
    failure = "invalid-feed";
    const data = DesktopFeedSchema.parse(json);
    failure = "processing";
    return data;
  }
  function clearFeed() {
    count = 0;
    asks.clear();
    cursor = undefined;
    for (const close of alerts.values()) close();
    alerts.clear();
    seen.clear();
  }
  async function poll() {
    if (busy || abort.signal.aborted) return;
    busy = true;
    try {
      const next = await read(cursor);
      if (abort.signal.aborted) return;
      if (!next) {
        clearFeed();
        host.changed();
        return;
      }
      const initial = cursor === undefined;
      // A delta does not identify answered asks. Reconcile against a snapshot
      // if the number of open rows no longer matches the server's total.
      const rows = new Map(asks);
      for (const item of next.items)
        if (item.kind === "ask") rows.set(item.id, item);
      const full = rows.size !== next.counts.asks ? await read() : undefined;
      if (abort.signal.aborted) return;
      if (full === null) {
        clearFeed();
        host.changed();
        return;
      }
      const feed = full ?? next;
      cursor = feed.cursor;
      count = feed.counts.asks;
      if (full) rows.clear();
      asks.clear();
      for (const item of feed.items) {
        if (item.kind === "ask") rows.set(item.id, item);
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        // Initial unread history populates the tray silently.
        if (
          initial ||
          feed.notifications?.interrupt === "none" ||
          (item.kind === "reply" &&
            feed.notifications?.interrupt === "mentions") ||
          Date.now() < snoozedUntil ||
          !artifactUrl(origin, item.artifact.id, item.href)
        )
          continue;
        const dismiss = host.notify({
          ...(feed.notifications?.lockScreenDetail === false
            ? {
                title: "Open Artifacts",
                body:
                  item.kind === "ask"
                    ? "New decision request"
                    : item.kind === "mention"
                      ? "New mention"
                      : "New reply",
              }
            : notificationText(item)),
          open: () => {
            if (alerts.has(item.id)) open(item);
          },
          snooze() {
            snoozedUntil = Date.now() + 3600000;
          },
        });
        if (dismiss) alerts.set(item.id, dismiss);
      }
      for (const [id, item] of rows)
        if (artifactUrl(origin, item.artifact.id, item.href))
          asks.set(id, item);
      for (const [id, close] of alerts)
        if (alerts.size > 64) {
          close();
          alerts.delete(id);
        }
      while (seen.size > 2048)
        seen.delete(seen.values().next().value as string);
      host.changed();
    } catch {
      if (!abort.signal.aborted) host.report?.(failure);
    } finally {
      busy = false;
    }
  }
  const timer = setInterval(poll, 30000);
  timer.unref();
  void poll();
  return {
    poll,
    get count() {
      return count;
    },
    decisions: () =>
      [...asks.values()]
        .reverse()
        .map((i) => ({ id: i.id, title: i.artifact.title, question: i.text })),
    select(id: string) {
      const item = asks.get(id);
      if (item) open(item);
    },
    stop() {
      clearInterval(timer);
      abort.abort();
      clearFeed();
    },
  };
}

export async function newDocument(
  origin: string,
  token: string,
  request: typeof fetch,
) {
  const response = await request(origin + R.artifacts, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ format: "doc", title: "Untitled", content: "" }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error("Could not create document");
  const { id } = (await response.json()) as { id: unknown };
  const url = typeof id === "string" && artifactUrl(origin, id);
  if (!url) throw new Error("Invalid document");
  return url;
}
