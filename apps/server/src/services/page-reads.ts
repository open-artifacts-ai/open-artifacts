import {
  type Authorized,
  type Caller,
  type PageReadAction,
  pageCanQuery,
} from "../auth/authz.js";
import type { Env } from "../env.js";

// The one place that reads page-linked data for a caller outside a statement of
// its own: the batch readers over D1 (a page's title, for a caller who may read
// it now) and the Access-taking wrappers for what D1 cannot join (comment
// threads in the runtime stub, doc text in the DocRoom, version files and
// thumbnails in R2, pictures). The wrappers take the Access that authorize()
// returned, so a read cannot be written before its check. The lint
// (test/node/page-readers-lint.test.ts) holds every other reader to the guard.

/**
 * Titles of the pages in `ids` that `who` may take `action` on right now, in
 * the same statement that checks it (pageCanQuery). A page that is missing,
 * trashed or unreadable is absent from the map: it answers like a missing one.
 */
export async function readableTitles(
  env: Env,
  who: Caller,
  ids: readonly string[],
  action: PageReadAction = "view",
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...new Set(ids)];
  for (let i = 0; i < unique.length; i += 40) {
    const chunk = unique.slice(i, i + 40);
    const guard = pageCanQuery(env, who, "a.id", action);
    const { results } = await env.DB.prepare(
      `select a.id as id, a.title as title from artifacts a
        where a.id in (${chunk.map(() => "?").join(",")}) and ${guard.sql}`,
    )
      .bind(...chunk, ...guard.params)
      .all<{ id: string; title: string }>();
    for (const r of results) out.set(r.id, r.title);
  }
  return out;
}

/** The access an authorize() call returned, for the wrappers below. */
export type PageAccess<A extends PageReadAction = PageReadAction> =
  Authorized<A>;
