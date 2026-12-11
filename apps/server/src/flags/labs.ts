import {
  isRuntimeFlagKey,
  type LabsPrefs,
  LabsPrefsSchema,
  type RuntimeFlagKey,
} from "@oa/shared";
import { retryingD1 } from "../db/retry.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { logError } from "../log.js";

/**
 * Workspace Early Access preferences (#4308): one tenant D1 `settings` row,
 * `labs_flags`, holding `{ autoEnroll, enabled, disabled }` as JSON. Read on
 * the flag-evaluation hot path, so it is cached in isolate memory for 30s,
 * keyed by the D1 binding itself (a WeakMap): two tenants, or two test
 * databases, in one isolate never see each other's entry. A write replaces
 * this isolate's entry at once; other isolates catch up within the TTL.
 */

export const LABS_FLAGS_KEY = "labs_flags";
export const LABS_PREFS_TTL_MS = 30_000;

export const EMPTY_LABS_PREFS: LabsPrefs = Object.freeze({
  autoEnroll: false,
  enabled: [],
  disabled: [],
}) as LabsPrefs;

type Entry = { prefs: LabsPrefs; at: number };
const memory = new WeakMap<D1Database, Entry>();

/**
 * The cache key for a binding: its retry wrapper (db/retry.ts), memoized per
 * binding, so the raw binding (a Durable Object, a test) and the Worker's
 * wrapped one share one entry and one invalidation.
 */
const keyOf = (db: D1Database): D1Database => retryingD1(db);

const keysOf = (raw: readonly string[]): RuntimeFlagKey[] => [
  ...new Set(raw.filter(isRuntimeFlagKey)),
];

/**
 * The stored row as prefs. Tolerant: a missing, malformed or partly unknown
 * row reads as no opt-ins (unknown keys dropped), never an error.
 */
export function parseLabsPrefs(raw: string | null | undefined): LabsPrefs {
  if (!raw) return EMPTY_LABS_PREFS;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return EMPTY_LABS_PREFS;
  }
  const parsed = LabsPrefsSchema.safeParse(json);
  if (!parsed.success) return EMPTY_LABS_PREFS;
  const enabled = keysOf(parsed.data.enabled);
  return {
    autoEnroll: parsed.data.autoEnroll,
    enabled,
    // A key is in one list at most; `enabled` wins.
    disabled: keysOf(parsed.data.disabled).filter((k) => !enabled.includes(k)),
  };
}

/** The canonical stored form: sorted, de-duplicated. */
export function serializeLabsPrefs(prefs: LabsPrefs): string {
  return JSON.stringify({
    autoEnroll: prefs.autoEnroll,
    enabled: [...new Set(prefs.enabled)].sort(),
    disabled: [...new Set(prefs.disabled)].sort(),
  });
}

const READ = "select value from settings where key = ?1";
const UPSERT = `insert into settings (key, value) values (?1, ?2)
  on conflict (key) do update set value = excluded.value`;

/**
 * This workspace's prefs: from isolate memory within the TTL, else D1.
 * `fresh` skips the memory entry (a write reads what it changes). A D1
 * failure reads as no opt-ins (fail closed) and is not cached.
 */
export async function readLabsPrefs(
  env: Pick<Env, "DB">,
  opts: { now?: () => number; fresh?: boolean } = {},
): Promise<LabsPrefs> {
  if (!env.DB) return EMPTY_LABS_PREFS;
  const db = keyOf(env.DB);
  const now = opts.now ?? Date.now;
  const hit = memory.get(db);
  if (!opts.fresh && hit && now() - hit.at < LABS_PREFS_TTL_MS)
    return hit.prefs;
  try {
    const row = await stmt(db, READ)
      .bind(LABS_FLAGS_KEY)
      .first<{ value: string }>();
    const prefs = parseLabsPrefs(row?.value);
    memory.set(db, { prefs, at: now() });
    return prefs;
  } catch (e) {
    logError("labs_prefs_read_failed", e);
    return EMPTY_LABS_PREFS;
  }
}

/** The upsert for `prefs`, to batch with its audit row. */
export const labsPrefsWrite = (
  env: Pick<Env, "DB">,
  prefs: LabsPrefs,
): D1PreparedStatement =>
  stmt(env.DB, UPSERT).bind(LABS_FLAGS_KEY, serializeLabsPrefs(prefs));

/** After a committed write: this isolate serves the new prefs at once. */
export function rememberLabsPrefs(
  env: Pick<Env, "DB">,
  prefs: LabsPrefs,
  now: () => number = Date.now,
): void {
  if (env.DB) memory.set(keyOf(env.DB), { prefs, at: now() });
}

/** Drop this binding's cached entry (tests, and any out-of-band write). */
export function invalidateLabsPrefs(env: Pick<Env, "DB">): void {
  if (env.DB) memory.delete(keyOf(env.DB));
}
