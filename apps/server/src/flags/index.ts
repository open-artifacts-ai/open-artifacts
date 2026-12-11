import {
  betaCatalogEntry,
  DEFAULT_RUNTIME_FLAGS,
  flagRequires,
  LABS_EARLY_ACCESS_FLAG,
  type LabsPrefs,
  type Member,
  parseFeatures,
  parseFlagOverrides,
  planOf,
  RUNTIME_FLAGS,
  type RuntimeFlagKey,
  type RuntimeFlags,
} from "@oa/shared";
import type { Caller } from "../auth/authz.js";
import type { Env } from "../env.js";
import { logError } from "../log.js";
import {
  evaluateIntConfig,
  evaluateSnapshotDetailed,
  type FlagContexts,
  type FlagSnapshot,
  type SnapshotEvaluation,
} from "./evaluator.js";
import { readLabsPrefs } from "./labs.js";

/**
 * The Workers-safe Quonfig evaluator (#3947). Quonfig's Node SDK imports
 * `node:module`, reads `process.env` and opens an EventSource, so it cannot
 * run in workerd; this module reimplements the delivery-format evaluation
 * with zero Node dependencies and no background timers.
 *
 * Caching: a 30s in-isolate memory cache is the hot path; `caches.default`
 * carries the snapshot across isolates. A stale entry is served at once and
 * refreshed asynchronously (stale-while-revalidate, via `ctx.waitUntil`).
 *
 * Offline: with no QUONFIG_SDK_KEY (self-host, local dev, tests) zero fetch
 * calls are made; evaluation is DEFAULT_RUNTIME_FLAGS + FLAG_OVERRIDES +
 * the legacy FEATURES=page_chat. Any fetch/parse failure fails closed to the
 * same compiled result and never 500s a request.
 *
 * Unified precedence (#4308), the same with and without Quonfig:
 *   1. FLAG_OVERRIDES (and the legacy FEATURES=page_chat) always win.
 *   2. Hosted: a Quonfig kill switch (`kill.<flagKey>` evaluating true,
 *      evaluator.ts) forces the flag off.
 *   3. Quonfig's own value for the flag when its rules matched, else the
 *      compiled default. `true` here is on (GA default or rollout).
 *   4. Workspace Early Access (`labs_flags`, labs.ts), only while
 *      `labs.early_access` is on and only for `beta` catalog flags: on when
 *      listed in `enabled`, or `autoEnroll` and not in `disabled`, and every
 *      flag it `requires` resolves on. Otherwise off.
 * A Quonfig `false` is "not rolled out here", never a kill, so it does not
 * block self-enrollment. Runtime flags are rollout switches only: billing
 * (TIER_FEATURES) and authz are checked separately and never read these.
 */

const TTL_MS = 30_000;
const PRIMARY = "https://primary.quonfig.com";
const SECONDARY = "https://secondary.quonfig.com";
const FETCH_TIMEOUT_MS = 3_000;
const MAX_MEMORY_ENTRIES = 16;

type MemoryEntry = { snapshot: FlagSnapshot; at: number };
// Keyed by the SDK-key+environment digest so different keys/envs never collide.
const memory = new Map<string, MemoryEntry>();

/**
 * The hex SHA-256 of the SDK key and environment: the cache namespace for both
 * the in-isolate cache and `caches.default`. The raw SDK key stays inside the
 * bytes fed to `crypto.subtle.digest` and never appears in a URL, header or log.
 */
export async function cacheDigest(
  env: Pick<Env, "QUONFIG_SDK_KEY" | "QUONFIG_ENV">,
): Promise<string> {
  const bytes = new TextEncoder().encode(
    `${env.QUONFIG_SDK_KEY}\0${env.QUONFIG_ENV ?? ""}`,
  );
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Store the entry for `digest`, evicting the oldest when over the bound. */
function remember(digest: string, entry: MemoryEntry): void {
  memory.delete(digest);
  memory.set(digest, entry);
  while (memory.size > MAX_MEMORY_ENTRIES) {
    const oldest = memory.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    memory.delete(oldest);
  }
}

/** The user shape evaluation needs (never more; no secrets leave the isolate). */
export type FlagUser = Pick<Member, "id" | "role" | "email">;

/**
 * The FlagUser for a request caller: the member's id/role/email, or a guest
 * stub for an anonymous caller. Shared by every runtime-flag gate (page chat
 * #3947, folders #1499) so they all evaluate against the same user shape.
 */
export const flagUserOf = (caller: Caller): FlagUser =>
  caller.kind === "user"
    ? { id: caller.user.id, role: caller.user.role, email: caller.user.email }
    : { id: "anon", role: "guest", email: "" };

/** The cache surface this module uses, independent of the Node vs Workers
 * `CacheStorage` type clash (undici's has no `default`). */
export interface FlagCache {
  match(request: string, options?: unknown): Promise<Response | undefined>;
  put(request: string, response: Response): Promise<unknown>;
}

/** The Cloudflare default edge cache. */
const defaultCache = (): FlagCache =>
  (caches as unknown as { default: FlagCache }).default;

export interface RuntimeFlagOptions {
  fetchImpl?: typeof fetch;
  cache?: FlagCache;
  now?: () => number;
  /**
   * When `false`, expired memory/edge cache entries never serve stale values
   * via SWR; instead the refresh is awaited (failing closed to compiled
   * defaults if unreachable). Fresh entries within the TTL are still served
   * from cache. Use on write-authorization gates.
   */
  allowStale?: boolean;
}

/** Whether the legacy FEATURES env still turns page chat on (#3910). */
const legacyPageChatOn = (env: Pick<Env, "FEATURES">): boolean =>
  parseFeatures(env.FEATURES).includes("page_chat");

/**
 * The evaluation contexts: `<contextType>.key` plus the install and user
 * attributes rules may target. Zero secrets or PII beyond what is listed.
 */
export function buildFlagContexts(env: Env, user: FlagUser): FlagContexts {
  const host = env.APP_HOST;
  return {
    install: {
      key: env.INSTALL_ID?.trim() || host,
      host,
      hosted: env.HOSTED === "1",
      plan: planOf(env.PLAN),
      environment: env.ENVIRONMENT,
    },
    user: {
      key: user.id || "anon",
      role: user.role,
      emailDomain: user.email.split("@")[1]?.toLowerCase() ?? "",
    },
  };
}

/**
 * Apply the operator's explicit overrides and the legacy FEATURES=page_chat
 * fallback on top of an evaluated (or default) flag set. Precedence, lowest
 * to highest: compiled defaults, Quonfig snapshot, FLAG_OVERRIDES, then the
 * legacy page_chat OR (which only ever turns `comments.page_chat` on).
 */
export function finalizeFlags(env: Env, evaluated: RuntimeFlags): RuntimeFlags {
  const out: RuntimeFlags = { ...evaluated };
  const overrides = parseFlagOverrides(env.FLAG_OVERRIDES);
  for (const key of Object.keys(overrides) as RuntimeFlagKey[]) {
    const value = overrides[key];
    if (value !== undefined) out[key] = value;
  }
  if (legacyPageChatOn(env)) out["comments.page_chat"] = true;
  return out;
}

/** Which layer decided a flag (resolveFlagsDetailed). */
export type FlagSource =
  | "operator" // FLAG_OVERRIDES or FEATURES=page_chat
  | "kill" // a Quonfig kill switch
  | "rollout" // Quonfig's own rules said true
  | "default" // the compiled default is on (GA)
  | "workspace" // the workspace's Early Access opt-in
  | "off"; // nothing turned it on

export type ResolvedFlags = {
  flags: RuntimeFlags;
  source: Record<RuntimeFlagKey, FlagSource>;
};

type Layered = { value: boolean; source: FlagSource };

/**
 * The unified precedence (see the header) over one Quonfig evaluation
 * (undefined: offline, no QUONFIG_SDK_KEY) and the workspace's prefs (null:
 * none, or not read). Pure and synchronous.
 */
export function resolveFlagsDetailed(
  env: Env,
  quonfig: SnapshotEvaluation | undefined,
  prefs: LabsPrefs | null,
): ResolvedFlags {
  const overrides = parseFlagOverrides(env.FLAG_OVERRIDES);
  const legacyChat = legacyPageChatOn(env);
  const base = (key: RuntimeFlagKey): Layered => {
    if (key === "comments.page_chat" && legacyChat)
      return { value: true, source: "operator" };
    const forced = overrides[key];
    if (forced !== undefined) return { value: forced, source: "operator" };
    if (quonfig?.killed.has(key)) return { value: false, source: "kill" };
    const q = quonfig?.values[key];
    if (q === true) return { value: true, source: "rollout" };
    if (q === undefined && DEFAULT_RUNTIME_FLAGS[key])
      return { value: true, source: "default" };
    return { value: false, source: "off" };
  };

  // Workspace opt-ins apply only while Early Access itself is on (an
  // internal flag, so the workspace layer never decides it).
  const labs = base(LABS_EARLY_ACCESS_FLAG).value ? prefs : null;
  const memo = new Map<RuntimeFlagKey, Layered>();
  const resolving = new Set<RuntimeFlagKey>();
  const resolve = (key: RuntimeFlagKey): Layered => {
    const known = memo.get(key);
    if (known) return known;
    let out = base(key);
    if (
      out.source === "off" &&
      labs &&
      betaCatalogEntry(key) &&
      !resolving.has(key) &&
      (labs.enabled.includes(key) ||
        (labs.autoEnroll && !labs.disabled.includes(key)))
    ) {
      resolving.add(key);
      // A dependent is on only when everything it requires is on.
      if (flagRequires(key).every((parent) => resolve(parent).value))
        out = { value: true, source: "workspace" };
      resolving.delete(key);
    }
    memo.set(key, out);
    return out;
  };

  const flags = { ...DEFAULT_RUNTIME_FLAGS };
  const source = {} as Record<RuntimeFlagKey, FlagSource>;
  for (const key of RUNTIME_FLAGS) {
    const r = resolve(key);
    flags[key] = r.value;
    source[key] = r.source;
  }
  return { flags, source };
}

/**
 * The result with no network: defaults + overrides + legacy chat, plus the
 * workspace's Early Access opt-ins when `prefs` is given (self-hosted).
 */
export function offlineFlags(
  env: Env,
  prefs: LabsPrefs | null = null,
): RuntimeFlags {
  return resolveFlagsDetailed(env, undefined, prefs).flags;
}

/**
 * Apply the workspace layer: reads `labs_flags` (cached) only when
 * `labs.early_access` is on before it, so an install with Early Access off
 * pays no D1 read.
 */
async function withWorkspace(
  env: Env,
  quonfig: SnapshotEvaluation | undefined,
  now?: () => number,
): Promise<ResolvedFlags> {
  const before = resolveFlagsDetailed(env, quonfig, null);
  if (!before.flags[LABS_EARLY_ACCESS_FLAG]) return before;
  const prefs = await readLabsPrefs(env, { now });
  return resolveFlagsDetailed(env, quonfig, prefs);
}

/** Parse the /api/v2/configs envelope; undefined when it is not one. */
export function parseSnapshot(body: unknown): FlagSnapshot | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const configs = (body as { configs?: unknown }).configs;
  if (!Array.isArray(configs)) return undefined;
  const meta = (body as { meta?: unknown }).meta;
  const environment =
    typeof meta === "object" &&
    meta !== null &&
    typeof (meta as { environment?: unknown }).environment === "string"
      ? (meta as { environment: string }).environment
      : undefined;
  return {
    configs: configs.filter(
      (c): c is FlagSnapshot["configs"][number] =>
        typeof c === "object" &&
        c !== null &&
        typeof (c as { key?: unknown }).key === "string",
    ),
    ...(environment ? { environment } : {}),
  };
}

async function fetchOne(
  base: string,
  sdkKey: string,
  fetchImpl: typeof fetch,
): Promise<FlagSnapshot | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${base}/api/v2/configs`, {
      headers: {
        authorization: `Basic ${btoa(`1:${sdkKey}`)}`,
        "x-quonfig-sdk-version": "oa-workers",
      },
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`Quonfig ${res.status}`);
    return parseSnapshot(await res.json());
  } finally {
    clearTimeout(timer);
  }
}

/** Primary then secondary, each bounded; undefined when both fail (logged). */
async function fetchSnapshot(
  env: Env,
  fetchImpl: typeof fetch,
): Promise<FlagSnapshot | undefined> {
  const sdkKey = env.QUONFIG_SDK_KEY;
  if (!sdkKey) return undefined;
  for (const [host, base] of [
    ["primary", PRIMARY],
    ["secondary", SECONDARY],
  ] as const) {
    try {
      const snapshot = await fetchOne(base, sdkKey, fetchImpl);
      if (snapshot) return snapshot;
    } catch (e) {
      logError("flags_fetch_failed", e, { host });
    }
  }
  return undefined;
}

const cacheKey = (digest: string): string =>
  `https://oa-flags.invalid/v1/${digest}/snapshot`;

async function readCache(
  cache: FlagCache,
  digest: string,
): Promise<MemoryEntry | undefined> {
  try {
    const res = await cache.match(cacheKey(digest));
    if (!res) return undefined;
    const body = (await res.json()) as { snapshot?: unknown; at?: unknown };
    if (body && body.snapshot && typeof body.at === "number")
      return { snapshot: body.snapshot as FlagSnapshot, at: body.at };
  } catch {
    // Cache unavailable: fall through to a fetch.
  }
  return undefined;
}

async function writeCache(
  cache: FlagCache,
  digest: string,
  entry: MemoryEntry,
): Promise<void> {
  await cache.put(
    cacheKey(digest),
    new Response(JSON.stringify(entry), {
      headers: {
        "content-type": "application/json",
        // Long-lived at the edge: staleness is tracked by `at`, not max-age.
        "cache-control": "public, max-age=86400",
      },
    }),
  );
}

async function refresh(
  env: Env,
  opts: RuntimeFlagOptions,
  now: () => number,
  digest: string,
): Promise<void> {
  const snapshot = await fetchSnapshot(env, opts.fetchImpl ?? fetch);
  if (!snapshot) return;
  const entry = { snapshot, at: now() };
  remember(digest, entry);
  try {
    await writeCache(opts.cache ?? defaultCache(), digest, entry);
  } catch {
    // The in-isolate cache still serves the fresh snapshot.
  }
}

function scheduleRefresh(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
  opts: RuntimeFlagOptions,
  now: () => number,
  digest: string,
): void {
  const run = refresh(env, opts, now, digest);
  if (ctx) ctx.waitUntil(run);
  else void run.catch(() => {});
}

/** Reset the in-isolate cache (tests, and any hot-reload boundary). */
export function resetFlagsMemoryCache(): void {
  memory.clear();
}

/** What the snapshot says for this user (flags and kill switches). */
function evaluateForUser(
  env: Env,
  user: FlagUser,
  snapshot: FlagSnapshot,
): SnapshotEvaluation {
  return evaluateSnapshotDetailed(
    snapshot,
    env.QUONFIG_ENV ?? snapshot.environment,
    buildFlagContexts(env, user),
  );
}

/**
 * Evaluates runtime flags strictly from in-isolate memory, edge cache
 * (`caches.default`), and local env overrides (`FLAG_OVERRIDES`) with ZERO
 * outbound Quonfig HTTP fetches (no blocking fetch and no background refresh).
 * Fails closed to `offlineFlags(env)` on a cold or expired cache.
 */
export async function cachedRuntimeFlags(
  env: Env,
  user: FlagUser,
  opts: Pick<RuntimeFlagOptions, "cache" | "now"> = {},
): Promise<RuntimeFlags> {
  if (!env.QUONFIG_SDK_KEY)
    return (await withWorkspace(env, undefined, opts.now)).flags;

  const now = opts.now ?? (() => Date.now());
  const digest = await cacheDigest(env);

  const mem = memory.get(digest);
  if (mem && now() - mem.at < TTL_MS)
    return (
      await withWorkspace(env, evaluateForUser(env, user, mem.snapshot), now)
    ).flags;

  const cached = await readCache(opts.cache ?? defaultCache(), digest);
  if (cached && now() - cached.at < TTL_MS) {
    remember(digest, cached);
    return (
      await withWorkspace(env, evaluateForUser(env, user, cached.snapshot), now)
    ).flags;
  }

  // Cold: no kill switch is known, so no workspace opt-in applies either.
  return offlineFlags(env);
}

/**
 * The current Quonfig delivery snapshot: `undefined` offline (no
 * QUONFIG_SDK_KEY), `null` when Quonfig is unreachable or malformed.
 */
async function snapshotFor(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
  opts: RuntimeFlagOptions,
): Promise<FlagSnapshot | undefined | null> {
  if (!env.QUONFIG_SDK_KEY) return undefined;

  const now = opts.now ?? (() => Date.now());
  const digest = await cacheDigest(env);

  const allowStale = opts.allowStale !== false;
  const mem = memory.get(digest);
  // Fresh memory cache.
  if (mem && now() - mem.at < TTL_MS) return mem.snapshot;
  // Stale memory: serve it and refresh in the background (SWR) when allowed.
  if (mem && allowStale) {
    scheduleRefresh(env, ctx, opts, now, digest);
    return mem.snapshot;
  }
  // Cold isolate, or expired memory with allowStale=false: check edge cache.
  const cached = await readCache(opts.cache ?? defaultCache(), digest);
  if (cached) {
    if (now() - cached.at < TTL_MS) {
      remember(digest, cached);
      return cached.snapshot;
    }
    if (allowStale) {
      remember(digest, cached);
      scheduleRefresh(env, ctx, opts, now, digest);
      return cached.snapshot;
    }
  }
  // Cold, or expired with allowStale=false: fetch (blocking), with failover.
  const snapshot = await fetchSnapshot(env, opts.fetchImpl ?? fetch);
  if (snapshot) {
    const entry = { snapshot, at: now() };
    remember(digest, entry);
    // #3948: keep the cache write alive past the response, not fire-and-forget.
    const write = writeCache(opts.cache ?? defaultCache(), digest, entry).catch(
      () => {},
    );
    if (ctx) ctx.waitUntil(write);
    else void write;
    return snapshot;
  }
  return null;
}

/**
 * The current Quonfig evaluation for this user: `undefined` offline (no
 * QUONFIG_SDK_KEY), `null` when Quonfig is unreachable or malformed.
 */
async function quonfigFor(
  env: Env,
  user: FlagUser,
  ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
  opts: RuntimeFlagOptions,
): Promise<SnapshotEvaluation | undefined | null> {
  const snapshot = await snapshotFor(env, ctx, opts);
  if (!snapshot) return snapshot;
  return evaluateForUser(env, user, snapshot);
}

/**
 * A typed `int` Quonfig config for this request (#4336), e.g.
 * `memory.always_on_max_chars`, from the same cached delivery snapshot the
 * runtime flags read. `undefined` offline (self-hosted, no QUONFIG_SDK_KEY),
 * when Quonfig is unreachable, or when the config is absent, matches nothing
 * or is not an integer: the caller falls back to its compiled default.
 * Never throws.
 */
export async function runtimeConfigInt(
  env: Env,
  key: string,
  user: FlagUser,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  opts: RuntimeFlagOptions = {},
): Promise<number | undefined> {
  try {
    const snapshot = await snapshotFor(env, ctx, opts);
    if (!snapshot) return undefined;
    return evaluateIntConfig(
      snapshot,
      env.QUONFIG_ENV ?? snapshot.environment,
      buildFlagContexts(env, user),
      key,
    );
  } catch (e) {
    logError("flags_config_int_failed", e, { key });
    return undefined;
  }
}

/**
 * The evaluated runtime flags for this request, with which layer decided
 * each one (Settings -> Early Access shows it). Never throws.
 */
export async function runtimeFlagsDetailed(
  env: Env,
  user: FlagUser,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  opts: RuntimeFlagOptions = {},
): Promise<ResolvedFlags> {
  const quonfig = await quonfigFor(env, user, ctx, opts);
  // Unreachable or malformed: fail closed to compiled defaults. No kill
  // switch is known, so no workspace opt-in applies either.
  if (quonfig === null) return resolveFlagsDetailed(env, undefined, null);
  return withWorkspace(env, quonfig, opts.now);
}

/**
 * The evaluated runtime flags for this request. Cached, fail-safe, offline
 * by default. Never throws: every path returns a compiled flag set.
 */
export async function runtimeFlags(
  env: Env,
  user: FlagUser,
  ctx?: Pick<ExecutionContext, "waitUntil">,
  opts: RuntimeFlagOptions = {},
): Promise<RuntimeFlags> {
  return (await runtimeFlagsDetailed(env, user, ctx, opts)).flags;
}
