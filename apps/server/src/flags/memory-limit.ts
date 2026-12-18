import {
  clampAlwaysOnCeiling,
  effectiveAlwaysOnLimit,
  LABS_EARLY_ACCESS_FLAG,
  MEMORY_ALWAYS_ON_LIMIT_CONFIG,
  MEMORY_ALWAYS_ON_LIMIT_SETTING,
  MEMORY_FLAG,
  type RuntimeFlags,
} from "@oa/shared";
import { retryingD1 } from "../db/retry.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { logError } from "../log.js";
import {
  type FlagUser,
  type RuntimeFlagOptions,
  runtimeConfigInt,
  runtimeFlags,
} from "./index.js";

/**
 * The Memory Always-on character limit (#4336), in two layers:
 *
 * 1. The install ceiling, also the default: the typed `int` Quonfig config
 *    `memory.always_on_max_chars` on hosted installs, else the compiled
 *    `MEMORY_LIMITS.alwaysOnChars` (self-hosted, offline, unreachable,
 *    malformed). Clamped into `[MEMORY_ALWAYS_ON_LIMIT_BOUNDS.min, hardMax]`.
 * 2. The workspace override: one D1 `settings` row
 *    (`memory_always_on_limit`), set by an Owner/Admin in Settings >
 *    Experimental. It applies only while `labs.early_access` and
 *    `memory.enabled` are both on (fail closed to the ceiling otherwise),
 *    and is clamped into `[min, ceiling]` when read, so a lowered Quonfig
 *    ceiling always wins.
 *
 * The effective limit gates adding Always-on rules (save_memory, proposal
 * cards, confirmation) and is what the folder meter shows. Lowering it below
 * current usage never removes a rule: session instructions keep loading the
 * existing rules up to the install ceiling.
 *
 * Cached like `labs_flags` (labs.ts): 30s in isolate memory, keyed by the D1
 * binding; a write replaces this isolate's entry at once.
 */

export const MEMORY_LIMIT_TTL_MS = 30_000;

type Entry = { override: number | null; at: number };
const memory = new WeakMap<D1Database, Entry>();
const keyOf = (db: D1Database): D1Database => retryingD1(db);

/** The stored row as an override; anything but a whole number reads as none. */
export function parseAlwaysOnOverride(
  raw: string | null | undefined,
): number | null {
  if (raw == null) return null;
  const t = raw.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}

const READ = "select value from settings where key = ?1";
const UPSERT = `insert into settings (key, value) values (?1, ?2)
  on conflict (key) do update set value = excluded.value`;
const DELETE = "delete from settings where key = ?1";

/**
 * This workspace's stored override (null: none). From isolate memory within
 * the TTL, else D1; `fresh` skips memory (a write reads what it changes). A D1
 * failure reads as none (the ceiling applies) and is not cached.
 */
export async function readAlwaysOnOverride(
  env: Pick<Env, "DB">,
  opts: { now?: () => number; fresh?: boolean } = {},
): Promise<number | null> {
  if (!env.DB) return null;
  const db = keyOf(env.DB);
  const now = opts.now ?? Date.now;
  const hit = memory.get(db);
  if (!opts.fresh && hit && now() - hit.at < MEMORY_LIMIT_TTL_MS)
    return hit.override;
  try {
    const row = await stmt(db, READ)
      .bind(MEMORY_ALWAYS_ON_LIMIT_SETTING)
      .first<{ value: string }>();
    const override = parseAlwaysOnOverride(row?.value);
    memory.set(db, { override, at: now() });
    return override;
  } catch (e) {
    logError("memory_limit_read_failed", e);
    return null;
  }
}

/** The write for `override` (null deletes the row), to batch with its audit row. */
export const alwaysOnOverrideWrite = (
  env: Pick<Env, "DB">,
  override: number | null,
): D1PreparedStatement =>
  override === null
    ? stmt(env.DB, DELETE).bind(MEMORY_ALWAYS_ON_LIMIT_SETTING)
    : stmt(env.DB, UPSERT).bind(
        MEMORY_ALWAYS_ON_LIMIT_SETTING,
        String(override),
      );

/** After a committed write: this isolate serves the new override at once. */
export function rememberAlwaysOnOverride(
  env: Pick<Env, "DB">,
  override: number | null,
  now: () => number = Date.now,
): void {
  if (env.DB) memory.set(keyOf(env.DB), { override, at: now() });
}

/** Drop this binding's cached entry (tests, and any out-of-band write). */
export function invalidateAlwaysOnOverride(env: Pick<Env, "DB">): void {
  if (env.DB) memory.delete(keyOf(env.DB));
}

/** Layer 1: the install's Always-on default and ceiling. Never throws. */
export async function memoryAlwaysOnCeiling(
  env: Env,
  user: FlagUser,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  opts: RuntimeFlagOptions = {},
): Promise<number> {
  return clampAlwaysOnCeiling(
    await runtimeConfigInt(env, MEMORY_ALWAYS_ON_LIMIT_CONFIG, user, ctx, opts),
  );
}

export type ResolvedAlwaysOnLimit = {
  /** What adding Always-on rules is checked against. */
  limit: number;
  /** The install default and ceiling (Layer 1). */
  ceiling: number;
  /** The stored workspace override, whether or not it applies now. */
  override: number | null;
  /** Whether the override is in force (both flags on, one stored). */
  applied: boolean;
};

/** Whether the workspace layer may apply under these flags. */
export const overrideAllowed = (flags: RuntimeFlags): boolean =>
  flags[LABS_EARLY_ACCESS_FLAG] === true && flags[MEMORY_FLAG] === true;

/**
 * Both layers for this request. Pass `flags` when the caller already
 * evaluated them. Never throws: every failure falls back to the ceiling.
 */
export async function resolveMemoryAlwaysOnLimit(
  env: Env,
  user: FlagUser,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  opts: RuntimeFlagOptions & { flags?: RuntimeFlags; fresh?: boolean } = {},
): Promise<ResolvedAlwaysOnLimit> {
  const [ceiling, flags, override] = await Promise.all([
    memoryAlwaysOnCeiling(env, user, ctx, opts),
    opts.flags ?? runtimeFlags(env, user, ctx, opts),
    readAlwaysOnOverride(env, { now: opts.now, fresh: opts.fresh }),
  ]);
  const applied = override !== null && overrideAllowed(flags);
  return {
    limit: effectiveAlwaysOnLimit(ceiling, applied ? override : null),
    ceiling,
    override,
    applied,
  };
}
