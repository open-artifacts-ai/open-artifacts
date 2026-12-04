import {
  type Authorized,
  authorizedCaller,
  authorizedPage,
  type Caller,
  callerOf,
  type PageReadAction,
  pageCanQuery,
} from "../auth/authz.js";
import { capsReads } from "../auth/policy.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import {
  type ArtifactRuntime,
  runtimeCall,
  runtimeStub,
} from "../runtime/do.js";
import type { CommentStatus } from "./comment-rules.js";
import type { ManifestEntry } from "./manifest.js";
import { getUser } from "./users.js";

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

const notFound = () => new ApiError("not_found", "Not found");

/**
 * A signed-in caller reloaded from the users table. A cap that narrows reads
 * on the row now replaces the one the request came with; otherwise the
 * request's cap (such as an agent token's) is kept; null when the member is gone. Anyone else is as they were.
 */
async function callerNow(env: Env, who: Caller): Promise<Caller | null> {
  if (who.kind !== "user") return who;
  const fresh = await getUser(env, who.user.id);
  if (!fresh) return null;
  const now = callerOf(fresh);
  if (now.kind !== "user") return now;
  // Only ever tighten: a restriction on the row now wins over whatever cap the
  // request came with (a "plan" cap does not narrow reads); a cap the request
  // came with that the row does not carry (a code session's "guest") is kept.
  const cap = capsReads(now.cap) || !who.cap ? now.cap : who.cap;
  return { ...now, cap };
}

/**
 * The recheck every release of mutable content ends with: ONE D1 read of the
 * guard (pageCanQuery for the proof's caller, page and action), made AFTER the
 * content was fetched from its store (a Durable Object, an R2 key that can be
 * replaced). A caller whose access ended since authorize() gets not_found, the
 * same as a missing page (rule 11), and the fetched content is dropped. The
 * wrappers below run it, so a caller cannot skip it.
 */
export async function recheckAccess<A extends PageReadAction>(
  env: Env,
  proof: Authorized<A>,
  action: A,
  /** An R2 object fetched for this release: its stream is cancelled when the recheck refuses. */
  drop?: R2ObjectBody | null,
): Promise<void> {
  await recheckCaller(
    env,
    authorizedCaller(proof, action),
    authorizedPage(proof, action),
    action,
    drop,
  );
}

/**
 * recheckAccess for a writer that holds no read proof but the request's own
 * caller (the CommentViewer): the same read of the guard, made after the
 * store was fetched, with the caller as they are now.
 */
export async function recheckCaller(
  env: Env,
  was: Caller,
  page: string,
  action: PageReadAction,
  drop?: R2ObjectBody | null,
): Promise<void> {
  // The caller as they are NOW: a demotion, a restriction, a removal from the
  // org (users.role, the restricted flags, the member row) made since the
  // proof was minted is seen, not only a change of the page (shares, space
  // roles, visibility, trash).
  const who = await callerNow(env, was);
  if (!who) {
    await drop?.body.cancel().catch(() => {});
    throw notFound();
  }
  const guard = pageCanQuery(env, who, "a.id", action);
  const row = await env.DB.prepare(
    `select 1 as ok from artifacts a where a.id = ? and ${guard.sql}`,
  )
    .bind(page, ...guard.params)
    .first<{ ok: number }>();
  if (!row) {
    await drop?.body.cancel().catch(() => {});
    throw notFound();
  }
}

// -- Comment threads (the runtime stub): a thread read takes the Access that
// authorize(..., "comments.read") returned, and releases what the store held
// only after a recheck made after the fetch.

/** The page's threads, newest activity first, and the open count. */
export async function threadsFor(
  env: Env,
  access: Authorized<"comments.read">,
  status: CommentStatus | "all",
  since?: Parameters<ArtifactRuntime["commentsList"]>[1],
) {
  const out = await runtimeCall(() =>
    runtimeStub(env, authorizedPage(access, "comments.read")).commentsList(
      status,
      since,
    ),
  );
  await recheckAccess(env, access, "comments.read");
  return out;
}

/** One thread, straight from the store. */
export async function threadFor(
  env: Env,
  access: Authorized<"comments.read">,
  threadId: string,
) {
  const out = await runtimeCall(() =>
    runtimeStub(env, authorizedPage(access, "comments.read")).commentsGet(
      threadId,
    ),
  );
  await recheckAccess(env, access, "comments.read");
  return out;
}

/** One thread and the page's latest activity (the cursor). */
export async function threadWithLatestFor(
  env: Env,
  access: Authorized<"comments.read">,
  threadId: string,
) {
  const out = await runtimeCall(() =>
    runtimeStub(
      env,
      authorizedPage(access, "comments.read"),
    ).commentsGetWithLatest(threadId),
  );
  await recheckAccess(env, access, "comments.read");
  return out;
}

// -- The page's data store (the runtime stub): documents the page's own code
// and its writers put there. Mutable content, like comments: a read takes the
// proof that authorize(..., "data.read") returned, targets the page that proof
// names, and releases what the store held only after a recheck.

/** One document of the page's data store. */
export async function dataGetFor(
  env: Env,
  access: Authorized<"data.read">,
  collection: string,
  id: string,
) {
  const out = await runtimeCall(() =>
    runtimeStub(env, authorizedPage(access, "data.read")).get(collection, id),
  );
  await recheckAccess(env, access, "data.read");
  return out;
}

/** A page of documents of one collection. */
export async function dataListFor(
  env: Env,
  access: Authorized<"data.read">,
  collection: string,
  cursor?: string,
  limit?: number,
) {
  const out = await runtimeCall(() =>
    runtimeStub(env, authorizedPage(access, "data.read")).list(
      collection,
      cursor,
      limit,
    ),
  );
  await recheckAccess(env, access, "data.read");
  return out;
}

/** A page of documents of one collection, within a size budget (the MCP list). */
export async function dataListBudgetedFor(
  env: Env,
  access: Authorized<"data.read">,
  collection: string,
  cursor: string | undefined,
  limit: number,
  maxBytes: number,
) {
  const out = await runtimeCall(() =>
    runtimeStub(env, authorizedPage(access, "data.read")).listBudgeted(
      collection,
      cursor,
      limit,
      maxBytes,
    ),
  );
  await recheckAccess(env, access, "data.read");
  return out;
}

/** The documents of one collection that match a query. */
export async function dataQueryFor(
  env: Env,
  access: Authorized<"data.read">,
  collection: string,
  q: Parameters<ArtifactRuntime["query"]>[1],
) {
  const out = await runtimeCall(() =>
    runtimeStub(env, authorizedPage(access, "data.read")).query(collection, q),
  );
  await recheckAccess(env, access, "data.read");
  return out;
}

/** How many documents a collection holds. */
export async function dataCountFor(
  env: Env,
  access: Authorized<"data.read">,
  collection: string,
) {
  const out = await runtimeCall(() =>
    runtimeStub(env, authorizedPage(access, "data.read")).count(collection),
  );
  await recheckAccess(env, access, "data.read");
  return out;
}

// -- The doc room (a Durable Object): unsaved edits newer than the last version.

/** The doc as Markdown right now, unsaved edits included; `fallback` when the room is unavailable. */
export async function docMarkdownFor(
  env: Env,
  access: Authorized<"view">,
  fallback: string,
): Promise<string> {
  const rooms = env.DOC_ROOM;
  if (!rooms) return fallback;
  const page = authorizedPage(access, "view");
  const text = await rooms
    .get(rooms.idFromName(page))
    .markdown()
    .catch(() => fallback);
  await recheckAccess(env, access, "view");
  return text;
}

// -- R2: version files and thumbnails.

/**
 * One file of one version, with the manifest's content type. The statement
 * that selects the manifest carries the guard (pageCanQuery for the caller the
 * proof was minted for, never a separate one) and
 * binds the page id the proof names, so a caller whose access has ended since
 * authorize() reads nothing, and a version committed after that is not served.
 */
export async function versionFileFor(
  env: Env,
  access: Authorized<"version.file">,
  v: number,
  path: string,
): Promise<{ body: R2ObjectBody; contentType: string }> {
  const guard = pageCanQuery(
    env,
    authorizedCaller(access, "version.file"),
    "v.artifact_id",
    "version.file",
  );
  const row = await env.DB.prepare(
    `select v.manifest from versions v
      where v.artifact_id = ? and v.version = ? and ${guard.sql}`,
  )
    .bind(authorizedPage(access, "version.file"), v, ...guard.params)
    .first<{ manifest: string }>();
  if (!row) throw notFound();
  const entry = (JSON.parse(row.manifest) as ManifestEntry[]).find(
    (e) => e.path === path,
  );
  if (!entry) throw notFound();
  // page-read-ok: after-guard the key comes from the manifest selected under the guard just above; the file of a version is immutable
  const body = await env.FILES.get(entry.key);
  if (!body) throw notFound();
  return { body, contentType: entry.contentType };
}

/** The page's thumbnail object, or 404 when it has none. */
export async function thumbnailFor(
  env: Env,
  access: Authorized<"thumbnail.read">,
): Promise<R2ObjectBody> {
  const page = authorizedPage(access, "thumbnail.read");
  // The key is replaced when the page gets a new thumbnail: released only
  // after a recheck made after the fetch.
  const body = access.artifact.hasThumbnail
    ? await env.FILES.get(`thumbs/${page}.webp`)
    : null;
  await recheckAccess(env, access, "thumbnail.read", body);
  if (!body) throw notFound();
  return body;
}
