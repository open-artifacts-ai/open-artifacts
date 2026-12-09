// #4145 Slice 2: Per-user saved inbox filter queries (D1-backed CRUD).
// Strictly scoped to the authenticated user's own rows (no page links).
import {
  INBOX_SAVED_FILTER_POSITION_MAX,
  INBOX_SAVED_FILTERS_MAX,
  type InboxSavedFilter,
  type InboxSavedFilterCreateBody,
  type InboxSavedFilterPatchBody,
  type InboxSavedFiltersResponse,
  LIMITS,
  newId,
} from "@oa/shared";
import { stmt } from "../db/stmt.js";
import { takeAll } from "../email/send.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";

/** Saved-filter mutations one user may make per minute. */
export const INBOX_FILTER_WRITES_PER_MIN = LIMITS.viewerWritesPerMin;

type FilterRow = {
  id: string;
  name: string;
  query: string;
  position: number;
  created_at: string;
  updated_at: string;
};

const toFilter = (r: FilterRow): InboxSavedFilter => ({
  id: r.id,
  name: r.name,
  query: r.query,
  position: r.position,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

async function enforceFilterWriteRateLimit(
  env: Env,
  userId: string,
  nowMs = Date.now(),
): Promise<void> {
  const minute = new Date(nowMs).toISOString().slice(0, 16);
  if (
    (await takeAll(env, [
      [`inbox_filters:${userId}`, INBOX_FILTER_WRITES_PER_MIN, minute],
    ])) !== -1
  ) {
    throw new ApiError("rate_limited", "Too many changes. Try again shortly.");
  }
}

/** Lists the caller's saved filters ordered by position ASC, created_at ASC, id ASC. */
export async function listSavedFilters(
  env: Env,
  userId: string,
): Promise<InboxSavedFiltersResponse> {
  const { results } = await stmt(
    env.DB,
    `select id, name, query, position, created_at, updated_at
       from inbox_saved_filters
      where user_id = ?1
      order by position asc, created_at asc, id asc`,
  )
    .bind(userId)
    .all<FilterRow>();
  return { filters: results.map(toFilter) };
}

/**
 * Creates a saved filter for `userId`, enforcing the atomic per-user cap
 * (INBOX_SAVED_FILTERS_MAX = 50, returning 409 conflict if exceeded).
 */
export async function createSavedFilter(
  env: Env,
  userId: string,
  body: InboxSavedFilterCreateBody,
  nowMs = Date.now(),
): Promise<InboxSavedFilter> {
  await enforceFilterWriteRateLimit(env, userId, nowMs);
  const id = newId();
  const nowIso = new Date(nowMs).toISOString();
  const explicitPos = body.position ?? null;

  // Atomic conditional insert: cap check and next position calculation happen in one statement.
  const r = await stmt(
    env.DB,
    `insert into inbox_saved_filters (id, user_id, name, query, position, created_at, updated_at)
     select ?1, ?2, ?3, ?4,
            coalesce(
              ?5,
              min(
                coalesce((select max(position) + 1 from inbox_saved_filters where user_id = ?2), 0),
                ?8
              )
            ),
            ?6, ?6
      where (select count(*) from inbox_saved_filters where user_id = ?2) < ?7`,
  )
    .bind(
      id,
      userId,
      body.name,
      body.query,
      explicitPos,
      nowIso,
      INBOX_SAVED_FILTERS_MAX,
      INBOX_SAVED_FILTER_POSITION_MAX,
    )
    .run();

  if ((r.meta.changes ?? 0) === 0) {
    throw new ApiError(
      "conflict",
      `Maximum of ${INBOX_SAVED_FILTERS_MAX} saved filters reached`,
      { reason: "filter_limit", limit: INBOX_SAVED_FILTERS_MAX },
    );
  }

  const row = await stmt(
    env.DB,
    `select id, name, query, position, created_at, updated_at
       from inbox_saved_filters
      where id = ?1 and user_id = ?2`,
  )
    .bind(id, userId)
    .first<FilterRow>();
  if (!row) {
    throw new ApiError("internal", "Failed to read created saved filter");
  }
  return toFilter(row);
}

/**
 * Updates a saved filter strictly scoped to `WHERE id = ? AND user_id = ?`.
 * Returns 404 when not found or owned by another user (no existence oracle).
 */
export async function updateSavedFilter(
  env: Env,
  userId: string,
  id: string,
  body: InboxSavedFilterPatchBody,
  nowMs = Date.now(),
): Promise<InboxSavedFilter> {
  if (!id || id.length > 64) {
    throw new ApiError("not_found", "Not found");
  }
  await enforceFilterWriteRateLimit(env, userId, nowMs);
  const nowIso = new Date(nowMs).toISOString();

  const r = await stmt(
    env.DB,
    `update inbox_saved_filters
        set name = coalesce(?1, name),
            query = coalesce(?2, query),
            position = coalesce(?3, position),
            updated_at = ?4
      where id = ?5 and user_id = ?6`,
  )
    .bind(
      body.name ?? null,
      body.query ?? null,
      body.position ?? null,
      nowIso,
      id,
      userId,
    )
    .run();

  if ((r.meta.changes ?? 0) === 0) {
    throw new ApiError("not_found", "Not found");
  }

  const row = await stmt(
    env.DB,
    `select id, name, query, position, created_at, updated_at
       from inbox_saved_filters
      where id = ?1 and user_id = ?2`,
  )
    .bind(id, userId)
    .first<FilterRow>();
  if (!row) {
    throw new ApiError("not_found", "Not found");
  }
  return toFilter(row);
}

/**
 * Deletes a saved filter strictly scoped to `WHERE id = ? AND user_id = ?`.
 * Returns 404 when not found or owned by another user (no existence oracle).
 */
export async function deleteSavedFilter(
  env: Env,
  userId: string,
  id: string,
  nowMs = Date.now(),
): Promise<void> {
  if (!id || id.length > 64) {
    throw new ApiError("not_found", "Not found");
  }
  await enforceFilterWriteRateLimit(env, userId, nowMs);
  const r = await stmt(
    env.DB,
    "delete from inbox_saved_filters where id = ?1 and user_id = ?2",
  )
    .bind(id, userId)
    .run();
  if ((r.meta.changes ?? 0) === 0) {
    throw new ApiError("not_found", "Not found");
  }
}
