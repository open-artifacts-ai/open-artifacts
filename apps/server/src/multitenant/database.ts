import { DurableObject } from "cloudflare:workers";
import {
  type LibraryRankSpec,
  libraryRanking,
} from "../services/library-vectors.js";
import migrations from "./migrations.gen.json";
import { restore, type Snapshot, snapshot } from "./snapshot.js";

export type Query = { sql: string; params: SqlStorageValue[] };
export type Reply = {
  columns: string[];
  rows: SqlStorageValue[][];
  meta: {
    changes: number;
    last_row_id: number;
    changed_db: boolean;
    rows_read: number;
    rows_written: number;
    duration: number;
    size_after: number;
  };
};

export function migrate(storage: DurableObjectStorage, steps = migrations) {
  const { sql } = storage;
  storage.transactionSync(() => {
    sql.exec(`CREATE TABLE IF NOT EXISTS d1_migrations(
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE,
      applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
    )`);
    const applied = sql
      .exec("SELECT name FROM d1_migrations ORDER BY id")
      .toArray();
    if (applied.some(({ name }, i) => name !== steps[i]?.name))
      throw new Error("Unexpected workspace migration history");
    for (const migration of steps.slice(applied.length)) {
      try {
        sql.exec(migration.sql).toArray();
        sql.exec("INSERT INTO d1_migrations(name) VALUES (?)", migration.name);
      } catch (error) {
        throw new Error(`${migration.name}: ${error}`);
      }
    }
  });
}

// Match D1's per-statement delta, including trigger side effects. SQLite's
// changes() alone would repeat the previous DML count on reads and DDL.
function counters(sql: SqlStorage) {
  return sql
    .exec<{ total: number; last_row_id: number }>(
      "SELECT total_changes() AS total,last_insert_rowid() AS last_row_id",
    )
    .one();
}
function execute(sql: SqlStorage, query: Query): Reply {
  const size = sql.databaseSize;
  const before = counters(sql);
  const start = performance.now();
  const cursor = sql.exec(query.sql, ...query.params);
  const columns = cursor.columnNames;
  const rows = Array.from(cursor.raw());
  const { total, last_row_id } = counters(sql);
  const changes = total - before.total;
  const size_after = sql.databaseSize;
  return {
    columns,
    rows,
    meta: {
      changes,
      last_row_id,
      changed_db:
        changes !== 0 ||
        before.last_row_id !== last_row_id ||
        size !== size_after,
      rows_read: cursor.rowsRead,
      rows_written: cursor.rowsWritten,
      duration: performance.now() - start,
      size_after,
    },
  };
}

/**
 * null `ids`: a candidate has no local vector. null `reply`: there was nothing
 * to read, so the second statement did not run.
 */
export type Ranked = { ids: string[] | null; reply: Reply | null };

export class WorkspaceDbDO extends DurableObject<unknown> {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => migrate(ctx.storage));
  }

  exportSnapshot() {
    return snapshot(this.ctx.storage.sql);
  }
  importSnapshot(data: Snapshot) {
    const { storage } = this.ctx;
    storage.transactionSync(() => {
      if (storage.kv.get("used"))
        throw new Error("Restore requires a fresh workspace");
      restore(storage.sql, data);
      const history = storage.sql
        .exec("select name from d1_migrations order by id")
        .toArray();
      if (
        history.length !== migrations.length ||
        history.some((r, i) => r.name !== migrations[i].name)
      )
        throw new Error("Snapshot migration mismatch");
      storage.kv.put("used", true);
    });
  }

  /**
   * Library search by meaning in one call (#5706): score the vectors of the
   * pages `candidates` picks (vector ID, vector, model, size), then run `then`
   * with the best IDs as its parameter `slot`. Read only.
   */
  ranked(
    candidates: Query,
    then: Query,
    slot: number,
    spec: LibraryRankSpec,
  ): Ranked {
    const { sql } = this.ctx.storage;
    const ranking = libraryRanking(spec);
    for (const [id, vector, model, dims] of sql
      .exec(candidates.sql, ...candidates.params)
      .raw()) {
      ranking.add(
        id as string,
        vector as ArrayBuffer | null,
        model as string | null,
        dims as number | null,
      );
      if (!ranking.complete) break;
    }
    const ids = ranking.result();
    if (!ids?.length) return { ids, reply: null };
    if (slot < 0 || slot >= then.params.length)
      throw new Error("No slot for the ranked IDs");
    const params = [...then.params];
    params[slot] = JSON.stringify(ids);
    return { ids, reply: execute(sql, { sql: then.sql, params }) };
  }

  batch(queries: Query[]): Reply[] {
    const { storage } = this.ctx;
    return storage.transactionSync(() => {
      const results = queries.map((query) => execute(storage.sql, query));
      if (results.some((r) => r.meta.changed_db) && !storage.kv.get("used"))
        storage.kv.put("used", true);
      return results;
    });
  }
}
