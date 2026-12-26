import type { LibraryRankSpec } from "../services/library-vectors.js";
import type { Query, Reply, WorkspaceDbDO } from "./database.js";

function binding(value: unknown): SqlStorageValue {
  if (value === null || typeof value === "string" || typeof value === "number")
    return value;
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (typeof value === "boolean") return Number(value);
  if (value instanceof Uint8Array) return Uint8Array.from(value).buffer;
  if (
    Array.isArray(value) &&
    value.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
  )
    return Uint8Array.from(value).buffer;
  throw new TypeError(`D1_TYPE_ERROR: Unsupported type '${typeof value}'`);
}
const cell = (value: SqlStorageValue) =>
  value instanceof ArrayBuffer ? Array.from(new Uint8Array(value)) : value;
function result<T>({ columns, rows, meta }: Reply): D1Result<T> {
  return {
    success: true,
    meta,
    results: rows.map(
      (row) =>
        Object.fromEntries(columns.map((name, i) => [name, cell(row[i])])) as T,
    ),
  };
}

/**
 * The workspace database ranks and reads in one call (#5706). `rows` are the
 * second statement's, raw; `ids` is null when a candidate had no local vector.
 */
export type RankedRead = (
  candidates: { sql: string; params: unknown[] },
  then: { sql: string; params: unknown[] },
  slot: number,
  spec: LibraryRankSpec,
) => Promise<{ ids: string[] | null; rows: unknown[][] }>;
export type RankingDatabase = D1Database & { rankedRead?: RankedRead };

// Statements retain only the namespace, never an invocation's RPC stub.
export function workspaceDatabase(
  namespace: DurableObjectNamespace<WorkspaceDbDO>,
  installId: string,
): D1Database {
  const queries = new WeakMap<D1PreparedStatement, Query>();
  async function send(batch: Query[], prefix = "D1_ERROR") {
    try {
      return await namespace.getByName(installId).batch(batch);
    } catch (cause) {
      throw new Error(
        `${prefix}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
  }
  function prepare(
    sql: string,
    params: SqlStorageValue[] = [],
  ): D1PreparedStatement {
    const query = { sql, params };
    async function all<T>() {
      return result<T>((await send([query]))[0]);
    }
    async function raw<T>(options: {
      columnNames: true;
    }): Promise<[string[], ...T[]]>;
    async function raw<T>(options?: { columnNames?: false }): Promise<T[]>;
    async function raw<T>(options?: { columnNames?: boolean }) {
      const [{ columns, rows }] = await send([query]);
      const data = rows.map((row) => row.map(cell) as T);
      return options?.columnNames ? [columns, ...data] : data;
    }
    const statement: D1PreparedStatement = {
      bind: (...values) => prepare(sql, values.map(binding)),
      async first<T>(column?: string) {
        const row = (await all<Record<string, unknown>>()).results[0];
        if (!row) return null;
        if (column === undefined) return row as T;
        if (!Object.hasOwn(row, column))
          throw new Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`);
        return row[column] as T;
      },
      run: all,
      all,
      raw,
    };
    queries.set(statement, query);
    return statement;
  }
  const query = (q: { sql: string; params: unknown[] }): Query => ({
    sql: q.sql,
    params: q.params.map(binding),
  });
  const rankedRead: RankedRead = async (candidates, then, slot, spec) => {
    try {
      const { ids, reply } = await namespace
        .getByName(installId)
        .ranked(query(candidates), query(then), slot, spec);
      return { ids, rows: reply?.rows.map((r) => r.map(cell)) ?? [] };
    } catch (cause) {
      throw new Error(
        `D1_ERROR: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
  };
  const db: RankingDatabase = {
    rankedRead,
    prepare: (sql) => prepare(sql),
    async batch<T>(statements: D1PreparedStatement[]) {
      const batch = statements.map((s) => {
        const query = queries.get(s);
        if (!query) throw new Error("D1_ERROR: Foreign statement");
        return query;
      });
      return (await send(batch)).map(result<T>);
    },
    async exec(sql) {
      const queries = sql
        .trim()
        .split("\n")
        .map((sql) => ({ sql, params: [] }));
      const replies = await send(queries, "D1_EXEC_ERROR");
      return {
        count: queries.length,
        duration: replies.reduce((sum, r) => sum + r.meta.duration, 0),
      };
    },
    withSession: () => ({
      prepare: db.prepare,
      batch: db.batch,
      getBookmark: () => null,
    }),
    async dump() {
      throw new Error("D1_DUMP_ERROR: Use exportSnapshot");
    },
  };
  return db;
}
