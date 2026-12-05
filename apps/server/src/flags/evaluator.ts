import {
  DEFAULT_RUNTIME_FLAGS,
  type RuntimeFlagKey,
  type RuntimeFlags,
} from "@oa/shared";

/**
 * A tiny, zero-dependency evaluator for Quonfig's delivery snapshot format
 * (GET /api/v2/configs). It runs in workerd: no Node modules, no timers, no
 * SSE. The snapshot shape and matching semantics mirror @quonfig/node so a
 * Workspace's rules evaluate identically here. PR #3947.
 */

/** The `Value` wrapper every rule and weighted entry carries. */
export type FlagValue = {
  type?: string;
  value?: unknown;
};

export type FlagCriterion = {
  propertyName?: string;
  operator: string;
  valueToMatch?: FlagValue;
};

export type FlagRule = {
  criteria?: FlagCriterion[];
  value?: FlagValue;
};

export type FlagRuleSet = { rules?: FlagRule[] };

export type FlagEnvironment = { id: string; rules?: FlagRule[] };

export type FlagConfig = {
  id?: string;
  key: string;
  type?: string;
  valueType?: string;
  sendToClientSdk?: boolean;
  default?: FlagRuleSet;
  environment?: FlagEnvironment;
};

/** The /api/v2/configs envelope, trimmed to what evaluation reads. */
export type FlagSnapshot = { configs: FlagConfig[] };

/**
 * The evaluation contexts, one per Quonfig context type. Rules reference
 * fields by `<contextType>.<key>` (e.g. `install.key`, `user.role`).
 */
export interface FlagContexts {
  install: {
    key: string;
    host: string;
    hosted: boolean;
    plan: string;
    environment: string;
  };
  user: { key: string; role: string; emailDomain: string };
}

// --- MurmurHash3 (x86, 32-bit), the same hash @quonfig/node uses for
// percentage rollouts (murmurhash.v3). Kept inline so the evaluator stays
// dependency-free and workerd-safe. ---

function murmur3(key: string, seed = 0): number {
  const bytes = new TextEncoder().encode(key);
  const len = bytes.length;
  let h1 = seed >>> 0;
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;
  let i = 0;
  const n = len - (len & 3);
  while (i < n) {
    let k1 =
      (bytes[i] & 0xff) |
      ((bytes[i + 1] & 0xff) << 8) |
      ((bytes[i + 2] & 0xff) << 16) |
      ((bytes[i + 3] & 0xff) << 24);
    i += 4;
    k1 = Math.imul(k1, c1) >>> 0;
    k1 = (k1 << 15) | (k1 >>> 17);
    k1 = Math.imul(k1, c2) >>> 0;
    h1 ^= k1;
    h1 = (h1 << 13) | (h1 >>> 19);
    h1 = (Math.imul(h1, 5) + 0xe6546b64) >>> 0;
  }
  let k1 = 0;
  const rem = len & 3;
  if (rem === 3) k1 ^= (bytes[i + 2] & 0xff) << 16;
  if (rem >= 2) k1 ^= (bytes[i + 1] & 0xff) << 8;
  if (rem >= 1) k1 ^= bytes[i] & 0xff;
  if (rem !== 0) {
    k1 = Math.imul(k1, c1) >>> 0;
    k1 = (k1 << 15) | (k1 >>> 17);
    k1 = Math.imul(k1, c2) >>> 0;
    h1 ^= k1;
  }
  h1 ^= len;
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b) >>> 0;
  h1 ^= h1 >>> 13;
  h1 = Math.imul(h1, 0xc2b2ae35) >>> 0;
  h1 ^= h1 >>> 16;
  return h1 >>> 0;
}

// --- Context lookup, the `<contextType>.<key>` convention. ---

type ContextMap = Record<string, unknown>;

const contextLookup = (
  contexts: FlagContexts,
  propertyName: string | undefined,
): unknown => {
  if (!propertyName) return undefined;
  const dot = propertyName.indexOf(".");
  const map = contexts as unknown as ContextMap;
  if (dot === -1) {
    const ctx = map[""] as ContextMap | undefined;
    return ctx ? ctx[propertyName] : undefined;
  }
  const ctx = map[propertyName.slice(0, dot)] as ContextMap | undefined;
  return ctx ? ctx[propertyName.slice(dot + 1)] : undefined;
};

const getContextValue = (
  contexts: FlagContexts,
  propertyName: string | undefined,
): { value: unknown; exists: boolean } => {
  if (
    propertyName === "prefab.current-time" ||
    propertyName === "quonfig.current-time" ||
    propertyName === "reforge.current-time"
  )
    return { value: Date.now(), exists: true };
  const value = contextLookup(contexts, propertyName);
  return { value, exists: value !== undefined && value !== null };
};

// --- Criteria matching, mirroring @quonfig/node's operators. ---

const toStr = (v: unknown): string => (v == null ? "" : String(v));

const toStrList = (v: unknown): string[] | undefined => {
  if (v == null) return undefined;
  if (Array.isArray(v)) return v.map(toStr);
  return [toStr(v)];
};

const valueStrList = (mv: FlagValue | undefined): string[] | undefined =>
  mv === undefined ? undefined : toStrList(mv.value);

const toFloat = (v: unknown): number | undefined => {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const n = Number(v);
    if (!Number.isNaN(n)) return n;
  }
  return undefined;
};

const compare = (a: unknown, b: unknown): number | undefined => {
  const af = toFloat(a);
  const bf = toFloat(b);
  if (af === undefined || bf === undefined) return undefined;
  if (af < bf) return -1;
  if (af > bf) return 1;
  return 0;
};

/** One criterion; segments and semver operators fail closed (missing). */
const matchCriterion = (c: FlagCriterion, contexts: FlagContexts): boolean => {
  const { value: cv, exists } = getContextValue(contexts, c.propertyName);
  const mv = c.valueToMatch;
  switch (c.operator) {
    case "NOT_SET":
      return false;
    case "ALWAYS_TRUE":
      return true;
    case "PROP_IS_ONE_OF":
    case "PROP_IS_NOT_ONE_OF": {
      const matchStrings = valueStrList(mv);
      if (!exists || matchStrings === undefined) {
        return c.operator === "PROP_IS_NOT_ONE_OF";
      }
      const contextStrings = toStrList(cv) ?? [];
      const found = contextStrings.some((s) => matchStrings.includes(s));
      return found === (c.operator === "PROP_IS_ONE_OF");
    }
    case "PROP_STARTS_WITH_ONE_OF":
    case "PROP_DOES_NOT_START_WITH_ONE_OF": {
      const prefixes = valueStrList(mv);
      if (!exists || prefixes === undefined)
        return c.operator === "PROP_DOES_NOT_START_WITH_ONE_OF";
      const found = prefixes.some((p) => toStr(cv).startsWith(p));
      return found === (c.operator === "PROP_STARTS_WITH_ONE_OF");
    }
    case "PROP_ENDS_WITH_ONE_OF":
    case "PROP_DOES_NOT_END_WITH_ONE_OF": {
      const suffixes = valueStrList(mv);
      if (!exists || suffixes === undefined)
        return c.operator === "PROP_DOES_NOT_END_WITH_ONE_OF";
      const found = suffixes.some((s) => toStr(cv).endsWith(s));
      return found === (c.operator === "PROP_ENDS_WITH_ONE_OF");
    }
    case "PROP_CONTAINS_ONE_OF":
    case "PROP_DOES_NOT_CONTAIN_ONE_OF": {
      const subs = valueStrList(mv);
      if (!exists || subs === undefined)
        return c.operator === "PROP_DOES_NOT_CONTAIN_ONE_OF";
      const found = subs.some((s) => toStr(cv).includes(s));
      return found === (c.operator === "PROP_CONTAINS_ONE_OF");
    }
    case "PROP_MATCHES":
    case "PROP_DOES_NOT_MATCH": {
      if (
        exists &&
        mv !== undefined &&
        typeof cv === "string" &&
        typeof mv.value === "string"
      ) {
        try {
          const matched = new RegExp(mv.value).test(cv);
          return matched === (c.operator === "PROP_MATCHES");
        } catch {
          return false;
        }
      }
      return false;
    }
    case "HIERARCHICAL_MATCH":
      return exists && mv !== undefined
        ? toStr(cv).startsWith(toStr(mv.value))
        : false;
    case "IN_INT_RANGE": {
      if (!exists || mv === undefined) return false;
      const num = toFloat(cv);
      if (num === undefined) return false;
      const range = mv.value;
      let start = Number.MIN_SAFE_INTEGER;
      let end = Number.MAX_SAFE_INTEGER;
      if (
        typeof range === "object" &&
        range !== null &&
        !Array.isArray(range)
      ) {
        const r = range as Record<string, unknown>;
        const s = toFloat(r.start);
        const e = toFloat(r.end);
        if (s !== undefined) start = s;
        if (e !== undefined) end = e;
      }
      return num >= start && num < end;
    }
    case "PROP_GREATER_THAN":
    case "PROP_GREATER_THAN_OR_EQUAL":
    case "PROP_LESS_THAN":
    case "PROP_LESS_THAN_OR_EQUAL": {
      if (!exists || mv === undefined) return false;
      const cmp = compare(cv, mv.value);
      if (cmp === undefined) return false;
      switch (c.operator) {
        case "PROP_GREATER_THAN":
          return cmp > 0;
        case "PROP_GREATER_THAN_OR_EQUAL":
          return cmp >= 0;
        case "PROP_LESS_THAN":
          return cmp < 0;
        case "PROP_LESS_THAN_OR_EQUAL":
          return cmp <= 0;
      }
      return false;
    }
    case "IS_PRESENT":
    case "IS_NOT_PRESENT":
      return exists === (c.operator === "IS_PRESENT");
    case "NOT_IN_SEG":
      // Segments are not loaded in PR 1: a missing segment reads as absent.
      return true;
    default:
      // IN_SEG, semver and unknown operators fail closed.
      return false;
  }
};

const matchesAll = (
  criteria: readonly FlagCriterion[],
  contexts: FlagContexts,
): boolean => criteria.every((c) => matchCriterion(c, contexts));

// --- Percentage rollouts (weighted_values), deterministic via hash. ---

type WeightedEntry = { weight?: number; value?: FlagValue };

const hashFraction = (
  configKey: string,
  hashByPropertyName: string | undefined,
  contexts: FlagContexts,
): number => {
  const value = hashByPropertyName
    ? contextLookup(contexts, hashByPropertyName)
    : undefined;
  return murmur3(`${configKey}${value ?? ""}`) / 4294967295;
};

const pickWeighted = (
  configKey: string,
  wv: { weightedValues?: WeightedEntry[]; hashByPropertyName?: string },
  contexts: FlagContexts,
): WeightedEntry | undefined => {
  const entries = wv.weightedValues ?? [];
  if (entries.length === 0) return undefined;
  const total = entries.reduce((s, e) => s + (Number(e.weight) || 0), 0);
  const threshold =
    hashFraction(configKey, wv.hashByPropertyName, contexts) * total;
  let running = 0;
  for (const entry of entries) {
    running += Number(entry.weight) || 0;
    if (running >= threshold) return entry;
  }
  return entries[0];
};

/** The inner `value.value` of a rule's value (weighted or plain). */
const resolveRaw = (
  configKey: string,
  value: FlagValue | undefined,
  contexts: FlagContexts,
): unknown => {
  if (!value) return undefined;
  if (value.type === "weighted_values") {
    const wv = value.value as {
      weightedValues?: WeightedEntry[];
      hashByPropertyName?: string;
    } | null;
    if (!wv || !Array.isArray(wv.weightedValues)) return undefined;
    return pickWeighted(configKey, wv, contexts)?.value?.value;
  }
  return value.value;
};

/** A flag is boolean: only a real boolean resolves, anything else fails closed. */
const coerceBool = (v: unknown): boolean | undefined =>
  typeof v === "boolean" ? v : undefined;

const evaluateRules = (
  configKey: string,
  rules: readonly FlagRule[],
  contexts: FlagContexts,
): boolean | undefined => {
  for (const rule of rules) {
    if (matchesAll(rule.criteria ?? [], contexts))
      return coerceBool(resolveRaw(configKey, rule.value, contexts));
  }
  return undefined;
};

const evaluateConfig = (
  config: FlagConfig,
  envId: string | undefined,
  contexts: FlagContexts,
): boolean | undefined => {
  // Environment rules first (top-to-bottom), then the default rules.
  if (envId && config.environment?.id === envId) {
    const env = evaluateRules(
      config.key,
      config.environment.rules ?? [],
      contexts,
    );
    if (env !== undefined) return env;
  }
  return evaluateRules(config.key, config.default?.rules ?? [], contexts);
};

/**
 * Evaluate every runtime flag against a snapshot. A key absent from the
 * snapshot, or whose rules match nothing, keeps its compiled default (all
 * off). Pure and synchronous: no network, no cache, no timers.
 */
export function evaluateSnapshot(
  snapshot: FlagSnapshot,
  envId: string | undefined,
  contexts: FlagContexts,
): RuntimeFlags {
  const out: RuntimeFlags = { ...DEFAULT_RUNTIME_FLAGS };
  for (const key of Object.keys(DEFAULT_RUNTIME_FLAGS) as RuntimeFlagKey[]) {
    const config = snapshot.configs.find((c) => c.key === key);
    if (!config) continue;
    const value = evaluateConfig(config, envId, contexts);
    if (value !== undefined) out[key] = value;
  }
  return out;
}
