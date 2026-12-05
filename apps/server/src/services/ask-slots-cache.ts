import { ASK_SLOT_KEY, ASK_SLOTS_MAX, type AskSlot } from "@oa/shared";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";

/**
 * #2536: 5-second per-viewer cache for GET /api/v1/artifacts/:id/ask-slots.
 * Lives in a single isolate, so `invalidateAskSlotsCache` only clears this
 * isolate; other isolates can serve a stale list for up to 5 seconds (e.g.
 * right after a share is revoked), which is acceptable at a 5 s TTL.
 */
export const ASK_SLOTS_CACHE_TTL_MS = 5_000;
const ASK_SLOTS_CACHE_MAX = 500;
const slotCache = new Map<
  string,
  { artifactId: string; items: AskSlot[]; expiresAt: number }
>();

export function getCachedAskSlots(
  artifactId: string,
  userId: string,
  now = Date.now(),
): AskSlot[] | null {
  const k = `${artifactId}:${userId}`;
  const hit = slotCache.get(k);
  if (!hit) return null;
  if (hit.expiresAt <= now) {
    slotCache.delete(k);
    return null;
  }
  return hit.items;
}

export function setCachedAskSlots(
  artifactId: string,
  userId: string,
  items: AskSlot[],
  now = Date.now(),
): void {
  if (slotCache.size >= ASK_SLOTS_CACHE_MAX) {
    const oldest = slotCache.keys().next().value;
    if (oldest !== undefined) slotCache.delete(oldest);
  }
  slotCache.set(`${artifactId}:${userId}`, {
    artifactId,
    items,
    expiresAt: now + ASK_SLOTS_CACHE_TTL_MS,
  });
}

/** Drops cached slot responses for `artifactId` (either as showing page or as a home page). */
/** Drops every cached list (a folder trash touches many pages; the cache lives 5 seconds). */
export function invalidateAskSlotsCacheAll(): void {
  slotCache.clear();
}

export function invalidateAskSlotsCache(artifactId: string): void {
  for (const [k, entry] of slotCache) {
    if (
      entry.artifactId === artifactId ||
      entry.items.some((s) => s.home.artifactId === artifactId)
    ) {
      slotCache.delete(k);
    }
  }
}

/**
 * #2536: refuses a duplicate slot key (`409 slot_taken`) or a full page
 * (`409 conflict`) before posting an ask with `ask.slot`.
 */
export async function assertSlotAvailable(
  env: Env,
  artifactId: string,
  key: string,
): Promise<void> {
  if (!ASK_SLOT_KEY.test(key))
    throw new ApiError("bad_request", "Slot key must match [a-z0-9-]{1,64}.");
  // page-read-ok: writer slot write check
  const { results } = await stmt(
    env.DB,
    "select slot_key from artifact_ask_slots where artifact_id = ?",
  )
    .bind(artifactId)
    .all<{ slot_key: string }>();
  const keys = new Set(results.map((r) => r.slot_key));
  if (keys.has(key))
    throw new ApiError(
      "slot_taken",
      `Ask slot "${key}" is already taken on this page.`,
    );
  if (keys.size >= ASK_SLOTS_MAX)
    throw new ApiError(
      "conflict",
      `At most ${ASK_SLOTS_MAX} ask slots per page.`,
    );
}

/** #2536: inserts a same-page placement row after posting an ask with `ask.slot`. */
export async function insertOwnAskSlot(
  env: Env,
  input: {
    artifactId: string;
    key: string;
    threadId: string;
    commentId: string;
    placedBy: string;
    placedAgent?: string | null;
  },
): Promise<void> {
  try {
    await stmt(
      env.DB,
      `insert into artifact_ask_slots
         (artifact_id, slot_key, home_artifact_id, thread_id, comment_id, note, placed_by, placed_agent, created_at)
       values (?, ?, ?, ?, ?, null, ?, ?, ?)`,
    )
      .bind(
        input.artifactId,
        input.key,
        input.artifactId,
        input.threadId,
        input.commentId,
        input.placedBy,
        input.placedAgent ?? null,
        new Date().toISOString(),
      )
      .run();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/unique|primary key/i.test(msg)) {
      throw new ApiError(
        "slot_taken",
        `Ask slot "${input.key}" is already taken on this page.`,
      );
    }
    throw e;
  }
  invalidateAskSlotsCache(input.artifactId);
}
