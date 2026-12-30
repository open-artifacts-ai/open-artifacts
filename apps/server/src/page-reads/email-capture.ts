import { DEFAULT_CAPTURE_FOLDER_NAME, type Member, newId } from "@oa/shared";
import { requireFreeStorage } from "../billing/caps.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import { makeFolder } from "./folders-lifecycle.js";
import { publishOrdinary } from "./version-writes.js";

export type CapturedAttachmentInput = {
  filename: string;
  entryPath: string;
  contentType: string;
  format: "pdf" | "image";
  content: Uint8Array;
};

/**
 * Store a verified inbound email attachment through the existing
 * `reserved_artifacts` + `uploads` + `publishOrdinary` pipeline (#5725).
 * Enforces `requireFreeStorage` before writing to R2 and never deletes an R2
 * object whose artifact row already committed.
 */
export async function publishCapturedAttachment(
  env: Env,
  user: Member,
  parentId: string,
  att: CapturedAttachmentInput,
  now: number,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<boolean> {
  const childId = newId();
  const uploadId = newId();
  const r2Key = `files/${childId}/${newId()}`;
  let putDone = false;
  let committed = false;

  try {
    await requireFreeStorage(env, att.content.byteLength);
    await env.FILES.put(r2Key, att.content, {
      httpMetadata: { contentType: att.contentType },
    });
    putDone = true;

    await env.DB.batch([
      stmt(
        env.DB,
        `insert into reserved_artifacts (id, user_id, created_at, attach_to, attach_label)
         values (?1, ?2, ?3, ?4, ?5)`,
      ).bind(childId, user.id, now, parentId, att.filename),
      stmt(
        env.DB,
        `insert into uploads (id, artifact_id, user_id, r2_key, size, content_type, path, created_at, received_at, consumed)
         values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, 0)`,
      ).bind(
        uploadId,
        childId,
        user.id,
        r2Key,
        att.content.byteLength,
        att.contentType,
        att.entryPath,
        now,
      ),
    ]);

    await publishOrdinary(
      env,
      user,
      {
        id: childId,
        title: att.filename,
        format: att.format,
        entry: att.entryPath,
        files: { [att.entryPath]: { uploadId } },
        visibility: "private",
      },
      null,
      ctx,
      "create",
      { now },
    );
    committed = true;
    return true;
  } catch (err) {
    if (!committed) {
      // Belt-and-suspenders: if publishOrdinary threw after committing its D1
      // batch, keep the R2 object intact so the committed artifact never breaks.
      const exists = await stmt(
        env.DB,
        "select 1 as ok from artifacts where id = ?1",
      )
        .bind(childId)
        .first<{ ok: number }>()
        .catch(() => ({ ok: 1 }));
      if (!exists) {
        if (putDone) {
          await env.FILES.delete(r2Key).catch(() => {});
        }
        await env.DB.batch([
          stmt(env.DB, "delete from uploads where id = ?1").bind(uploadId),
          stmt(env.DB, "delete from reserved_artifacts where id = ?1").bind(
            childId,
          ),
        ]).catch(() => {});
      }
    }
    logWarn("email_capture_attachment_failed", err, {
      format: att.format,
    });
    return false;
  }
}

export type CapturedPdfInput = {
  title: string;
  description: string;
  entryPath: string;
  content: Uint8Array;
  folderId: string | null;
};

/**
 * Store a verified public PDF fetched by URL Quick Capture (#5722) through
 * the existing `reserved_artifacts` + `uploads` + `publishOrdinary` pipeline.
 * Private-by-default (`Only me`), enforces `requireFreeStorage`, and cleans up
 * R2/D1 only when the artifact row did not commit.
 */
export async function publishCapturedPdf(
  env: Env,
  user: Member,
  pdf: CapturedPdfInput,
  now: number,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<{ id: string; url: string }> {
  const artifactId = newId();
  const uploadId = newId();
  const r2Key = `files/${artifactId}/${newId()}`;
  let putDone = false;
  let committed = false;

  try {
    await requireFreeStorage(env, pdf.content.byteLength);
    await env.FILES.put(r2Key, pdf.content, {
      httpMetadata: { contentType: "application/pdf" },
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
         values (?1, ?2, ?3, ?4, ?5, 'application/pdf', ?6, ?7, ?7, 0)`,
      ).bind(
        uploadId,
        artifactId,
        user.id,
        r2Key,
        pdf.content.byteLength,
        pdf.entryPath,
        now,
      ),
    ]);

    const published = await publishOrdinary(
      env,
      user,
      {
        id: artifactId,
        title: pdf.title,
        description: pdf.description,
        format: "pdf",
        entry: pdf.entryPath,
        files: { [pdf.entryPath]: { uploadId } },
        visibility: "private",
        ...(pdf.folderId ? { folderId: pdf.folderId } : {}),
      },
      null,
      ctx,
      "create",
      { now },
    );
    committed = true;
    return { id: published.id, url: published.url };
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

/**
 * Resolve or auto-create the caller's top-level private `Captures` folder (#5722).
 * Refuses if the existing folder is shared so `Only me` stays guaranteed.
 */
export async function ensurePrivateCapturesFolder(
  env: Env,
  user: Member,
): Promise<{ id: string; name: string }> {
  const findExisting = () =>
    stmt(
      env.DB,
      `select id, name,
              exists (
                select 1 from share_rows sr
                where sr.resource_kind = 'folder' and sr.resource_id = folders.id
              ) as has_share
       from folders
       where space_id = ?1 and parent_id is null
         and name = ?2 collate nocase and deleted_at is null and kind = 'normal'
       limit 1`,
    )
      .bind(user.id, DEFAULT_CAPTURE_FOLDER_NAME)
      .first<{ id: string; name: string; has_share: number }>();

  const existing = await findExisting();
  if (existing) {
    if (existing.has_share === 1) {
      throw new ApiError(
        "bad_request",
        "Your Captures folder is shared. Choose a private folder so this capture stays Only me.",
      );
    }
    return { id: existing.id, name: existing.name };
  }

  try {
    const created = await makeFolder(env, user, {
      name: DEFAULT_CAPTURE_FOLDER_NAME,
      spaceId: user.id,
    });
    return { id: created.id, name: created.name };
  } catch (e) {
    if (e instanceof ApiError && e.code === "conflict") {
      const winner = await findExisting();
      if (winner) {
        if (winner.has_share === 1) {
          throw new ApiError(
            "bad_request",
            "Your Captures folder is shared. Choose a private folder so this capture stays Only me.",
          );
        }
        return { id: winner.id, name: winner.name };
      }
    }
    throw e;
  }
}

/**
 * Validate a caller-chosen destination folder for private-only URL capture (#5722).
 * Returns uniform 404 for missing, trashed, sealed, other-user, or trashed-ancestor
 * folders (no existence oracle), and refuses folders with direct or inherited shares.
 */
export async function resolvePrivateCaptureFolder(
  env: Env,
  user: Member,
  requested: string | null | undefined,
): Promise<{ id: string | null; name: string }> {
  if (requested === null) {
    return { id: null, name: "Library" };
  }
  if (requested === undefined) {
    return ensurePrivateCapturesFolder(env, user);
  }
  const row = await stmt(
    env.DB,
    `select id, name, kind, space_id, deleted_at,
            exists (
              select 1 from folder_paths fp
              join folders af on af.id = fp.ancestor_id
              where fp.folder_id = folders.id and af.deleted_at is not null
            ) as has_trashed_ancestor,
            exists (
              select 1 from folder_paths fp
              join folders af on af.id = fp.ancestor_id
                and af.deleted_at is null
                and af.space_id = ?2
              join share_rows sr on sr.resource_kind = 'folder'
                and sr.resource_id = af.id
              where fp.folder_id = folders.id
            ) as has_share
     from folders where id = ?1`,
  )
    .bind(requested, user.id)
    .first<{
      id: string;
      name: string;
      kind: string;
      space_id: string;
      deleted_at: number | null;
      has_trashed_ancestor: number;
      has_share: number;
    }>();

  if (
    !row ||
    row.deleted_at !== null ||
    row.has_trashed_ancestor === 1 ||
    row.kind !== "normal" ||
    row.space_id !== user.id
  ) {
    throw new ApiError("not_found", "Folder not found.");
  }

  if (row.has_share === 1) {
    throw new ApiError(
      "bad_request",
      "Choose a private folder that isn't shared so this capture stays Only me.",
    );
  }

  return { id: row.id, name: row.name };
}
