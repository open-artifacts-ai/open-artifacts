import { parseFlagOverrides } from "../../../packages/shared/src/flags.ts";
import {
  normalizeVar,
  TUNABLES,
} from "../../../packages/shared/src/tunables.ts";

export { normalizeVar, TUNABLES };

/** `--var NAME=value` (repeatable; the last one for a name wins; `NAME=` clears). Throws on an unknown name or invalid value. */
export function parseVarFlags(
  raw: string[] | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const item of raw ?? []) {
    const i = item.indexOf("=");
    if (i < 1)
      throw new Error(
        `invalid --var ${JSON.stringify(item)}: expected NAME=value (NAME= clears)`,
      );
    const name = item.slice(0, i);
    const value = item.slice(i + 1);
    const t = Object.hasOwn(TUNABLES, name) ? TUNABLES[name] : undefined;
    if (!t)
      throw new Error(
        `unknown --var name ${JSON.stringify(name)} (allowed: ${Object.keys(TUNABLES).join(", ")})`,
      );
    const why = value === "" ? undefined : t.check(value);
    if (why)
      throw new Error(`invalid --var ${name}=${JSON.stringify(value)}: ${why}`);
    if (name === "FLAG_OVERRIDES" && value !== "") {
      const parsed = parseFlagOverrides(value);
      const unknown: string[] = [];
      for (const part of value.split(",")) {
        const item = part.trim();
        if (!item) continue;
        const eq = item.indexOf("=");
        const key = (eq === -1 ? item : item.slice(0, eq)).trim();
        if (!Object.hasOwn(parsed, key)) unknown.push(key);
      }
      if (unknown.length > 0)
        throw new Error(
          `invalid --var FLAG_OVERRIDES=${JSON.stringify(value)}: unknown runtime flag key(s): ${unknown.join(", ")}`,
        );
    }
    out[name] = normalizeVar(name, value);
  }
  return out;
}

/** Monotonic forward migration rank for OAUTH_STORE: stale saved state never downgrades a live dual/d1 install. */
export const OAUTH_STORE_RANK: Record<string, number> = {
  "": 0,
  kv: 0,
  dual: 1,
  d1: 2,
};

/**
 * The vars to render: the flag, then saved state, then the live Worker's value,
 * else the template default. An empty flag or saved value clears (except
 * OAUTH_STORE, where a live dual or d1 value is never downgraded or dropped by
 * stale saved state, and a live secret_text OAUTH_STORE is kept untouched by
 * omitting it from rendered plain-text vars, when no --var flag is passed).
 * `kept` lists plain-text values kept from the live Worker; `keptSecrets` lists
 * live secret bindings preserved by omitting a plain-text var; `ignored` /
 * `ignoredSaved` list live / saved values that failed validation and were dropped.
 */
export function resolveVars(o: {
  flags: Record<string, string>;
  state: Record<string, string>;
  live: Record<string, string | undefined>;
  liveSecrets?: ReadonlySet<string>;
}): {
  values: Record<string, string>;
  kept: string[];
  keptSecrets: string[];
  ignored: string[];
  ignoredSaved: string[];
} {
  const values: Record<string, string> = {};
  const kept: string[] = [];
  const keptSecrets: string[] = [];
  const ignored: string[] = [];
  const ignoredSaved: string[] = [];
  for (const name of Object.keys(TUNABLES)) {
    const flag = o.flags[name];
    // Never overwrite or delete a live secret_text OAUTH_STORE from saved state
    // unless the caller explicitly passed --var OAUTH_STORE=...
    if (
      name === "OAUTH_STORE" &&
      flag === undefined &&
      o.liveSecrets?.has(name)
    ) {
      values[name] = "";
      keptSecrets.push(name);
      continue;
    }
    const rawLive = o.live[name]?.trim() || undefined;
    // The server parses OAUTH_STORE case-insensitively; normalize live values
    // before checking so a dashboard-entered "D1" or "DUAL" is preserved rather than dropped.
    let live =
      name === "OAUTH_STORE" && rawLive ? rawLive.toLowerCase() : rawLive;
    if (live && TUNABLES[name]?.check(live)) {
      ignored.push(name);
      live = undefined;
    }
    let saved: string | undefined = o.state[name];
    if (saved && TUNABLES[name]?.check(saved)) {
      ignoredSaved.push(name);
      saved = undefined;
    }
    const liveWins =
      name === "OAUTH_STORE" &&
      flag === undefined &&
      live !== undefined &&
      (saved === undefined ||
        (OAUTH_STORE_RANK[live] ?? 0) > (OAUTH_STORE_RANK[saved] ?? 0));
    const v = flag ?? (liveWins ? live : (saved ?? live));
    if (v === undefined) continue;
    values[name] = normalizeVar(name, v);
    if (flag === undefined && (liveWins || (saved === undefined && live)))
      kept.push(`${name}=${live}`);
  }
  return { values, kept, keptSecrets, ignored, ignoredSaved };
}
