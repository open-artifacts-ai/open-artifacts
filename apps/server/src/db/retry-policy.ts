import { AsyncLocalStorage } from "node:async_hooks";
import { logInfo, logWarn } from "../log.js";
import { isStorageFailure } from "./storage-failure.js";

/**
 * Read retries for transient D1 and KV failures (#1126, the user's decision
 * of 2026-11-03): reads retry with exponential backoff and full jitter,
 * bounded in attempts and waiting; writes get one try. After the retries,
 * the error reaches toErrorResponse and answers 503 storage_unavailable.
 *
 * - Only isStorageFailure retries: a bug never does.
 * - D1: only `first`, `all` and `raw` of a statement whose SQL is read-only
 *   (isReadOnlySql). Never `run`, never `batch`, never `exec`.
 * - KV: only `get`. Never put, delete or list.
 * - R2 (FILES, #2218): get, head, list and delete retry (delete of a missing
 *   key is a no-op, so repeating it is safe). put never retries here; use
 *   putIdempotent where the bytes are in memory and the key is fresh.
 * - Bounds: RETRY.attempts tries in all; before try n+1 a random wait in
 *   [0, baseMs * 2^(n-1)); at most RETRY.maxWaitMs of waiting per call, and
 *   per request or cron run inside withReadBudget (fetch and scheduled).
 *   Durable Object calls have no request scope (RPC doesn't carry it), so
 *   there the cap is per call.
 * - Breaker, per isolate and per store: RETRY.breakerFailures storage failures within
 *   breakerWindowMs open it for breakerOpenMs; while open nothing retries.
 *   Each read still makes its one first try, so during an outage a request
 *   reaches the 503 after one failed try, not several: nothing piles up.
 *
 * The wrappers are memoized per binding and per env, never per request:
 * many caches key on Env or D1Database (stmt.ts, auth config, ...), and a
 * fresh wrapper per request would empty them all.
 *
 * Logs carry fixed event names, the store and the attempt count only: never
 * SQL, params, keys or values.
 */
export const RETRY = {
  attempts: 3,
  baseMs: 50,
  maxWaitMs: 300,
  breakerFailures: 5,
  breakerWindowMs: 10_000,
  breakerOpenMs: 30_000,
} as const;

export type StoreKind = "d1" | "kv" | "r2";

export interface RetryDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** In [0, 1). */
  random(): number;
}

const realDeps: RetryDeps = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  random: () => Math.random(),
};
let deps: RetryDeps = realDeps;

/** Tests: swap the clock, sleep or random; null restores the real ones. */
export function setRetryDeps(d: Partial<RetryDeps> | null): void {
  deps = d ? { ...realDeps, ...d } : realDeps;
}

// ---------------------------------------------------------------- breaker

/** One breaker per store, so an R2 blip never disables D1 or KV retries. */
const breakers = new Map<
  StoreKind,
  { failures: number[]; openUntil: number }
>();
const isolated = new WeakMap<object, typeof breakers>();
export function isolateRetries(binding: object) {
  isolated.set(binding, new Map());
}
export function inheritRetries(binding: object, wrapper: object) {
  const pool = isolated.get(binding);
  if (pool) isolated.set(wrapper, pool);
}
const breakerOf = (store: StoreKind, pool = breakers) => {
  let b = pool.get(store);
  if (!b) {
    b = { failures: [], openUntil: 0 };
    pool.set(store, b);
  }
  return b;
};

/** Tests: close every breaker and forget past failures. */
export function resetBreaker(): void {
  breakers.clear();
}

/** Open for `store`; with no store, true if any store's breaker is open. */
export function breakerOpen(now = deps.now(), store?: StoreKind): boolean {
  if (store) return now < breakerOf(store).openUntil;
  return [...breakers.values()].some((b) => now < b.openUntil);
}

function recordFailure(
  now: number,
  store: StoreKind,
  b: ReturnType<typeof breakerOf>,
): void {
  if (now < b.openUntil) return;
  b.failures = b.failures.filter((t) => now - t < RETRY.breakerWindowMs);
  b.failures.push(now);
  if (b.failures.length >= RETRY.breakerFailures) {
    b.openUntil = now + RETRY.breakerOpenMs;
    b.failures = [];
    logWarn("storage_breaker_open", undefined, {
      store,
      openMs: RETRY.breakerOpenMs,
    });
  }
}

// ---------------------------------------------------------------- budget

const budget = new AsyncLocalStorage<{ waitedMs: number }>();

/** Runs `f` with one waiting budget (RETRY.maxWaitMs) for all its reads. */
export function withReadBudget<T>(f: () => T): T {
  return budget.run({ waitedMs: 0 }, f);
}

// ---------------------------------------------------------------- retry

/**
 * Runs `read`, retrying it on a storage failure within the bounds above.
 * The first try runs synchronously, so a read that throws rather than
 * rejects still throws to its caller, exactly as without the wrapper.
 */
export function retryRead<T>(
  store: StoreKind,
  read: () => Promise<T>,
  binding?: object,
): Promise<T> {
  const start = deps.now();
  return settle(store, read, read(), start, binding);
}

async function settle<T>(
  store: StoreKind,
  read: () => Promise<T>,
  first: Promise<T>,
  start: number,
  binding?: object,
): Promise<T> {
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      const r = await (attempt === 1 ? first : read());
      if (attempt > 1)
        logInfo("storage_read_retry_ok", { store, attempts: attempt });
      return r;
    } catch (e) {
      if (!isStorageFailure(e)) throw e;
      const now = deps.now();
      const breaker = breakerOf(store, binding && isolated.get(binding));
      recordFailure(now, store, breaker);
      const req = budget.getStore();
      const left = Math.min(
        RETRY.maxWaitMs - waited,
        req ? RETRY.maxWaitMs - req.waitedMs : Number.POSITIVE_INFINITY,
      );
      // The allowance is elapsed time since the first try, the failed calls'
      // own duration included: a slow outage must not cost 3 slow failures.
      const delay0 = Math.floor(
        deps.random() * RETRY.baseMs * 2 ** (attempt - 1),
      );
      const reason =
        attempt >= RETRY.attempts
          ? "attempts"
          : now < breaker.openUntil
            ? "breaker"
            : left <= 0 || now - start + delay0 > RETRY.maxWaitMs
              ? "budget"
              : null;
      if (reason) {
        logWarn("storage_read_gave_up", undefined, {
          store,
          attempts: attempt,
          reason,
        });
        throw e;
      }
      const delay = Math.min(left, delay0);
      waited += delay;
      if (req) req.waitedMs += delay;
      await deps.sleep(delay);
      // Re-check right before the next call: another request may have
      // opened the breaker, or the sleep may have run past the deadline.
      const woke = deps.now();
      const late =
        woke < breaker.openUntil
          ? "breaker"
          : woke - start > RETRY.maxWaitMs
            ? "budget"
            : null;
      if (late) {
        logWarn("storage_read_gave_up", undefined, {
          store,
          attempts: attempt,
          reason: late,
        });
        throw e;
      }
    }
  }
}
