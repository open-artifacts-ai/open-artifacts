import { env } from "cloudflare:workers";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DAILY_CLAIM_STALE_MS, DAILY_CRON, scheduled } from "../src/cron.js";

let fetcher: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  await env.DB.prepare("delete from settings where key='cron_daily_ran'").run();
  fetcher = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response("", { status: 429 }));
});
afterEach(() => {
  fetcher.mockRestore();
  vi.restoreAllMocks();
});
function signal() {
  let release!: () => void;
  return {
    promise: new Promise<void>((r) => {
      release = r;
    }),
    resolve: () => release(),
  };
}
function altered(
  run: (sql: string, base: () => Promise<unknown>) => Promise<unknown>,
) {
  const wrap = (s: D1PreparedStatement, sql: string): D1PreparedStatement =>
    new Proxy(s, {
      get(t, k) {
        if (k === "bind")
          return (...args: unknown[]) => wrap(t.bind(...args), sql);
        if (k === "run") return () => run(sql, () => t.run());
        const v = Reflect.get(t, k, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
  return new Proxy(env.DB, {
    get(t, k) {
      if (k === "prepare") return (sql: string) => wrap(t.prepare(sql), sql);
      const v = Reflect.get(t, k, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}
async function fire(at: number, DB = env.DB, over = {}) {
  const waits: Promise<unknown>[] = [];
  await scheduled(
    { cron: DAILY_CRON, scheduledTime: at },
    { ...env, DB, ...over },
    {
      waitUntil: (p: Promise<unknown>) => waits.push(p),
      passThroughOnException() {},
    } as unknown as ExecutionContext,
  );
  const outputs = await Promise.all(waits);
  return outputs.find((x) => Array.isArray(x) && "boundaries" in x) as any;
}
const state = async () =>
  JSON.parse(
    (await env.DB.prepare(
      "select value from settings where key='cron_daily_ran'",
    ).first<string>("value"))!,
  );

it("same-day DAILY-only retry takes over a lost stale claim and skips a completed run", async () => {
  const now = Date.now(),
    day = new Date(now).toISOString().slice(0, 10);
  await env.DB.prepare(
    "insert into settings(key,value) values ('cron_daily_ran',?)",
  )
    .bind(
      JSON.stringify({
        day,
        owner: "lost-process",
        started: now - DAILY_CLAIM_STALE_MS - 1,
        state: "running",
      }),
    )
    .run();
  const report = await fire(now);
  expect(report.complete).toBe(true);
  expect((await state()).state).toBe("done");
  expect(await fire(now)).toBeUndefined();
});

it("completion lost reply preserves a committed done state and safely skips the replay", async () => {
  let injected = false;
  const DB = altered(async (sql, base) => {
    if (!injected && sql.startsWith("update settings set value=?")) {
      injected = true;
      await base();
      throw Error("D1_ERROR: Network connection lost after commit");
    }
    return base();
  });
  const at = Date.now(),
    report = await fire(at, DB);
  expect(report.complete).toBe(false);
  expect(report.parent.census.failedCalls).toBe(1);
  expect((await state()).state).toBe("done");
  expect(await fire(at)).toBeUndefined();
  expect(report.parent.census.statements).toBeLessThanOrEqual(50);
});

it("completion fails before commit, cleanup retries once, then an external same-day replay completes", async () => {
  let final = false,
    cleanup = false;
  const DB = altered(async (sql, base) => {
    if (!final && sql.startsWith("update settings set value=?")) {
      final = true;
      throw Error("D1_ERROR: Network connection lost before commit");
    }
    if (
      !cleanup &&
      sql.startsWith("delete from settings where key=? and value=?")
    ) {
      cleanup = true;
      throw Error("D1_ERROR: Network connection lost before cleanup");
    }
    return base();
  });
  const now = Date.now(),
    report = await fire(now, DB);
  expect(report.complete).toBe(false);
  expect(report.parent.census.failedCalls).toBe(2);
  expect(
    await env.DB.prepare(
      "select value from settings where key='cron_daily_ran'",
    ).first(),
  ).toBeNull();
  expect((await fire(now)).complete).toBe(true);
  expect(report.parent.census.statements).toBeLessThanOrEqual(50);
});

it("old finalizer and cleanup cannot erase the newer overlapping owner", async () => {
  const entered = signal(),
    release = signal();
  let held = false;
  const DB = altered(async (sql, base) => {
    if (!held && sql.startsWith("update settings set value=?")) {
      held = true;
      entered.resolve();
      await release.promise;
    }
    return base();
  });
  const now = Date.now();
  const old = fire(now, DB);
  await entered.promise;
  const clock = vi
    .spyOn(Date, "now")
    .mockReturnValue(now + DAILY_CLAIM_STALE_MS + 1);
  let newer: any;
  try {
    newer = await fire(now + DAILY_CLAIM_STALE_MS + 1);
  } finally {
    clock.mockRestore();
    release.resolve();
  }
  const first = await old;
  expect(newer.complete).toBe(true);
  expect(first.complete).toBe(false);
  expect((await state()).state).toBe("done");
  expect(first.parent.census.statements).toBeLessThanOrEqual(50);
});

it("missing maintenance binding reports failure with no over-budget fallback and releases its own claim", async () => {
  const report = await fire(Date.now(), env.DB, { DIRECTORY_SYNC: undefined });
  expect(report.complete).toBe(false);
  expect(report.boundaries).toHaveLength(0);
  expect(report.parent.census.statements).toBeLessThanOrEqual(50);
  expect(
    await env.DB.prepare(
      "select value from settings where key='cron_daily_ran'",
    ).first(),
  ).toBeNull();
});
