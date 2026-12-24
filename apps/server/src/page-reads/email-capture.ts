import { type Member, newId } from "@oa/shared";
import { requireFreeStorage } from "../billing/caps.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { logWarn } from "../log.js";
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
