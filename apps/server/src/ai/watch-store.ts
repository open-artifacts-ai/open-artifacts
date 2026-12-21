import { MICRO_USD_PER_AI_CREDIT, newId, WatchChoiceSchema } from "@oa/shared";
import { z } from "zod";
import { stmt } from "../db/stmt.js";
import { ApiError } from "../http/errors.js";

export const MAX_ACTIVE_WATCHES = 5;
export const MAX_PENDING_EVENTS = 3;
export const WATCH_COOLDOWN_MS = 120000;
const key = z.string().min(1).max(128);
export const NewWatch = z.strictObject({
  operation: key,
  destination: key,
  thread: key,
  request: key,
  source: z.string().min(1).max(256),
  ...WatchChoiceSchema.shape,
});
export type WatchInput = z.infer<typeof NewWatch>;
export type WatchState =
  | "watching"
  | "stopped"
  | "expired"
  | "cap"
  | "access"
  | "failed"
  | "unavailable";
export type Watch = Omit<WatchInput, "hours" | "credits"> & {
  id: string;
  owner: string;
  created: number;
  expires: number;
  state: WatchState;
  cap: number;
  used: number;
  reserved: number;
  running: string | null;
  started: number | null;
};

// Both Settings and the Inbox use the same owner limit and duplicate checks.
// The one-use Inbox path adds its decision predicate in the write statement.
export function prepareWatchInsert(
  db: D1Database,
  owner: string,
  input: WatchInput,
  now: number,
  id: string,
  guard: { sql: string; params: unknown[] } = { sql: "1", params: [] },
) {
  const {
    operation,
    destination,
    thread,
    request,
    source,
    event,
    hours,
    credits,
  } = input;
  const cap = credits * MICRO_USD_PER_AI_CREDIT;
  const duration = hours * 3600000;
  return stmt(
    db,
    `insert into assistant_watches
    (id,owner,operation,destination,thread,request,source,event,created,expires,cap)
    select ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11 from users
    where id=?2 and status='active' and role!='guest' and erased_at is null
    and restricted_manual=0 and restricted_sync=0
    and (select count(*) from assistant_watches w where w.owner=?2 and w.state='watching' and w.expires>?9) < ?12
    and not exists(select 1 from assistant_watches w where w.owner=?2 and w.state='watching'
      and w.expires>?9 and w.destination=?4 and w.thread=?5 and w.source=?7 and w.event=?8)
    and (${guard.sql}) on conflict(owner,operation) do nothing returning *`,
  ).bind(
    id,
    owner,
    operation,
    destination,
    thread,
    request,
    source,
    event,
    now,
    now + duration,
    cap,
    MAX_ACTIVE_WATCHES,
    ...guard.params,
  );
}

// Caller verifies source, task and destination before inserting. Never store
// page titles, comment bodies, PR text, model output or permission snapshots.
export async function insertWatch(
  db: D1Database,
  owner: string,
  raw: WatchInput,
  now: number,
) {
  const input = NewWatch.parse(raw);
  const created = await prepareWatchInsert(
    db,
    owner,
    input,
    now,
    newId(),
  ).first<Watch>();
  const {
    operation,
    destination,
    thread,
    request,
    source,
    event,
    hours,
    credits,
  } = input;
  const duration = hours * 3600000;
  const cap = credits * MICRO_USD_PER_AI_CREDIT;
  if (created) return created;
  const prior = await stmt(
    db,
    "select * from assistant_watches where owner=? and operation=?",
  )
    .bind(owner, operation)
    .first<Watch>();
  if (!prior) {
    const eligible = await stmt(
      db,
      "select 1 from users where id=? and status='active' and role!='guest' and erased_at is null and restricted_manual=0 and restricted_sync=0",
    )
      .bind(owner)
      .first();
    if (!eligible)
      throw new ApiError("forbidden", "This watch cannot be started.");
    throw new ApiError(
      "conflict",
      "This event is already watched for this task or the active watch limit has been reached.",
    );
  }
  if (
    prior.destination !== destination ||
    prior.thread !== thread ||
    prior.request !== request ||
    prior.source !== source ||
    prior.event !== event ||
    prior.expires - prior.created !== duration ||
    prior.cap !== cap
  )
    throw new ApiError(
      "conflict",
      "This save was already used for a different watch.",
    );
  if (prior.state === "watching" && prior.expires <= now) {
    const expired = await endWatch(db, owner, prior.id, "expired");
    if (expired) return expired;
    const latest = await stmt(
      db,
      "select * from assistant_watches where owner=? and id=?",
    )
      .bind(owner, prior.id)
      .first<Watch>();
    if (!latest) throw new ApiError("not_found", "Watch unavailable.");
    return latest;
  }
  return prior;
}

export async function endWatch(
  db: D1Database,
  owner: string,
  id: string,
  state: Exclude<WatchState, "watching" | "cap">,
) {
  // Stop is terminal, even during a run. Keep the reservation so an already
  // incurred charge can still settle. No transition can reactivate this id.
  return stmt(
    db,
    `update assistant_watches set state=case when state='watching' then ?1 else state end where id=?2 and owner=?3
    and (state='watching' or ?1='stopped') returning *`,
  )
    .bind(state, id, owner)
    .first<Watch>();
}

// Unlike opening settings, a model read cannot change watch state.
export async function activeThreadWatches(
  db: D1Database,
  owner: string,
  destination: string,
  thread: string,
  now: number,
) {
  const rows = await stmt(
    db,
    `select * from assistant_watches where owner=?1 and destination=?2 and thread=?3 and state='watching' and expires>?4 and (started is null or started>?5) order by created desc,id limit ?6`,
  )
    .bind(owner, destination, thread, now, now - 120000, MAX_ACTIVE_WATCHES)
    .all<Watch>();
  return rows.results;
}

export async function ownerWatches(
  db: D1Database,
  owner: string,
  now: number,
  operation?: string,
) {
  const [, rows] = await db.batch<Watch>([
    stmt(
      db,
      `update assistant_watches set state=case when expires<=?1 then 'expired' else 'failed' end
      where owner=?2 and state='watching' and (expires<=?1 or started<=?3)`,
    ).bind(now, owner, now - 120000),
    stmt(
      db,
      `select * from assistant_watches where owner=?1
       order by case when state='watching' then 0 when operation=?2 then 1 else 2 end,
         created desc,id limit ?3`,
    ).bind(owner, operation ?? null, MAX_ACTIVE_WATCHES + 5),
  ]);
  return rows.results;
}

export async function enqueueWatchEvent(
  db: D1Database,
  id: string,
  delivery: string,
  occurred: number,
  now: number,
) {
  return !!(await stmt(
    db,
    `insert into assistant_watch_events (watch,delivery,occurred)
    select id,?2,?3 from assistant_watches where id=?1 and state='watching'
      and created<?3 and ?3<=?4 and expires>?4
      and (select count(*) from assistant_watch_events where watch=?1 and claimed is null)<?5
    on conflict(watch,delivery) do nothing returning watch`,
  )
    .bind(id, delivery, occurred, now, MAX_PENDING_EVENTS)
    .first());
}

// Both updates share one transaction. Competing drainers cannot reserve the
// same event or mark a waiting event as spent. Fail closed if a runner dies.
export async function claimWatchEvent(
  db: D1Database,
  id: string,
  bound: number,
  now: number,
) {
  if (!Number.isSafeInteger(bound) || bound <= 0)
    throw new RangeError("Missing watch cost bound");
  const [, result] = await db.batch<Watch>([
    stmt(
      db,
      `update assistant_watches set state=case
      when expires<=?2 then 'expired' when started<=?3 then 'failed' else 'cap' end
      where id=?1 and state='watching' and (expires<=?2 or started<=?3 or
      (running is null and used+?4>cap and exists
        (select 1 from assistant_watch_events where watch=?1 and claimed is null)))`,
    ).bind(id, now, now - 120000, bound),
    stmt(
      db,
      `update assistant_watches set reserved=?2,started=?3,running=(
        select delivery from assistant_watch_events where watch=?1 and claimed is null order by occurred,delivery limit 1
      ) where id=?1 and state='watching' and running is null and expires>?3 and used+?2<=cap
      and not exists (select 1 from assistant_watch_events where watch=?1 and claimed>?4)
      and exists (select 1 from assistant_watch_events where watch=?1 and claimed is null) returning *`,
    ).bind(id, bound, now, now - WATCH_COOLDOWN_MS),
    stmt(
      db,
      `update assistant_watch_events set claimed=?2 where watch=?1 and claimed is null
      and delivery=(select running from assistant_watches where id=?1)`,
    ).bind(id, now),
  ]);
  return result.results[0] ?? null;
}

export function runningWatch(
  db: D1Database,
  id: string,
  delivery: string,
  now: number,
) {
  return stmt(
    db,
    `select * from assistant_watches where id=?1 and running=?2 and state='watching'
    and expires>?3 and started>?4`,
  )
    .bind(id, delivery, now, now - 120000)
    .first<Watch>();
}

// Only before inference, and only while the same claim is still held.
// Leave the receipt queued for the next tick without increasing its cost.
export async function deferWatch(db: D1Database, id: string, delivery: string) {
  await db.batch([
    stmt(
      db,
      `update assistant_watch_events set claimed=null where watch=?1 and delivery=?2
      and exists(select 1 from assistant_watches where id=?1 and running=?2 and state='watching')
      and (select count(*) from assistant_watch_events where watch=?1 and claimed is null)<?3`,
    ).bind(id, delivery, MAX_PENDING_EVENTS),
    stmt(
      db,
      `update assistant_watches set running=null,started=null,reserved=0 where id=?1 and running=?2`,
    ).bind(id, delivery),
  ]);
}

export async function settleWatch(
  db: D1Database,
  id: string,
  delivery: string,
  spent: number,
  reason: "failed" | "access" | "unavailable" | null,
  now: number,
) {
  if (!Number.isSafeInteger(spent) || spent < 0)
    throw new RangeError("Invalid watch cost");
  return stmt(
    db,
    `update assistant_watches set used=used+?3,reserved=0,running=null,started=null,
    state=case when state!='watching' then state when ?4 is not null then ?4
      when expires<=?5 then 'expired' when used+?3>=cap then 'cap' else 'watching' end
    where id=?1 and running=?2 and ?3<=reserved returning *`,
  )
    .bind(id, delivery, spent, reason, now)
    .first<Watch>();
}
