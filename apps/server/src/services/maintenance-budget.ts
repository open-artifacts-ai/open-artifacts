import { AsyncLocalStorage } from "node:async_hooks";
import { withRetries } from "../db/retry.js";
import type { Env } from "../env.js";

/** Submitted SQL statements, not D1 calls, rows, or reserved capacity. */
export interface MaintenanceCensus {
  statements: number;
  d1Calls: number;
  failedCalls: number;
  rejected: number;
  deferred: number;
  operationFailures: number;
}

export class MaintenanceBudgetError extends Error {
  constructor() {
    super("maintenance_statement_budget_exhausted");
  }
}

export interface MaintenanceReservation {
  DB: D1Database;
  release(): void;
}

export function maintenanceBudget(db: D1Database, softLimit = 48) {
  if (!Number.isSafeInteger(softLimit) || softLimit < 0 || softLimit > 48)
    throw new Error("invalid_maintenance_statement_limit");
  const census: MaintenanceCensus = {
    statements: 0,
    d1Calls: 0,
    failedCalls: 0,
    rejected: 0,
    deferred: 0,
    operationFailures: 0,
  };
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  type Unit = { remaining: number; pending: number; closed: boolean };
  let held = 0;
  const charge = (n: number, limit: number, unit?: Unit) => {
    if (
      unit
        ? unit.closed || n > unit.remaining
        : census.statements + held + n > limit
    ) {
      census.rejected++;
      throw new MaintenanceBudgetError();
    }
    if (unit) {
      unit.remaining -= n;
      held -= n;
    }
    census.statements += n;
    census.d1Calls++;
  };
  const execute = async <T>(
    n: number,
    limit: number,
    fn: () => Promise<T>,
    unit?: Unit,
  ): Promise<T> => {
    charge(n, limit, unit);
    if (unit) unit.pending++;
    try {
      return await fn();
    } catch (error) {
      census.failedCalls++;
      throw error;
    } finally {
      if (unit) unit.pending--;
    }
  };
  const statement = (
    raw: D1PreparedStatement,
    limit: number,
    unit?: Unit,
  ): D1PreparedStatement => {
    const out = Object.create(raw) as D1PreparedStatement;
    out.bind = (...args: unknown[]) =>
      statement(raw.bind(...args), limit, unit);
    for (const op of ["all", "first", "raw", "run"] as const) {
      const methods = out as unknown as Record<
        string,
        (...args: unknown[]) => unknown
      >;
      methods[op] = (...args: unknown[]) =>
        execute(
          1,
          limit,
          () =>
            (raw[op] as (...args: unknown[]) => Promise<unknown>).apply(
              raw,
              args,
            ),
          unit,
        );
    }
    originals.set(out, raw);
    return out;
  };
  const database = (limit: number, unit?: Unit) =>
    new Proxy(db, {
      get(target, key) {
        if (key === "prepare")
          return (sql: string) => statement(target.prepare(sql), limit, unit);
        if (key === "batch")
          return (items: D1PreparedStatement[]) =>
            execute(
              items.length,
              limit,
              () =>
                target.batch(items.map((item) => originals.get(item) ?? item)),
              unit,
            );
        if (key === "exec" || key === "withSession")
          return () => {
            census.rejected++;
            throw new Error("unsupported_maintenance_database_operation");
          };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  return {
    DB: database(softLimit),
    finalizationDB: database(48),
    recoveryDB: database(50),
    census,
    get held() {
      return held;
    },
    get remaining() {
      return softLimit - census.statements - held;
    },
    reserve(n: number): MaintenanceReservation | null {
      if (!Number.isSafeInteger(n) || n < 0)
        throw new Error("invalid_maintenance_reservation");
      if (census.statements + held + n > softLimit) {
        census.deferred++;
        return null;
      }
      held += n;
      const unit: Unit = { remaining: n, pending: 0, closed: false };
      return {
        DB: database(softLimit, unit),
        release() {
          if (unit.closed) return;
          if (unit.pending) throw new Error("maintenance_unit_not_drained");
          held -= unit.remaining;
          unit.remaining = 0;
          unit.closed = true;
        },
      };
    },
  };
}

type Budget = ReturnType<typeof maintenanceBudget>;
const currentBudget = new AsyncLocalStorage<Budget>();

export function withMaintenanceBudget<T>(budget: Budget, fn: () => T): T {
  return currentBudget.run(budget, fn);
}

/** Snapshot the existing physical-statement ledger; never adds a DB/retry layer. */
export function maintenanceCensus(): MaintenanceCensus | undefined {
  const budget = currentBudget.getStore();
  return budget ? { ...budget.census } : undefined;
}

/** Limits selection before any effects; each selected unit is still reserved. */
export function maintenanceUnitLimit(cost: number, limit: number, setup = 0) {
  const budget = currentBudget.getStore();
  return budget
    ? Math.max(
        0,
        Math.min(limit, Math.floor((budget.remaining - setup) / cost)),
      )
    : limit;
}

/** An inner best-effort helper must not turn failure into daily completion. */
export function maintenanceFailed(): void {
  const budget = currentBudget.getStore();
  if (budget) budget.census.operationFailures++;
}

/** Ordinary callers keep their path; maintenance admits the whole unit first. */
export function reserveMaintenanceUnit(
  statements: number,
): MaintenanceReservation | undefined {
  const budget = currentBudget.getStore();
  if (!budget) return undefined;
  const reservation = budget.reserve(statements);
  if (!reservation) throw new MaintenanceBudgetError();
  return reservation;
}

/** Ordinary callers keep their path; maintenance admits the whole unit first. */
export async function maintenanceUnit<T>(
  env: Env,
  statements: number,
  fn: (env: Env) => Promise<T>,
): Promise<{ admitted: false } | { admitted: true; value: T }> {
  const budget = currentBudget.getStore();
  if (!budget) return { admitted: true, value: await fn(env) };
  const reservation = budget.reserve(statements);
  if (!reservation) return { admitted: false };
  try {
    const value = await fn(withRetries({ ...env, DB: reservation.DB }));
    return { admitted: true, value };
  } finally {
    reservation.release();
  }
}
