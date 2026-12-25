/** The drainer DO's name: a UserPresence instance that is no user's (ids are base58). */
export const REVOKE_DRAINER = "~revoke";
/** The retry target: the next alarm after a write or a run that left entries. */
export const DRAIN_RETRY_MS = 30_000;
/**
 * A pending marker older than this is cleared after one last drain: the
 * socket lifetime, so every socket opened before the write has ended.
 */
export const PENDING_MAX_AGE_MS = 10 * 60_000;
