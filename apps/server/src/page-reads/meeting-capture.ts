import {
  DEFAULT_MEETINGS_FOLDER_NAME,
  LIMITS,
  type Member,
  newId,
} from "@oa/shared";
import { requireFreeStorage } from "../billing/caps.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { utf8Encoder } from "../util/text.js";
import { makeFolder } from "./folders-lifecycle.js";
import { publishOrdinary } from "./version-writes.js";

export type ResolvedMeetingFolder = {
  folderId: string | null;
  folderName: string | null;
};

/**
 * Returns true if `folderId` has a direct or ancestor-inherited share grant.
 * Ensures a capture promising `Only me` / `visibility: "private"` never
 * silently grants access to third parties via folder share inheritance.
 */
async function folderHasInheritedShare(
  env: Env,
  folderId: string,
): Promise<boolean> {
  const shared = await stmt(
    env.DB,
    `select 1 as ok
     from share_rows sr
     where sr.resource_kind = 'folder'
       and (
         sr.resource_id = ?1
         or sr.resource_id in (
           select fp.ancestor_id
           from folder_paths fp
           where fp.folder_id = ?1
         )
       )
     limit 1`,
  )
    .bind(folderId)
    .first<{ ok: number }>();
  return shared !== null;
}

/**
 * Resolve the destination folder for a private meeting capture (#5723).
 * Only writable, non-deleted, non-sealed, unshared folders in the caller's
 * personal space are eligible. Folders outside the caller's personal space
 * return 404 (Rule 11: no cross-user existence oracle).
 */
export async function resolveMeetingFolder(
  env: Env,
  user: Member,
  requestedFolderId: string | null | undefined,
): Promise<ResolvedMeetingFolder> {
  if (requestedFolderId === null) {
    return { folderId: null, folderName: null };
  }

  if (typeof requestedFolderId === "string") {
    const row = await stmt(
      env.DB,
      `select id, name, space_id, kind, deleted_at
       from folders
       where id = ?1
       limit 1`,
    )
      .bind(requestedFolderId)
      .first<{
        id: string;
        name: string;
        space_id: string;
        kind: string;
        deleted_at: number | null;
      }>();

    // Rule 11: return identical 404 for missing, deleted, or foreign folders.
    if (!row || row.deleted_at !== null || row.space_id !== user.id) {
      throw new ApiError("not_found", "Selected folder not found.");
    }
    if (row.kind !== "normal") {
      throw new ApiError(
        "forbidden",
        "Choose a private folder in your Library.",
      );
    }
    if (await folderHasInheritedShare(env, row.id)) {
      throw new ApiError(
        "forbidden",
        "This folder is shared. Choose a private folder so your transcript stays Only me.",
      );
    }
    return { folderId: row.id, folderName: row.name };
  }

  // Default: caller's personal `Meetings` folder (auto-created if absent).
  const findExisting = () =>
    stmt(
      env.DB,
      `select id, name from folders
       where space_id = ?1 and parent_id is null
         and name = ?2 collate nocase and deleted_at is null and kind = 'normal'
       limit 1`,
    )
      .bind(user.id, DEFAULT_MEETINGS_FOLDER_NAME)
      .first<{ id: string; name: string }>();

  const existing = await findExisting();
  if (existing) {
    if (await folderHasInheritedShare(env, existing.id)) {
      throw new ApiError(
        "forbidden",
        "Your Meetings folder is shared. Choose a private folder so your transcript stays Only me.",
      );
    }
    return { folderId: existing.id, folderName: existing.name };
  }

  try {
    const created = await makeFolder(env, user, {
      name: DEFAULT_MEETINGS_FOLDER_NAME,
      spaceId: user.id,
    });
    return { folderId: created.id, folderName: created.name };
  } catch (e) {
    if (
      e instanceof ApiError &&
      (e.code === "conflict" || e.code === "folder_name_taken")
    ) {
      const winner = await findExisting();
      if (winner) {
        if (await folderHasInheritedShare(env, winner.id)) {
          throw new ApiError(
            "forbidden",
            "Your Meetings folder is shared. Choose a private folder so your transcript stays Only me.",
          );
        }
        return { folderId: winner.id, folderName: winner.name };
      }
    }
    throw e;
  }
}

export type PublishMeetingMarkdownInput = {
  title: string;
  description: string;
  markdown: string;
  folderId: string | null;
};

/**
 * Publish a private (`Only me`) Meeting Markdown artifact (#5723).
 * Uses inline content when the rendered Markdown fits within `LIMITS.inlineBytes`,
 * and automatically streams larger transcripts (up to 1 MiB) through the existing
 * `reserved_artifacts` + `uploads` + `publishOrdinary` pipeline.
 */
export async function publishMeetingMarkdown(
  env: Env,
  user: Member,
  input: PublishMeetingMarkdownInput,
  now: number,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<{ id: string }> {
  const bytes = utf8Encoder.encode(input.markdown);
  if (bytes.byteLength <= LIMITS.inlineBytes) {
    return publishOrdinary(
      env,
      user,
      {
        title: input.title,
        description: input.description,
        format: "markdown",
        entry: "meeting.md",
        content: input.markdown,
        visibility: "private",
        ...(input.folderId ? { folderId: input.folderId } : {}),
      },
      null,
      ctx,
      "create",
    );
  }

  const artifactId = newId();
  const uploadId = newId();
  const r2Key = `files/${artifactId}/${newId()}`;
  let putDone = false;
  let committed = false;

  try {
    await requireFreeStorage(env, bytes.byteLength);
    await env.FILES.put(r2Key, bytes, {
      httpMetadata: { contentType: "text/markdown; charset=utf-8" },
    });
    putDone = true;

    await env.DB.batch([
      stmt(
        env.DB,
        `insert into reserved_artifacts (id, user_id, created_at)
         values (?1, ?2, ?3)`,
      ).bind(artifactId, user.id, now),
      stmt(
        env.DB,
        `insert into uploads (id, artifact_id, user_id, r2_key, size, content_type, path, created_at, received_at, consumed)
         values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, 0)`,
      ).bind(
        uploadId,
        artifactId,
        user.id,
        r2Key,
        bytes.byteLength,
        "text/markdown; charset=utf-8",
        "meeting.md",
        now,
      ),
    ]);

    const published = await publishOrdinary(
      env,
      user,
      {
        id: artifactId,
        title: input.title,
        description: input.description,
        format: "markdown",
        entry: "meeting.md",
        files: { "meeting.md": { uploadId } },
        visibility: "private",
        ...(input.folderId ? { folderId: input.folderId } : {}),
      },
      null,
      ctx,
      "create",
      { now },
    );
    committed = true;
    return published;
  } catch (err) {
    if (!committed) {
      const exists = await stmt(
        env.DB,
        "select 1 as ok from artifacts where id = ?1",
      )
        .bind(artifactId)
        .first<{ ok: number }>()
        .catch(() => ({ ok: 1 }));
      if (!exists) {
        if (putDone) {
          await env.FILES.delete(r2Key).catch(() => {});
        }
        await env.DB.batch([
          stmt(env.DB, "delete from uploads where id = ?1").bind(uploadId),
          stmt(env.DB, "delete from reserved_artifacts where id = ?1").bind(
            artifactId,
          ),
        ]).catch(() => {});
      }
    }
    throw err;
  }
}
