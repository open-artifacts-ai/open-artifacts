import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import {
  resetBreaker,
  setRetryDeps,
  withReadBudget,
  withRetries,
} from "../src/db/retry.js";
import { maintenanceBudget } from "../src/services/maintenance-budget.js";

afterEach(() => {
  resetBreaker();
  setRetryDeps(null);
  vi.useRealTimers();
});

it("rejects a terminal batch atomically and reserves only two recovery statements", async () => {
  const b = maintenanceBudget(env.DB);
  for (let i = 0; i < 47; i++) await b.DB.prepare("select 1").first();
  await expect(
    b.DB.batch([
      b.DB.prepare(
        "insert into settings(key,value) values ('budget-terminal-a','a')",
      ),
      b.DB.prepare(
        "insert into settings(key,value) values ('budget-terminal-b','b')",
      ),
    ]),
  ).rejects.toThrow("maintenance_statement_budget_exhausted");
  expect(
    await env.DB.prepare(
      "select count(*) n from settings where key like 'budget-terminal-%'",
    ).first("n"),
  ).toBe(0);
  expect(b.census.statements).toBe(47);
  await b.DB.prepare("select 1").first();
  await expect(b.DB.prepare("select 1").first()).rejects.toThrow(
    "maintenance_statement_budget_exhausted",
  );
  await b.recoveryDB.prepare("select 1").first();
  await b.recoveryDB.prepare("select 1").first();
  await expect(b.recoveryDB.prepare("select 1").first()).rejects.toThrow(
    "maintenance_statement_budget_exhausted",
  );
  expect(b.census).toEqual({
    statements: 50,
    d1Calls: 50,
    failedCalls: 0,
    rejected: 3,
  });
});

it("counts each batch statement separately from its one D1 call", async () => {
  const b = maintenanceBudget(env.DB);
  await b.DB.batch([
    b.DB.prepare("select ?").bind(1),
    b.DB.prepare("select ?").bind(2),
  ]);
  expect(b.census).toEqual({
    statements: 2,
    d1Calls: 1,
    failedCalls: 0,
    rejected: 0,
  });
  expect(() => b.DB.exec("select 1;select 2")).toThrow(
    "unsupported_maintenance_database_operation",
  );
});

it("counts failed physical read attempts below the real retry wrapper", async () => {
  let attempts = 0;
  const raw = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare")
        return (sql: string) => {
          const s = target.prepare(sql);
          return new Proxy(s, {
            get(t, k) {
              if (k === "first")
                return async () => {
                  attempts++;
                  if (attempts < 3)
                    throw new Error(
                      "D1_ERROR: internal error; injected retry fixture",
                    );
                  return t.first();
                };
              const v = Reflect.get(t, k, t);
              return typeof v === "function" ? v.bind(t) : v;
            },
          });
        };
      const v = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  vi.useFakeTimers();
  setRetryDeps({ random: () => 0 });
  const b = maintenanceBudget(raw);
  const e = withRetries({ ...env, DB: b.DB });
  const pending = withReadBudget(() => e.DB.prepare("select 1 as n").first());
  await vi.runAllTimersAsync();
  await pending;
  expect(attempts).toBe(3);
  expect(b.census).toEqual({
    statements: 3,
    d1Calls: 3,
    failedCalls: 2,
    rejected: 0,
  });
});

it("precharges all nine terminal statements at 39 and rejects them at 40 without partial writes", async () => {
  for (const start of [39, 40]) {
    const b = maintenanceBudget(env.DB);
    for (let i = 0; i < start; i++) await b.DB.prepare("select 1").first();
    const key = `terminal-nine-${start}`;
    const items = [
      b.DB.prepare("insert into settings(key,value) values (?,?)").bind(
        key,
        "committed",
      ),
      ...Array.from({ length: 8 }, () => b.DB.prepare("select 1")),
    ];
    if (start === 39) {
      await b.DB.batch(items);
      expect(b.census.statements).toBe(48);
    } else {
      await expect(b.DB.batch(items)).rejects.toThrow(
        "maintenance_statement_budget_exhausted",
      );
      expect(b.census.statements).toBe(40);
    }
    expect(
      await env.DB.prepare("select value from settings where key=?")
        .bind(key)
        .first("value"),
    ).toBe(start === 39 ? "committed" : null);
  }
});

it("parent work 47, finalization 48, and exactly two recovery attempts fit the hard ceiling", async () => {
  const b = maintenanceBudget(env.DB, 47);
  for (let i = 0; i < 47; i++) await b.DB.prepare("select 1").first();
  await expect(b.DB.prepare("select 1").first()).rejects.toThrow(
    "maintenance_statement_budget_exhausted",
  );
  await b.finalizationDB.prepare("select 1").first();
  await b.recoveryDB.prepare("select 1").first();
  await b.recoveryDB.prepare("select 1").first();
  await expect(b.recoveryDB.prepare("select 1").first()).rejects.toThrow(
    "maintenance_statement_budget_exhausted",
  );
  expect(b.census.statements).toBe(50);
});
