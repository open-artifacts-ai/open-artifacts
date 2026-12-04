import {
  type Authorized,
  authorizedPage,
  type Caller,
  type PageReadAction,
  pageCanQuery,
} from "../auth/authz.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import {
  type ArtifactRuntime,
  runtimeCall,
  runtimeStub,
} from "../runtime/do.js";
import type { CommentStatus } from "./comment-rules.js";
import type { ManifestEntry } from "./manifest.js";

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

// -- Comment threads (the runtime stub): a thread read takes the Access that
// authorize(..., "comments.read") returned.

/** The page's threads, newest activity first, and the open count. */
export const threadsFor = (
  env: Env,
  access: Authorized<"comments.read">,
  status: CommentStatus | "all",
  since?: Parameters<ArtifactRuntime["commentsList"]>[1],
) =>
  runtimeCall(() =>
    runtimeStub(env, authorizedPage(access, "comments.read")).commentsList(
      status,
      since,
    ),
  );

/** One thread, straight from the store. */
export const threadFor = (
  env: Env,
  access: Authorized<"comments.read">,
  threadId: string,
) =>
  runtimeCall(() =>
    runtimeStub(env, authorizedPage(access, "comments.read")).commentsGet(
      threadId,
    ),
  );

/** One thread and the page's latest activity (the cursor). */
export const threadWithLatestFor = (
  env: Env,
  access: Authorized<"comments.read">,
  threadId: string,
) =>
  runtimeCall(() =>
    runtimeStub(
      env,
      authorizedPage(access, "comments.read"),
    ).commentsGetWithLatest(threadId),
  );

// -- The doc room (a Durable Object): unsaved edits newer than the last version.

/** The doc as Markdown right now, unsaved edits included; `fallback` when the room is unavailable. */
export async function docMarkdownFor(
  env: Env,
  access: Authorized<"view">,
  fallback: string,
): Promise<string> {
  const rooms = env.DOC_ROOM;
  if (!rooms) return fallback;
  return rooms
    .get(rooms.idFromName(authorizedPage(access, "view")))
    .markdown()
    .catch(() => fallback);
}

// -- R2: version files and thumbnails.

/**
 * One file of one version, with the manifest's content type. The statement
 * that selects the manifest carries the guard (pageCanQuery for `who`) and
 * binds the page id the proof names, so a caller whose access has ended since
 * authorize() reads nothing, and a version committed after that is not served.
 */
export async function versionFileFor(
  env: Env,
  who: Caller,
  access: Authorized<"version.file">,
  v: number,
  path: string,
): Promise<{ body: R2ObjectBody; contentType: string }> {
  const guard = pageCanQuery(env, who, "v.artifact_id", "version.file");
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
  const body = await env.FILES.get(entry.key);
  if (!body) throw notFound();
  return { body, contentType: entry.contentType };
}

/** The page's thumbnail object, or 404 when it has none. */
export async function thumbnailFor(
  env: Env,
  access: Authorized<"thumbnail.read">,
): Promise<R2ObjectBody> {
  const body = access.artifact.hasThumbnail
    ? await env.FILES.get(
        `thumbs/${authorizedPage(access, "thumbnail.read")}.webp`,
      )
    : null;
  if (!body) throw notFound();
  return body;
}
