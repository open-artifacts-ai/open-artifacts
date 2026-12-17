import type { Grant } from "@cloudflare/workers-oauth-provider";
import { retryingKv } from "../db/retry.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { logError, logWarn } from "../log.js";
import { OAuthEffects, settleOAuthBranches } from "./oauth-effects.js";
import {
  refreshGrantKeySQL,
  refreshPinKeySQL,
  retainedRefreshPinSQL,
  revokedRefreshPinSQL,
} from "./oauth-refresh-fences.js";
import { invalidatePinnedGrant } from "./oauth-refresh-invalidation.js";

// The OAuth provider's store, per install (post-M1 OAuth store move). The
// library (@cloudflare/workers-oauth-provider, pinned) only ever reads
// `env.OAUTH_KV` from the env it is handed and has no storage option, so the
// seams pass `oauthEnv(env)`: `{ ...env, OAUTH_KV: store }`, where `store` is
// KV-shaped (get text/json, put with expirationTtl/expiration/metadata,
// delete, list with prefix/limit/cursor/metadata).
//
// OAUTH_STORE, one setting per install:
// - kv (default, unset): today's behaviour, the OAUTH_KV binding.
// - dual: writes and deletes go to D1 and KV; get reads D1, then KV on a
//   miss; list merges both by key (D1 wins), so a grant held only in KV is
//   still listed and revoked.
// - d1: the install's own D1 table oauth_kv only; OAUTH_KV may be unbound.
// In all three modes the token endpoint uses D1 to arbitrate concurrent
// rotations. See TokenEndpointStore. Ordinary MCP calls pay no extra reads.
//
// D1 has no read replicas here (no Sessions API), so a write is visible to
// the next read from anywhere: #769 (a refresh right after the exchange read
// the pre-redeem grant from KV's edge cache) and the post-revocation window
// both close.
//
// Expiry: every read (get and list) treats a row at or past expires_at as
// missing; the nightly cron deletes such rows in bounded batches. A delete
// leaves a tombstone (tombstoneOf) so D1 keeps deciding over KV's copy.
//
// Queries: one store per request (per seam call). It remembers what a list
// or get read, for the rest of that request (CACHE_MS at most), widens a
// grant's token listing to the user's, and batches same-tick deletes into
// one statement, so the provider's list-then-get-each and delete-each stay
// under D1's 50 queries per invocation on Workers Free.
//
// Forward: kv -> dual -> the copy (copyKvToD1) -> d1. With OAUTH_KV bound,
// d1 is refused (503 oauth_store_misconfigured) until a copy completed since
// the last kv run or the install already served in d1. With no binding
// (a fresh install provisioned straight into d1) there is nothing to copy,
// so d1 serves.
//
// Rollback: dual -> kv keeps the same D1 rotation records and KV received
// the provider writes. Each kv put drops D1's live copy and each kv delete
// tombstones the row D1 holds, so a later dual
// run (or a dual isolate overlapping a kv one, in either direction) can't
// serve a stale row or revive a revoked grant; a put never overwrites a
// tombstone (PUT). Leaving d1 is refused
// (checkMarkers): once oauth_kv_writes_off_since is set, kv or dual answer
// 503 oauth_store_misconfigured unless OAUTH_STORE_ROLLBACK=1. Runbook for
// the override: empty the OAuth keys from KV first, so every agent
// reconnects; KV's copy is never revived. Keep the override set until
// /healthz shows kvWritesOffSince null.

export type OAuthStoreMode = "kv" | "dual" | "d1";
const MODES: readonly OAuthStoreMode[] = ["kv", "dual", "d1"];

/**
 * A dual list past DUAL_LIST_KV_PAGES KV pages. Not the KV 429 the library
 * retries: a retry walks the same pages and fails the same, so it surfaces
 * as a server error (mapStoreError passes it through).
 */
export class DualListTooLongError extends Error {
  override name = "DualListTooLongError";
}

/**
 * A broken OAUTH_STORE setting, a missing binding, or leaving d1 without
 * the override: fails clearly (storeMisconfigured).
 */
export class OAuthStoreConfigError extends Error {
  override name = "OAuthStoreConfigError";
}

/**
 * The markers' refusal (checkMarkers): leaving d1 without the override, or
 * d1 before a recorded copy. An OAuthStoreConfigError (the same 503), told
 * apart by class where a caller reports why (the copy route).
 */
export class OAuthStoreMarkersError extends OAuthStoreConfigError {
  override name = "OAuthStoreMarkersError";
}

/** The 503 for an OAuthStoreConfigError, wherever it surfaces. */
export function storeMisconfigured(e: OAuthStoreConfigError): Response {
  logError("oauth_store_misconfigured", e);
  return Response.json(
    { error: "oauth_store_misconfigured", message: e.message },
    { status: 503, headers: { "cache-control": "no-store" } },
  );
}

/** OAUTH_STORE's mode (unset or empty: kv); null for any other value. */
export function parseOAuthStoreMode(
  raw: string | undefined,
): OAuthStoreMode | null {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "") return "kv";
  return MODES.find((m) => m === v) ?? null;
}

/** OAUTH_STORE's mode; throws OAuthStoreConfigError on any other value. */
export function oauthStoreMode(env: Pick<Env, "OAUTH_STORE">): OAuthStoreMode {
  const m = parseOAuthStoreMode(env.OAUTH_STORE);
  if (!m)
    throw new OAuthStoreConfigError(
      `OAUTH_STORE must be one of ${MODES.join(", ")}`,
    );
  return m;
}

/** The env the OAuth library sees: OAUTH_KV is always a store. */
export type OAuthEnv = Env & { OAUTH_KV: KVNamespace };

/**
 * OAUTH_STORE's mode, checked against the bindings (no D1): throws
 * OAuthStoreConfigError when the mode is invalid, or is kv or dual with no
 * OAUTH_KV binding.
 */
export function checkedStoreMode(
  env: Pick<Env, "OAUTH_STORE" | "OAUTH_KV">,
): OAuthStoreMode {
  const mode = oauthStoreMode(env);
  if (mode !== "d1" && !env.OAUTH_KV)
    throw new OAuthStoreConfigError(
      `OAUTH_STORE=${mode} needs the OAUTH_KV binding`,
    );
  return mode;
}

/**
 * `env` with OAUTH_KV set to this install's store (a new one, with its own
 * per-request cache, unless `env` already carries one). kv mode wraps the
 * binding so its writes keep D1 from contradicting KV (KvModeStore). kv and
 * dual check the markers once per isolate before their first write
 * (checkMarkers). Throws OAuthStoreConfigError when the mode is invalid, or
 * is kv or dual with no OAUTH_KV binding.
 */
export function oauthEnv(
  env: Env,
  opts: { tokenEndpoint?: boolean } = {},
): OAuthEnv {
  if (env.OAUTH_KV instanceof StoreBase) return env as OAuthEnv;
  // KV gets retry on a storage failure (db/retry.ts); put, delete and list
  // get one try. One wrapper per binding, so this is a no-op when the entry
  // point already wrapped env (withRetries).
  const kv = retryingKv(env.OAUTH_KV);
  const mode = checkedStoreMode(env);
  const backing =
    mode === "kv"
      ? new KvModeStore(kv as KVNamespace, env)
      : mode === "d1"
        ? new D1KvStore(env.DB)
        : new DualKvStore(new D1KvStore(env.DB), kv as KVNamespace, env);
  // d1 never reads KV, but the marker check past the provider asks whether
  // it is bound (rawKv): record the binding when there is one.
  if (mode === "d1" && kv) bindings.set(backing, kv as KVNamespace);
  const store = opts.tokenEndpoint
    ? new TokenEndpointStore(env, backing)
    : backing;
  // The canonical provider's bounded page API is deliberately separate from
  // KV list(): dual list's historical sorted merge may walk many KV pages.
  Object.defineProperty(store, "oauthMaintenancePage", {
    value: (target: OAuthPageTarget, cursor?: string) =>
      oauthMaintenancePage(env, target, cursor),
  });
  // One tracker per canonical request store, not per isolate or binding.
  // Keep the original operation start order; watch the actual returned work.
  const put = store.put.bind(store);
  const drop = store.delete.bind(store);
  Object.defineProperty(store, "put", {
    value: (key: string, value: string, options?: KVNamespacePutOptions) => {
      const evidence =
        activeOutcome.get(store) ?? writerOutcomes.get(store)?.get(key);
      appliedPuts.get(store)?.delete(key);
      return store.effects.watch(
        put(key, value, options).then(
          () => noteOutcome(evidence, key, "put", takeAppliedPut(store, key)),
          (error) => {
            noteOutcome(evidence, key, "put", undefined, true);
            const refusal =
              error && typeof error === "object"
                ? physicalRefusals.get(error)
                : undefined;
            const owned = evidence ? outcomes.get(evidence) : undefined;
            if (
              refusal?.store === store &&
              refusal.key === key &&
              owned?.store === store &&
              owned.operation === "put" &&
              owned.expected.has(key) &&
              owned.seen.has(key)
            ) {
              owned.physical ??= new Set();
              owned.physical.add(key);
            }
            throw error;
          },
        ),
      );
    },
  });
  Object.defineProperty(store, "delete", {
    value: (key: string) => {
      const evidence =
        activeOutcome.get(store) ?? writerOutcomes.get(store)?.get(key);
      return store.effects.watch(
        (async () => {
          const record = evidence && outcomes.get(evidence);
          const proof: DeleteWitness | undefined =
            record?.operation === "delete" &&
            record.expected.has(key) &&
            record.deleteProof
              ? {
                  ...record.deleteProof,
                  owner: record.owner,
                  effectId: record.effectId,
                }
              : undefined;
          let invalidation: Awaited<ReturnType<typeof invalidatePinnedGrant>> =
            undefined;
          try {
            try {
              await drop(key, proof);
            } catch (error) {
              // A returned fixed-key exclusion proves no D1 tombstone OR KV
              // delete started. Unknown writes never enter this branch.
              if (
                !(error instanceof RefreshDeleteNotStarted) ||
                error.key !== key ||
                evidence !== undefined
              )
                throw error;
              invalidation = await invalidatePinnedGrant(env, key);
              await drop(key);
            }
          } catch (error) {
            if (invalidation) {
              try {
                await invalidation.failed();
              } catch (ownershipError) {
                throw new AggregateError(
                  [error, ownershipError],
                  "oauth_delete_and_invalidation_failed",
                );
              }
            }
            throw error;
          }
          await invalidation?.completed();
        })().then(
          () => noteOutcome(evidence, key, "delete", true),
          (error) => {
            noteOutcome(evidence, key, "delete", undefined, true);
            throw error;
          },
        ),
      );
    },
  });
  return { ...env, OAUTH_KV: store as unknown as KVNamespace };
}

/** Receipt-owned stores must be constructed from raw bindings, before SQL. */
export function assertRawAuthorizationBindings(env: Env): void {
  if (env.OAUTH_KV instanceof StoreBase)
    throw new TypeError("authorization_receipt_requires_raw_oauth_bindings");
}

// Internal snapshots of the already-entered original actor/effect. A tracker
// alone is not mutation authority: the tombstone repeats both exact PK/value
// witnesses in its own statement, with fixed family/phase/target predicates.
type CanonicalDeleteProof = {
  family: "sdk" | "receipt" | "client-retirement" | "user-retirement";
  root: { key: string; value: string };
  effect: string;
};
type DeleteWitness = CanonicalDeleteProof & { owner: string; effectId: string };
class RefreshDeleteNotStarted extends Error {
  constructor(readonly key: string) {
    super("oauth_refresh_delete_not_started");
  }
}

const outcomeBrand: unique symbol = Symbol("authorization store outcome");
export type AuthorizationStoreOutcome = { readonly [outcomeBrand]: true };
type OutcomeRecord = {
  store: StoreBase;
  owner: string;
  effectId: string;
  operation: "put" | "delete";
  expected: Set<string>;
  seen: Map<string, boolean | undefined>;
  failed: boolean;
  physical?: Set<string>;
  deleteProof?: CanonicalDeleteProof;
};
const outcomes = new WeakMap<AuthorizationStoreOutcome, OutcomeRecord>();
const activeOutcome = new WeakMap<StoreBase, AuthorizationStoreOutcome>();
const writerOutcomes = new WeakMap<
  StoreBase,
  Map<string, AuthorizationStoreOutcome>
>();
const appliedPuts = new WeakMap<StoreBase, Map<string, boolean | undefined>>();
// Only checkIssued's fully awaited, definite rotation/refusal branch can mint
// this private brand. Unknown KV/D1 rejections never enter this map.
const physicalRefusals = new WeakMap<
  object,
  { store: StoreBase; key: string }
>();

function appliedPut(
  store: StoreBase,
  key: string,
  applied: boolean | undefined,
) {
  const map = appliedPuts.get(store) ?? new Map<string, boolean | undefined>();
  map.set(key, applied);
  appliedPuts.set(store, map);
}
function takeAppliedPut(store: StoreBase, key: string) {
  const map = appliedPuts.get(store),
    value = map?.get(key);
  map?.delete(key);
  return value;
}
export function captureAuthorizationStoreOutcome(
  env: OAuthEnv,
  target: {
    owner: string;
    effectId: string;
    kind:
      | "new-grant-put"
      | "replacement-token-page"
      | "replacement-grant-delete";
    userId: string;
    grantId: string;
    tokenIds: string[];
    deleteProof?: CanonicalDeleteProof;
  },
): AuthorizationStoreOutcome {
  const store = env.OAUTH_KV;
  if (
    !(store instanceof StoreBase) ||
    activeOutcome.has(store) ||
    (writerOutcomes.get(store)?.size ?? 0) !== 0 ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(target.owner) ||
    !target.effectId.startsWith(`oauth:effect:${target.owner}:`) ||
    !target.userId ||
    target.userId.includes(":") ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(target.grantId) ||
    target.tokenIds.length > 2 ||
    !target.tokenIds.every((id) => /^[A-Za-z0-9_-]{1,128}$/.test(id))
  )
    throw new TypeError("invalid canonical outcome target");
  const expected =
    target.kind === "replacement-token-page"
      ? target.tokenIds.map(
          (id) => `token:${target.userId}:${target.grantId}:${id}`,
        )
      : [`grant:${target.userId}:${target.grantId}`];
  const cap = Object.freeze({ [outcomeBrand]: true as const });
  outcomes.set(cap, {
    store,
    owner: target.owner,
    effectId: target.effectId,
    deleteProof: target.deleteProof,
    operation: target.kind === "new-grant-put" ? "put" : "delete",
    expected: new Set(expected),
    seen: new Map(),
    failed: false,
  });
  activeOutcome.set(store, cap);
  return cap;
}
function noteOutcome(
  cap: AuthorizationStoreOutcome | undefined,
  key: string,
  operation: "put" | "delete",
  applied: boolean | undefined,
  failed = false,
) {
  if (!cap) return;
  const record = outcomes.get(cap);
  if (!record) return;
  if (
    record.operation !== operation ||
    !record.expected.has(key) ||
    record.seen.has(key)
  ) {
    record.failed = true;
    return;
  }
  record.seen.set(key, applied);
  record.failed ||= failed;
}
export function finishAuthorizationStoreOutcome(
  env: OAuthEnv,
  cap: AuthorizationStoreOutcome,
) {
  const r = outcomes.get(cap);
  if (
    !(env.OAUTH_KV instanceof StoreBase) ||
    !r ||
    r.store !== env.OAUTH_KV ||
    activeOutcome.get(r.store) !== cap
  )
    throw new TypeError("unowned canonical outcome");
  activeOutcome.delete(r.store);
  return closeOutcome(cap, r);
}

/** Exact retired client action; no generic key/payload/DB authority. */
export function captureClientRetirementOutcome(
  env: OAuthEnv,
  input: { owner: string; effectId: string; clientId: string },
): AuthorizationStoreOutcome {
  const store = env.OAUTH_KV;
  if (
    !(store instanceof StoreBase) ||
    activeOutcome.has(store) ||
    (writerOutcomes.get(store)?.size ?? 0) !== 0 ||
    Object.keys(input).sort().join(",") !== "clientId,effectId,owner" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(input.owner) ||
    input.effectId !== `oauth:retire-effect:${input.owner}:client` ||
    typeof input.clientId !== "string" ||
    !input.clientId ||
    input.clientId.length > 256
  )
    throw new TypeError("invalid retired client outcome");
  const cap = Object.freeze({ [outcomeBrand]: true as const });
  outcomes.set(cap, {
    store,
    owner: input.owner,
    effectId: input.effectId,
    operation: "delete",
    expected: new Set([`client:${input.clientId}`]),
    seen: new Map(),
    failed: false,
  });
  activeOutcome.set(store, cap);
  return cap;
}

function closeOutcome(cap: AuthorizationStoreOutcome, r: OutcomeRecord) {
  outcomes.delete(cap);
  const settled =
    !r.failed &&
    r.seen.size === r.expected.size &&
    [...r.seen.values()].every((value) => value !== undefined);
  const physicalSettled =
    !settled &&
    r.seen.size === r.expected.size &&
    [...r.expected].every(
      (key) => r.seen.get(key) !== undefined || r.physical?.has(key),
    );
  return {
    v: 1,
    owner: r.owner,
    effectId: r.effectId,
    ...(physicalSettled ? { physical: "settled" as const } : {}),
    method: settled ? ("settled" as const) : ("unknown" as const),
    authoritative: !settled
      ? ("unknown" as const)
      : r.expected.size === 0
        ? ("not-required" as const)
        : [...r.seen.values()].some((value) => value === false)
          ? ("suppressed" as const)
          : ("applied" as const),
  };
}

export type OAuthWriterMutation =
  | { kind: "client-put" | "client-delete"; clientId: string }
  | { kind: "grant-put" | "grant-delete"; userId: string; grantId: string }
  | {
      kind: "token-put" | "token-delete";
      userId: string;
      grantId: string;
      tokenId: string;
    };

function writerMutationKey(target: OAuthWriterMutation) {
  const id = (value: unknown) =>
    typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
  if (!target || typeof target !== "object")
    throw new TypeError("invalid canonical writer mutation");
  let key: string;
  if (target.kind === "client-put" || target.kind === "client-delete") {
    if (
      Object.keys(target).sort().join(",") !== "clientId,kind" ||
      typeof target.clientId !== "string" ||
      !target.clientId ||
      target.clientId.length > 256
    )
      throw new TypeError("invalid canonical client effect");
    key = `client:${target.clientId}`;
  } else if (target.kind === "grant-put" || target.kind === "grant-delete") {
    if (
      Object.keys(target).sort().join(",") !== "grantId,kind,userId" ||
      !id(target.userId) ||
      !id(target.grantId)
    )
      throw new TypeError("invalid canonical grant effect");
    key = `grant:${target.userId}:${target.grantId}`;
  } else if (target.kind === "token-put" || target.kind === "token-delete") {
    if (
      !["token-put", "token-delete"].includes(target.kind) ||
      Object.keys(target).sort().join(",") !== "grantId,kind,tokenId,userId" ||
      !id(target.userId) ||
      !id(target.grantId) ||
      !id(target.tokenId)
    )
      throw new TypeError("invalid canonical token effect");
    key = `token:${target.userId}:${target.grantId}:${target.tokenId}`;
  } else throw new TypeError("invalid canonical writer mutation");
  return key;
}
export function assertOAuthWriterMutation(target: OAuthWriterMutation): void {
  writerMutationKey(target);
}

/** Fixed canonical writer effect, parallel only for disjoint exact keys. */
export function captureOAuthWriterOutcome(
  env: OAuthEnv,
  owner: string,
  effectId: string,
  target: OAuthWriterMutation,
  deleteProof?: CanonicalDeleteProof,
): AuthorizationStoreOutcome {
  const store = env.OAUTH_KV;
  if (
    !(store instanceof StoreBase) ||
    activeOutcome.has(store) ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(owner) ||
    !effectId.startsWith(`oauth:writer-effect:${owner}:`)
  )
    throw new TypeError("invalid canonical writer outcome owner");
  const key = writerMutationKey(target);
  const map =
    writerOutcomes.get(store) ?? new Map<string, AuthorizationStoreOutcome>();
  if (map.has(key)) throw new TypeError("overlapping canonical writer effect");
  const cap = Object.freeze({ [outcomeBrand]: true as const });
  outcomes.set(cap, {
    store,
    owner,
    effectId,
    deleteProof,
    operation: target.kind.endsWith("-put") ? "put" : "delete",
    expected: new Set([key]),
    seen: new Map(),
    failed: false,
  });
  map.set(key, cap);
  writerOutcomes.set(store, map);
  return cap;
}

export function finishOAuthWriterOutcome(
  env: OAuthEnv,
  cap: AuthorizationStoreOutcome,
) {
  const r = outcomes.get(cap),
    store = env.OAUTH_KV;
  if (
    !(store instanceof StoreBase) ||
    !r ||
    r.store !== store ||
    [...r.expected].some((key) => writerOutcomes.get(store)?.get(key) !== cap)
  )
    throw new TypeError("unowned canonical writer outcome");
  for (const key of r.expected) writerOutcomes.get(store)?.delete(key);
  return closeOutcome(cap, r);
}

/** Internal receipt seam: drainage does not turn rejected writes into success. */
export function drainOAuthEffects(env: OAuthEnv) {
  if (!(env.OAUTH_KV instanceof StoreBase))
    throw new TypeError("OAuth effect drain requires the canonical store");
  return env.OAUTH_KV.effects.drain();
}

/** Internal fixed lifecycle read; no binding/store/SQL capability escapes. */
export function oauthEffectsFailure(env: OAuthEnv) {
  if (!(env.OAUTH_KV instanceof StoreBase))
    throw new TypeError("OAuth failure requires the canonical store");
  return env.OAUTH_KV.effects.failure();
}

/** Fresh, canonical mode/copy authority; contains no binding or credential. */
export async function oauthStoreAuthority(env: Env) {
  const mode = checkedStoreMode(env);
  await checkMarkers(env, mode);
  const snapshot = await readMarkerSnapshot(env.DB),
    markers = snapshot.markers;
  validateMarkers(env, mode, rollbackOn(env), markers);
  const state = parseAuthorityState(snapshot.authority);
  if (state.mode !== mode || state.rollback !== rollbackOn(env)) {
    synced.delete(env.DB);
    throw new OAuthStoreMarkersError(
      "OAuth store authority changed. Retry the owned work.",
    );
  }
  return {
    mode,
    // The same fresh snapshot, privately forwarded to exact lifecycle SQL.
    // This adds no read and is not an authorization/DB capability.
    markerRows: {
      backfilled: snapshot.raw[0],
      off: snapshot.raw[1],
      copy: snapshot.raw[2],
      state: snapshot.authority,
    },
    authority: JSON.stringify(
      state.generation === null
        ? [mode, rollbackOn(env), markers]
        : [mode, rollbackOn(env), markers, state.generation],
    ),
  };
}

/** Pure copy-lineage check, not user authority or a claim that cleanup ran. */
export function oauthCleanupCopySuccessor(
  previous: string,
  current: string,
): boolean {
  const decode = (text: string) => {
    const value = JSON.parse(text) as [string, boolean, Markers, string?];
    if (
      !Array.isArray(value) ||
      (value.length !== 3 && value.length !== 4) ||
      !["kv", "dual", "d1"].includes(value[0]) ||
      typeof value[1] !== "boolean" ||
      !value[2] ||
      Object.keys(value[2]).sort().join(",") !== "backfilled,gen,off" ||
      typeof value[2].backfilled !== "boolean" ||
      (value[2].off !== null &&
        (!Number.isSafeInteger(value[2].off) || value[2].off < 0)) ||
      (value[2].gen !== null &&
        (typeof value[2].gen !== "string" ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(value[2].gen))) ||
      (value.length === 4 &&
        (typeof value[3] !== "string" ||
          !/^[A-Za-z0-9_-]{1,128}$/.test(value[3]))) ||
      JSON.stringify(value) !== text
    )
      throw new Error("invalid_oauth_copy_authority");
    return value;
  };
  try {
    const p = decode(previous),
      c = decode(current);
    if (
      previous === current ||
      c[0] === "kv" ||
      !c[2].backfilled ||
      c[2].gen === null
    )
      return false;
    // An unchanged completed forward copy can enter d1 or retain its earlier
    // off stamp. Backward/rollback changes must carry a genuinely fresh copy.
    const forward =
      !p[1] &&
      !c[1] &&
      p[2].backfilled &&
      p[2].gen === c[2].gen &&
      (p[0] === c[0] || (p[0] === "dual" && c[0] === "d1"));
    return forward || p[2].gen !== c[2].gen;
  } catch {
    return false;
  }
}

type OAuthPageTarget =
  | { kind: "all-grant-keys" }
  | { kind: "user-grants" | "user-grant-keys"; userId: string }
  | { kind: "grant-tokens"; userId: string; grantId: string };
type OAuthPageCursor = {
  v: 1;
  target: OAuthPageTarget;
  authority: string;
  phase: "d1" | "kv";
  after: string;
};
export type OAuthMaintenancePage = {
  records: { key: string; value: string }[];
  keys?: { key: string; value?: string | null; metadata?: unknown }[];
  cursor?: string;
};

/**
 * Exactly one underlying page, at most two records. This is NOT a snapshot
 * or a revoke-completion primitive. In dual mode D1 and KV are separate
 * phases; duplicates are intentional, and an empty filtered KV page keeps
 * its raw continuation. No widening/snapshot fallback or KV prefix rewalk.
 * Every step rechecks mode/copy/rollback markers; a changed authority refuses
 * the old cursor instead of accidentally certifying an incomplete scan.
 */
export async function oauthMaintenancePage(
  env: Env,
  target: OAuthPageTarget,
  cursor?: string,
): Promise<OAuthMaintenancePage> {
  if (
    !target ||
    (target.kind !== "user-grants" &&
      target.kind !== "user-grant-keys" &&
      target.kind !== "all-grant-keys" &&
      target.kind !== "grant-tokens") ||
    (target.kind !== "all-grant-keys" &&
      (typeof target.userId !== "string" ||
        !target.userId ||
        target.userId.includes(":"))) ||
    (target.kind === "grant-tokens" &&
      (typeof target.grantId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(target.grantId))) ||
    Object.keys(target).sort().join(",") !==
      (target.kind === "all-grant-keys"
        ? "kind"
        : target.kind === "grant-tokens"
          ? "grantId,kind,userId"
          : "kind,userId")
  )
    throw new TypeError("invalid OAuth maintenance target");
  const { mode, authority } = await oauthStoreAuthority(env);
  const prefix =
    target.kind === "all-grant-keys"
      ? "grant:"
      : target.kind !== "grant-tokens"
        ? `grant:${target.userId}:`
        : `token:${target.userId}:${target.grantId}:`;
  let state: OAuthPageCursor = {
    v: 1,
    target,
    authority,
    phase: mode === "kv" ? "kv" : "d1",
    after: "",
  };
  if (cursor) {
    const got: unknown = JSON.parse(decodeCursor(cursor));
    if (
      !got ||
      typeof got !== "object" ||
      Array.isArray(got) ||
      Object.keys(got).sort().join(",") !== "after,authority,phase,target,v"
    )
      throw new TypeError("invalid OAuth maintenance cursor");
    state = got as OAuthPageCursor;
    if (
      state.v !== 1 ||
      JSON.stringify(state.target) !== JSON.stringify(target) ||
      state.authority !== authority ||
      typeof state.after !== "string" ||
      (state.phase !== "d1" && state.phase !== "kv") ||
      (mode === "kv" && state.phase !== "kv") ||
      (mode === "d1" && state.phase !== "d1") ||
      (state.phase === "d1" &&
        state.after !== "" &&
        !state.after.startsWith(prefix))
    )
      throw new TypeError("stale or mismatched OAuth maintenance cursor");
  }
  const next = (phase: OAuthPageCursor["phase"], after: string) =>
    encodeCursor(JSON.stringify({ ...state, phase, after }));
  if (state.phase === "d1") {
    const result = await stmt(env.DB, RANGE)
      .bind(prefix, prefixEnd(prefix), state.after, nowS(), 3)
      .all<Row>();
    const rows = result.results.slice(0, 2);
    return {
      records: rows.map(({ key, value }) => ({ key, value })),
      ...(target.kind === "user-grant-keys" || target.kind === "all-grant-keys"
        ? {
            keys: rows.map((r) => ({
              key: r.key,
              value: r.value,
              ...(toListKey(r).metadata !== undefined
                ? { metadata: toListKey(r).metadata }
                : {}),
            })),
          }
        : {}),
      ...(result.results.length > 2
        ? { cursor: next("d1", (rows[1] as Row).key) }
        : mode === "dual"
          ? { cursor: next("kv", "") }
          : {}),
    };
  }
  const kv = rawKv(env.OAUTH_KV);
  if (!kv) throw new OAuthStoreConfigError("bounded OAuth page needs KV");
  const page = await kv.list({
    prefix,
    limit: 2,
    ...(state.after ? { cursor: state.after } : {}),
  });
  const keys = page.keys.map((k) => k.name);
  // Only dual uses D1 as the authority over KV values. Read the entire
  // underlying page in one statement (including tombstones), without cache.
  const known =
    mode === "dual" && keys.length
      ? new Map(
          (
            await stmt(env.DB, BY_KEYS).bind(JSON.stringify(keys)).all<Row>()
          ).results.map((r) => [r.key, r]),
        )
      : new Map<string, Row>();
  const records: OAuthMaintenancePage["records"] = [];
  const listed: NonNullable<OAuthMaintenancePage["keys"]> = [];
  for (const key of keys) {
    const row = known.get(key);
    if (row && !live(row, nowS())) continue;
    if (target.kind === "user-grant-keys" || target.kind === "all-grant-keys") {
      const metadata = row
        ? toListKey(row).metadata
        : page.keys.find((k) => k.name === key)?.metadata;
      listed.push({
        key,
        ...(row ? { value: row.value } : {}),
        ...(metadata !== undefined ? { metadata } : {}),
      });
      continue;
    }
    const value = row
      ? live(row, nowS())
        ? row.value
        : null
      : await kv.get(key, "text");
    if (value !== null) records.push({ key, value });
  }
  return {
    records,
    ...(target.kind === "user-grant-keys" || target.kind === "all-grant-keys"
      ? { keys: listed }
      : {}),
    ...(!page.list_complete ? { cursor: next("kv", page.cursor) } : {}),
  };
}

/**
 * Builds a brand-new, uncached OAuth store env even if `env` already carries a
 * per-request `StoreBase` (whose D1 cache lasts 5s). Used by `#3895` live
 * pre-commit and post-fetch rechecks so mid-flight revocations or expirations
 * in KV or D1 are always observed immediately. In `dual` mode, enables
 * `verifyKvOnLive` so a live D1 row NEVER short-circuits the KV lookup and a
 * KV revocation or expiry is always honored.
 */
export function freshOAuthEnv(env: Env): OAuthEnv {
  const baseKv = rawKv(env.OAUTH_KV);
  const mode = checkedStoreMode({
    OAUTH_STORE: env.OAUTH_STORE,
    OAUTH_KV: baseKv,
  });
  if (mode === "dual") {
    const kv = retryingKv(baseKv) as KVNamespace;
    const store = new DualKvStore(new D1KvStore(env.DB), kv, env, true);
    return { ...env, OAUTH_KV: store as unknown as KVNamespace };
  }
  const rawEnv: Env = { ...env, OAUTH_KV: baseKv as KVNamespace };
  return oauthEnv(rawEnv);
}

// ---------------------------------------------------------------- shared

/** Unix seconds. */
const nowS = () => Math.floor(Date.now() / 1000);

/** KV's list page maximum (the provider's MAX_KV_LIST_LIMIT). */
export const MAX_LIST_LIMIT = 1000;
/** Workers KV's operations per invocation (every plan). */
export const KV_OPS_PER_INVOCATION = 1000;
/**
 * The most KV list pages one dual list walks (DualKvStore.kvAfter). A walk
 * starts at the prefix (KV lists can't start after a key), so listing P
 * pages in full costs 1 + 2 + ... + P = P(P+1)/2 KV lists: P is the largest
 * whose full listing takes at most half of KV_OPS_PER_INVOCATION (the other
 * half: the provider's gets). 31.
 */
export const DUAL_LIST_KV_PAGES = Math.floor(
  (Math.sqrt(1 + 4 * KV_OPS_PER_INVOCATION) - 1) / 2,
);
/** How long a request trusts what it already read (ms). */
const CACHE_MS = 5_000;
/** Rows one snapshot query may hold (a user's grants or tokens). */
const SNAPSHOT_MAX = 1000;
/** Keys per statement that takes a JSON array of keys (json_each). */
const KEYS_CHUNK = 500;

type Row = {
  /** Fixed pin projection on GET only; never a cached allow. */
  refreshBlocked?: number;
  refreshPinned?: number;
  key: string;
  value: string;
  expires_at: number | null;
  metadata: string | null;
};

type GetType = "text" | "json";
type GetOpt = GetType | { type?: GetType; cacheTtl?: number } | undefined;
type PutOpt = {
  expiration?: number;
  expirationTtl?: number;
  metadata?: unknown;
};
type ListOpt = {
  prefix?: string | null;
  limit?: number;
  cursor?: string | null;
};
type ListKey = { name: string; expiration?: number; metadata?: unknown };
type ListResult =
  | { keys: ListKey[]; list_complete: false; cursor: string; cacheStatus: null }
  | { keys: ListKey[]; list_complete: true; cacheStatus: null };

const live = (r: { expires_at: number | null }, now: number) =>
  r.expires_at === null || r.expires_at > now;

/** Returns false when a JSON OAuth grant/token payload carries an `expiresAt` <= `now`. */
function liveJson(raw: string, now: number): boolean {
  try {
    const parsed = JSON.parse(raw) as { expiresAt?: unknown } | null;
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.expiresAt === "number" &&
      parsed.expiresAt <= now
    ) {
      return false;
    }
  } catch {
    // Non-JSON values have no embedded expiresAt field.
  }
  return true;
}

const typeOf = (opt: GetOpt): GetType => {
  const t = typeof opt === "string" ? opt : (opt?.type ?? "text");
  if (t !== "text" && t !== "json")
    throw new TypeError(`oauth store: unsupported get type ${String(t)}`);
  return t;
};

const decode = (v: string | null, t: GetType): unknown =>
  v === null ? null : t === "json" ? JSON.parse(v) : v;

/**
 * KV's list order: UTF-8 byte order, which is code point order (and SQLite's
 * BINARY collation on UTF-8 text). JS `<` compares UTF-16 code units, which
 * differs only where a surrogate meets a code unit above it.
 */
export function keyCompare(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    const xs = x >= 0xd800 && x <= 0xdfff;
    const ys = y >= 0xd800 && y <= 0xdfff;
    if (xs !== ys) return xs ? 1 : -1;
    return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

/** The least string above every string that starts with `prefix` (non-empty). */
function prefixEnd(prefix: string): string {
  const cps = Array.from(prefix);
  const last = cps.pop() as string;
  const cp = (last.codePointAt(0) as number) + 1;
  // Skip the surrogate block: those code points have no UTF-8 form.
  return cps.join("") + String.fromCodePoint(cp === 0xd800 ? 0xe000 : cp);
}

/** Opaque, like KV's: the last key returned. */
const encodeCursor = (key: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(key)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

function decodeCursor(cursor: string): string {
  try {
    const b = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.from(b, (c) => c.charCodeAt(0)),
    );
  } catch {
    throw new TypeError("oauth store: invalid list cursor");
  }
}

/**
 * A provider list prefix widened to the user: `token:<u>:<g>:` (revokeGrant,
 * once per grant) reads `token:<u>:` once, so revoking many grants costs one
 * list query, not one per grant.
 */
const widen = (prefix: string) =>
  /^[^:]*:[^:]*:[^:]*:$/.test(prefix)
    ? prefix.slice(0, prefix.indexOf(":", prefix.indexOf(":") + 1) + 1)
    : prefix;

const clampLimit = (limit: number | undefined) => {
  const n = Math.floor(limit ?? MAX_LIST_LIMIT);
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), MAX_LIST_LIMIT) : 1000;
};

const toListKey = (r: Row): ListKey => ({
  name: r.key,
  ...(r.expires_at !== null ? { expiration: r.expires_at } : {}),
  ...(r.metadata !== null ? { metadata: JSON.parse(r.metadata) } : {}),
});

/** One list page, in key order; `more`: a next page may hold keys. */
function listResult(keys: ListKey[], more: boolean): ListResult {
  const last = keys[keys.length - 1];
  if (!more || !last) return { keys, list_complete: true, cacheStatus: null };
  return {
    keys,
    list_complete: false,
    cursor: encodeCursor(last.name),
    cacheStatus: null,
  };
}

/**
 * D1 overload or busy as the KV 429 the library already treats as retryable
 * (isKvRateLimitError matches "429 Too Many Requests": OAuth
 * temporarily_unavailable, not a 500). Only overload and busy: "Too many API
 * requests by single Worker invocation" (the per-invocation query limit) is
 * this request's own doing, and a retry of the same request hits it again.
 */
const BUSY = /overloaded|SQLITE_BUSY|database is locked|\bbusy\b/i;
const PER_INVOCATION = /too many api requests by single worker invocation/i;
export function mapStoreError(e: unknown): unknown {
  const msg = e instanceof Error ? e.message : String(e);
  if (
    !BUSY.test(msg) ||
    PER_INVOCATION.test(msg) ||
    /429 Too Many Requests/i.test(msg)
  )
    return e;
  return new Error(`oauth_kv D1 failed: 429 Too Many Requests (${msg})`, {
    cause: e,
  });
}

abstract class StoreBase {
  readonly effects = new OAuthEffects();
}

/** The KV binding under a store: dual, kv, and d1 when OAUTH_KV is bound. */
const bindings = new WeakMap<StoreBase, KVNamespace>();

/**
 * The raw OAUTH_KV binding: env.OAUTH_KV itself, or the binding under this
 * install's store (oauthEnv: what the app sees past the provider). The copy
 * reads KV directly, never through the dual merge.
 */
const rawKv = (kv: unknown): KVNamespace | undefined =>
  kv instanceof StoreBase ? bindings.get(kv) : (kv as KVNamespace | undefined);

// ------------------------------------------------------------ refresh (#3904)

// KV cannot compare and swap. Keep just the provider's rotation fields in
// one expiring D1 row per grant, including across kv -> dual -> d1 transitions.
// A row can neither create a grant nor bring back a revoked or expired one.
const READ_ROTATION = `select
  (select value from oauth_kv where key = ?1) as value
  where not exists (select 1 from oauth_kv where key in (?1, ?2) and expires_at <= ?3)
  and not (${revokedRefreshPinSQL("?2")})`;
const ADVANCE_ROTATION = `insert into oauth_kv (key, value, expires_at)
  select ?1, ?2, ?3 where (?3 is null or ?3 > ?4) and not exists (
    select 1 from oauth_kv where key = ?5 and expires_at <= ?4
  )
  on conflict(key) do update set value = excluded.value
  where json_extract(oauth_kv.value, '$.refreshTokenId') = ?6
    and (oauth_kv.expires_at is null or oauth_kv.expires_at > ?4)`;

function rotationFields(grant: Grant) {
  return {
    refreshTokenId: grant.refreshTokenId,
    refreshTokenWrappedKey: grant.refreshTokenWrappedKey,
    previousRefreshTokenId: grant.previousRefreshTokenId,
    previousRefreshTokenWrappedKey: grant.previousRefreshTokenWrappedKey,
  };
}

/** Issuance and RFC 7009 revocation must see the same current/previous pair. */
class TokenEndpointStore extends StoreBase {
  // A token request reads one grant, then writes it before its access token.
  private currentId?: string;
  private currentGrant?: Grant;
  private issuing?: { key: string; id: string };

  constructor(
    private readonly env: Env,
    private readonly store: D1KvStore | DualKvStore | KvModeStore,
  ) {
    super();
    const kv = rawKv(store);
    if (kv) bindings.set(this, kv);
  }

  /** null for a tombstone or expiry, {} until the first rotation. Never cached. */
  private async rotation(key: string): Promise<Partial<Grant> | null> {
    const row = await stmt(this.env.DB, READ_ROTATION)
      .bind(`rotation:${key}`, key, nowS())
      .first<{ value: string | null }>()
      .catch((e: unknown) => {
        throw mapStoreError(e);
      });
    if (!row) return null;
    return row.value ? rotationFields(JSON.parse(row.value)) : {};
  }

  async get(key: string, opt?: GetOpt) {
    // Managed issuance rechecks the verified grant before effects. Preserve
    // that fresh read rather than reusing the backing store's request cache.
    const value = key.startsWith("grant:")
      ? await freshOAuthEnv(this.env).OAUTH_KV.get(key, opt as "json")
      : await this.store.get(key, opt);
    if (
      !key.startsWith("grant:") ||
      typeOf(opt) !== "json" ||
      !(value as Grant | null)?.refreshTokenId
    )
      return value;
    const rotation = await this.rotation(key);
    if (!rotation) return null;
    const grant = { ...(value as Grant), ...rotation };
    this.currentId = grant.refreshTokenId;
    this.currentGrant = JSON.parse(JSON.stringify(grant)) as Grant;
    return grant;
  }

  async put(key: string, value: string, opt?: PutOpt) {
    if (!key.startsWith("grant:")) {
      await this.store.put(key, value, opt);
      appliedPut(this, key, takeAppliedPut(this.store, key));
      if (this.issuing && key.startsWith("token:"))
        await this.checkIssued(this.issuing, key);
      return;
    }
    const grant = JSON.parse(value) as Grant;
    const { refreshTokenId, previousRefreshTokenId, expiresAt } = grant;
    // Code exchange still goes straight to the provider's configured store.
    if (!refreshTokenId || !previousRefreshTokenId) {
      await this.store.put(key, value, opt);
      appliedPut(this, key, takeAppliedPut(this.store, key));
      return;
    }
    this.issuing = { key, id: refreshTokenId };
    // The provider also accepts the previous token. It can only reproduce a
    // committed successor, never nominate a new one (including after a key
    // change or when the old provider had rotated to a random successor).
    if (previousRefreshTokenId !== this.currentId) {
      const winner = await this.checkIssued(this.issuing);
      this.noteConvergedGrant(key, grant, winner);
      return;
    }
    const commit = await stmt(this.env.DB, ADVANCE_ROTATION)
      .bind(
        `rotation:${key}`,
        JSON.stringify(rotationFields(grant)),
        expiresAt ?? null,
        nowS(),
        key,
        previousRefreshTokenId,
      )
      .run()
      .catch((e: unknown) => {
        throw mapStoreError(e);
      });
    // Mirror only once. The D1 record still wins if the mirror is late
    // or lost. A retry of the same parent returns its existing successor.
    if (commit.meta.changes) {
      await this.store.put(key, value, opt);
      appliedPut(this, key, takeAppliedPut(this.store, key));
    }
    const winner = await this.checkIssued(
      this.issuing,
      commit.meta.changes ? key : undefined,
    );
    if (!commit.meta.changes) this.noteConvergedGrant(key, grant, winner);
  }

  private noteConvergedGrant(
    key: string,
    grant: Grant,
    winner: Partial<Grant>,
  ) {
    // Positive logical-store evidence from THIS live mutation: D1 committed
    // the exact verified parent/successor pair, and no other grant field is
    // being changed. A method return, fresh tracker, or matching id alone is
    // not proof that callback metadata or a lifetime extension was applied.
    const nonRotation = (value: Grant) => {
      const copy = { ...value } as Record<string, unknown>;
      for (const field of Object.keys(rotationFields(value)))
        delete copy[field];
      return JSON.stringify(copy);
    };
    appliedPut(
      this,
      key,
      !!this.currentGrant &&
        winner.previousRefreshTokenId === grant.previousRefreshTokenId &&
        winner.refreshTokenId === grant.refreshTokenId &&
        nonRotation(this.currentGrant) === nonRotation(grant),
    );
  }

  /** Revocation or another rotation can land during either storage write. */
  private async checkIssued(
    grant: { key: string; id: string },
    written?: string,
  ) {
    const winner = await this.rotation(grant.key);
    if (winner?.refreshTokenId === grant.id) return winner;
    // Undo a write that landed after revokeGrant's list/delete, or drop
    // this request's unissued access token. Never delete a newer grant.
    if (written && (!winner || written !== grant.key))
      await this.store.delete(written);
    // Store helpers also run in Node. Only the Worker token endpoint can
    // load the provider, which imports cloudflare:workers.
    const { OAuthError } = await import("@cloudflare/workers-oauth-provider");
    const refusal = !winner
      ? new OAuthError("invalid_grant", {
          description: "Invalid refresh token",
        })
      : new OAuthError("temporarily_unavailable", {
          description: "Concurrent refresh. Retry with the latest credential.",
          statusCode: 503,
          headers: { "retry-after": "1" },
        });
    // Reaching here means the actual rotation read returned and the optional
    // undo returned. If written is absent this branch performed no mirror;
    // if present its actual put and any undo both completed before this point.
    // A thrown/ambiguous put, rotation query or undo never reaches the brand.
    physicalRefusals.set(refusal, { store: this, key: written ?? grant.key });
    throw refusal;
  }

  delete(key: string, proof?: DeleteWitness) {
    return this.store.delete(key, proof);
  }

  list(opt?: KVNamespaceListOptions) {
    return this.store.list(opt);
  }
}

// ---------------------------------------------------------------- d1

/**
 * A deleted key: a row whose expires_at is minus the deletion time (unix s).
 * Every read treats it as missing, like an expired row, and it keeps D1
 * deciding: a dual get never falls back to KV for it, a dual list drops KV's
 * copy, and neither a put (PUT) nor the backfill's insert-or-ignore can
 * bring it back. Every mode writes one for every delete: in kv mode too, so
 * a dual isolate's put racing a kv isolate's delete (its D1 half landing
 * after the tombstone) can't revive the key in D1. The nightly sweep
 * removes it after TOMBSTONE_DAYS in d1 mode, TOMBSTONE_KV_DAYS in kv mode,
 * never in dual (sweepOAuthStore).
 */
const tombstoneOf = (key: string, now: number): Row => ({
  key,
  value: "",
  expires_at: -now,
  metadata: null,
});

const refreshReadableKey = (key: string) =>
  key.startsWith("grant:") ||
  key.startsWith("token:") ||
  key.startsWith("rotation:grant:");
const GET =
  "with fence as materialized(select (" +
  revokedRefreshPinSQL("?1") +
  " or (" +
  retainedRefreshPinSQL("?1") +
  " and exists(select 1 from oauth_kv t where t.key in (" +
  refreshGrantKeySQL("?1") +
  ",'rotation:'||" +
  refreshGrantKeySQL("?1") +
  ") and t.expires_at is not null and t.expires_at<=?2)) or exists(select 1 from oauth_kv t where t.key in (" +
  refreshGrantKeySQL("?1") +
  ",'rotation:'||" +
  refreshGrantKeySQL("?1") +
  ") and t.expires_at<0 and t.metadata is not null)) as blocked)" +
  " select coalesce(v.key,?1) as key,case when f.blocked then '' else v.value end as value," +
  "case when f.blocked then -1 else v.expires_at end as expires_at,v.metadata,f.blocked as refreshBlocked," +
  retainedRefreshPinSQL("?1") +
  " as refreshPinned" +
  " from fence f left join oauth_kv v on v.key=?1 where f.blocked or v.key is not null";
/**
 * Never over a tombstone (expires_at < 0): a deleted key stays deleted, so a
 * put racing a delete in another isolate (a dual put's D1 half landing
 * after a kv isolate's tombstone) can't revive it. The provider never puts
 * a key it deleted (grant and token keys are new ids).
 */
const PUT = `insert into oauth_kv (key, value, expires_at, metadata) select ?1, ?2, ?3, ?4 where not (${revokedRefreshPinSQL("?1")}) on conflict(key) do update set value = excluded.value, expires_at = excluded.expires_at, metadata = excluded.metadata where (oauth_kv.expires_at is null or oauth_kv.expires_at >= 0) and not (${revokedRefreshPinSQL("oauth_kv.key")})`;
/** Every row under a prefix (live or not), for a snapshot. */
const SNAP =
  "select key, value, expires_at, metadata from oauth_kv where key >= ? and key < ? order by key limit ?";
const SNAP_ALL =
  "select key, value, expires_at, metadata from oauth_kv order by key limit ?";
/** Live rows under a prefix after a key (a page past a snapshot's reach). */
const RANGE =
  "select key, value, expires_at, metadata from oauth_kv where key >= ? and key < ? and key > ? and (expires_at is null or expires_at > ?) order by key limit ?";
const RANGE_ALL =
  "select key, value, expires_at, metadata from oauth_kv where key > ? and (expires_at is null or expires_at > ?) order by key limit ?";
/** Rows for a JSON array of keys. */
const BY_KEYS =
  "select key, value, expires_at, metadata from oauth_kv where key in (select value from json_each(?))";
/** A late kv mirror must leave a revoked grant's tombstone in place. */
const DELETE_KEYS =
  "delete from oauth_kv where key in (select value from json_each(?)) and (expires_at is null or expires_at >= 0 or key not glob 'grant:*')";
/** Every mode: a tombstone for every deleted key. */
const TOMBSTONE_KEYS = `with targets as materialized (
  select json_extract(value,'$.key') as key,json_extract(value,'$.proof') as proof from json_each(?2)
), eligible as materialized (
 select t.key from targets t where t.key not glob 'grant:*:*'
 or not (${retainedRefreshPinSQL("t.key")})
 or exists(select 1 from settings pin where pin.key=${refreshPinKeySQL("t.key")}
   and json_valid(pin.value) and json_extract(pin.value,'$.v')=1
   and json_extract(pin.value,'$.family')='refresh-pin' and json_type(pin.value,'$.revoked')='true')
 or exists(select 1 from settings r join settings e on e.key=json_extract(t.proof,'$.effectId')
   where r.key=json_extract(t.proof,'$.root.key') and r.value=json_extract(t.proof,'$.root.value')
   and e.value=json_extract(t.proof,'$.effect') and json_valid(r.value) and json_valid(e.value)
   and json_extract(r.value,'$.v')=1 and json_extract(e.value,'$.v')=1
   and json_extract(r.value,'$.owner')=json_extract(t.proof,'$.owner')
   and (
    (json_extract(t.proof,'$.family')='sdk'
     and r.key='oauth:writer:'||json_extract(t.proof,'$.owner')
     and e.key glob 'oauth:writer-effect:'||json_extract(t.proof,'$.owner')||':*'
     and json_extract(r.value,'$.phase')='writing' and json_type(r.value,'$.refresh') is null
     and json_extract(e.value,'$.phase')='executing' and json_extract(e.value,'$.owner')=json_extract(r.value,'$.owner')
     and json_extract(e.value,'$.authority')=json_extract(r.value,'$.authority')
     and json_extract(e.value,'$.userGeneration')=json_extract(r.value,'$.userGeneration')
     and json_extract(e.value,'$.target.kind')='grant-delete'
     and t.key='grant:'||json_extract(e.value,'$.target.userId')||':'||json_extract(e.value,'$.target.grantId')
     and json_extract(e.value,'$.target.userId')=json_extract(r.value,'$.userId')
     and json_extract(e.value,'$.target.grantId')=json_extract(r.value,'$.grantId'))
    or (json_extract(t.proof,'$.family')='receipt'
     and r.key='oauth:receipt:'||json_extract(t.proof,'$.owner')
     and e.key glob 'oauth:effect:'||json_extract(t.proof,'$.owner')||':*'
     and json_extract(r.value,'$.phase') in ('writing','provider','unknown')
     and json_extract(e.value,'$.phase')='pending' and json_extract(e.value,'$.kind')='replacement-grant-delete'
     and t.key='grant:'||json_extract(r.value,'$.userId')||':'||json_extract(e.value,'$.grantId'))
    or (json_extract(t.proof,'$.family')='client-retirement'
     and r.key='oauth:retirement:'||json_extract(t.proof,'$.owner')
     and e.key glob 'oauth:retire-effect:'||json_extract(t.proof,'$.owner')||':*'
     and json_extract(r.value,'$.phase')='closing' and json_extract(e.value,'$.phase')='pending'
     and json_extract(e.value,'$.family')='client-retirement' and json_extract(e.value,'$.kind')='replacement-grant-delete'
     and json_extract(e.value,'$.owner')=json_extract(r.value,'$.owner')
     and json_extract(e.value,'$.generation')=json_extract(r.value,'$.generation')
     and json_extract(e.value,'$.authority')=json_extract(r.value,'$.authority')
     and t.key='grant:'||json_extract(e.value,'$.userId')||':'||json_extract(e.value,'$.grantId'))
    or (json_extract(t.proof,'$.family')='user-retirement'
     and r.key='oauth:user-retirement:'||json_extract(t.proof,'$.owner')
     and e.key glob 'oauth:user-retire-effect:'||json_extract(t.proof,'$.owner')||':*'
     and json_extract(r.value,'$.phase')='closing' and json_extract(e.value,'$.phase')='pending'
     and json_extract(e.value,'$.family')='user-retirement' and json_extract(e.value,'$.kind')='replacement-grant-delete'
     and json_extract(e.value,'$.owner')=json_extract(r.value,'$.owner')
     and json_extract(e.value,'$.generation')=json_extract(r.value,'$.generation')
     and json_extract(e.value,'$.authority')=json_extract(r.value,'$.authority')
     and t.key='grant:'||json_extract(r.value,'$.userId')||':'||json_extract(e.value,'$.grantId'))
   ))
) insert into oauth_kv(key,value,expires_at,metadata)
 select key,'',?1,null from eligible where true
 on conflict(key) do update set value='',expires_at=excluded.expires_at,
 metadata=case when oauth_kv.expires_at<0 then oauth_kv.metadata else null end
 returning key`;

type Pending = {
  key: string;
  /** tomb: a delete (tombstone); drop: kv mode's put (no row). */
  kind: "tomb" | "drop";
  proof?: DeleteWitness;
  done: () => void;
  fail: (e: unknown) => void;
};

type Snap = { prefix: string; rows: Map<string, Row>; at: number };

/** KV-shaped store over the install's D1 table oauth_kv; one per request. */
export class D1KvStore extends StoreBase {
  /** key -> row (null: no row), with when it was read. Rows may be dead. */
  private readonly rows = new Map<string, { r: Row | null; at: number }>();
  /** Complete snapshots of every row (dead ones too) under a prefix. */
  private snaps: Snap[] = [];
  /** Snapshot queries in flight, by prefix (the snapshot, if it fit). */
  private readonly loading = new Map<
    string,
    Promise<{ got: Row[]; snap: Snap | null }>
  >();
  private pending: Pending[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> = Promise.resolve();

  constructor(private readonly db: D1Database) {
    super();
  }

  private fresh(at: number) {
    return Date.now() - at <= CACHE_MS;
  }

  /** The newest fresh snapshot that `test` accepts. */
  private newestSnap(test: (s: Snap) => boolean): Snap | undefined {
    for (let i = this.snaps.length - 1; i >= 0; i--) {
      const s = this.snaps[i] as Snap;
      if (this.fresh(s.at) && test(s)) return s;
    }
    return undefined;
  }

  /** The cached row (null: no row) or undefined (unknown). */
  private cached(key: string): Row | null | undefined {
    const c = this.rows.get(key);
    if (c && this.fresh(c.at)) return c.r;
    const s = this.newestSnap((x) => key.startsWith(x.prefix));
    return s ? (s.rows.get(key) ?? null) : undefined;
  }

  private remember(key: string, r: Row | null) {
    this.rows.set(key, { r, at: Date.now() });
    for (const s of this.snaps)
      if (key.startsWith(s.prefix)) {
        if (r) s.rows.set(key, r);
        else s.rows.delete(key);
      }
  }

  /** Runs a query after any pending deletes, mapping overload errors. */
  private async q<T>(run: () => Promise<T>): Promise<T> {
    await this.flush();
    try {
      return await run();
    } catch (e) {
      throw mapStoreError(e);
    }
  }

  /** D1's row for `key`, live or not (null: none). */
  async row(key: string): Promise<Row | null> {
    // Positive retained ownership is re-read. Ordinary metadata snapshots retain
    // main's bounded list/get cache; they are not access/mutation authority.
    // Access checks read the fixed Pin in the existing control statement, and
    // deletion repeats pin/no-start atomically even after a cached absence.
    const cached = this.cached(key);
    const c = cached?.refreshPinned ? undefined : cached;
    if (c !== undefined) return c;
    const r =
      (await this.q(() => stmt(this.db, GET).bind(key, nowS()).first<Row>())) ??
      null;
    this.remember(key, r);
    return r;
  }

  /** D1's rows for `keys`, live or not (absent: none); cached where known. */
  async rowsFor(keys: readonly string[]): Promise<Map<string, Row>> {
    const out = new Map<string, Row>();
    const unknown: string[] = [];
    for (const k of keys) {
      const c = this.cached(k);
      if (c === undefined) unknown.push(k);
      else if (c) out.set(k, c);
    }
    for (let i = 0; i < unknown.length; i += KEYS_CHUNK) {
      const chunk = unknown.slice(i, i + KEYS_CHUNK);
      const got = await this.q(async () =>
        stmt(this.db, BY_KEYS).bind(JSON.stringify(chunk)).all<Row>(),
      );
      const found = new Map(got.results.map((r) => [r.key, r]));
      for (const k of chunk) {
        const r = found.get(k) ?? null;
        this.remember(k, r);
        if (r) out.set(k, r);
      }
    }
    return out;
  }

  async get(key: string, opt?: GetOpt): Promise<unknown> {
    const t = typeOf(opt);
    const r = await this.row(key);
    return decode(r && live(r, nowS()) ? r.value : null, t);
  }

  async put(key: string, value: unknown, opt?: PutOpt): Promise<void> {
    if (typeof value !== "string")
      throw new TypeError("oauth store: values are strings");
    const expires_at =
      opt?.expiration != null
        ? Math.floor(opt.expiration)
        : opt?.expirationTtl != null
          ? nowS() + Math.floor(opt.expirationTtl)
          : null;
    const metadata =
      opt?.metadata == null ? null : JSON.stringify(opt.metadata);
    const r = await this.q(() =>
      stmt(this.db, PUT).bind(key, value, expires_at, metadata).run(),
    );
    appliedPut(
      this,
      key,
      typeof r.meta.changes === "number" && r.meta.changes >= 0
        ? r.meta.changes > 0
        : undefined,
    );
    // No change: a tombstone held the key (PUT), and it stays dead here too.
    this.remember(
      key,
      (r.meta.changes ?? 1) === 0
        ? tombstoneOf(key, nowS())
        : { key, value, expires_at, metadata },
    );
  }

  /**
   * A tombstone (tombstoneOf). Batched: the deletes of one tick share one
   * statement per KEYS_CHUNK keys, written before this store's next query.
   */
  delete(key: string, proof?: DeleteWitness): Promise<void> {
    this.remember(key, tombstoneOf(key, nowS()));
    return this.enqueue(key, "tomb", proof);
  }

  /** kv mode's put: D1's row goes (KV holds the value). Batched like delete. */
  drop(key: string): Promise<void> {
    this.remember(key, null);
    return this.enqueue(key, "drop");
  }

  private enqueue(
    key: string,
    kind: Pending["kind"],
    proof?: DeleteWitness,
  ): Promise<void> {
    return new Promise((done, fail) => {
      this.pending.push({ key, kind, proof, done, fail });
      this.timer ??= setTimeout(() => void this.flush().catch(() => {}), 0);
    });
  }

  /** Writes the pending deletes; resolves once every earlier one landed. */
  flush(): Promise<void> {
    const batch = this.pending;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (batch.length === 0) return this.flushing.catch(() => {});
    this.pending = [];
    // A key's last write in the batch wins.
    const last = new Map<string, Pending>();
    for (const p of batch) {
      last.delete(p.key);
      last.set(p.key, p);
    }
    const tombs = [...last.values()]
      .filter((p) => p.kind === "tomb")
      .map((p) => ({ key: p.key, proof: p.proof ?? null }));
    const drops = [...last.values()]
      .filter((p) => p.kind === "drop")
      .map((p) => p.key);
    const now = nowS();
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < tombs.length; i += KEYS_CHUNK)
      stmts.push(
        stmt(this.db, TOMBSTONE_KEYS).bind(
          -now,
          JSON.stringify(tombs.slice(i, i + KEYS_CHUNK)),
        ),
      );
    for (let i = 0; i < drops.length; i += KEYS_CHUNK)
      stmts.push(
        stmt(this.db, DELETE_KEYS).bind(
          JSON.stringify(drops.slice(i, i + KEYS_CHUNK)),
        ),
      );
    const run = this.flushing
      .catch(() => {})
      .then(async () => {
        try {
          const results =
            stmts.length === 1
              ? [await (stmts[0] as D1PreparedStatement).all<{ key: string }>()]
              : await this.db.batch<{ key: string }>(stmts);
          const applied = new Set(
            results.flatMap((r) => r.results).map((r) => r.key),
          );
          for (const pending of batch) {
            if (pending.kind === "tomb" && !applied.has(pending.key))
              pending.fail(new RefreshDeleteNotStarted(pending.key));
            else pending.done();
          }
        } catch (e) {
          throw mapStoreError(e);
        }
      });
    this.flushing = run.then(
      () => {},
      (e) => {
        for (const p of batch) p.fail(e);
        throw e;
      },
    );
    return this.flushing;
  }

  /**
   * Up to `n` live rows under `prefix` after `after`, in key order, and
   * whether more may follow. From a snapshot when one covers the prefix,
   * else one query: widened to the user's prefix and kept as a snapshot
   * when it fits, else a page.
   */
  async listRows(
    prefix: string,
    after: string,
    n: number,
  ): Promise<{ rows: Row[]; more: boolean }> {
    const now = nowS();
    const pick = (rows: Iterable<Row>) => {
      const all = [...rows]
        .filter(
          (r) =>
            r.key.startsWith(prefix) &&
            keyCompare(r.key, after) > 0 &&
            live(r, now),
        )
        .sort((a, b) => keyCompare(a.key, b.key));
      return { rows: all.slice(0, n), more: all.length > n };
    };
    const covering = this.newestSnap((s) => prefix.startsWith(s.prefix));
    if (covering) return pick(covering.rows.values());
    const wide = widen(prefix);
    // Concurrent lists under one prefix (revokeGrant per grant, in
    // parallel) share one query.
    let load = this.loading.get(wide);
    if (!load) {
      const started = Date.now();
      load = this.q(async () => {
        const s =
          wide === ""
            ? stmt(this.db, SNAP_ALL).bind(SNAPSHOT_MAX + 1)
            : stmt(this.db, SNAP).bind(wide, prefixEnd(wide), SNAPSHOT_MAX + 1);
        return (await s.all<Row>()).results;
      }).then((got) => {
        if (got.length > SNAPSHOT_MAX) return { got, snap: null };
        const rows = new Map(got.map((r) => [r.key, r]));
        // This request's own writes since the query began win.
        for (const [k, c] of this.rows)
          if (c.at >= started && k.startsWith(wide)) {
            if (c.r) rows.set(k, c.r);
            else rows.delete(k);
          }
        const snap: Snap = { prefix: wide, rows, at: Date.now() };
        // Only fresh snapshots stay, and none this one supersedes.
        this.snaps = this.snaps.filter(
          (s) => this.fresh(s.at) && !s.prefix.startsWith(wide),
        );
        this.snaps.push(snap);
        for (const r of got)
          if (!((this.rows.get(r.key)?.at ?? -1) >= started))
            this.rows.set(r.key, { r, at: Date.now() });
        return { got, snap };
      });
      this.loading.set(wide, load);
      void load.then(
        () => this.loading.delete(wide),
        () => this.loading.delete(wide),
      );
    }
    // The snapshot this query loaded, never an older one.
    const { snap } = await load;
    if (snap) return pick(snap.rows.values());
    const page = await this.q(async () => {
      const s =
        prefix === ""
          ? stmt(this.db, RANGE_ALL).bind(after, now, n + 1)
          : stmt(this.db, RANGE).bind(
              prefix,
              prefixEnd(prefix),
              after,
              now,
              n + 1,
            );
      return (await s.all<Row>()).results;
    });
    for (const r of page) this.rows.set(r.key, { r, at: Date.now() });
    return { rows: page.slice(0, n), more: page.length > n };
  }

  async list(opt?: ListOpt): Promise<ListResult> {
    const limit = clampLimit(opt?.limit);
    const after = opt?.cursor ? decodeCursor(opt.cursor) : "";
    const { rows, more } = await this.listRows(opt?.prefix ?? "", after, limit);
    return listResult(rows.map(toListKey), more);
  }
}

// ---------------------------------------------------------------- dual

/**
 * Writes and deletes to D1 and KV; get from D1, else KV; list merges both by
 * key, D1 winning. D1 decides whenever it holds a row: a dead one (expired
 * or deleted) hides KV's copy. KV lists can't start after a key, so a dual
 * list walks KV's pages from the start of the prefix to its cursor (a
 * user's grants and tokens: one page), DUAL_LIST_KV_PAGES at most (past it,
 * DualListTooLongError, never an unbounded walk or a retryable 429). Writes check
 * the markers first (checkMarkers: leaving d1 is refused).
 */
export class DualKvStore extends StoreBase {
  constructor(
    private readonly d1: D1KvStore,
    private readonly kv: KVNamespace,
    private readonly env?: Env,
    private readonly verifyKvOnLive = false,
  ) {
    super();
    bindings.set(this, kv);
  }

  async get(key: string, opt?: GetOpt): Promise<unknown> {
    const t = typeOf(opt);
    const now = nowS();
    const r = await this.d1.row(key);
    if (r) {
      if (!live(r, now)) return null;
      if (!this.verifyKvOnLive) return decode(r.value, t);
      // #3895 memory recheck in dual mode: NEVER short-circuit on a live D1
      // row; verify the grant/token is live and unrevoked/unexpired in KV too.
      const kvVal = await this.kv.get(key, "text");
      if (kvVal === null || !liveJson(kvVal, now) || !liveJson(r.value, now)) {
        return null;
      }
      return decode(r.value, t);
    }
    const kvVal = await this.kv.get(key, "text");
    if (this.verifyKvOnLive && (kvVal === null || !liveJson(kvVal, now))) {
      return null;
    }
    return decode(kvVal, t);
  }

  async put(key: string, value: unknown, opt?: PutOpt): Promise<void> {
    if (this.env) await checkMarkers(this.env, "dual");
    await settleOAuthBranches([
      this.d1.put(key, value, opt),
      this.kv.put(key, value as string, opt as KVNamespacePutOptions),
    ]);
    appliedPut(this, key, takeAppliedPut(this.d1, key));
  }

  async delete(key: string, proof?: DeleteWitness): Promise<void> {
    if (this.env) await checkMarkers(this.env, "dual");
    // The authoritative conditional tombstone must finish before a physical KV
    // delete: a protected no-start cannot race a KV branch already in flight.
    await this.d1.delete(key, proof);
    await this.kv.delete(key);
  }

  async list(opt?: ListOpt): Promise<ListResult> {
    const limit = clampLimit(opt?.limit);
    const prefix = opt?.prefix ?? "";
    const after = opt?.cursor ? decodeCursor(opt.cursor) : "";
    const [d1, kv] = await Promise.all([
      this.d1.listRows(prefix, after, limit),
      this.kvAfter(prefix, after, limit),
    ]);
    const merged = new Map<string, ListKey>();
    const d1Keys = new Set(d1.rows.map((r) => r.key));
    const kvOnly = kv.keys.filter((k) => !d1Keys.has(k.name));
    // D1 decides a KV-only key it holds a row for (dead: dropped).
    const known = await this.d1.rowsFor(kvOnly.map((k) => k.name));
    const now = nowS();
    for (const k of kvOnly) {
      const r = known.get(k.name);
      if (!r) merged.set(k.name, k);
      else if (live(r, now)) merged.set(k.name, toListKey(r));
    }
    for (const r of d1.rows) merged.set(r.key, toListKey(r));
    const all = [...merged.values()].sort((a, b) => keyCompare(a.name, b.name));
    return listResult(
      all.slice(0, limit),
      all.length > limit || d1.more || kv.more,
    );
  }

  /**
   * Up to `n` KV keys under `prefix` after `after`, in key order, within
   * DUAL_LIST_KV_PAGES KV lists; past them, DualListTooLongError (a retry
   * fails the same, so never the KV 429 the library retries).
   */
  private async kvAfter(
    prefix: string,
    after: string,
    n: number,
  ): Promise<{ keys: ListKey[]; more: boolean }> {
    const out: ListKey[] = [];
    let cursor: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= DUAL_LIST_KV_PAGES)
        throw new DualListTooLongError(
          `oauth_kv dual list: the KV walk passed ${DUAL_LIST_KV_PAGES} pages`,
        );
      const r = await this.kv.list({
        prefix,
        limit: MAX_LIST_LIMIT,
        ...(cursor ? { cursor } : {}),
      });
      for (const k of r.keys)
        if (keyCompare(k.name, after) > 0)
          out.push({
            name: k.name,
            ...(k.expiration !== undefined ? { expiration: k.expiration } : {}),
            ...(k.metadata !== undefined ? { metadata: k.metadata } : {}),
          });
      if (out.length > n) return { keys: out.slice(0, n), more: true };
      if (r.list_complete) return { keys: out, more: false };
      cursor = r.cursor;
    }
  }
}

// ---------------------------------------------------------------- kv

/**
 * kv mode: KV decides every read. Each write also keeps D1 from contradicting
 * KV, so a later dual run, or a dual isolate overlapping this one, never
 * serves a stale row or revives a revoked grant: a put drops D1's row (the
 * value lives in KV only), and a delete tombstones the key in D1 (held or
 * not: a dual isolate's put may land its D1 half later), before KV's
 * delete. Both batch like D1KvStore's deletes and map D1 overload like
 * every store query. Every operation, reads included (KV after d1 still
 * holds grants revoked since), checks the markers first, once per isolate
 * (checkMarkers: leaving d1 is refused); a request that never touches the
 * store never touches D1.
 */
class KvModeStore extends StoreBase {
  private readonly d1: D1KvStore;
  constructor(
    private readonly kv: KVNamespace,
    private readonly env: Env,
  ) {
    super();
    bindings.set(this, kv);
    this.d1 = new D1KvStore(env.DB);
  }
  async get(key: string, opt?: GetOpt) {
    await checkMarkers(this.env, "kv");
    // return await: a KV rejection is handled at once (workerd reports one
    // adopted a job later as unhandled).
    return await this.kv.get(key, opt as "text");
  }
  async put(key: string, value: string, opt?: KVNamespacePutOptions) {
    await checkMarkers(this.env, "kv");
    await this.d1.drop(key);
    await this.kv.put(key, value, opt);
    appliedPut(this, key, true);
  }
  async delete(key: string, proof?: DeleteWitness) {
    await checkMarkers(this.env, "kv");
    await this.d1.delete(key, proof);
    return await this.kv.delete(key);
  }
  async list(opt?: KVNamespaceListOptions) {
    await checkMarkers(this.env, "kv");
    return await this.kv.list(opt);
  }
}

// ---------------------------------------------------------------- markers

/** settings: when a full KV -> D1 copy last completed (epoch ms). */
export const BACKFILLED_KEY = "oauth_store_backfilled";
/** settings: when this install first served in d1 mode (epoch ms). */
export const KV_WRITES_OFF_KEY = "oauth_kv_writes_off_since";
/**
 * settings: the KV -> D1 copy's generation (a random id), carried in its
 * cursor. Each fresh pass mints one; kv retires it, so a cursor from before
 * a kv run restarts the pass instead of completing it.
 */
export const COPY_GEN_KEY = "oauth_store_copy_gen";

const AUTHORITY_STATE_KEY = "oauth_store_authority_state";
const MARKERS = "select key, value from settings where key in (?, ?, ?, ?)";
type AuthorityState = {
  v: 1;
  mode: OAuthStoreMode;
  rollback: boolean;
  generation: string | null;
};
function parseAuthorityState(raw: string | null): AuthorityState {
  if (raw === null)
    throw new OAuthStoreMarkersError(
      "OAuth store authority is missing. Retry the owned work.",
    );
  const s = JSON.parse(raw) as AuthorityState;
  if (
    !s ||
    Object.keys(s).sort().join(",") !== "generation,mode,rollback,v" ||
    s.v !== 1 ||
    !["kv", "dual", "d1"].includes(s.mode) ||
    typeof s.rollback !== "boolean" ||
    (s.generation !== null &&
      (typeof s.generation !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(s.generation)))
  )
    throw new OAuthStoreMarkersError(
      "OAuth store authority is unknown; it was retained.",
    );
  return s;
}

/**
 * The markers' state; `off` is KV_WRITES_OFF's stamp (epoch ms), `gen` the
 * copy's generation (COPY_GEN_KEY).
 */
type Markers = { backfilled: boolean; off: number | null; gen: string | null };

async function readMarkerSnapshot(db: D1Database) {
  const got = await stmt(db, MARKERS)
    .bind(BACKFILLED_KEY, KV_WRITES_OFF_KEY, COPY_GEN_KEY, AUTHORITY_STATE_KEY)
    .all<{ key: string; value: string }>();
  const m = new Map(got.results.map((r) => [r.key, r.value]));
  const off = Number(m.get(KV_WRITES_OFF_KEY));
  const markers: Markers = {
    backfilled: m.has(BACKFILLED_KEY),
    off: m.has(KV_WRITES_OFF_KEY) && Number.isFinite(off) ? off : null,
    gen: m.get(COPY_GEN_KEY) ?? null,
  };
  return {
    markers,
    authority: m.get(AUTHORITY_STATE_KEY) ?? null,
    raw: [BACKFILLED_KEY, KV_WRITES_OFF_KEY, COPY_GEN_KEY].map(
      (k) => m.get(k) ?? null,
    ),
  };
}
async function readMarkers(db: D1Database): Promise<Markers> {
  return (await readMarkerSnapshot(db)).markers;
}

const rollbackOn = (env: Pick<Env, "OAUTH_STORE_ROLLBACK">) =>
  env.OAUTH_STORE_ROLLBACK?.trim() === "1";

/** Pure canonical validity check, also used with a scanner's fresh markers. */
function validateMarkers(
  env: Env,
  mode: OAuthStoreMode,
  rollback: boolean,
  m: Markers,
): void {
  if (mode !== "d1" && m.off !== null && !rollback)
    throw new OAuthStoreMarkersError(
      `OAUTH_STORE=${mode} is refused: this install has served in d1 mode since ${new Date(m.off).toISOString()}, so KV is stale. Set OAUTH_STORE back to d1, or roll back with OAUTH_STORE_ROLLBACK=1 after emptying the OAuth keys from KV (every agent reconnects).`,
    );
  // A wrapped d1 store is always truthy; only its raw binding says whether
  // there are KV values that require a completed copy before first serve.
  if (mode === "d1" && rawKv(env.OAUTH_KV) && !m.backfilled && m.off === null)
    throw new OAuthStoreMarkersError(
      "OAUTH_STORE=d1 is refused: no complete KV -> D1 copy is recorded. Serve with OAUTH_STORE=dual, run the copy to completion, then switch to d1.",
    );
}

/**
 * Reads the markers, refuses leaving d1, then writes what `mode` changes:
 * - kv or dual while KV_WRITES_OFF is set: OAuthStoreConfigError (503
 *   oauth_store_misconfigured) unless OAUTH_STORE_ROLLBACK=1, which clears
 *   the stamp. The stamp is read before any write, so no write of this
 *   mode clears it first.
 * - d1 with OAUTH_KV bound, without BACKFILLED and before any d1 serve
 *   (KV_WRITES_OFF unset): OAuthStoreConfigError (503), so kv -> d1 can't
 *   skip dual and the copy. With no binding there is nothing to copy (a
 *   fresh install provisioned straight into d1): d1 serves, and BACKFILLED
 *   stays unset. Once KV_WRITES_OFF is set, binding KV later still serves;
 * - d1 stamps KV_WRITES_OFF unless set (STAMP: only ever earlier);
 * - kv clears BACKFILLED and retires the copy's generation (COPY_GEN_KEY):
 *   D1 misses KV's new keys from here, so going forward again needs a
 *   fresh copy, and a pass begun before this run restarts.
 * One read, and a write only when something changes.
 */
async function syncMarkers(
  env: Env,
  mode: OAuthStoreMode,
  rollback: boolean,
  requestGeneration: number,
): Promise<void> {
  const db = env.DB,
    snapshot = await readMarkerSnapshot(db),
    m = snapshot.markers;
  validateMarkers(env, mode, rollback, m);
  const old =
    snapshot.authority === null
      ? null
      : parseAuthorityState(snapshot.authority);
  const clear: string[] = [];
  const stamp = mode === "d1" && m.off === null;
  if (mode !== "d1") {
    if (m.off !== null) clear.push(KV_WRITES_OFF_KEY);
    if (mode === "kv" && m.backfilled) clear.push(BACKFILLED_KEY);
    if (mode === "kv" && m.gen !== null) clear.push(COPY_GEN_KEY);
  }
  const transition =
    old !== null && (old.mode !== mode || old.rollback !== rollback);
  // An already-d1 isolate can have missed another isolate's off stamp.
  // Keep the original minimum-stamp merge in that same authority; all other
  // transitions still compare the complete observed marker snapshot.
  const mergeStamp = stamp && old !== null && !transition;
  if (old && !transition && !stamp && clear.length === 0) return;
  // A pristine unchanged legacy baseline retains its three-field identity.
  // Every actual mode/rollback/marker transition receives a fresh generation;
  // returning to old config can therefore never revive its receipt identity.
  const next: AuthorityState = {
    v: 1,
    mode,
    rollback,
    generation:
      transition || (stamp && !mergeStamp) || clear.length > 0
        ? crypto.randomUUID()
        : (old?.generation ?? null),
  };
  const value = JSON.stringify(next);
  const observed = `((? is null and not exists(select 1 from settings where key=?)) or exists(select 1 from settings where key=? and value=?))
    and (select value from settings where key=?) is ? and ((select value from settings where key=?) is ? or ?) and (select value from settings where key=?) is ?`;
  const observedArgs = [
    snapshot.authority,
    AUTHORITY_STATE_KEY,
    AUTHORITY_STATE_KEY,
    snapshot.authority,
    BACKFILLED_KEY,
    snapshot.raw[0],
    KV_WRITES_OFF_KEY,
    snapshot.raw[1],
    mergeStamp ? 1 : 0,
    COPY_GEN_KEY,
    snapshot.raw[2],
  ];
  // Materialize the authority CAS before either row changes. Its authority
  // row is never written from a stale snapshot. The monotonic d1 off stamp
  // must still land after a concurrent non-rollback mode check (#3978), so
  // an already-settled dual cache cannot hide a later d1 transition. A newer
  // explicit rollback authority blocks this stamp. Both remain ONE physical
  // statement; all receipt effects still validate fresh exact authority.
  const writes = [
    stamp
      ? db
          .prepare(`with observed(ok) as materialized(select ${observed}),
      entries(key,value) as(values(?,?),(?,?))
      insert into settings(key,value) select key,value from entries,observed
      where ok or (key=? and exists(select 1 from settings a where a.key=?
        and case when json_valid(a.value) then json_extract(a.value,'$.v')=1
          and json_extract(a.value,'$.mode') in ('kv','dual','d1')
          and json_extract(a.value,'$.rollback')=0 else 0 end))
      on conflict(key) do update set value=excluded.value where
      (excluded.key=? and settings.value is ?) or
      (excluded.key=? and cast(excluded.value as integer)<cast(settings.value as integer))`)
          .bind(
            ...observedArgs,
            AUTHORITY_STATE_KEY,
            value,
            KV_WRITES_OFF_KEY,
            String(Date.now()),
            KV_WRITES_OFF_KEY,
            AUTHORITY_STATE_KEY,
            AUTHORITY_STATE_KEY,
            snapshot.authority,
            KV_WRITES_OFF_KEY,
          )
      : db
          .prepare(`insert into settings(key,value) select ?,? where ${observed}
      on conflict(key) do update set value=excluded.value where settings.value is ?`)
          .bind(
            AUTHORITY_STATE_KEY,
            value,
            ...observedArgs,
            snapshot.authority,
          ),
  ];
  if (clear.length)
    writes.push(
      db
        .prepare(
          "delete from settings where key in (select value from json_each(?)) and changes()=1",
        )
        .bind(JSON.stringify(clear)),
    );
  // One real DELETE covers only the fixed canonical marker keys. No hidden
  // batch members: cold snapshot3 + at most2 members + fresh read3 <=8.
  const out = await db.batch(writes);
  // A later local mode transition can supersede this snapshot while it was
  // in flight. It owns the cache generation; this zero-write completion must
  // neither overwrite that cache nor claim receipt authority. Every receipt
  // still obtains a fresh exact authority snapshot before any owned effect.
  const current = requested.get(db);
  if (
    out.every((part) => part.meta.changes === 0) &&
    current &&
    current.gen !== requestGeneration
  )
    return;
  if (
    (stamp
      ? ![1, 2].includes(out[0]?.meta.changes ?? 0)
      : out[0]?.meta.changes !== 1) ||
    (clear.length > 0 && out[1]?.meta.changes !== clear.length)
  )
    throw new OAuthStoreMarkersError(
      "OAuth store authority changed. Retry the owned work.",
    );
}

/** This isolate's marker check per database (a refusal is not kept). */
let synced = new WeakMap<
  D1Database,
  { mode: OAuthStoreMode; rollback: boolean }
>();

/** Latest mode/rollback transition per database, guarding out-of-order completions. */
let requested = new WeakMap<
  D1Database,
  { mode: OAuthStoreMode; rollback: boolean; gen: number }
>();

/**
 * syncMarkers once per isolate, mode and override; a refusal or an error is
 * retried by the next call.
 */
async function checkMarkers(env: Env, mode: OAuthStoreMode): Promise<void> {
  const rollback = rollbackOn(env);
  const hit = synced.get(env.DB);
  if (hit && hit.mode === mode && hit.rollback === rollback) return;
  const prev = requested.get(env.DB);
  let gen: number;
  if (!prev || prev.mode !== mode || prev.rollback !== rollback) {
    synced.delete(env.DB);
    gen = (prev?.gen ?? 0) + 1;
    requested.set(env.DB, { mode, rollback, gen });
  } else {
    gen = prev.gen;
  }
  try {
    await syncMarkers(env, mode, rollback, gen);
  } catch (err) {
    const cur = requested.get(env.DB);
    if (cur?.gen !== gen) {
      synced.delete(env.DB);
      if (cur) requested.set(env.DB, { ...cur, gen: cur.gen + 1 });
    }
    throw err;
  }
  const cur = requested.get(env.DB);
  if (cur?.gen === gen) {
    synced.set(env.DB, { mode, rollback });
  } else {
    synced.delete(env.DB);
    if (cur) requested.set(env.DB, { ...cur, gen: cur.gen + 1 });
  }
}

/** Tests: forget which markers this isolate checked. */
export function resetOAuthStoreMarkers(): void {
  synced = new WeakMap();
  requested = new WeakMap();
}

/**
 * Every app-host request except /healthz: dual and d1 check the markers,
 * once per isolate and mode (checkMarkers; d1: "the first time the install
 * serves in d1 mode"). kv checks them lazily, before its first store
 * operation (KvModeStore), so a kv request that never touches the store
 * (/skill.md, a D1 quota error page) never touches D1. Throws
 * OAuthStoreConfigError on a bad mode, a missing binding, or dual after d1
 * without the override.
 */
export async function syncStoreMarkers(
  env: Env,
  options: { fresh: boolean } = { fresh: false },
): Promise<void> {
  if (
    Object.keys(options).join(",") !== "fresh" ||
    typeof options.fresh !== "boolean"
  )
    throw new TypeError("invalid OAuth marker check");
  const mode = checkedStoreMode(env);
  // The mutation entry starts a new request, never an old cached authority.
  // Static GETs keep the existing lazy KV behavior. Maintenance stages use
  // their unchanged bounded cold check, not this HTTP-only refresh.
  if (options.fresh) synced.delete(env.DB);
  if (mode === "kv" && !options.fresh) return;
  await checkMarkers(env, mode);
}

export type OAuthStoreHealth = {
  mode: OAuthStoreMode;
  backfilled: boolean;
  kvWritesOffSince: number | null;
};

/**
 * /healthz's oauthStore: reads the markers (one query), writes nothing.
 * kvWritesOffSince is the stamp in any mode (set in kv or dual: refused, or
 * an override not yet applied). Null when D1 can't be read, never a 500.
 * Throws OAuthStoreConfigError on a bad mode or a missing binding.
 */
export async function oauthStoreHealth(
  env: Env,
): Promise<OAuthStoreHealth | null> {
  const mode = checkedStoreMode(env);
  try {
    const m = await readMarkers(env.DB);
    return { mode, backfilled: m.backfilled, kvWritesOffSince: m.off };
  } catch (e) {
    logWarn("oauth_store_health_unread", e);
    return null;
  }
}

// ---------------------------------------------------------------- sweep

/** Rows deleted per statement. */
const SWEEP_BATCH = 1000;
/**
 * The sweep's own slot in the nightly cron's D1 budget (50 queries per
 * invocation on Workers Free, shared by every nightly task): at most this
 * many statements, SWEEP_BATCH rows each.
 */
export const OAUTH_SWEEP_QUERIES = 5;
/** How long a deleted key's tombstone outlives it in d1 (the backfill window). */
export const TOMBSTONE_DAYS = 30;
/**
 * kv: how long a tombstone outlives its key. Longer than any deploy overlap
 * (a dual isolate still running beside kv ones) and KV's edge caches, after
 * which KV's own delete decides.
 */
export const TOMBSTONE_KV_DAYS = 1;
/** d1 and kv: expired rows and tombstones older than the mode's cutoff. */
const SWEEP = `delete from oauth_kv where key in (select key from oauth_kv where expires_at is not null and ((expires_at >= 0 and expires_at <= ?) or (expires_at < 0 and expires_at >= ?)) and not (${retainedRefreshPinSQL("oauth_kv.key")}) limit ?)`;
/** dual: expired rows only; tombstones stay. */
const SWEEP_EXPIRED = `delete from oauth_kv where key in (select key from oauth_kv where expires_at >= 0 and expires_at <= ? and not (${retainedRefreshPinSQL("oauth_kv.key")}) limit ?)`;

/**
 * Nightly: deletes rows past expires_at (reads already treat them as
 * missing), SWEEP_BATCH per statement, at most OAUTH_SWEEP_QUERIES
 * statements. Every mode: a table left by dual or d1 still drains.
 * Tombstones go after TOMBSTONE_DAYS in d1 (leaving d1 is refused) and
 * TOMBSTONE_KV_DAYS in kv (by then KV's own delete decides); never in dual,
 * where a tombstone is what keeps KV's copy of a revoked key dead (a later
 * read, the copy). Returns the rows deleted.
 */
export async function sweepOAuthStore(
  env: Env,
  now: number,
  maxQueries = OAUTH_SWEEP_QUERIES,
): Promise<number> {
  const at = Math.floor(now / 1000);
  const mode = parseOAuthStoreMode(env.OAUTH_STORE);
  const days =
    mode === "d1" ? TOMBSTONE_DAYS : mode === "kv" ? TOMBSTONE_KV_DAYS : null;
  const tombCutoff = days === null ? null : at - days * 86_400;
  let total = 0;
  for (let i = 0; i < maxQueries; i++) {
    const r = await (tombCutoff !== null
      ? stmt(env.DB, SWEEP).bind(at, -tombCutoff, SWEEP_BATCH)
      : stmt(env.DB, SWEEP_EXPIRED).bind(at, SWEEP_BATCH)
    ).run();
    const n = r.meta.changes ?? 0;
    total += n;
    if (n < SWEEP_BATCH) break;
  }
  return total;
}

// ---------------------------------------------------------------- copy

export type CopyCounts = {
  /** Keys KV listed in this invocation. */
  kvKeys: number;
  /** Rows inserted into D1 (keys D1 already held are left as they are). */
  copied: number;
  /** Keys expiring within MIN_COPY_TTL_S, or gone before their read. */
  skippedExpiring: number;
  /** Live oauth_kv rows after the final page; null before it. */
  d1Rows: number | null;
  /** Pass to the next call; null: the pass is complete (backfilled set). */
  nextCursor: string | null;
  /**
   * The cursor passed in was from a retired generation (a kv run since, or
   * none was recorded): this call started the pass over.
   */
  restarted: boolean;
};

/** KV's minimum TTL: a key closer to expiry than this is not copied. */
const MIN_COPY_TTL_S = 60;
/**
 * Keys per invocation: one KV list and up to this many KV gets (KV allows
 * 1,000 operations per invocation).
 */
export const COPY_PAGE = 800;
/** KV reads in flight, and rows per D1 insert (by count, then size). */
const COPY_CHUNK = 50;
const COPY_CHUNK_CHARS = 512_000;
/**
 * Rows for a JSON array of [key, value, expires_at, metadata]: one
 * statement per chunk, so a page costs COPY_PAGE / COPY_CHUNK D1 queries at
 * most (D1 allows 50 per invocation on Workers Free).
 */
const COPY = `insert into oauth_kv (key, value, expires_at, metadata) select json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]') from json_each(?) where not (${retainedRefreshPinSQL("json_extract(json_each.value,'$[0]')")}) on conflict(key) do nothing`;
const COUNT_LIVE =
  "select count(*) as n from oauth_kv where expires_at is null or expires_at > ?";
/** Only while the pass's generation is current (no kv run retired it). */
const MARK_BACKFILLED =
  "insert into settings (key, value) select ?, ? where exists (select 1 from settings where key = ? and value = ?) on conflict(key) do update set value = excluded.value";
const GEN = "select value from settings where key = ?";
const SET_GEN =
  "insert into settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value";

/** The copy's cursor: `<generation>.<KV cursor>` (empty: the pass's start). */
const copyCursor = (gen: string, kvCursor: string) => `${gen}.${kvCursor}`;
function parseCopyCursor(c: string): { gen: string; kv: string } | null {
  const i = c.indexOf(".");
  return i > 0 ? { gen: c.slice(0, i), kv: c.slice(i + 1) } : null;
}

/**
 * The backfill's core (Platform's job calls it), in dual mode only: one KV
 * page per call (COPY_PAGE keys, within KV's and D1's per-invocation
 * limits), resumed from `cursor` (the previous call's nextCursor). Inserts
 * every key into D1 with its original expiry and metadata, never
 * overwriting a row D1 already holds (a newer dual write, or a deleted
 * key's tombstone). Idempotent: a rerun copies only what is missing. The
 * call that completes the pass (nextCursor null) records BACKFILLED_KEY,
 * only while the pass's generation (COPY_GEN_KEY, in the cursor) is
 * current: a kv run retires it, and the pass then restarts from the top
 * (`restarted`) rather than completing over keys D1 missed.
 * Refused in kv mode (D1 misses KV's writes there), in d1 mode (KV is
 * stale: a copy could revive what d1 deleted), both OAuthStoreConfigError,
 * and in dual after d1 without the override (checkMarkers:
 * OAuthStoreMarkersError). `env` may carry this install's store (oauthEnv):
 * the copy reads the KV binding under it. Never logs or returns keys or values.
 * Runbook: start at least 60 s after dual is fully rolled out (KV's edge
 * caches and every kv isolate gone), so no kv write lands behind the copy.
 */
export async function copyKvToD1(
  env: Env,
  opt: { cursor?: string | null; now?: number } = {},
): Promise<CopyCounts> {
  const now = opt.now ?? Date.now();
  const mode = oauthStoreMode(env);
  // Its gets retry on a storage failure (db/retry.ts); its list doesn't.
  const kv = retryingKv(rawKv(env.OAUTH_KV));
  if (mode !== "dual" || !kv)
    throw new OAuthStoreConfigError(
      "the KV -> D1 copy runs only with OAUTH_STORE=dual and OAUTH_KV bound",
    );
  await checkMarkers(env, "dual");
  const db = env.DB;
  const at = Math.floor(now / 1000);
  let copied = 0;
  let skippedExpiring = 0;
  // A cursor resumes only its own generation; a new pass (no cursor, or a
  // cursor kv retired) mints a new one.
  const given = opt.cursor ? parseCopyCursor(opt.cursor) : null;
  const current = given
    ? ((await stmt(db, GEN).bind(COPY_GEN_KEY).first<{ value: string }>())
        ?.value ?? null)
    : null;
  const resume = given !== null && given.gen === current;
  let gen = current as string;
  if (!resume) {
    gen = crypto.randomUUID();
    await stmt(db, SET_GEN).bind(COPY_GEN_KEY, gen).run();
  }
  const kvCursor = resume ? given.kv : "";
  const page = await kv.list({
    limit: COPY_PAGE,
    ...(kvCursor ? { cursor: kvCursor } : {}),
  });
  const todo = page.keys.filter(
    (k) => k.expiration === undefined || k.expiration - at >= MIN_COPY_TTL_S,
  );
  skippedExpiring += page.keys.length - todo.length;
  const inserts: D1PreparedStatement[] = [];
  let rows: unknown[] = [];
  let chars = 0;
  const flushRows = () => {
    if (rows.length === 0) return;
    inserts.push(stmt(db, COPY).bind(JSON.stringify(rows)));
    rows = [];
    chars = 0;
  };
  for (let i = 0; i < todo.length; i += COPY_CHUNK) {
    const chunk = todo.slice(i, i + COPY_CHUNK);
    const values = await Promise.all(chunk.map((k) => kv.get(k.name, "text")));
    chunk.forEach((k, j) => {
      const v = values[j];
      if (v === null || v === undefined) {
        skippedExpiring++;
        return;
      }
      const row = [
        k.name,
        v,
        k.expiration ?? null,
        k.metadata === undefined || k.metadata === null
          ? null
          : JSON.stringify(k.metadata),
      ];
      const size = k.name.length + v.length + 64;
      if (rows.length >= COPY_CHUNK || chars + size > COPY_CHUNK_CHARS)
        flushRows();
      rows.push(row);
      chars += size;
    });
  }
  flushRows();
  for (const s of inserts) {
    const r = await s.run().catch((e: unknown) => {
      throw mapStoreError(e);
    });
    copied += r.meta.changes ?? 0;
  }
  let nextCursor = page.list_complete ? null : copyCursor(gen, page.cursor);
  let d1Rows: number | null = null;
  if (nextCursor === null) {
    const [count, mark] = await db.batch<{ n: number }>([
      stmt(db, COUNT_LIVE).bind(at),
      stmt(db, MARK_BACKFILLED).bind(
        BACKFILLED_KEY,
        String(now),
        COPY_GEN_KEY,
        gen,
      ),
    ]);
    // A kv run retired this pass while it ran: not complete; the cursor's
    // generation is gone, so the next call starts over.
    if ((mark?.meta.changes ?? 0) === 0) nextCursor = copyCursor(gen, "");
    else d1Rows = count?.results[0]?.n ?? 0;
  }
  return {
    kvKeys: page.keys.length,
    copied,
    skippedExpiring,
    d1Rows,
    nextCursor,
    restarted: !!opt.cursor && !resume,
  };
}
