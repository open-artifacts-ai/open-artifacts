import { ApiError } from "../http/errors.js";

/**
 * #1218: the scope cap is a CHECK (memory_scope_cap) on memory_scopes, kept by
 * triggers on artifacts and versions (migration 0073), so any write that would
 * push a sealed folder's live bytes past it aborts its own statement or batch.
 * SQLite names a failed constraint by its name.
 */
export const isScopeCap = (e: unknown): boolean =>
  /CHECK constraint failed:?\s*memory_scope_cap/i.test(
    String((e as Error)?.message),
  );

/** The refusal for a restore or undelete that would overfill a memory scope. */
export const scopeFullRefusal = (what: string): ApiError =>
  new ApiError(
    "memory_full",
    `This memory scope is full, so ${what} would put it over its size limit. Forget or shrink an item in it first.`,
  );
