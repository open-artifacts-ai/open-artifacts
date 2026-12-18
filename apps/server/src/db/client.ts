import { eq } from "drizzle-orm";
import { type DrizzleD1Database, drizzle } from "drizzle-orm/d1";
import type { Env } from "../env.js";
import * as schema from "./schema.js";

/**
 * The page-linked tables (docs/design/page-reads.md): only src/page-reads/
 * reads them, through its own drizzle instance (page-reads/db.ts). The getDb()
 * every other file uses is built over the schema WITHOUT them, so drizzle's
 * relational API and its table metadata (`db.query.<table>`, `db._.schema`,
 * `db._.fullSchema`) reach no page table outside the module, neither at
 * compile time nor at run time. The page-reads lint checks this list equals
 * its own.
 */
const PAGE_LINKED = [
  "artifacts",
  "versions",
  "designRequests",
  "versionContributors",
  "shares",
  "legacyViewerComments",
  "artifactAsks",
  "heldRequests",
  "heldRequestItems",
  "listedDeliveries",
  "agentListens",
  "inboxItems",
  "inboxLater",
  "chatMessages",
  "inboxMutes",
  "pushPending",
  "uploads",
  "follows",
  "askFollows",
  "commentPictures",
  "chatPictures",
  "spaces",
] as const satisfies readonly (keyof typeof schema)[];

type OutsideSchema = Omit<typeof schema, (typeof PAGE_LINKED)[number]>;

const outsideSchema = Object.fromEntries(
  Object.entries(schema).filter(
    ([k]) => !(PAGE_LINKED as readonly string[]).includes(k),
  ),
) as OutsideSchema;

export type Db = DrizzleD1Database<OutsideSchema>;

/**
 * One drizzle instance per D1 binding: drizzle() walks the whole schema
 * (extractTablesRelationalConfig) on every construction, which showed up in
 * every request's CPU profile. The instance holds no per-request state.
 */
const dbs = new WeakMap<D1Database, Db>();

/** The database outside src/page-reads/: no page-linked table in its schema. */
export function getDb(env: Pick<Env, "DB">): Db {
  let db = dbs.get(env.DB);
  if (!db) {
    db = drizzle(env.DB, { schema: outsideSchema });
    dbs.set(env.DB, db);
  }
  return db;
}

// Module-scope warm-up (startup limit, not a request's CPU): the first
// drizzle() and the first query build compile drizzle's code paths, ~1 ms of a
// cold isolate's first request. No binding is touched: the client is a
// placeholder and toSQL() only renders.
drizzle({} as D1Database, { schema: outsideSchema })
  .select()
  .from(schema.tokens)
  .where(eq(schema.tokens.tokenHash, ""))
  .limit(1)
  .toSQL();
