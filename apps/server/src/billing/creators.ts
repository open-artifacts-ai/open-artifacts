import { type BillingUsage, BillingUsageSchema } from "@oa/shared";
import type { Env } from "../env.js";
import { installCache } from "../install-cache.js";
import { logInfo, logWarn } from "../log.js";
import { billingActive } from "./plan.js";
import {
  BillingUnavailableError,
  billingCall,
  USAGE_PATH,
} from "./transport.js";

// CREATOR: the person a bill counts. A user is a creator in a UTC calendar
// month when, during it, they (signed in, by any credential: a session, a
// PAT or an OAuth grant, so an agent counts for the person who owns it):
// - publish a version (a new artifact or a new version of one: publish,
//   publish_artifact, POST versions), or
// - write live data (set, update, delete, or the owner's reset) on an
//   artifact where they are an editor, manager or owner.
// Never counted: restoring a version, moving or transferring an artifact,
// renames and setting changes, thumbnails, per-viewer storage, a viewer's
// data write (viewers are free: a poll vote), and anonymous writes.
//
// Each counts once a month: creator_months (month, user_id), insert or
// ignore. The list behind each bill stays in that table and in billing's
// usage row. Ids are users.id (opaque, per install), never an email.

/** A UTC calendar month, YYYY-MM. */
export const monthOf = (ms: number): string =>
  new Date(ms).toISOString().slice(0, 7);

/** The month before `month` (YYYY-MM). */
export function previousMonth(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
}

/** The month after `month` (YYYY-MM). */
export function nextMonth(month: string): string {
  const [y, m] = month.split("-").map(Number) as [number, number];
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

const RECORD = `insert or ignore into creator_months (month, user_id, source, first_at)
  values (?1, ?2, ?3, ?4)`;

/**
 * The publish batch's creator row: inserted only once the version row
 * exists (the batch's guards may have written none). Hosted only; null
 * self-hosted.
 */
export function creatorStmt(
  env: Env,
  userId: string,
  artifactId: string,
  now: number,
  nativeDesign: number,
  manifest?: string,
): D1PreparedStatement | null {
  if (!billingActive(env)) return null;
  return env.DB.prepare(
    `insert or ignore into creator_months (month, user_id, source, first_at)
     select ?1, ?2, 'version', ?3
     where exists (select 1 from versions where artifact_id = ?4 and created_by = ?2
       and created_at = ?3 and native_design = ?5${manifest === undefined ? "" : " and manifest = ?6"})`,
  ).bind(
    monthOf(now),
    userId,
    now,
    artifactId,
    nativeDesign,
    ...(manifest === undefined ? [] : [manifest]),
  );
}

/** Already recorded in this isolate (month:user): skips the D1 write. */
const seenFor = installCache(() => new Set<string>());

/**
 * A live-data write by `userId` at editor level or above (CREATOR). Hosted
 * only. Never throws.
 */
export async function recordDataCreator(
  env: Env,
  userId: string,
  now: number,
): Promise<void> {
  if (!billingActive(env)) return;
  const month = monthOf(now);
  const key = `${month}:${userId}`;
  const seen = seenFor(env);
  if (seen.has(key)) return;
  try {
    await env.DB.prepare(RECORD).bind(month, userId, "data", now).run();
    if (seen.size > 10_000) seen.clear();
    seen.add(key);
  } catch (e) {
    logWarn("billing_creator_failed", e);
  }
}

/** Test seam: forget what this isolate recorded. */
export const forgetRecordedCreators = () => seenFor().clear();

/** The month's creators (opaque user ids), sorted. */
export async function creatorsOf(env: Env, month: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "select user_id as id from creator_months where month = ?1 order by user_id",
  )
    .bind(month)
    .all<{ id: string }>();
  return results.map((r) => r.id);
}

/** The month's creator count. */
export async function creatorCount(env: Env, month: string): Promise<number> {
  const r = await env.DB.prepare(
    "select count(*) as n from creator_months where month = ?1",
  )
    .bind(month)
    .first<{ n: number }>();
  return r?.n ?? 0;
}

/** settings key: the last month whose final report billing accepted. */
export const USAGE_SENT_KEY = "billing.usage.sent";
/**
 * settings key: months billing refused for good (billing's bad_month), comma-separated, oldest first, the last USAGE_SKIPPED_MAX kept.
 * USAGE_SENT_KEY moves past them, so they are never retried.
 */
export const USAGE_SKIPPED_KEY = "billing.usage.skipped";
const USAGE_SKIPPED_MAX = 24;
/**
 * settings key: the month of the first good /tier read (store.ts refreshPlan,
 * insert or ignore). The first usage report starts no earlier, so months from
 * before billing went live are never sent.
 */
export const LIVE_KEY = "billing.live";

/**
 * Signed POST /usage { install, month, creators, count, ts } for `month`.
 * Billing keeps the list (its usage row). Throws BillingUnavailableError.
 */
export async function sendUsage(
  env: Env,
  month: string,
  now: number,
): Promise<BillingUsage> {
  const creators = await creatorsOf(env, month);
  const raw = await billingCall(
    env,
    USAGE_PATH,
    { month, creators, count: creators.length },
    now,
  );
  const r = BillingUsageSchema.safeParse(raw);
  if (!r.success || r.data.month !== month)
    throw new BillingUnavailableError("bad_answer");
  logInfo("billing_usage", { month, count: r.data.count });
  return r.data;
}

/**
 * True only for billing's own `bad_month` (a 400 whose small JSON body says
 * so, read by billingCall). Other 400s (bad_body: a shape or version
 * mismatch; bad_creators, bad_count: can be a changed rule rather than this
 * month's data, #1820) may be true of every month, and a skip loses the month
 * for good, so they stop the tick and retry, as do 401/403, 404/405, 408, 409,
 * 410, 413, 429, the gate's own refusal, 5xx and network failures.
 */
function refusedForGood(e: unknown): e is BillingUnavailableError {
  return (
    e instanceof BillingUnavailableError &&
    e.why === "http_400" &&
    e.code === "bad_month"
  );
}

/**
 * Skips `month` for good: its record on the skipped list (deduped, last
 * USAGE_SKIPPED_MAX kept) and the sent pointer (forward only) in one batch.
 * Returns the list length when the month was newly added, else 0.
 */
async function skipMonth(env: Env, month: string): Promise<number> {
  const row = await env.DB.prepare("select value from settings where key = ?1")
    .bind(USAGE_SKIPPED_KEY)
    .first<{ value: string }>();
  const listed = row?.value ? row.value.split(",") : [];
  const added = !listed.includes(month);
  const months = (added ? [...listed, month] : listed).slice(
    -USAGE_SKIPPED_MAX,
  );
  await env.DB.batch([
    env.DB.prepare(
      `insert into settings (key, value) values (?1, ?2)
       on conflict (key) do update set value = excluded.value`,
    ).bind(USAGE_SKIPPED_KEY, months.join(",")),
    advanceSent(env, month),
  ]);
  return added ? months.length : 0;
}

/** The sent pointer, moved forward only. */
const advanceSent = (env: Env, month: string): D1PreparedStatement =>
  env.DB.prepare(
    `insert into settings (key, value) values (?1, ?2)
     on conflict (key) do update set value = excluded.value where settings.value < excluded.value`,
  ).bind(USAGE_SENT_KEY, month);

/** The most months one tick catches up (a stuck report never loops forever). */
const USAGE_CATCH_UP_MAX = 24;

/**
 * The scheduler tick's monthly report: every month after the last accepted
 * one (USAGE_SENT_KEY) up to the previous month, oldest first, each one's
 * final list. Billing's bad_month skips that month for good (USAGE_SKIPPED_KEY)
 * and ends the tick (at most one skip per tick; the next continues); any
 * other failure stops the tick and the next one retries from there. With nothing sent yet, from the oldest month with creators,
 * no earlier than the month billing first answered (LIVE_KEY).
 * Never throws.
 */
export async function usageTick(
  env: Env,
  now: number,
  maxMonths = USAGE_CATCH_UP_MAX,
): Promise<void> {
  if (
    !Number.isSafeInteger(maxMonths) ||
    maxMonths < 1 ||
    maxMonths > USAGE_CATCH_UP_MAX
  )
    throw new Error("invalid_usage_tick_limit");
  if (!billingActive(env)) return;
  const prev = previousMonth(monthOf(now));
  try {
    const sent = await env.DB.prepare(
      "select value from settings where key = ?1",
    )
      .bind(USAGE_SENT_KEY)
      .first<{ value: string }>();
    // After the last accepted month; with nothing ever sent, from the oldest
    // month that has creators (or just the previous month when none does).
    let from: string;
    if (sent) from = nextMonth(sent.value);
    else {
      // Billing not read yet: nothing to report to.
      const live = await env.DB.prepare(
        "select value from settings where key = ?1",
      )
        .bind(LIVE_KEY)
        .first<{ value: string }>();
      if (!live) return;
      const oldest = await env.DB.prepare(
        "select min(month) as m from creator_months where month <= ?1",
      )
        .bind(prev)
        .first<{ m: string | null }>();
      from = oldest?.m && oldest.m > live.value ? oldest.m : live.value;
    }
    const months: string[] = [];
    for (let m = from; m <= prev && months.length < maxMonths; m = nextMonth(m))
      months.push(m);
    for (const month of months) {
      try {
        await sendUsage(env, month, now);
      } catch (e) {
        if (!refusedForGood(e)) throw e;
        // Billing says this month itself is bad: skip it for good so later
        // months still go, and end the tick (one skip per tick, a breaker).
        // A second skipped month logs billing_usage_skipping (a log line a
        // Workers Logs alert can match; nothing raises an alert by itself).
        const count = await skipMonth(env, month);
        logWarn("billing_usage_skipped", undefined, { month, why: e.why });
        if (count >= 2) logWarn("billing_usage_skipping", undefined, { count });
        return;
      }
      await advanceSent(env, month).run();
    }
  } catch (e) {
    const why = e instanceof BillingUnavailableError ? e.why : "error";
    logWarn("billing_usage_failed", undefined, { why });
  }
}
