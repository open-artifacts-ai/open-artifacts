// #4270: the desktop app's feed. What the For you inbox already tells the
// caller, as the app needs it for native notifications and the tray: the open
// Ask cards addressed to them, and the unread replies and @-mentions an agent
// wrote to them, with a cursor that returns only what was not sent before. It
// adds no rule of its own: who hears of what is the inbox's (inbox-items.ts).
import {
  type CommentAuthor,
  DESKTOP_FEED_CURSOR_MAX,
  type DesktopFeed,
  type DesktopFeedItem,
  type InboxItem,
  viewerPath,
} from "@oa/shared";
import { capOfCaller } from "../auth/authz.js";
import { capsReads, isGuestRole } from "../auth/policy.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import {
  type RequestCaller,
  readAgentInboxItems,
} from "../page-reads/index.js";
import type { StoredActor } from "../runtime/comments-store.js";
import { askerFaces, type CommentViewer } from "./comments.js";
import { needsYou, needsYouCount } from "./inbox.js";
import { getPrefs, pauseState, quietState } from "./notification-prefs.js";

type Me = Extract<RequestCaller, { kind: "user" }>;

/**
 * How far back a cursor reaches. An item is dated when its comment was
 * written and its row lands a moment later (after the response), so a read in
 * between would miss it for good if the cursor were a bare time. Instead each
 * read goes back this far and leaves out the ids the cursor names.
 */
export const DESKTOP_FEED_OVERLAP_MS = 120_000;
/** The most ids a cursor names; over it the window shrinks to the newest. */
const CURSOR_IDS_MAX = 100;
/** Unread agent replies and mentions sent for one cursor (the newest). */
const AGENT_ITEMS_MAX = 200;

/** `f`: items dated at or after this (ms) are in reach. `i`: the ids of those already sent. */
type Cursor = { f: number; i: string[] };

const b64url = (s: string): string =>
  btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const encodeCursor = (c: Cursor): string => b64url(JSON.stringify(c));

function decodeCursor(s: string): Cursor {
  try {
    if (s.length <= DESKTOP_FEED_CURSOR_MAX && /^[A-Za-z0-9_-]+$/.test(s)) {
      const c = JSON.parse(atob(s.replace(/-/g, "+").replace(/_/g, "/"))) as {
        f?: unknown;
        i?: unknown;
      } | null;
      if (
        c !== null &&
        typeof c === "object" &&
        typeof c.f === "number" &&
        Number.isSafeInteger(c.f) &&
        c.f >= 0 &&
        Array.isArray(c.i) &&
        c.i.length <= CURSOR_IDS_MAX &&
        c.i.every((x) => typeof x === "string" && x.length <= 64)
      )
        return { f: c.f, i: c.i as string[] };
    }
  } catch {
    // falls through
  }
  throw new ApiError("bad_request", "Invalid cursor");
}

/** An ask's question: the inbox item's text without its "{name} asks: " lead. */
const questionOf = (i: InboxItem): string => {
  const lead = `${i.actor?.name ?? ""} asks: `;
  return i.actor && i.text.startsWith(lead)
    ? i.text.slice(lead.length)
    : i.text;
};

type Dated = { item: DesktopFeedItem; at: number };

const byAge = (a: Dated, b: Dated): number =>
  a.at - b.at || (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0);

/**
 * The feed for `caller`. `since` is the cursor of an earlier answer; without
 * it the answer is everything that waits now. `now` is the read's time.
 */
export async function desktopFeedOf(
  env: Env,
  caller: Me,
  since: string | undefined,
  opts?: { excludeMemory?: boolean },
  now = Date.now(),
): Promise<DesktopFeed> {
  const at = since === undefined ? null : decodeCursor(since);
  const [asks, shown, counts, prefs] = await Promise.all([
    // The app shows no "waiting" urgency, so the hub is not read.
    needsYou(env, caller, { ...opts, skipBus: true, activeOnly: true }, now),
    readAgentInboxItems(env, caller, {
      ...(at ? { from: at.f } : {}),
      limit: AGENT_ITEMS_MAX,
      ...(opts?.excludeMemory ? { excludeMemory: true } : {}),
    }),
    needsYouCount(env, caller, opts),
    getPrefs(env, caller.user.id),
  ]);

  const waiting: Dated[] = [];
  for (const i of asks) {
    if (!i.artifact || !i.actor) continue;
    waiting.push({
      at: Date.parse(i.createdAt),
      item: {
        id: i.id,
        kind: "ask",
        artifact: i.artifact,
        actor: i.actor,
        text: questionOf(i),
        href: i.href,
        createdAt: i.createdAt,
      },
    });
  }

  const viewer: CommentViewer = {
    userId: caller.user.id,
    short: null,
    guest: isGuestRole(caller.user.role),
    capped: capsReads(capOfCaller(caller)),
  };
  const faces = shown.length
    ? await askerFaces(
        env,
        viewer,
        shown.map((r) => JSON.parse(r.actor) as StoredActor),
        shown.map((r) => new Date(r.createdAt).toISOString()),
      )
    : [];
  const told: Dated[] = shown.map((r, n) => ({
    at: r.createdAt,
    item: {
      id: r.id,
      kind: r.kind === "mention" ? "mention" : "reply",
      artifact: { id: r.artifactId, title: r.title },
      actor: faces[n] as CommentAuthor,
      text: r.excerpt,
      href: r.threadId
        ? `${viewerPath(r.artifactId)}?thread=${encodeURIComponent(r.threadId)}`
        : viewerPath(r.artifactId),
      createdAt: new Date(r.createdAt).toISOString(),
    },
  }));

  const all = [...waiting, ...told].sort(byAge);
  const sent = at ? new Set(at.i) : null;
  const items = at
    ? all.filter((d) => d.at >= at.f && !sent?.has(d.item.id))
    : all;

  // The next read reaches back to `from`, less what this cursor names: every
  // item dated in that reach has now been sent, in this answer or before.
  let from = Math.max(now - DESKTOP_FEED_OVERLAP_MS, at?.f ?? 0);
  let recent = all.filter((d) => d.at >= from);
  if (recent.length > CURSOR_IDS_MAX) {
    // Advance past the last omitted timestamp, including ties. Otherwise
    // a burst sharing one millisecond would replay its oldest ids forever.
    const omitted = recent[recent.length - CURSOR_IDS_MAX - 1];
    if (omitted) from = omitted.at + 1;
    recent = recent.filter((d) => d.at >= from);
  }
  return {
    notifications: {
      interrupt:
        pauseState(prefs, now).paused || quietState(prefs, now).quiet
          ? "none"
          : prefs.interrupt,
      lockScreenDetail: prefs.lockScreenDetail,
    },
    items: items.map((d) => d.item),
    cursor: encodeCursor({ f: from, i: recent.map((d) => d.item.id) }),
    counts: { asks: waiting.length, needsYou: counts.needsYou },
  };
}
