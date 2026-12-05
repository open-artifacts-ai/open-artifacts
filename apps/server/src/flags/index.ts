import {
  DEFAULT_RUNTIME_FLAGS,
  type Member,
  parseFeatures,
  parseFlagOverrides,
  planOf,
  type RuntimeFlagKey,
  type RuntimeFlags,
} from "@oa/shared";
import type { Env } from "../env.js";
import { logError } from "../log.js";
import {
  evaluateSnapshot,
  type FlagContexts,
  type FlagSnapshot,
} from "./evaluator.js";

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
 */

const TTL_MS = 30_000;
const PRIMARY = "https://primary.quonfig.com";
const SECONDARY = "https://secondary.quonfig.com";
const FETCH_TIMEOUT_MS = 3_000;

type MemoryEntry = { snapshot: FlagSnapshot; at: number };
let memory: MemoryEntry | undefined;

/** The user shape evaluation needs (never more; no secrets leave the isolate). */
export type FlagUser = Pick<Member, "id" | "role" | "email">;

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

/** The compiled result with no network: defaults + overrides + legacy chat. */
export function offlineFlags(env: Env): RuntimeFlags {
  return finalizeFlags(env, { ...DEFAULT_RUNTIME_FLAGS });
}

/** Parse the /api/v2/configs envelope; undefined when it is not one. */
export function parseSnapshot(body: unknown): FlagSnapshot | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const configs = (body as { configs?: unknown }).configs;
  if (!Array.isArray(configs)) return undefined;
  return {
    configs: configs.filter(
      (c): c is FlagSnapshot["configs"][number] =>
        typeof c === "object" &&
        c !== null &&
        typeof (c as { key?: unknown }).key === "string",
    ),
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

const cacheKey = (env: Env): string =>
  `https://oa-flags.invalid/v1/${env.QUONFIG_ENV ?? "default"}/snapshot`;

async function readCache(
  env: Env,
  cache: FlagCache,
): Promise<MemoryEntry | undefined> {
  try {
    const res = await cache.match(cacheKey(env));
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
  env: Env,
  cache: FlagCache,
  entry: MemoryEntry,
): Promise<void> {
  await cache.put(
    cacheKey(env),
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
): Promise<void> {
  const snapshot = await fetchSnapshot(env, opts.fetchImpl ?? fetch);
  if (!snapshot) return;
  memory = { snapshot, at: now() };
  try {
    await writeCache(env, opts.cache ?? defaultCache(), memory);
  } catch {
    // The in-isolate cache still serves the fresh snapshot.
  }
}

function scheduleRefresh(
  env: Env,
  ctx: Pick<ExecutionContext, "waitUntil"> | undefined,
  opts: RuntimeFlagOptions,
  now: () => number,
): void {
  const run = refresh(env, opts, now);
  if (ctx) ctx.waitUntil(run);
  else void run.catch(() => {});
}

/** Reset the in-isolate cache (tests, and any hot-reload boundary). */
export function resetFlagsMemoryCache(): void {
  memory = undefined;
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
  const contexts = buildFlagContexts(env, user);
  if (!env.QUONFIG_SDK_KEY) return offlineFlags(env);

  const now = opts.now ?? (() => Date.now());
  const evaluate = (snapshot: FlagSnapshot): RuntimeFlags =>
    finalizeFlags(env, evaluateSnapshot(snapshot, env.QUONFIG_ENV, contexts));

  // Fresh memory cache.
  if (memory && now() - memory.at < TTL_MS) return evaluate(memory.snapshot);
  // Stale memory: serve it and refresh in the background (SWR).
  if (memory) {
    scheduleRefresh(env, ctx, opts, now);
    return evaluate(memory.snapshot);
  }
  // Cold isolate: the edge cache may hold the snapshot.
  const cached = await readCache(env, opts.cache ?? defaultCache());
  if (cached) {
    memory = cached;
    if (now() - cached.at >= TTL_MS) scheduleRefresh(env, ctx, opts, now);
    return evaluate(cached.snapshot);
  }
  // Cold, nothing cached: fetch (blocking), with failover.
  const snapshot = await fetchSnapshot(env, opts.fetchImpl ?? fetch);
  if (snapshot) {
    memory = { snapshot, at: now() };
    void writeCache(env, opts.cache ?? defaultCache(), memory).catch(() => {});
    return evaluate(snapshot);
  }
  // Unreachable or malformed: fail closed to compiled defaults.
  return offlineFlags(env);
}
