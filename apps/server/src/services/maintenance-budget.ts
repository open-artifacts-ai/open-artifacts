/** Project SQL-statement accounting, not an emulation of platform quotas. */
export interface MaintenanceCensus {
  statements: number;
  d1Calls: number;
  failedCalls: number;
  rejected: number;
}

export class MaintenanceBudgetError extends Error {
  constructor() {
    super("maintenance_statement_budget_exhausted");
  }
}

export function maintenanceBudget(db: D1Database, softLimit = 48) {
  const census: MaintenanceCensus = {
    statements: 0,
    d1Calls: 0,
    failedCalls: 0,
    rejected: 0,
  };
  const originals = new WeakMap<D1PreparedStatement, D1PreparedStatement>();
  const charge = (n: number, limit: number) => {
    if (census.statements + n > limit) {
      census.rejected++;
      throw new MaintenanceBudgetError();
    }
    census.statements += n;
    census.d1Calls++;
  };
  const execute = async <T>(
    n: number,
    limit: number,
    fn: () => Promise<T>,
  ): Promise<T> => {
    charge(n, limit);
    try {
      return await fn();
    } catch (error) {
      census.failedCalls++;
      throw error;
    }
  };
  const statement = (
    raw: D1PreparedStatement,
    limit: number,
  ): D1PreparedStatement => {
    const out = Object.create(raw) as D1PreparedStatement;
    out.bind = (...args: unknown[]) => statement(raw.bind(...args), limit);
    for (const op of ["all", "first", "raw", "run"] as const) {
      const methods = out as unknown as Record<
        string,
        (...args: unknown[]) => unknown
      >;
      methods[op] = (...args: unknown[]) =>
        execute(1, limit, () =>
          (raw[op] as (...args: unknown[]) => Promise<unknown>).apply(
            raw,
            args,
          ),
        );
    }
    originals.set(out, raw);
    return out;
  };
  const database = (limit: number) =>
    new Proxy(db, {
      get(target, key) {
        if (key === "prepare")
          return (sql: string) => statement(target.prepare(sql), limit);
        if (key === "batch")
          return (items: D1PreparedStatement[]) =>
            execute(items.length, limit, () =>
              target.batch(items.map((item) => originals.get(item) ?? item)),
            );
        // This narrow maintenance API never accepts SQL scripts or sessions.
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
  };
}
