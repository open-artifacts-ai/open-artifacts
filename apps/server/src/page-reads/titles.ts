import { and, eq, inArray } from "drizzle-orm";
import { artifacts, shares, spaces } from "../db/schema.js";
import type { Env } from "../env.js";
import { type RequestCaller, requestCallerOf } from "./caller.js";
import { pageDb } from "./db.js";
import { callerShareOn, readableSql } from "./guard.js";

/**
 * Titles of the pages in `ids` that `who` may read right now, from the same
 * statement that checks it. A page that is missing, trashed or unreadable is
 * absent from the map, so it answers exactly like a missing one (rule 11).
 * For references to OTHER pages inside a response (a replaced ask, an inbox
 * row): the reference shows a title only when this holds.
 */
export async function readableTitles(
  env: Env,
  who: RequestCaller,
  ids: readonly string[],
): Promise<Map<string, string>> {
  requestCallerOf(who);
  const out = new Map<string, string>();
  const unique = [...new Set(ids)];
  const db = pageDb(env);
  for (let i = 0; i < unique.length; i += 50) {
    const chunk = unique.slice(i, i + 50);
    const rows = await db
      .select({ id: artifacts.id, title: artifacts.title })
      .from(artifacts)
      .leftJoin(spaces, eq(spaces.id, artifacts.spaceId))
      .leftJoin(shares, callerShareOn(who))
      .where(and(inArray(artifacts.id, chunk), readableSql(who)));
    for (const r of rows) out.set(r.id, r.title);
  }
  return out;
}
