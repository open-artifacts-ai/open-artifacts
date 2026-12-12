import {
  betaCatalogEntry,
  type EarlyAccessFeature,
  type EarlyAccessPatch,
  type EarlyAccessView,
  earlyAccessFlagKeys,
  flagRequires,
  isRuntimeFlagKey,
  type LabsPrefs,
  MEMORY_ALWAYS_ON_LIMIT_BOUNDS,
  type MemoryAlwaysOnLimitView,
  RUNTIME_FLAGS,
  type RuntimeFlagKey,
} from "@oa/shared";
import type { Env } from "../env.js";
import {
  type FlagUser,
  type ResolvedFlags,
  runtimeFlagsDetailed,
} from "../flags/index.js";
import {
  labsPrefsWrite,
  readLabsPrefs,
  rememberLabsPrefs,
  serializeLabsPrefs,
} from "../flags/labs.js";
import {
  alwaysOnOverrideWrite,
  overrideAllowed,
  readAlwaysOnOverride,
  rememberAlwaysOnOverride,
  resolveMemoryAlwaysOnLimit,
} from "../flags/memory-limit.js";
import { ApiError } from "../http/errors.js";
import { memoryConsentSummary } from "../page-reads/index.js";
import { type LabsFlagToggled, trackLabsFlagToggled } from "./analytics.js";
import { type AuditActor, audit } from "./audit.js";

// Settings -> Early Access (#4308): the curated beta catalog with this
// workspace's state, and the Owner/Admin change to it. Only `beta` flags are
// ever stored; flag evaluation (flags/index.ts) applies them.

type Ctx = Pick<ExecutionContext, "waitUntil">;

/** Whether a layer above the workspace has the flag off for good here. */
const unavailable = (r: ResolvedFlags, key: RuntimeFlagKey): boolean =>
  r.source[key] === "kill" || (r.source[key] === "operator" && !r.flags[key]);

/** The feature list: beta flags only, minus killed ones (GA ones already left). */
function viewOf(r: ResolvedFlags, prefs: LabsPrefs): EarlyAccessView {
  const features: EarlyAccessFeature[] = [];
  for (const key of earlyAccessFlagKeys()) {
    const entry = betaCatalogEntry(key);
    if (!entry || r.source[key] === "kill") continue;
    const source = r.source[key];
    features.push({
      key,
      title: entry.title,
      description: entry.description,
      stage: entry.stage,
      requires: [...(entry.requires ?? [])],
      enabled: r.flags[key],
      choice: prefs.enabled.includes(key)
        ? "on"
        : prefs.disabled.includes(key)
          ? "off"
          : null,
      lockedBy:
        source === "operator"
          ? "operator"
          : source === "rollout" || source === "default"
            ? "rollout"
            : null,
    });
  }
  return { autoEnroll: prefs.autoEnroll, features };
}

/**
 * #4336: the Always-on limit panel, only while `memory.enabled` is on here
 * (undefined otherwise: the panel fails closed). Usage is the caller's own
 * live per-session Always-on usage: Global plus the largest project (#4446).
 */
async function memoryAlwaysOnView(
  env: Env,
  user: FlagUser,
  resolved: ResolvedFlags,
  ctx?: Ctx,
  fresh = false,
): Promise<MemoryAlwaysOnLimitView | undefined> {
  if (!overrideAllowed(resolved.flags)) return undefined;
  const [limit, usage] = await Promise.all([
    resolveMemoryAlwaysOnLimit(env, user, ctx, {
      flags: resolved.flags,
      allowStale: false,
      fresh,
    }),
    memoryConsentSummary(env, user.id),
  ]);
  return {
    limit: limit.limit,
    defaultLimit: limit.ceiling,
    min: MEMORY_ALWAYS_ON_LIMIT_BOUNDS.min,
    max: limit.ceiling,
    override: limit.applied ? limit.limit : null,
    usageChars: usage.sessionAlwaysOnChars ?? usage.alwaysOnChars,
    usageCount: usage.sessionAlwaysOnCount ?? usage.alwaysOnCount,
  };
}

/** GET R.settingsEarlyAccess. */
export async function earlyAccessView(
  env: Env,
  user: FlagUser,
  ctx?: Ctx,
  opts: { fresh?: boolean } = {},
): Promise<EarlyAccessView> {
  const [resolved, prefs] = await Promise.all([
    runtimeFlagsDetailed(env, user, ctx, { allowStale: false }),
    readLabsPrefs(env, { fresh: opts.fresh }),
  ]);
  const memoryAlwaysOn = await memoryAlwaysOnView(
    env,
    user,
    resolved,
    ctx,
    opts.fresh,
  );
  return {
    ...viewOf(resolved, prefs),
    ...(memoryAlwaysOn ? { memoryAlwaysOn } : {}),
  };
}

/** `key` and everything it requires, transitively (parents first). */
function withParents(key: RuntimeFlagKey): RuntimeFlagKey[] {
  const out: RuntimeFlagKey[] = [];
  const visit = (k: RuntimeFlagKey) => {
    if (out.includes(k)) return;
    for (const p of flagRequires(k)) visit(p);
    out.push(k);
  };
  visit(key);
  return out;
}

/** `key` and every beta flag that requires it, transitively. */
function withDependents(key: RuntimeFlagKey): RuntimeFlagKey[] {
  const out: RuntimeFlagKey[] = [key];
  for (let i = 0; i < out.length; i++)
    for (const k of RUNTIME_FLAGS)
      if (!out.includes(k) && flagRequires(k).includes(out[i])) out.push(k);
  return out;
}

const bad = (message: string, key?: string) =>
  new ApiError("bad_request", message, key ? { field: key } : undefined);

/**
 * The new prefs for a patch, validated: every key must be a `beta` flag
 * offered now (400 otherwise). Turning one on also turns on what it
 * requires (400 when one of those is unavailable here); turning one off also
 * turns off what requires it.
 */
export function applyEarlyAccessPatch(
  prefs: LabsPrefs,
  patch: EarlyAccessPatch,
  resolved: ResolvedFlags,
): LabsPrefs {
  const changes = Object.entries(patch.flags ?? {});
  for (const [key] of changes)
    if (!isRuntimeFlagKey(key) || !betaCatalogEntry(key))
      throw bad(`${key} is not an Early Access feature`, key);
  const on = changes.filter(([, v]) => v).map(([k]) => k as RuntimeFlagKey);
  const off = changes.filter(([, v]) => !v).map(([k]) => k as RuntimeFlagKey);

  const enabled = new Set(prefs.enabled);
  const disabled = new Set(prefs.disabled);
  const turnOff = new Set(off.flatMap(withDependents));
  for (const key of turnOff) {
    enabled.delete(key);
    if (betaCatalogEntry(key)) disabled.add(key);
  }
  for (const key of on) {
    for (const k of withParents(key)) {
      if (turnOff.has(k))
        throw bad(`${key} needs ${k}, which this change turns off`, key);
      if (unavailable(resolved, k))
        throw bad(
          k === key
            ? `${key} is not available on this workspace`
            : `${key} needs ${k}, which is not available on this workspace`,
          key,
        );
      // A parent already on from above the workspace needs no opt-in.
      if (k !== key && resolved.flags[k] && resolved.source[k] !== "workspace")
        continue;
      if (!betaCatalogEntry(k))
        throw bad(`${key} needs ${k}, which is not available`, key);
      enabled.add(k);
      disabled.delete(k);
    }
  }
  return {
    autoEnroll: patch.autoEnroll ?? prefs.autoEnroll,
    enabled: [...enabled],
    disabled: [...disabled],
  };
}

/** The per-flag events for a change: every key whose stored choice moved. */
function toggledEvents(before: LabsPrefs, after: LabsPrefs): LabsFlagToggled[] {
  const choice = (p: LabsPrefs, k: RuntimeFlagKey) =>
    p.enabled.includes(k) ? "on" : p.disabled.includes(k) ? "off" : null;
  const events: LabsFlagToggled[] = [];
  for (const k of RUNTIME_FLAGS) {
    const now = choice(after, k);
    if (now !== null && now !== choice(before, k))
      events.push({
        flagKey: k,
        enabled: now === "on",
        autoEnroll: after.autoEnroll,
      });
  }
  if (before.autoEnroll !== after.autoEnroll)
    events.push({
      flagKey: null,
      enabled: after.autoEnroll,
      autoEnroll: after.autoEnroll,
    });
  return events;
}

/**
 * #4336: the stored override a `memoryAlwaysOnLimit` patch asks for, validated
 * against the safe bounds (400 outside `[min, ceiling]`, or while
 * `memory.enabled` is off). `null` resets to the install default; so does
 * a value equal to the default, so the workspace follows future changes of it.
 */
export function applyMemoryLimitPatch(
  value: number | null,
  ceiling: number,
  allowed: boolean,
): number | null {
  if (!allowed)
    throw bad(
      "Shared memory is not enabled on this workspace",
      "memoryAlwaysOnLimit",
    );
  if (value === null || value === ceiling) return null;
  const { min } = MEMORY_ALWAYS_ON_LIMIT_BOUNDS;
  const fmt = (n: number) => n.toLocaleString("en-US");
  if (!Number.isSafeInteger(value) || value < min || value > ceiling)
    throw bad(
      `Enter a whole number between ${fmt(min)} and ${fmt(ceiling)} characters.`,
      "memoryAlwaysOnLimit",
    );
  return value;
}

/**
 * PATCH R.settingsEarlyAccess: validate, write the row and its audit event in
 * one batch, refresh this isolate's cache, then report to PostHog (when
 * configured). A patch that changes nothing writes nothing.
 */
export async function patchEarlyAccess(
  env: Env,
  user: FlagUser,
  patch: EarlyAccessPatch,
  by: AuditActor,
  ctx?: Ctx,
): Promise<EarlyAccessView> {
  const [resolved, before] = await Promise.all([
    runtimeFlagsDetailed(env, user, ctx, { allowStale: false }),
    readLabsPrefs(env, { fresh: true }),
  ]);
  const after = applyEarlyAccessPatch(before, patch, resolved);

  // #4336: validate the Always-on limit before writing anything.
  let limitChange: { from: number | null; to: number | null } | null = null;
  if (patch.memoryAlwaysOnLimit !== undefined) {
    const allowed = overrideAllowed(resolved.flags);
    const current = allowed
      ? await resolveMemoryAlwaysOnLimit(env, user, ctx, {
          flags: resolved.flags,
          allowStale: false,
          fresh: true,
        })
      : null;
    const to = applyMemoryLimitPatch(
      patch.memoryAlwaysOnLimit,
      current?.ceiling ?? 0,
      allowed,
    );
    const from = await readAlwaysOnOverride(env, { fresh: true });
    if (to !== from) limitChange = { from, to };
  }

  const prefsChanged = serializeLabsPrefs(after) !== serializeLabsPrefs(before);
  const stmts: D1PreparedStatement[] = [];
  const events = prefsChanged ? toggledEvents(before, after) : [];
  if (prefsChanged)
    stmts.push(
      labsPrefsWrite(env, after),
      audit(
        env,
        "settings.early_access_updated",
        {
          type: "settings",
          id: "early_access",
        },
        by,
        {
          detail: {
            ...(before.autoEnroll !== after.autoEnroll && {
              autoEnroll: { from: before.autoEnroll, to: after.autoEnroll },
            }),
            flags: Object.fromEntries(
              events
                .filter((e) => e.flagKey !== null)
                .map((e) => [e.flagKey, e.enabled]),
            ),
          },
        },
      ),
    );
  if (limitChange)
    stmts.push(
      alwaysOnOverrideWrite(env, limitChange.to),
      audit(
        env,
        "settings.memory_always_on_limit_updated",
        { type: "settings", id: "memory_always_on_limit" },
        by,
        { detail: { from: limitChange.from, to: limitChange.to } },
      ),
    );
  if (stmts.length > 0) {
    await env.DB.batch(stmts);
    if (prefsChanged) {
      rememberLabsPrefs(env, after);
      trackLabsFlagToggled(env, events, ctx);
    }
    if (limitChange) rememberAlwaysOnOverride(env, limitChange.to);
  }
  return earlyAccessView(env, user, ctx);
}
