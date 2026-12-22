import type { Env } from "../env.js";

export const BROWSER_COOLDOWN_MS = 60_000;
type Lane = "browser" | "signing" | "design_preview";
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

// Counters live in the install's own D1 / workspace DB. Keep transient
// backpressure separate from the legacy full-day stop, even across midnight.
export async function browserPaused(env: Env, lane: Lane, now: number) {
  return env.DB.prepare(
    `select case when key=?1 then 'stopped' else 'cooldown' end as reason
     from counters where (key=?1 and day=?2) or (key=?3 and n>?4)
     order by key=?1 desc limit 1`,
  )
    .bind(`${lane}_stop`, utcDay(now), `${lane}_cooldown`, now)
    .first<"stopped" | "cooldown">("reason");
}

export async function recordBrowserLimit(
  env: Env,
  lane: Lane,
  now: number,
  error: unknown,
) {
  const message = String((error as Error)?.message ?? error);
  const daily =
    /time limit exceeded|daily (?:browser )?(?:quota|limit)|quota exceeded for today/i.test(
      message,
    );
  if (
    !daily &&
    (error as { status?: unknown })?.status !== 429 &&
    !/\b429\b/.test(message)
  )
    return null;
  await env.DB.prepare(
    `insert into counters(key,n,day) values(?,?,?)
 on conflict(key) do update set n=max(n,excluded.n),day=max(day,excluded.day)`,
  )
    .bind(
      `${lane}_${daily ? "stop" : "cooldown"}`,
      daily ? 1 : now + BROWSER_COOLDOWN_MS,
      utcDay(now),
    )
    .run();
  return daily ? ("stopped" as const) : ("cooldown" as const);
}

// Thumbnails and previews already share a 20s launch gap. Cap PDF launches
// atomically across callers, with a separate allowance for signing pairs.
export async function reservePdfLaunch(
  env: Env,
  lane: "browser" | "signing",
  now: number,
) {
  if (await browserPaused(env, lane, now)) return false;
  return !!(await env.DB.prepare(
    `insert into counters(key,n,day) values(?1,1,?2)
 on conflict(key) do update set
 n=case when day=excluded.day then n+1 else 1 end,day=excluded.day
 where day<excluded.day or (day=excluded.day and n<?3) returning n`,
  )
    .bind(
      `${lane}_pdf_launch`,
      new Date(now).toISOString().slice(0, 16),
      lane === "signing" ? 6 : 4,
    )
    .first());
}
