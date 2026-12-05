import { type DrizzleD1Database, drizzle } from "drizzle-orm/d1";
import * as schema from "../db/schema.js";
import type { Env } from "../env.js";

// The module's own database, over the whole schema (the page-linked tables
// included). Private to src/page-reads/: the getDb() of db/client.ts, which
// every other file uses, is built over the schema without those tables.

export type PageDb = DrizzleD1Database<typeof schema>;

const dbs = new WeakMap<D1Database, PageDb>();

export function pageDb(env: Pick<Env, "DB">): PageDb {
  let db = dbs.get(env.DB);
  if (!db) {
    db = drizzle(env.DB, { schema });
    dbs.set(env.DB, db);
  }
  return db;
}
