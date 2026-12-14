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
export type FlagSnapshot = {
  configs: FlagConfig[];
  /** The environment the snapshot was delivered for (meta.environment), when
   * the SDK-key delivery mode reports one. Rules may target it. */
  environment?: string;
};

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

/**
 * Whether the contexts are inside the segment named by `segmentKey`, looked up
 * in the snapshot's `type: "segment"` configs. `visited` carries the segment
 * keys on the current evaluation path so a cycle is detected and fails closed.
 * `undefined` means unknown: a missing segment or a cycle (fail closed), never
 * "absent, so NOT_IN_SEG matches". A segment whose rules match nothing is a
 * known `false` (not in the segment), distinct from unknown.
 */
const segmentMatches = (
  snapshot: FlagSnapshot,
  segmentKey: string,
  contexts: FlagContexts,
  visited: Set<string>,
): boolean | undefined => {
  if (!segmentKey || visited.has(segmentKey)) return undefined;
  const segment = snapshot.configs.find(
    (c) => c.type === "segment" && c.key === segmentKey,
  );
  if (!segment) return undefined;
  visited.add(segmentKey);
  try {
    for (const rule of segment.default?.rules ?? []) {
      const matched = matchesAll(
        rule.criteria ?? [],
        contexts,
        snapshot,
        visited,
      );
      if (matched === undefined) return undefined; // cycle / unknown nested segment
      if (matched)
        return (
          coerceBool(resolveRaw(segmentKey, rule.value, contexts)) ?? false
        );
    }
    return false; // no rule matched: known not-in-segment
  } finally {
    visited.delete(segmentKey);
  }
};

/** One criterion; segments and semver operators fail closed (missing).
 * `undefined` means unknown (a missing or cyclic segment), which the caller
 * propagates so the whole rule fails closed rather than guessing. */
const matchCriterion = (
  c: FlagCriterion,
  contexts: FlagContexts,
  snapshot: FlagSnapshot,
  visited: Set<string>,
): boolean | undefined => {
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
    case "IN_SEG":
    case "NOT_IN_SEG": {
      const segmentKey = valueStrList(c.valueToMatch)?.[0];
      const inSegment =
        segmentKey === undefined
          ? undefined
          : segmentMatches(snapshot, segmentKey, contexts, visited);
      // Unknown (missing segment or cycle) propagates so the rule fails
      // closed; a known miss is NOT_IN_SEG true, a known hit is IN_SEG true.
      if (inSegment === undefined) return undefined;
      return c.operator === "IN_SEG" ? inSegment : !inSegment;
    }
    default:
      // semver and unknown operators fail closed.
      return false;
  }
};

const matchesAll = (
  criteria: readonly FlagCriterion[],
  contexts: FlagContexts,
  snapshot: FlagSnapshot,
  visited: Set<string>,
): boolean | undefined => {
  let unknown = false;
  for (const c of criteria) {
    const m = matchCriterion(c, contexts, snapshot, visited);
    if (m === false) return false;
    if (m === undefined) unknown = true;
  }
  return unknown ? undefined : true;
};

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

/** A typed config's int value: a safe integer, or an int64 sent as a decimal string. */
const coerceInt = (v: unknown): number | undefined => {
  const n =
    typeof v === "number"
      ? v
      : typeof v === "string" && /^-?\d+$/.test(v.trim())
        ? Number(v.trim())
        : Number.NaN;
  return Number.isSafeInteger(n) ? n : undefined;
};

const evaluateRules = <T>(
  configKey: string,
  rules: readonly FlagRule[],
  contexts: FlagContexts,
  snapshot: FlagSnapshot,
  visited: Set<string>,
  coerce: (v: unknown) => T | undefined,
): T | undefined => {
  for (const rule of rules) {
    const matched = matchesAll(
      rule.criteria ?? [],
      contexts,
      snapshot,
      visited,
    );
    if (matched === undefined) return undefined; // unknown criterion (cycle)
    if (matched) return coerce(resolveRaw(configKey, rule.value, contexts));
  }
  return undefined;
};

const evaluateConfig = <T = boolean>(
  config: FlagConfig,
  envId: string | undefined,
  contexts: FlagContexts,
  snapshot: FlagSnapshot,
  visited: Set<string>,
  coerce: (v: unknown) => T | undefined = coerceBool as (
    v: unknown,
  ) => T | undefined,
): T | undefined => {
  // Environment rules first (top-to-bottom), then the default rules.
  if (envId && config.environment?.id === envId) {
    const env = evaluateRules(
      config.key,
      config.environment.rules ?? [],
      contexts,
      snapshot,
      visited,
      coerce,
    );
    if (env !== undefined) return env;
  }
  return evaluateRules(
    config.key,
    config.default?.rules ?? [],
    contexts,
    snapshot,
    visited,
    coerce,
  );
};

/**
 * A typed `int` config's value for these contexts (#4336), e.g.
 * `memory.always_on_max_chars`: `undefined` when the key is absent, is a
 * segment, matches no rule, or its matched value is not a safe integer (a
 * float, a boolean, garbage). The caller applies its own fallback and bounds.
 */
export function evaluateIntConfig(
  snapshot: FlagSnapshot,
  envId: string | undefined,
  contexts: FlagContexts,
  key: string,
): number | undefined {
  const config = snapshot.configs.find(
    (c) => c.key === key && c.type !== "segment",
  );
  if (!config) return undefined;
  return evaluateConfig(
    config,
    envId,
    contexts,
    snapshot,
    new Set(),
    coerceInt,
  );
}

/**
 * The Quonfig config key of a runtime flag's emergency kill switch (#4308):
 * a boolean config `kill.<flagKey>` (e.g. `kill.slides.manual_edit`). When it
 * evaluates `true` for the request's contexts, the flag is forced off even
 * for workspaces that opted in from Settings -> Early Access.
 *
 * Why a separate config: a flag's own value cannot say "killed". A beta flag
 * not yet rolled out globally is normally a default rule `ALWAYS_TRUE ->
 * false`, which looks exactly like an explicit `false`; reading that as a
 * kill would block every workspace's self-enrollment. So the flag's own
 * `false` only means "not rolled out here", and a kill is always explicit.
 * Targeting rules on the kill config work as on any flag (one install, one
 * environment, everyone).
 */
export const KILL_SWITCH_PREFIX = "kill." as const;
export const killSwitchKey = (key: RuntimeFlagKey): string =>
  `${KILL_SWITCH_PREFIX}${key}`;

/**
 * What a snapshot says about each flag, before any compiled default:
 * `values` holds only the flags whose rules matched (true or false), and
 * `killed` the flags whose `kill.<key>` config evaluates `true`.
 */
export type SnapshotEvaluation = {
  values: Partial<RuntimeFlags>;
  killed: ReadonlySet<RuntimeFlagKey>;
};

/** Evaluate every runtime flag and kill switch, keeping "no rule matched" apart. */
export function evaluateSnapshotDetailed(
  snapshot: FlagSnapshot,
  envId: string | undefined,
  contexts: FlagContexts,
): SnapshotEvaluation {
  const values: Partial<RuntimeFlags> = {};
  const killed = new Set<RuntimeFlagKey>();
  for (const key of Object.keys(DEFAULT_RUNTIME_FLAGS) as RuntimeFlagKey[]) {
    const config = snapshot.configs.find((c) => c.key === key);
    if (config) {
      const value = evaluateConfig(
        config,
        envId,
        contexts,
        snapshot,
        new Set(),
      );
      if (value !== undefined) values[key] = value;
    }
    const kill = snapshot.configs.find(
      (c) => c.key === killSwitchKey(key) && c.type !== "segment",
    );
    if (
      kill &&
      evaluateConfig(kill, envId, contexts, snapshot, new Set()) === true
    )
      killed.add(key);
  }
  return { values, killed };
}

/**
 * Evaluate every runtime flag against a snapshot. A key absent from the
 * snapshot, or whose rules match nothing, keeps its compiled default (GA
 * flags on, the rest off). Pure and synchronous: no network, no cache, no timers.
 */
export function evaluateSnapshot(
  snapshot: FlagSnapshot,
  envId: string | undefined,
  contexts: FlagContexts,
): RuntimeFlags {
  const { values } = evaluateSnapshotDetailed(snapshot, envId, contexts);
  return { ...DEFAULT_RUNTIME_FLAGS, ...values };
}
