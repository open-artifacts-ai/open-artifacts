import { type DrizzleD1Database, drizzle } from "drizzle-orm/d1";
import type { Env } from "../env.js";

// Page readers use explicit table imports and projections. Registering the
// migration schema here would also expose retired tables and full artifact
// rows through db.query during the two-release removal (#4651).
export type PageDb = DrizzleD1Database;

const dbs = new WeakMap<D1Database, PageDb>();

export function pageDb(env: Pick<Env, "DB">): PageDb {
  let db = dbs.get(env.DB);
  if (!db) {
    db = drizzle(env.DB);
    dbs.set(env.DB, db);
  }
  return db;
}
