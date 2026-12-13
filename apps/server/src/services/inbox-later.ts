// #2762 "Later": a Needs-you item put off. The rows hold (user, item id,
// until); the item itself is still the open ask or held request, so nothing
// here copies it. Never touches artifact_asks.

import type { Env } from "../env.js";
import { logWarn } from "../log.js";
import { pushOn } from "./web-push.js";
import { instantAt, wall } from "./zone-time.js";

/**
 * One hour ahead, or the next 08:00 on the person's clock in `zone` (an IANA
 * name; UTC when none is known): today's if still ahead, else tomorrow's.
 */
export function laterUntil(
  which: "hour" | "morning",
  now: number,
  zone = "UTC",
): number {
  if (which === "hour") return now + 60 * 60_000;
  const w = wall(now, zone);
  const today = instantAt(zone, w.y, w.mo, w.d, 8);
  if (today > now) return today;
  // Tomorrow's date by calendar arithmetic, then its 08:00 in the zone.
  const t = new Date(Date.UTC(w.y, w.mo - 1, w.d + 1));
  return instantAt(
    zone,
    t.getUTCFullYear(),
    t.getUTCMonth() + 1,
    t.getUTCDate(),
    8,
  );
}

/**
 * Human-readable time when the person will look at the snoozed item, on their
 * clock in `zone`: `"at 14:30"` (same day), `"tomorrow at 8:00"` (next calendar
 * day), or `"on Mon, Dec 14 at 8:00"` (any later date, adding the year when it
 * differs from `now`). Appends `" UTC"` when `zone === "UTC"`.
 */
export function laterWhen(until: number, now: number, zone = "UTC"): string {
  const u = wall(until, zone);
  const n = wall(now, zone);
  const clock = `${u.h}:${String(u.mi).padStart(2, "0")}`;
  const tzSuffix = zone === "UTC" ? " UTC" : "";
  const sameDay = u.y === n.y && u.mo === n.mo && u.d === n.d;
  if (sameDay) {
    return `at ${clock}${tzSuffix}`;
  }
  const tomorrow = new Date(Date.UTC(n.y, n.mo - 1, n.d + 1));
  const isTomorrow =
    u.y === tomorrow.getUTCFullYear() &&
    u.mo === tomorrow.getUTCMonth() + 1 &&
    u.d === tomorrow.getUTCDate();
  if (isTomorrow) {
    return `tomorrow at ${clock}${tzSuffix}`;
  }
  const targetDate = new Date(Date.UTC(u.y, u.mo - 1, u.d));
  const dateLabel = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(u.y !== n.y ? { year: "numeric" } : {}),
  }).format(targetDate);
  return `on ${dateLabel} at ${clock}${tzSuffix}`;
}

/** The person's put-off items: item id -> until (ms). */
export async function laterRows(
  env: Env,
  userId: string,
): Promise<Map<string, number>> {
  const { results } = await env.DB.prepare(
    "select item_id, until from inbox_later where user_id = ?",
  )
    .bind(userId)
    .all<{ item_id: string; until: number }>();
  return new Map(results.map((r) => [r.item_id, r.until]));
}

/** Set or replace a wake time without first bringing the item back. */
export async function recordLater(
  env: Env,
  userId: string,
  itemId: string,
  until: number,
  now: number,
): Promise<boolean> {
  return (await recordLaterBatch(env, userId, [itemId], until, now)).has(
    itemId,
  );
}

/** One atomic D1 batch (at most INBOX_BULK_MAX_ITEMS), one wake-up alarm. */
export async function recordLaterBatch(
  env: Env,
  userId: string,
  keys: readonly string[],
  until: number,
  now: number,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Set<string>> {
  if (!keys.length) return new Set();
  const insert = env.DB.prepare(
    `insert into inbox_later (user_id, item_id, until, used, created_at) values (?, ?, ?, 1, ?)
     on conflict(user_id, item_id) do update set until = excluded.until, created_at = excluded.created_at`,
  );
  const results = await env.DB.batch(
    keys.map((key) => insert.bind(userId, key, until, now)),
  );
  const changed = new Set(
    keys.filter((_, i) => (results[i]?.meta.changes ?? 0) > 0),
  );
  if (changed.size && pushOn(env)) {
    // A failed alarm must not report a committed write as a refusal.
    const schedule = async () => {
      try {
        await env.ARTIFACT_RUNTIME.getByName(`push:${userId}`).pushEvent(
          userId,
          undefined,
          until,
        );
      } catch (error) {
        logWarn("inbox_later_push_failed", error);
      }
    };
    if (ctx) ctx.waitUntil(schedule());
    else await schedule();
  }
  return changed;
}

/**
 * The daily sweep: rows whose item is gone (the ask closed or deleted, the
 * held request gone) go. One statement.
 */
export async function sweepInboxLater(env: Env, _now: number): Promise<number> {
  const r = await env.DB.prepare(
    `delete from inbox_later where
       (item_id like 'ask:%' and not exists (
          select 1 from artifact_asks a
           where a.comment_id = substr(inbox_later.item_id, 5)
             and a.addressee = inbox_later.user_id and a.open = 1))
       or (item_id like 'request:%' and not exists (
          select 1 from held_requests h
           where h.id = substr(inbox_later.item_id, 9)
             and h.receiver_id = inbox_later.user_id))
       or (item_id like 'mention:%' and not exists (
          select 1 from inbox_items i
           where i.id = substr(inbox_later.item_id, 9)
             and i.user_id = inbox_later.user_id and i.read_at is null))
       or (item_id not like 'ask:%' and item_id not like 'request:%' and item_id not like 'mention:%')`,
  ).run();
  return r.meta.changes ?? 0;
}
