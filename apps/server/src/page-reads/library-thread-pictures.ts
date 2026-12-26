// #6022: private pictures attached to Library @Assistant thread messages.
// Reuses the #2508/#3007 validation, EXIF stripping, downscaling and R2 storage
// pattern, strictly scoped to one member (user_id) with zero cross-user access.
import {
  COMMENT_PICTURE_HEIC_MESSAGE,
  COMMENT_PICTURE_MAX_BYTES,
  COMMENT_PICTURE_PENDING_MAX,
  COMMENT_PICTURE_PENDING_TTL_MS,
  COMMENT_PICTURE_RESERVATIONS_PER_DAY,
  COMMENT_PICTURES_MAX,
  type CommentPicture,
  type CommentPictureRef,
  type CommentPictureReserve,
  type CommentPictureReserved,
  CommentPictureTypeSchema,
  isId,
  type Member,
  newId,
  R,
} from "@oa/shared";
import { contentKey } from "../auth/keys.js";
import { requireFreeStorage } from "../billing/caps.js";
import { stmt } from "../db/stmt.js";
import { takeAll } from "../email/send.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import {
  asPicture,
  cleanAlt,
  fitForStorage,
} from "../services/comment-pictures.js";
import { readPicture } from "../services/picture-image.js";
import { hmacSign, hmacVerify } from "../util/crypto.js";

const digestHex = async (b: Uint8Array): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource))]
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");

const MAX_SIDE = 16_384;
const MAX_PIXELS = 50_000_000;
const PUT_TTL_SEC = 600;
const MB = COMMENT_PICTURE_MAX_BYTES / 1024 / 1024;
const notFound = () => new ApiError("not_found", "Not found");

const HEIC_TYPES = new Set([
  "image/heic",
  "image/heif",
  "image/heic-sequence",
  "image/heif-sequence",
]);

const signingKey = (env: Env) => contentKey(env, "oa:upload");
/** Distinct prefix so a comment-picture or artifact-upload signature can never verify here. */
const payload = (id: string, exp: number) => `lpic:${id}:${exp}`;

export const signLibraryPicture = async (
  env: Env,
  id: string,
  exp: number,
): Promise<string> => hmacSign(await signingKey(env), payload(id, exp));

type Row = {
  id: string;
  user_id: string;
  type: string;
  r2_key: string;
  bytes: number;
  w: number;
  h: number;
  expected_sha256: string | null;
  alt: string | null;
  message_id: string | null;
  position: number;
  created_at: number;
  received_at: number | null;
};

export type LibraryPictureHit = {
  body: ReadableStream;
  type: string;
  bytes: number;
  w: number;
  h: number;
};

/**
 * POST R.assistantThreadPictures: reserves one private picture for the caller's
 * Library @Assistant conversation.
 */
export async function reserveLibraryPicture(
  env: Env,
  user: Member,
  input: CommentPictureReserve,
  now = Date.now(),
): Promise<CommentPictureReserved> {
  const type = input.type.trim().toLowerCase();
  if (HEIC_TYPES.has(type))
    throw new ApiError("unsupported_format", COMMENT_PICTURE_HEIC_MESSAGE, {
      reason: "heic",
    });
  const ok = CommentPictureTypeSchema.safeParse(type);
  if (!ok.success)
    throw new ApiError(
      "unsupported_format",
      "Pictures can be PNG, JPEG, GIF or WebP.",
      { reason: "type" },
    );
  if (input.bytes > COMMENT_PICTURE_MAX_BYTES)
    throw new ApiError("too_large", `A picture can be up to ${MB} MB.`, {
      reason: "too_large",
    });
  await signingKey(env);
  const pending = await stmt(
    env.DB,
    `select count(*) as n from assistant_thread_pictures where user_id = ?1 and message_id is null and created_at > ?2`,
  )
    .bind(user.id, now - COMMENT_PICTURE_PENDING_TTL_MS)
    .first<{ n: number }>();
  if ((pending?.n ?? 0) >= COMMENT_PICTURE_PENDING_MAX)
    throw new ApiError(
      "rate_limited",
      "Too many pictures are waiting to be used. Attach them, or try again in an hour.",
      { reason: "pending", limit: COMMENT_PICTURE_PENDING_MAX },
    );
  const day = new Date(now).toISOString().slice(0, 10);
  if (
    (await takeAll(env, [
      [`lpic:${user.id}`, COMMENT_PICTURE_RESERVATIONS_PER_DAY, day],
    ])) !== -1
  )
    throw new ApiError(
      "rate_limited",
      "You have added a lot of pictures today. Try again tomorrow.",
      { reason: "day", limit: COMMENT_PICTURE_RESERVATIONS_PER_DAY },
    );
  await requireFreeStorage(env, input.bytes);
  const id = newId();
  await stmt(
    env.DB,
    `insert into assistant_thread_pictures (id, user_id, type, r2_key, bytes, expected_sha256, created_at)
     values (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
  )
    .bind(
      id,
      user.id,
      ok.data,
      `assistant-thread/${user.id}/${newId()}`,
      input.bytes,
      input.sha256 ?? null,
      now,
    )
    .run();
  const exp = Math.floor(now / 1000) + PUT_TTL_SEC;
  const sig = await signLibraryPicture(env, id, exp);
  return {
    pictureId: id,
    url: `${appOrigin(env)}${R.assistantThreadPicture(id)}?exp=${exp}&sig=${sig}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

/**
 * PUT R.assistantThreadPicture(pictureId)?exp=&sig=: stores checked, metadata-free
 * bytes in R2 (downscaled once if past #3007 store limits).
 */
export async function putLibraryPicture(
  env: Env,
  pictureId: string,
  exp: string,
  sig: string,
  req: Request,
  now = Date.now(),
): Promise<CommentPicture> {
  if (!isId(pictureId) || !/^\d{1,12}$/.test(exp) || !sig) throw notFound();
  if (Number(exp) * 1000 <= now) throw notFound();
  if (
    !(await hmacVerify(
      await signingKey(env),
      payload(pictureId, Number(exp)),
      sig,
    ))
  )
    throw notFound();
  const row = await stmt(
    env.DB,
    `select * from assistant_thread_pictures where id = ?1`,
  )
    .bind(pictureId)
    .first<Row>();
  if (!row) throw notFound();
  if (row.received_at !== null)
    throw new ApiError("conflict", "This picture was already uploaded.");
  const len = req.headers.get("content-length");
  if (!req.body || len === null || Number(len) !== row.bytes)
    throw new ApiError(
      "bad_request",
      "Content-Length must equal the reserved size. Send exactly those bytes.",
      { expected: row.bytes },
    );
  const claim = await stmt(
    env.DB,
    `update assistant_thread_pictures set received_at = -1 where id = ?1 and received_at is null`,
  )
    .bind(pictureId)
    .run();
  if (!claim.meta.changes)
    throw new ApiError("conflict", "This picture was already uploaded.");
  const release = () =>
    stmt(
      env.DB,
      `update assistant_thread_pictures set received_at = null where id = ?1 and received_at = -1`,
    )
      .bind(pictureId)
      .run();
  try {
    const raw = new Uint8Array(await req.arrayBuffer());
    if (raw.length !== row.bytes)
      throw new ApiError("bad_request", "The body is not the reserved size.", {
        expected: row.bytes,
      });
    if (row.expected_sha256 && (await digestHex(raw)) !== row.expected_sha256)
      throw new ApiError(
        "bad_request",
        "The SHA-256 does not match the one reserved. Send the original bytes.",
      );
    const read = readPicture(raw);
    if (read === "heic")
      throw new ApiError("unsupported_format", COMMENT_PICTURE_HEIC_MESSAGE, {
        reason: "heic",
      });
    if (typeof read === "string")
      throw new ApiError(
        "binary_entry",
        "This file isn't a PNG, JPEG, GIF or WebP picture.",
        { reason: read === "corrupt" ? "corrupt" : "not_image" },
      );
    if (read.type !== row.type)
      throw new ApiError(
        "binary_entry",
        `The bytes are ${read.type.slice(6).toUpperCase()}, not the ${row.type.slice(6).toUpperCase()} they were reserved as.`,
        { reason: "type_mismatch" },
      );
    if (read.w > MAX_SIDE || read.h > MAX_SIDE || read.w * read.h > MAX_PIXELS)
      throw new ApiError(
        "too_large",
        `A picture can be up to ${MAX_SIDE} pixels on a side and ${MAX_PIXELS / 1_000_000} megapixels.`,
        { reason: "dimensions" },
      );
    const stored = await fitForStorage(env, read);
    await requireFreeStorage(env, stored.bytes.length);
    await env.FILES.put(row.r2_key, stored.bytes, {
      httpMetadata: { contentType: stored.type },
    });
    const done = await stmt(
      env.DB,
      `update assistant_thread_pictures set bytes = ?2, w = ?3, h = ?4, type = ?6, received_at = ?5 where id = ?1 and received_at = -1`,
    )
      .bind(
        pictureId,
        stored.bytes.length,
        stored.w,
        stored.h,
        now,
        stored.type,
      )
      .run();
    if (!done.meta.changes) {
      await env.FILES.delete(row.r2_key).catch(() => {});
      throw new ApiError("conflict", "This picture was already uploaded.");
    }
    return asPicture({
      ...row,
      type: stored.type,
      bytes: stored.bytes.length,
      w: stored.w,
      h: stored.h,
    });
  } catch (e) {
    await env.FILES.delete(row.r2_key).catch(() => {});
    await release();
    throw e;
  }
}

const releaseHolder = (env: Env, holder: string) =>
  stmt(
    env.DB,
    "update assistant_thread_pictures set message_id = null, position = 0 where message_id = ?1",
  )
    .bind(holder)
    .run();

/**
 * Claims up to 4 uploaded, unattached pictures strictly owned by `userId`.
 * Fails closed on cross-user IDs, duplicates, unuploaded IDs, or already-used IDs.
 */
export async function claimLibraryPictures(
  env: Env,
  userId: string,
  refs: readonly CommentPictureRef[],
): Promise<{ holder: string }> {
  const ids = new Set(refs.map((r) => r.pictureId));
  const bad = () =>
    new ApiError(
      "bad_request",
      "A picture isn't yours, isn't uploaded, or was already used.",
      { reason: "picture" },
    );
  if (ids.size !== refs.length || refs.length > COMMENT_PICTURES_MAX)
    throw bad();
  const holder = `hold:${newId()}`;
  for (let i = 0; i < refs.length; i++) {
    const r = refs[i];
    if (!r || !isId(r.pictureId)) {
      await releaseHolder(env, holder);
      throw bad();
    }
    const alt = cleanAlt(r.alt) ?? null;
    const res = await stmt(
      env.DB,
      `update assistant_thread_pictures set message_id = ?1, alt = ?2, position = ?3
        where id = ?4 and user_id = ?5 and message_id is null and received_at > 0`,
    )
      .bind(holder, alt, i, r.pictureId, userId)
      .run();
    if (!res.meta.changes) {
      await releaseHolder(env, holder);
      throw bad();
    }
  }
  return { holder };
}

export const releaseLibraryPictures = (env: Env, holder: string) =>
  releaseHolder(env, holder).then(() => undefined);

export async function bindLibraryPictures(
  env: Env,
  holder: string,
  messageId: string,
): Promise<void> {
  await stmt(
    env.DB,
    "update assistant_thread_pictures set message_id = ?1 where message_id = ?2",
  )
    .bind(messageId, holder)
    .run();
}

/** Pictures attached to `messageIds` for `userId`, in attachment order. */
export async function libraryPicturesOf(
  env: Env,
  userId: string,
  messageIds: readonly string[],
): Promise<Map<string, CommentPicture[]>> {
  const out = new Map<string, CommentPicture[]>();
  if (messageIds.length === 0) return out;
  const { results } = await stmt(
    env.DB,
    `select * from assistant_thread_pictures
      where user_id = ?1 and received_at > 0
        and message_id in (select value from json_each(?2))
      order by position, rowid`,
  )
    .bind(userId, JSON.stringify(messageIds))
    .all<Row>();
  for (const r of results) {
    if (!r.message_id) continue;
    out.set(r.message_id, [...(out.get(r.message_id) ?? []), asPicture(r)]);
  }
  return out;
}

/** Strictly owner-scoped read of a Library thread picture's bytes from R2. */
export async function getLibraryPicture(
  env: Env,
  userId: string,
  pictureId: string,
): Promise<LibraryPictureHit> {
  if (!isId(pictureId)) throw new ApiError("bad_request", "Invalid pictureId");
  const row = await stmt(
    env.DB,
    `select * from assistant_thread_pictures
      where id = ?1 and user_id = ?2 and received_at > 0`,
  )
    .bind(pictureId, userId)
    .first<Row>();
  if (!row) throw notFound();
  const obj = await env.FILES.get(row.r2_key);
  if (!obj) throw notFound();
  return {
    body: obj.body,
    type: row.type,
    bytes: row.bytes,
    w: row.w,
    h: row.h,
  };
}

/** Recheck used by TurnImages.attach so an erased thread fails closed before feeding the model. */
export async function libraryPictureStillOwned(
  env: Env,
  userId: string,
  pictureId: string,
): Promise<void> {
  const hit = await stmt(
    env.DB,
    `select 1 as hit from assistant_thread_pictures
      where id = ?1 and user_id = ?2 and received_at > 0`,
  )
    .bind(pictureId, userId)
    .first();
  if (!hit) throw notFound();
}

/** Deletes all Library thread pictures (R2 blobs + DB rows) for `userId`. */
export async function deleteLibraryThreadPictures(
  env: Env,
  userId: string,
): Promise<number> {
  let deleted = 0;
  for (;;) {
    const { results } = await stmt(
      env.DB,
      `select id, r2_key from assistant_thread_pictures where user_id = ?1 limit 500`,
    )
      .bind(userId)
      .all<{ id: string; r2_key: string }>();
    if (results.length === 0) break;
    await env.FILES.delete(results.map((r) => r.r2_key));
    await stmt(
      env.DB,
      `delete from assistant_thread_pictures where id in (select value from json_each(?1))`,
    )
      .bind(JSON.stringify(results.map((r) => r.id)))
      .run();
    deleted += results.length;
    if (results.length < 500) break;
  }
  return deleted;
}

/** Daily sweep: unattached reservations/uploads and stuck holds older than 1 hour. */
export async function sweepLibraryPictures(
  env: Env,
  now: number,
): Promise<number> {
  const { results } = await stmt(
    env.DB,
    `select id, r2_key from assistant_thread_pictures
      where (message_id is null or message_id like 'hold:%') and created_at < ?1 limit 500`,
  )
    .bind(now - COMMENT_PICTURE_PENDING_TTL_MS)
    .all<{ id: string; r2_key: string }>();
  if (results.length === 0) return 0;
  await env.FILES.delete(results.map((r) => r.r2_key));
  await stmt(
    env.DB,
    `delete from assistant_thread_pictures where id in (select value from json_each(?1))`,
  )
    .bind(JSON.stringify(results.map((r) => r.id)))
    .run();
  return results.length;
}
