import {
  betaCatalogEntry,
  type EarlyAccessFeature,
  type EarlyAccessPatch,
  type EarlyAccessView,
  earlyAccessFlagKeys,
  flagRequires,
  isRuntimeFlagKey,
  type LabsPrefs,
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
import { ApiError } from "../http/errors.js";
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

/** GET R.settingsEarlyAccess. */
export async function earlyAccessView(
  env: Env,
  user: FlagUser,
  ctx?: Ctx,
): Promise<EarlyAccessView> {
  const [resolved, prefs] = await Promise.all([
    runtimeFlagsDetailed(env, user, ctx, { allowStale: false }),
    readLabsPrefs(env),
  ]);
  return viewOf(resolved, prefs);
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
  if (serializeLabsPrefs(after) !== serializeLabsPrefs(before)) {
    const events = toggledEvents(before, after);
    await env.DB.batch([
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
    ]);
    rememberLabsPrefs(env, after);
    trackLabsFlagToggled(env, events, ctx);
  }
  return earlyAccessView(env, user, ctx);
}
