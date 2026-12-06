import { env } from "cloudflare:workers";
import { afterEach, expect, it, vi } from "vitest";
import {
  resetBreaker,
  setRetryDeps,
  withReadBudget,
  withRetries,
} from "../src/db/retry.js";
import {
  maintenanceBudget,
  maintenanceUnit,
  withMaintenanceBudget,
} from "../src/services/maintenance-budget.js";

afterEach(() => {
  resetBreaker();
  setRetryDeps(null);
  vi.useRealTimers();
});

it("partitions a complete parent reservation without resetting physical spend", async () => {
  const budget = maintenanceBudget(env.DB, 47);
  const result = await withMaintenanceBudget(budget, () =>
    maintenanceUnit(env, 47, async (parent) => {
      await parent.DB.prepare("select 1").first();
      const child = await maintenanceUnit(parent, 35, async (inner) => {
        await inner.DB.batch([
          inner.DB.prepare("select 2"),
          inner.DB.prepare("select 3"),
        ]);
        expect(budget.census.statements).toBe(3);
        expect(budget.held).toBe(44);
      });
      expect(child.admitted).toBe(true);
      await parent.DB.prepare("select 4").first();
      expect(budget.census.statements).toBe(4);
      expect(budget.held).toBe(43);
    }),
  );
  expect(result.admitted).toBe(true);
  expect(budget.census.statements).toBe(4);
  expect(budget.held).toBe(0);
  expect(budget.remaining).toBe(43);
  expect(budget.census.rejected).toBe(0);
});

it("keeps a live child held until it closes and rejects a child larger than its parent suffix", async () => {
  const budget = maintenanceBudget(env.DB, 47);
  const parent = budget.reserve(40);
  if (!parent) throw new Error("missing parent");
  const child = parent.reserve(35);
  if (!child) throw new Error("missing child");
  expect(() => parent.release()).toThrow("maintenance_unit_not_drained");
  expect(parent.reserve(6)).toBeNull();
  await child.DB.prepare("select 1").first();
  child.release();
  expect(parent.remaining).toBe(39);
  parent.release();
  expect(budget.held).toBe(0);
  expect(budget.census.statements).toBe(1);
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
    deferred: 0,
    operationFailures: 0,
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
    deferred: 0,
    operationFailures: 0,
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
    deferred: 0,
    operationFailures: 0,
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

it("holds capacity before a unit without calling it an executed statement", async () => {
  const b = maintenanceBudget(env.DB);
  const unit = b.reserve(7);
  expect(unit).not.toBeNull();
  if (!unit) throw new Error("missing reservation");
  expect(b.held).toBe(7);
  expect(b.census.statements).toBe(0);
  for (let i = 0; i < 40; i++) await b.DB.prepare("select 1").first();
  expect(b.reserve(2)).toBeNull();
  expect(b.census.deferred).toBe(1);
  await unit?.DB.batch(
    Array.from({ length: 6 }, () => unit.DB.prepare("select 1")),
  );
  expect(b.census.statements).toBe(46);
  expect(b.held).toBe(1);
  await unit?.DB.prepare("select 1").first();
  unit?.release();
  expect(b.held).toBe(0);
  expect(b.census.statements).toBe(47);
  expect(b.census.rejected).toBe(0);
  await b.DB.prepare("select 1").first();
  expect(b.census.statements).toBe(48);
});

it("settles reservations once and rejects attempts through a released capability", async () => {
  const b = maintenanceBudget(env.DB);
  const a = b.reserve(20);
  const c = b.reserve(20);
  expect(b.remaining).toBe(8);
  expect(b.reserve(9)).toBeNull();
  await a?.DB.prepare("select 1").first();
  a?.release();
  a?.release();
  expect(b.held).toBe(20);
  expect(b.remaining).toBe(27);
  await expect(a?.DB.prepare("select 1").first()).rejects.toThrow(
    "maintenance_statement_budget_exhausted",
  );
  c?.release();
  expect(b.held).toBe(0);
  expect(b.census.statements).toBe(1);
});

it("does not release unused holds while a submitted call is unsettled", async () => {
  let proceed!: () => void;
  const signal = new Promise<void>((resolve) => {
    proceed = resolve;
  });
  const raw = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare")
        return (sql: string) => {
          const s = target.prepare(sql);
          return {
            first: async () => {
              await signal;
              return s.first();
            },
          } as D1PreparedStatement;
        };
      const v = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  const b = maintenanceBudget(raw);
  const unit = b.reserve(7);
  const call = unit?.DB.prepare("select 1").first();
  expect(() => unit?.release()).toThrow("maintenance_unit_not_drained");
  expect(b.held).toBe(6);
  proceed();
  await call;
  unit?.release();
  expect(b.held).toBe(0);
  expect(b.census.statements).toBe(1);
});
