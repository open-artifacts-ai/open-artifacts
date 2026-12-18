import { AsyncLocalStorage } from "node:async_hooks";
import { withRetries } from "../db/retry.js";
import type { Env } from "../env.js";

const d1Underlying = new WeakMap<D1Database, D1Database>();

/** Record a transparent maintenance/retry D1 wrapper so isolate caches key on the underlying DB. */
export function registerD1Wrapper(wrapper: D1Database, underlying: D1Database) {
  d1Underlying.set(wrapper, canonicalD1(underlying));
}

/** Unwrap maintenance/retry D1 proxies to the underlying D1Database identity for isolate caches. */
export function canonicalD1(db: D1Database): D1Database {
  let cur = db;
  for (let i = 0; i < 8; i++) {
    const next = d1Underlying.get(cur);
    if (!next || next === cur) return cur;
    cur = next;
  }
  return cur;
}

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
  readonly remaining: number;
  reserve(statements: number): MaintenanceReservation | null;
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
  type Unit = {
    remaining: number;
    pending: number;
    children: number;
    closed: boolean;
  };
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
  const database = (limit: number, unit?: Unit) => {
    const wrapped = new Proxy(db, {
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
    registerD1Wrapper(wrapped, db);
    return wrapped;
  };
  const reservation = (unit: Unit, parent?: Unit): MaintenanceReservation => ({
    DB: database(softLimit, unit),
    get remaining() {
      return unit.remaining;
    },
    reserve(n: number) {
      if (!Number.isSafeInteger(n) || n < 0)
        throw new Error("invalid_maintenance_reservation");
      if (unit.closed || n > unit.remaining) {
        census.deferred++;
        return null;
      }
      // Partition unspent held capacity. Physical submission still charges
      // the same census exactly once; none of the already-spent SQL is returned.
      unit.remaining -= n;
      unit.children++;
      return reservation(
        { remaining: n, pending: 0, children: 0, closed: false },
        unit,
      );
    },
    release() {
      if (unit.closed) return;
      if (unit.pending || unit.children)
        throw new Error("maintenance_unit_not_drained");
      if (parent) {
        parent.remaining += unit.remaining;
        parent.children--;
      } else held -= unit.remaining;
      unit.remaining = 0;
      unit.closed = true;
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
      return reservation({
        remaining: n,
        pending: 0,
        children: 0,
        closed: false,
      });
    },
  };
}

type Budget = ReturnType<typeof maintenanceBudget>;
const currentBudget = new AsyncLocalStorage<Budget>();
const currentUnit = new AsyncLocalStorage<{
  budget: Budget;
  reservation: MaintenanceReservation;
}>();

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
  const active = currentUnit.getStore();
  const remaining =
    active && active.budget === budget
      ? active.reservation.remaining
      : budget?.remaining;
  return budget
    ? Math.max(
        0,
        Math.min(limit, Math.floor(((remaining ?? 0) - setup) / cost)),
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
  const active = currentUnit.getStore();
  const reservation =
    active?.budget === budget
      ? active.reservation.reserve(statements)
      : budget.reserve(statements);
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
  const active = currentUnit.getStore();
  const reservation =
    active?.budget === budget
      ? active.reservation.reserve(statements)
      : budget.reserve(statements);
  if (!reservation) return { admitted: false };
  try {
    const unitEnv = withRetries({ ...env, DB: reservation.DB });
    registerD1Wrapper(unitEnv.DB, reservation.DB);
    const value = await currentUnit.run({ budget, reservation }, () =>
      fn(unitEnv),
    );
    reservation.release();
    return { admitted: true, value };
  } catch (error) {
    try {
      reservation.release();
    } catch (drainError) {
      throw new AggregateError(
        [error, drainError],
        "maintenance_work_and_drain_failed",
      );
    }
    throw error;
  }
}
