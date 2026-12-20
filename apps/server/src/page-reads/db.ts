import { type DrizzleD1Database, drizzle } from "drizzle-orm/d1";
import type { Env } from "../env.js";

// Page readers use explicit projections without registering relational queries.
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
