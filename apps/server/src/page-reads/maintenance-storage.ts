import { COMMENT_PICTURE_PENDING_TTL_MS, LIMITS } from "@oa/shared";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { maintenanceUnit } from "../services/maintenance-budget.js";

type PictureTable = "comment_pictures" | "chat_pictures";

const SWEEP_BATCH = 500;

/**
 * Deletes unconsumed uploads older than LIMITS.uploadTtlHours (row + R2 object),
 * then reservations that old with no artifact and no remaining upload.
 * Returns the number of uploads deleted.
 */
export async function sweepExpiredUploads(
  env: Env,
  now: number,
): Promise<number> {
  const result = await maintenanceUnit(env, 5, (e) => sweepUploadsUnit(e, now));
  return result.admitted ? result.value : 0;
}

async function sweepUploadsUnit(env: Env, now: number): Promise<number> {
  const cutoff = now - LIMITS.uploadTtlHours * 3600 * 1000;
  const db = env.DB;
  const { results } = await db
    .prepare(
      "select id, r2_key from uploads where consumed = 0 and created_at < ? limit ?",
    )
    .bind(cutoff, SWEEP_BATCH)
    .all<{ id: string; r2_key: string }>();
  if (results.length) {
    await env.FILES.delete(results.map((r) => r.r2_key));
    await db
      .prepare(
        "delete from uploads where id in (select value from json_each(?))",
      )
      .bind(JSON.stringify(results.map((r) => r.id)))
      .run();
  }
  await db
    .prepare(
      `delete from reserved_artifacts where created_at < ?
         and not exists (select 1 from artifacts a where a.id = reserved_artifacts.id)
         and not exists (select 1 from uploads u where u.artifact_id = reserved_artifacts.id)`,
    )
    .bind(cutoff)
    .run();
  return results.length;
}

/** The daily sweep: reservations and uploads no comment used for an hour, and rows stuck under a "hold:" claim that long (and their bytes). */
export async function sweepPendingPictures(
  env: Env,
  now: number,
  table: PictureTable = "comment_pictures",
): Promise<number> {
  if (table !== "comment_pictures" && table !== "chat_pictures")
    throw new TypeError("invalid picture sweep target");
  const result = await maintenanceUnit(env, 4, (e) =>
    sweepPicturesUnit(e, now, table),
  );
  return result.admitted ? result.value : 0;
}

async function sweepPicturesUnit(
  env: Env,
  now: number,
  table: PictureTable = "comment_pictures",
): Promise<number> {
  const { results } = await stmt(
    env.DB,
    `select id, r2_key from ${table}
      where (${table === "chat_pictures" ? "message_id" : "comment_id"} is null ${table === "comment_pictures" ? "or comment_id like 'hold:%'" : ""}) and created_at < ?1 limit 500`,
  )
    .bind(now - COMMENT_PICTURE_PENDING_TTL_MS)
    .all<{ id: string; r2_key: string }>();
  if (results.length === 0) return 0;
  await env.FILES.delete(results.map((r) => r.r2_key));
  await stmt(
    env.DB,
    `delete from ${table} where id in (select value from json_each(?1))`,
  )
    .bind(JSON.stringify(results.map((r) => r.id)))
    .run();
  return results.length;
}
