import { env } from "cloudflare:workers";
import { beforeEach, expect, it } from "vitest";
import {
  claimMaintenanceDay,
  DAILY_CLAIM_STALE_MS,
  DAILY_RAN_KEY,
  drainMaintenance,
  finalizeMaintenanceDay,
  validateMaintenance,
} from "../src/services/maintenance.js";
import { maintenanceBudget } from "../src/services/maintenance-budget.js";

const at = Date.UTC(2026, 11, 5, 3, 18);
beforeEach(async () => {
  await env.DB.prepare("delete from settings where key=?")
    .bind(DAILY_RAN_KEY)
    .run();
});

it("claims only one owner and completes inside the same 48-statement ledger", async () => {
  const b = maintenanceBudget(env.DB, 47);
  const claim = await claimMaintenanceDay({ ...env, DB: b.DB }, at, at);
  expect(claim).not.toBeNull();
  if (!claim) throw new Error("missing claim");
  expect(await claimMaintenanceDay(env, at, at + 1)).toBeNull();
  for (let i = 0; i < 46; i++) await b.DB.prepare("select 1").first();
  expect(b.census.statements).toBe(47);
  expect(await finalizeMaintenanceDay(b, claim, true)).toEqual({
    done: true,
    unknown: false,
  });
  expect(b.census.statements).toBe(48);
  const saved = await env.DB.prepare("select value from settings where key=?")
    .bind(DAILY_RAN_KEY)
    .first<string>("value");
  expect(saved).toBe(JSON.stringify({ ...claim, state: "done" }));
});

it("does not erase a stale owner's successor", async () => {
  const first = await claimMaintenanceDay(env, at, at);
  const next = await claimMaintenanceDay(env, at, at + DAILY_CLAIM_STALE_MS);
  expect(first).not.toBeNull();
  expect(next).not.toBeNull();
  if (!first || !next) throw new Error("missing claim");
  expect(first.owner).not.toBe(next.owner);
  expect(
    await finalizeMaintenanceDay(maintenanceBudget(env.DB, 47), first, false),
  ).toEqual({ done: false, unknown: false });
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(DAILY_RAN_KEY)
      .first("value"),
  ).toBe(JSON.stringify(next));
});

it("retains a committed done marker when finalization loses its result", async () => {
  let lose = true;
  const raw = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare")
        return (sql: string) => {
          const wrap = (
            statement: D1PreparedStatement,
          ): D1PreparedStatement => {
            const out = Object.create(statement) as D1PreparedStatement;
            out.bind = (...args: unknown[]) => wrap(statement.bind(...args));
            out.run = async <T = Record<string, unknown>>() => {
              const result = await statement.run<T>();
              if (lose && sql.startsWith("update settings set value=")) {
                lose = false;
                throw new Error("D1_ERROR: lost result after commit");
              }
              return result;
            };
            return out;
          };
          return wrap(target.prepare(sql));
        };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const b = maintenanceBudget(raw, 47);
  const claim = await claimMaintenanceDay({ ...env, DB: b.DB }, at, at);
  if (!claim) throw new Error("missing claim");
  expect(await finalizeMaintenanceDay(b, claim, true)).toEqual({
    done: false,
    unknown: true,
  });
  expect(b.census.failedCalls).toBe(1);
  expect(b.census.statements).toBe(3);
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(DAILY_RAN_KEY)
      .first("value"),
  ).toBe(JSON.stringify({ ...claim, state: "done" }));
});

it("awaits work registered while draining, before permitting finalization", async () => {
  const results: string[] = [];
  const pending: Promise<unknown>[] = [];
  pending.push(
    Promise.resolve().then(() => {
      results.push("parent");
      pending.push(Promise.resolve().then(() => results.push("nested")));
    }),
  );
  const drained = await drainMaintenance(pending);
  expect(drained).toHaveLength(2);
  expect(drained.every((r) => r.status === "fulfilled")).toBe(true);
  expect(results).toEqual(["parent", "nested"]);
  const b = maintenanceBudget(env.DB, 47);
  const claim = await claimMaintenanceDay({ ...env, DB: b.DB }, at, at);
  if (!claim) throw new Error("missing claim");
  const unit = b.reserve(7);
  expect(await finalizeMaintenanceDay(b, claim, true)).toEqual({
    done: false,
    unknown: true,
  });
  expect(
    await env.DB.prepare("select value from settings where key=?")
      .bind(DAILY_RAN_KEY)
      .first("value"),
  ).toBe(JSON.stringify(claim));
  unit?.release();
  expect(await finalizeMaintenanceDay(b, claim, true)).toEqual({
    done: true,
    unknown: false,
  });
});

it("retains legacy completed days and rejects open maintenance payloads", async () => {
  await env.DB.prepare("insert into settings(key,value) values (?,?)")
    .bind(DAILY_RAN_KEY, "2026-12-05")
    .run();
  expect(await claimMaintenanceDay(env, at, at)).toBeNull();
  expect(() =>
    validateMaintenance({
      job: "github-installation-refusal",
      installationId: 1,
      at,
    }),
  ).not.toThrow();
  for (const request of [
    { job: "stages", at },
    { job: "held", at, sql: "select 1" },
    { job: "held", at, actor: "system" },
    { job: "github-installation-refusal", installationId: 0, at },
    { job: "uploads", at: -1 },
  ])
    expect(() => validateMaintenance(request)).toThrow(
      "invalid_maintenance_request",
    );
});
