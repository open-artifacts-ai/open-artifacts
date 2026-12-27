// #6022: private pictures attached to Library @Assistant thread messages.
// Reuses the #2508/#3007 validation, EXIF stripping, downscaling and R2 storage
// pattern, strictly scoped to one member (user_id) with atomic state transitions
// so Erase, member erasure, cron sweep, and send binding can never race or orphan R2 blobs.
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
/** Stale claim holds older than this (measured by claimed_at, not created_at) are reclaimed by sweep. */
const CLAIM_STALE_MS = 5 * 60_000;
const DRAIN_BATCH_SIZE = 100;
const DRAIN_MAX_BATCHES = 50;
const MB = COMMENT_PICTURE_MAX_BYTES / 1024 / 1024;
const notFound = () => new ApiError("not_found", "Not found");

const HEIC_TYPES = new Set([
  "image/heic",
  "image/heif",
  "image/heic-sequence",
  "image/heif-sequence",
]);

const signingKey = (env: Env) => contentKey(env, "oa:upload");
const tenantScope = (env: Env) =>
  `${appOrigin(env)}|${env.INSTALL_ID?.trim() ?? ""}`;
/** Scoped to tenant/host + owner + pictureId + exp so no other user or install can replay a signed PUT. */
const payload = (env: Env, userId: string, id: string, exp: number) =>
  `lpic:${tenantScope(env)}:${userId}:${id}:${exp}`;

export const signLibraryPicture = async (
  env: Env,
  userId: string,
  id: string,
  exp: number,
): Promise<string> =>
  hmacSign(await signingKey(env), payload(env, userId, id, exp));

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
  status:
    | "pending"
    | "uploading"
    | "received"
    | "claiming"
    | "attached"
    | "deleting";
  claim_token: string | null;
  claimed_at: number | null;
  entry_id: string | null;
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
    `select count(*) as n from assistant_thread_pictures
      where user_id = ?1 and status in ('pending', 'uploading', 'received') and created_at > ?2`,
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
    `insert into assistant_thread_pictures
       (id, user_id, type, r2_key, bytes, expected_sha256, status, created_at)
     values (?1, ?2, ?3, ?4, ?5, ?6, 'pending', ?7)`,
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
  const sig = await signLibraryPicture(env, user.id, id, exp);
  return {
    pictureId: id,
    url: `${appOrigin(env)}${R.assistantThreadPicture(id)}?exp=${exp}&sig=${sig}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

/**
 * PUT R.assistantThreadPicture(pictureId)?exp=&sig=: authenticated owner session
 * plus scoped HMAC signature. Stores checked, metadata-free bytes in R2
 * (downscaled once if past #3007 store limits) and conditionally commits in D1 so
 * a concurrent Erase or sweep can never leave an orphan in R2.
 */
export async function putLibraryPicture(
  env: Env,
  user: Member,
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
      payload(env, user.id, pictureId, Number(exp)),
      sig,
    ))
  )
    throw notFound();
  const row = await stmt(
    env.DB,
    `select * from assistant_thread_pictures where id = ?1 and user_id = ?2`,
  )
    .bind(pictureId, user.id)
    .first<Row>();
  if (!row || row.status === "deleting") throw notFound();
  if (row.status !== "pending" || row.received_at !== null)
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
    `update assistant_thread_pictures
        set status = 'uploading', received_at = -1
      where id = ?1 and user_id = ?2 and status = 'pending' and received_at is null`,
  )
    .bind(pictureId, user.id)
    .run();
  if (!claim.meta.changes) {
    const latest = await stmt(
      env.DB,
      `select status from assistant_thread_pictures where id = ?1 and user_id = ?2`,
    )
      .bind(pictureId, user.id)
      .first<{ status: Row["status"] }>();
    if (!latest || latest.status === "deleting") throw notFound();
    throw new ApiError("conflict", "This picture was already uploaded.");
  }
  const release = () =>
    stmt(
      env.DB,
      `update assistant_thread_pictures
          set status = 'pending', received_at = null
        where id = ?1 and user_id = ?2 and status = 'uploading' and received_at = -1`,
    )
      .bind(pictureId, user.id)
      .run();
  let wroteR2 = false;
  let storedMeta = {
    type: row.type,
    bytes: row.bytes,
    w: row.w,
    h: row.h,
  };
  const compensateR2OrTombstone = async () => {
    try {
      await env.FILES.delete(row.r2_key);
    } catch {
      // Persist a durable 'deleting' tombstone with a fresh generation token so an older
      // in-flight drainDeleting cannot ABA-delete this replacement tombstone.
      // users(id) is retained even after eraseMember (scrubbed, not deleted), so the FK holds.
      await stmt(
        env.DB,
        `insert or replace into assistant_thread_pictures
           (id, user_id, type, r2_key, bytes, w, h, expected_sha256, alt, status, claim_token, claimed_at, entry_id, position, created_at, received_at)
         values (?1, ?2, ?3, ?4, ?5, ?6, ?7, null, null, 'deleting', ?8, null, null, 0, ?9, 0)`,
      )
        .bind(
          row.id,
          row.user_id,
          storedMeta.type,
          row.r2_key,
          storedMeta.bytes,
          storedMeta.w,
          storedMeta.h,
          `del:${newId()}`,
          now,
        )
        .run();
    }
  };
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
    storedMeta = {
      type: stored.type,
      bytes: stored.bytes.length,
      w: stored.w,
      h: stored.h,
    };
    await requireFreeStorage(env, stored.bytes.length);
    await env.FILES.put(row.r2_key, stored.bytes, {
      httpMetadata: { contentType: stored.type },
    });
    wroteR2 = true;
    const done = await stmt(
      env.DB,
      `update assistant_thread_pictures
          set bytes = ?2, w = ?3, h = ?4, type = ?6, received_at = ?5, status = 'received'
        where id = ?1 and user_id = ?7 and status = 'uploading' and received_at = -1`,
    )
      .bind(
        pictureId,
        stored.bytes.length,
        stored.w,
        stored.h,
        now,
        stored.type,
        user.id,
      )
      .run();
    if (!done.meta.changes) {
      // Concurrent erase/sweep tombstoned or removed this reservation: delete from R2 or persist a durable tombstone.
      wroteR2 = false;
      await compensateR2OrTombstone();
      throw notFound();
    }
    return asPicture({
      ...row,
      type: stored.type,
      bytes: stored.bytes.length,
      w: stored.w,
      h: stored.h,
    });
  } catch (e) {
    if (wroteR2) await compensateR2OrTombstone().catch(() => {});
    await release();
    throw e;
  }
}

const releaseHolder = (env: Env, userId: string, holder: string) =>
  stmt(
    env.DB,
    `update assistant_thread_pictures
        set status = 'received', claim_token = null, claimed_at = null, position = 0
      where user_id = ?1 and status = 'claiming' and claim_token = ?2`,
  )
    .bind(userId, holder)
    .run();

/**
 * Claims up to 4 uploaded, unattached, non-expired pictures strictly owned by `userId`.
 * Wrapped in try/catch so any mid-claim error releases every hold cleanly.
 */
export async function claimLibraryPictures(
  env: Env,
  userId: string,
  refs: readonly CommentPictureRef[],
  now = Date.now(),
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
  const cutoff = now - COMMENT_PICTURE_PENDING_TTL_MS;
  try {
    for (let i = 0; i < refs.length; i++) {
      const r = refs[i];
      if (!r || !isId(r.pictureId)) throw bad();
      const alt = cleanAlt(r.alt) ?? null;
      const res = await stmt(
        env.DB,
        `update assistant_thread_pictures
            set status = 'claiming', claim_token = ?1, claimed_at = ?2, alt = ?3, position = ?4
          where id = ?5 and user_id = ?6 and status = 'received'
            and received_at > 0 and created_at > ?7`,
      )
        .bind(holder, now, alt, i, r.pictureId, userId, cutoff)
        .run();
      if (!res.meta.changes) throw bad();
    }
    return { holder };
  } catch (err) {
    await releaseHolder(env, userId, holder).catch(() => {});
    throw err;
  }
}

export const releaseLibraryPictures = (
  env: Env,
  userId: string,
  holder: string,
) => releaseHolder(env, userId, holder).then(() => undefined);

/** Pictures attached to `entryIds` for `userId`, in attachment order. */
export async function libraryPicturesOf(
  env: Env,
  userId: string,
  entryIds: readonly string[],
): Promise<Map<string, CommentPicture[]>> {
  const out = new Map<string, CommentPicture[]>();
  if (entryIds.length === 0) return out;
  const { results } = await stmt(
    env.DB,
    `select mp.entry_id as link_entry_id, p.id, p.type, p.w, p.h, p.bytes, p.alt
       from assistant_thread_message_pictures mp
       join assistant_thread_pictures p
         on p.id = mp.picture_id and p.user_id = mp.user_id
      where mp.user_id = ?1 and p.status = 'attached' and p.received_at > 0
        and mp.entry_id in (select value from json_each(?2))
      order by mp.position, p.rowid`,
  )
    .bind(userId, JSON.stringify(entryIds))
    .all<
      Pick<Row, "id" | "type" | "w" | "h" | "bytes" | "alt"> & {
        link_entry_id: string;
      }
    >();
  for (const r of results) {
    out.set(r.link_entry_id, [
      ...(out.get(r.link_entry_id) ?? []),
      asPicture(r),
    ]);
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
      where id = ?1 and user_id = ?2
        and status in ('received', 'claiming', 'attached')
        and received_at > 0`,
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
      where id = ?1 and user_id = ?2 and status = 'attached' and received_at > 0`,
  )
    .bind(pictureId, userId)
    .first();
  if (!hit) throw notFound();
}

type DeletingRow = {
  id: string;
  r2_key: string;
  claim_token: string | null;
};

export type LibraryPictureSweepHint = {
  deletingRows?: readonly DeletingRow[];
  hasExpired?: boolean;
  /** Workers Free nightly budget: execute at most one D1 write statement. */
  singleWrite?: boolean;
};

/**
 * Deletes R2 objects for rows in `status = 'deleting'` and removes each DB row
 * ONLY AFTER its R2 delete succeeds using a single guarded `DELETE` per batch
 * (`claim_token` match prevents ABA deletion of a newer replacement tombstone).
 */
async function drainDeleting(
  env: Env,
  userId?: string,
  opts?: {
    initialBatch?: readonly DeletingRow[];
    singleBatch?: boolean;
  },
): Promise<{ deleted: number; remaining: number }> {
  let deleted = 0;
  for (let batch = 0; batch < DRAIN_MAX_BATCHES; batch++) {
    const results: readonly DeletingRow[] =
      batch === 0 && opts?.initialBatch
        ? opts.initialBatch
        : userId
          ? (
              await stmt(
                env.DB,
                `select id, r2_key, claim_token from assistant_thread_pictures
                  where user_id = ?1 and status = 'deleting'
                  order by rowid limit ?2`,
              )
                .bind(userId, DRAIN_BATCH_SIZE)
                .all<DeletingRow>()
            ).results
          : (
              await stmt(
                env.DB,
                `select id, r2_key, claim_token from assistant_thread_pictures
                  where status = 'deleting'
                  order by rowid limit ?1`,
              )
                .bind(DRAIN_BATCH_SIZE)
                .all<DeletingRow>()
            ).results;
    if (results.length === 0) break;
    const outcomes = await Promise.allSettled(
      results.map(async (r) => {
        await env.FILES.delete(r.r2_key);
        return { id: r.id, token: r.claim_token };
      }),
    );
    const succeeded: { id: string; token: string | null }[] = [];
    for (const o of outcomes) {
      if (o.status === "fulfilled") succeeded.push(o.value);
    }
    let removed = 0;
    if (succeeded.length > 0) {
      const out = await stmt(
        env.DB,
        `delete from assistant_thread_pictures
          where status = 'deleting'
            and exists (
              select 1 from json_each(?1) j
               where json_extract(j.value, '$.id') = assistant_thread_pictures.id
                 and json_extract(j.value, '$.token') is assistant_thread_pictures.claim_token
            )`,
      )
        .bind(JSON.stringify(succeeded))
        .run();
      removed = out.meta.changes ?? 0;
      deleted += removed;
    }
    // Stop looping on Free single-batch mode, R2 failure, ABA replacement, or partial batch.
    if (
      opts?.singleBatch ||
      removed < results.length ||
      results.length < DRAIN_BATCH_SIZE
    )
      break;
  }
  if (!userId) return { deleted, remaining: 0 };
  const left = await stmt(
    env.DB,
    `select count(*) as n from assistant_thread_pictures
      where user_id = ?1 and status = 'deleting'`,
  )
    .bind(userId)
    .first<{ n: number }>();
  return { deleted, remaining: left?.n ?? 0 };
}

/**
 * Atomically tombstones every Library thread picture for `userId` in D1, then
 * deletes R2 blobs and deletes each DB row only after its R2 delete succeeds.
 */
export async function deleteLibraryThreadPictures(
  env: Env,
  userId: string,
): Promise<{ deleted: number; remaining: number }> {
  const token = `del:${newId()}`;
  await env.DB.batch([
    stmt(
      env.DB,
      `delete from assistant_thread_message_pictures where user_id = ?1`,
    ).bind(userId),
    stmt(
      env.DB,
      `update assistant_thread_pictures
          set status = 'deleting', entry_id = null, claim_token = ?2, claimed_at = null
        where user_id = ?1 and status <> 'deleting'`,
    ).bind(userId, token),
  ]);
  return drainDeleting(env, userId);
}

/**
 * Daily sweep: atomically transitions ONLY expired unattached rows and stale
 * claim holds (measured by claimed_at, separate from created_at) to `'deleting'`,
 * then drains `'deleting'` rows from R2 + D1 in bounded batches.
 * When `hint.singleWrite` is set (Workers Free nightly budget), performs at most
 * one D1 write statement so total nightly queries stay strictly within 50.
 */
export async function sweepLibraryPictures(
  env: Env,
  now: number,
  hint?: LibraryPictureSweepHint,
): Promise<number> {
  if (hint?.singleWrite) {
    if (hint.deletingRows?.length) {
      const { deleted } = await drainDeleting(env, undefined, {
        initialBatch: hint.deletingRows,
        singleBatch: true,
      });
      return deleted;
    }
    if (hint.hasExpired) {
      const token = `del:${newId()}`;
      await stmt(
        env.DB,
        `update assistant_thread_pictures
            set status = 'deleting',
                entry_id = null,
                claim_token = ?3,
                claimed_at = null
          where (status in ('pending', 'uploading', 'received') and created_at <= ?1)
             or (status = 'claiming' and coalesce(claimed_at, created_at) <= ?2)`,
      )
        .bind(now - COMMENT_PICTURE_PENDING_TTL_MS, now - CLAIM_STALE_MS, token)
        .run();
    }
    return 0;
  }
  if (hint && !hint.hasExpired) {
    if (!hint.deletingRows?.length) return 0;
    const { deleted } = await drainDeleting(env, undefined, {
      initialBatch: hint.deletingRows,
    });
    return deleted;
  }
  const token = `del:${newId()}`;
  const marked = await stmt(
    env.DB,
    `update assistant_thread_pictures
        set status = 'deleting',
            entry_id = null,
            claim_token = case when status = 'deleting' then claim_token else ?3 end,
            claimed_at = null
      where status = 'deleting'
         or (status in ('pending', 'uploading', 'received') and created_at <= ?1)
         or (status = 'claiming' and coalesce(claimed_at, created_at) <= ?2)`,
  )
    .bind(now - COMMENT_PICTURE_PENDING_TTL_MS, now - CLAIM_STALE_MS, token)
    .run();
  if (!marked.meta.changes) return 0;
  const { deleted } = await drainDeleting(env);
  return deleted;
}
