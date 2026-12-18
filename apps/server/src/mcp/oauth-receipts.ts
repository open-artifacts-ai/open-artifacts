import type {
  ApprovedConsent,
  CompleteAuthorizationOptions,
  OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { type Member, newId, RoleSchema } from "@oa/shared";
import {
  canConnect,
  grantCleanupCutoffAllowed,
  grantCleanupCutoffCaptureSQL,
  identityResetCleanupTargetAllowed,
  type PostCutoffGrantCleanupPurpose,
} from "../auth/agents.js";
import { configuredOwnerEmail, contactIdSql } from "../billing/contact.js";
import { CHECK_KEY, PLAN_KEY } from "../billing/plan.js";
import { withRetries } from "../db/retry.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import type { GrantIdentity } from "../services/agent-usage.js";
import { audit, auditText, userActor } from "../services/audit.js";
import { expireBusRoleProposalsOf } from "../services/bus.js";
import {
  type MaintenanceCensus,
  type MaintenanceReservation,
  maintenanceCensus,
  maintenanceFailed,
  maintenanceUnit,
  reserveMaintenanceUnit,
} from "../services/maintenance-budget.js";
import { getUserWithEpoch } from "../services/users.js";
import { lookupUserGrant, oauthApi, oauthRequestEnv } from "./oauth-api.js";
import {
  captureProducer,
  groupRetirementReference,
  type IncomingProducer,
  type ProducerFamily,
  positiveRefreshProducer,
  producerFamily,
  producerKind,
  producerRootKey,
  REFRESH_PRODUCER_CERTIFICATE_SQL,
  validIncomingProducer,
} from "./oauth-producer-family.js";
import { parseRefreshPin } from "./oauth-refresh-fences.js";
import {
  invalidatePinnedGrant,
  parseRefreshInvalidation,
} from "./oauth-refresh-invalidation.js";
import {
  admitOriginalRefresh,
  advanceSelectedRefresh,
  collectRefreshWriter,
  finishOriginalRefresh,
  type OriginalRefresh,
  positiveRefreshEffect,
  refreshClosingFrame,
  refreshCollectionEvidence,
  refreshPinKey,
  releaseIncompatibleRefreshControls,
  releaseQuiescentRefreshControls,
  releaseRecoveredRefreshRequest,
} from "./oauth-refresh-runtime.js";
import {
  refreshCloseParentGuard,
  refreshExistingSealGuard,
  refreshRecoverySelector,
} from "./oauth-refresh-sql.js";
import type { RefreshGroup } from "./oauth-refresh-state.js";
import {
  parseRefreshGroup,
  parseRefreshWriter,
  type RefreshWriter,
} from "./oauth-refresh-state.js";
import {
  type AuthorizationStoreOutcome,
  assertOAuthWriterMutation,
  assertRawAuthorizationBindings,
  captureAuthorizationStoreOutcome,
  captureClientRetirementOutcome,
  captureOAuthWriterOutcome,
  drainOAuthEffects,
  finishAuthorizationStoreOutcome,
  finishOAuthWriterOutcome,
  type OAuthEnv,
  type OAuthWriterMutation,
  oauthCleanupCopySuccessor,
  oauthEffectsFailure,
  oauthEnv,
  oauthStoreAuthority,
} from "./oauth-store.js";

// Canonical receipt helpers recognize both issuer resources for exact existing
// selector identities, including cleanup while Memory is disabled. This is not
// mint authority: HTTP consent and token entry retain the runtime flag gate,
// and the original receipt/current user/control guards authorize every effect.
// These records are not expiring leases: an unknown write retains its owner.
const receiptBrand: unique symbol = Symbol("authorization receipt");
export type AuthorizationReceipt = { readonly [receiptBrand]: true };
type Phase =
  | "admitted"
  | "writing"
  | "provider"
  | "committed"
  | "aborted"
  | "unknown";
type RecordValue = {
  v: 1;
  owner: string;
  phase: Phase;
  userId: string;
  clientId: string;
  userGeneration: string;
  clientGeneration: string;
  authority: string;
  auditId: string;
  requestDigest?: string;
  /** Claimed atomically on both controls before any provider-writing state. */
  producer?: true;
  producerClaim?: string;
  queued?: true;
  grantId?: string;
  clientName?: string;
  lastDefinitivePhase?: Exclude<Phase, "unknown">;
  recoveryTag?: string;
  resumeTag?: string;
  operation?: AuthorizationOperation;
};
type AuthorizationOperation = {
  v: 2;
  kind: "authorization";
  grantId: string;
  manifest: string;
  count: number;
  digest: string;
  requestDigest: string;
  selectorDigest: string;
  stage: "building" | "prepared" | "minting" | "issued" | "provider-returned";
  execution?: "detached" | "effects";
  cleanup?: {
    v: 1;
    step: "member" | "token-page" | "grant-delete";
    after: string | null;
    completed: number;
    grantId: string | null;
    index: number;
    cursor: string | null;
  };
};
type Selector = Awaited<
  ReturnType<OAuthHelpers["describeAuthorizationReplacement"]>
>;
type Manifest = {
  v: 1;
  owner: string;
  userGeneration: string;
  clientGeneration: string;
  authority: string;
  requestDigest: string;
  selector: Selector;
  grantId: string;
  phase: "building" | "scan" | "ready";
  pages: number;
  count: number;
  digest: string;
  cursor: string | null;
  remaining: number;
};
type AuthorizationEffect = {
  v: 1;
  kind: "new-grant-put" | "replacement-token-page" | "replacement-grant-delete";
  grantId: string;
  index: number;
  tokenIds: string[];
  cursor: string | null;
  nextCursor: string | null;
  phase: "scan" | "pending" | "definite";
};
type EffectScope = {
  effect: AuthorizationEffect;
  key: string;
  value: string;
  reservation?: MaintenanceReservation;
  evidence?: AuthorizationStoreOutcome;
};
type Receipt = {
  env: OAuthEnv;
  api: OAuthHelpers;
  key: string;
  userKey: string;
  clientKey: string;
  request: string;
  record: RecordValue;
  value: string;
  possibleValues: Set<string>;
  busy: boolean;
  uncertain: boolean;
  route?: { DB?: D1Database };
  effect?: EffectScope;
  manifest?: { key: string; value: string; header: Manifest };
  metadataHold?: MaintenanceReservation;
  manifestAfter?: string;
  manifestReturned?: number;
  replacementsDone?: number;
  detached?: boolean;
  stageHold?: boolean;
  liveResponse?: { redirectTo: string; grantId: string };
  rawBindings?: Env;
  claimAttempt?: { record: RecordValue; value: string; error?: unknown };
};
const receipts = new WeakMap<AuthorizationReceipt, Receipt>();
const unavailable = () =>
  new ApiError("storage_unavailable", "Try connecting this agent again.");
const controlKey = (kind: "user" | "client", id: string) =>
  `oauth:control:${kind}:${encodeURIComponent(id)}`;
const handoffReference = (owner: string) => ({
  key: `oauth:receipt-ref:${owner}:handoff`,
  value: JSON.stringify({ v: 1, kind: "handoff", owner }),
});
const proofReferences = (
  record: Pick<RecordValue, "owner" | "clientId" | "auditId">,
  committed?: string,
) => [
  {
    key: `oauth:audit-proof:${record.auditId}`,
    value: JSON.stringify({
      v: 1,
      owner: record.owner,
      ...(committed ? { committed } : {}),
    }),
  },
  {
    key: `oauth:n1-proof:${record.clientId}:${record.owner}`,
    value: JSON.stringify({ v: 1, owner: record.owner }),
  },
];
const INIT_CONTROL =
  "insert into settings(key,value) values (?,?) on conflict(key) do nothing";
const NO_CUTOFF_DEMAND = (user: string) =>
  `not exists(select 1 from settings where key>='oauth:cutoff-demand:'||hex(cast(${user} as blob))||':' and key<'oauth:cutoff-demand:'||hex(cast(${user} as blob))||';')`;
const ADMIT = `insert into settings(key,value)
 select ?1,json_object('v',1,'owner',?2,'phase','admitted',
   'userId',?3,'clientId',?4,'userGeneration',json_extract(u.value,'$.generation'),
   'clientGeneration',json_extract(c.value,'$.generation'),
   'authority',?5,'auditId',?6,'requestDigest',?9)
 from settings u join settings c on c.key=?8
 where u.key=?7 and json_valid(u.value) and json_valid(c.value)
   and json_extract(u.value,'$.v')=1 and json_extract(c.value,'$.v')=1
   and json_type(u.value,'$.generation')='text'
   and json_type(c.value,'$.generation')='text'
   and json_extract(u.value,'$.phase')='open'
   and json_extract(c.value,'$.phase')='open'
   and ${NO_CUTOFF_DEMAND("?3")}
 returning value`;
const OWNED = `exists (select 1 from settings where key=? and value=?)
  and exists (select 1 from settings where key=?
    and json_extract(value,'$.generation')=?
    and json_extract(value,'$.phase') in ('open','closing'))
  and exists (select 1 from settings where key=?
    and json_extract(value,'$.generation')=?
    and json_extract(value,'$.phase') in ('open','closing'))`;
const ownedArgs = (r: Receipt) => [
  r.key,
  r.value,
  r.userKey,
  r.record.userGeneration,
  r.clientKey,
  r.record.clientGeneration,
];
const PRODUCER_TARGETS = `exists(select 1 from settings where key=?
  and json_extract(value,'$.generation')=? and json_extract(value,'$.producer')=?)
  and exists(select 1 from settings where key=?
  and json_extract(value,'$.generation')=? and json_extract(value,'$.producer')=?)`;
const producerArgs = (r: Receipt) => [
  r.userKey,
  r.record.userGeneration,
  r.record.owner,
  r.clientKey,
  r.record.clientGeneration,
  r.record.owner,
];
// The stamp binds the canonical policy read to the claim transaction. These
// are the mutable inputs read by getUserWithEpoch/canConnect, not an alternate
// role-only permission implementation. Static auth/billing configuration is
// the same immutable env for both reads and the subsequent producer.
const PRODUCER_POLICY = `json_array(
  (select json_array(role,status,restricted_manual,restricted_sync,session_epoch,status_changed_at,email)
    from users where id=?1),
  (select value from directory_state where key='sync.state'),
  exists(select 1 from identities where user_id=?1 and provider='google' and directory_bound=1),
  (select value from settings where key='${PLAN_KEY}'),
  (select value from settings where key='${CHECK_KEY}'),
  ${contactIdSql("?2")})`;

/** Both targets or neither; a valid contender remains admitted for retry. */
export async function claimAuthorizationProducer(
  receipt: AuthorizationReceipt,
) {
  const r = owned(receipt);
  if (r.record.phase !== "admitted" || r.record.operation) throw unavailable();
  const hold = reserveMaintenanceUnit(47);
  r.busy = true;
  const previous = r.route?.DB;
  if (hold && r.route) r.route.DB = withRetries({ ...r.env, DB: hold.DB }).DB;
  try {
    await sameAuthority(r);
    const policyArgs = [r.record.userId, configuredOwnerEmail(r.env)];
    const stamp = await r.env.DB.prepare(`select ${PRODUCER_POLICY} as stamp`)
      .bind(...policyArgs)
      .first<string>("stamp");
    const user = await getUserWithEpoch(r.env, r.record.userId);
    if (!stamp || !user || !canConnect(user.user)) {
      // This exact admitted state cannot enter the provider. A failed CAS
      // never authorizes release of a possibly different persisted owner.
      await abortNoEffects(r);
      throw unavailable();
    }
    const next: RecordValue = {
      ...r.record,
      producer: true,
      producerClaim: newId(),
      queued: undefined,
    };
    const value = JSON.stringify(next);
    // The first statement checks both targets. All later statements depend
    // on its exact new root; no transaction can interleave a half-claim.
    const attempt = { record: next, value } as NonNullable<
      Receipt["claimAttempt"]
    >;
    r.claimAttempt = attempt;
    let result: D1Result[];
    try {
      result = await r.env.DB.batch([
        r.env.DB.prepare(`update settings set value=?3 where key=?4 and value=?5
        and (${PRODUCER_POLICY})=?6 and ${NO_CUTOFF_DEMAND("?1")}
        and exists(select 1 from settings where key=?7 and json_extract(value,'$.generation')=?8
          and json_extract(value,'$.phase')='open' and (json_extract(value,'$.producer') is null or json_extract(value,'$.producer')=?9))
        and exists(select 1 from settings where key=?10 and json_extract(value,'$.generation')=?11
          and json_extract(value,'$.phase')='open' and (json_extract(value,'$.producer') is null or json_extract(value,'$.producer')=?9))`).bind(
          ...policyArgs,
          value,
          r.key,
          r.value,
          stamp,
          r.userKey,
          r.record.userGeneration,
          r.record.owner,
          r.clientKey,
          r.record.clientGeneration,
        ),
        ...[r.userKey, r.clientKey].map((key) =>
          r.env.DB.prepare(`update settings set value=json_set(value,'$.producer',?) where key=? and changes()=1
          and exists(select 1 from settings where key=? and value=?)`).bind(
            r.record.owner,
            key,
            r.key,
            value,
          ),
        ),
      ]);
    } catch (error) {
      attempt.error = error;
      r.uncertain = true;
      throw error;
    }
    if (result[0]?.meta.changes !== 1) {
      if (result.slice(1).some((part) => part.meta.changes !== 0))
        throw unavailable();
      const queued: RecordValue = { ...r.record, queued: true };
      const queuedValue = JSON.stringify(queued);
      const saved = await r.env.DB.prepare(
        "update settings set value=? where key=? and value=? and json_extract(value,'$.phase')='admitted' and json_type(value,'$.producer') is null",
      )
        .bind(queuedValue, r.key, r.value)
        .run();
      if (saved.meta.changes !== 1) throw unavailable();
      r.record = queued;
      r.value = queuedValue;
      r.possibleValues = new Set([queuedValue]);
      await closeQueuedRefreshGroup(r);
      return { claimed: false as const, outcome: "queued" as const };
    }
    if (result.slice(1).some((part) => part.meta.changes !== 1))
      throw unavailable();
    r.record = next;
    r.value = value;
    r.possibleValues = new Set([value]);
    return { claimed: true as const, outcome: "claimed" as const };
  } finally {
    if (r.route) r.route.DB = previous;
    r.busy = false;
    hold?.release();
  }
}

/** Positive reconciliation of this original claim attempt, never a mint. */
export async function reconcileAuthorizationProducer(
  receipt: AuthorizationReceipt,
) {
  const r = receipts.get(receipt),
    attempt = r?.claimAttempt;
  if (!r || r.busy || !attempt) throw unavailable();
  const hold = reserveMaintenanceUnit(47),
    previous = r.route?.DB;
  r.busy = true;
  if (hold && r.route) r.route.DB = withRetries({ ...r.env, DB: hold.DB }).DB;
  try {
    await sameAuthority(r);
    const positive =
      await r.env.DB.prepare(`select 1 from settings where key=? and value=?
      and json_extract(value,'$.phase')='admitted' and json_type(value,'$.operation') is null
      and ${PRODUCER_TARGETS}
      and exists(select 1 from settings where key=? and json_extract(value,'$.phase')='open')
      and exists(select 1 from settings where key=? and json_extract(value,'$.phase')='open')`)
        .bind(r.key, attempt.value, ...producerArgs(r), r.userKey, r.clientKey)
        .first();
    if (!positive)
      return {
        claimed: false as const,
        outcome: "pending" as const,
        error: attempt.error,
      };
    const user = await getUserWithEpoch(r.env, r.record.userId);
    if (!user || !canConnect(user.user))
      return {
        claimed: false as const,
        outcome: "pending" as const,
        error: attempt.error,
      };
    r.record = attempt.record;
    r.value = attempt.value;
    r.possibleValues = new Set([attempt.value]);
    r.uncertain = false;
    return { claimed: true as const, outcome: "claimed" as const };
  } finally {
    if (r.route) r.route.DB = previous;
    r.busy = false;
    hold?.release();
  }
}

/**
 * A freshly authenticated, still-approved SAME request can resume only a
 * positively never-producing admission. No secret, response or provider
 * result is reconstructed. The exact CAS invalidates the old live cap before
 * the new one can enter writing; a competing writing CAS makes this lose.
 */
export async function resumeQueuedAuthorizationReceipt(
  env: Env,
  user: Member,
  approved: ApprovedConsent,
): Promise<AuthorizationReceipt> {
  assertRawAuthorizationBindings(env);
  const hold = reserveMaintenanceUnit(47);
  const route: { DB?: D1Database } = {
    ...(hold ? { DB: withRetries({ ...env, DB: hold.DB }).DB } : {}),
  };
  const e = oauthEnv({ ...env, DB: receiptDatabase(env.DB, route) });
  try {
    const { authority } = await oauthStoreAuthority(e);
    const request = JSON.stringify(approved.request),
      digest = await digestText(request);
    const stamp = await e.DB.prepare(`select ${PRODUCER_POLICY} as stamp`)
      .bind(user.id, configuredOwnerEmail(e))
      .first<string>("stamp");
    const current = await getUserWithEpoch(e, user.id);
    if (!stamp || !current || !canConnect(current.user)) throw unavailable();
    const row =
      await e.DB.prepare(`select key,value from settings where key>='oauth:receipt:' and key<'oauth:receipt;'
      and json_valid(value) and json_extract(value,'$.phase')='admitted' and json_type(value,'$.operation') is null
      and json_extract(value,'$.userId')=? and json_extract(value,'$.clientId')=?
      and json_extract(value,'$.requestDigest')=? and json_extract(value,'$.authority')=?
      and (json_extract(value,'$.queued')=1 or json_extract(value,'$.producer')=1) order by key limit 1`)
        .bind(user.id, approved.request.clientId, digest, authority)
        .first<ReceiptRow>();
    if (!row) throw unavailable();
    const record = JSON.parse(row.value) as RecordValue;
    if (
      record.v !== 1 ||
      !canonicalId(record.owner) ||
      row.key !== `oauth:receipt:${record.owner}` ||
      !canonicalId(record.auditId) ||
      !canonicalId(record.userGeneration) ||
      !canonicalId(record.clientGeneration)
    )
      throw unavailable();
    const next: RecordValue = { ...record, resumeTag: newId() },
      value = JSON.stringify(next);
    const userKey = controlKey("user", user.id),
      clientKey = controlKey("client", record.clientId);
    const refs = [handoffReference(record.owner), ...proofReferences(record)];
    const changed =
      await e.DB.prepare(`update settings set value=?4 where key=?5 and value=?6 and (${PRODUCER_POLICY})=?3
      and exists(select 1 from settings where key=?7 and json_extract(value,'$.generation')=?8 and json_extract(value,'$.phase')='open'
        and case when ?12=1 then json_extract(value,'$.producer')=?11 else json_extract(value,'$.producer') is not ?11 end)
      and exists(select 1 from settings where key=?9 and json_extract(value,'$.generation')=?10 and json_extract(value,'$.phase')='open'
        and case when ?12=1 then json_extract(value,'$.producer')=?11 else json_extract(value,'$.producer') is not ?11 end)
      and not exists(select 1 from json_each(?13) j where not exists(select 1 from settings s
        where s.key=json_extract(j.value,'$.key') and s.value=json_extract(j.value,'$.value')))`)
        .bind(
          user.id,
          configuredOwnerEmail(e),
          stamp,
          value,
          row.key,
          row.value,
          userKey,
          record.userGeneration,
          clientKey,
          record.clientGeneration,
          record.owner,
          record.producer ? 1 : 0,
          JSON.stringify(refs),
        )
        .run();
    if (changed.meta.changes !== 1) throw unavailable();
    const cap = Object.freeze({ [receiptBrand]: true as const });
    receipts.set(cap, {
      env: e,
      api: oauthApi(e, true),
      key: row.key,
      userKey,
      clientKey,
      request,
      record: next,
      value,
      possibleValues: new Set([value]),
      busy: false,
      uncertain: false,
      route,
      rawBindings: env,
    });
    return cap;
  } finally {
    route.DB = undefined;
    hold?.release();
  }
}

/** Fixed checker for an already provider-verified grant; not an HTTP reader. */
export async function checkAuthorizationAccess(
  env: Env,
  input: {
    userId: string;
    grantId: string;
    issuedAt: number | undefined;
  },
): Promise<boolean> {
  if (
    !input ||
    Object.keys(input).sort().join(",") !== "grantId,issuedAt,userId" ||
    !canonicalId(input.grantId) ||
    !canonicalId(input.userId)
  )
    return false;
  const current = await getUserWithEpoch(env, input.userId);
  if (
    !current ||
    !canConnect(current.user) ||
    (current.statusChangedAt !== null &&
      !((input.issuedAt ?? 0) > current.statusChangedAt))
  )
    return false;
  const grant = await lookupUserGrant(env, input.userId, input.grantId);
  if (!grant) return false;
  const keys = [
    controlKey("user", input.userId),
    controlKey("client", grant.clientId),
  ];
  const rows = await env.DB.prepare(
    "select key,value from settings where key in (?,?,?)",
  )
    .bind(...keys, refreshPinKey(input.userId, input.grantId))
    .all<ReceiptRow>();
  const pin = rows.results.find(
    (row) => row.key === refreshPinKey(input.userId, input.grantId),
  );
  if (pin) {
    try {
      if (parseRefreshPin(pin.value, pin.key).revoked) return false;
    } catch {
      return false;
    }
  }
  const metadata = grant.metadata as
    | {
        oaUserGeneration?: unknown;
        oaClientGeneration?: unknown;
        oaSessionEpoch?: unknown;
        oaIssuedAt?: unknown;
      }
    | undefined;
  if (
    metadata?.oaUserGeneration !== undefined ||
    metadata?.oaClientGeneration !== undefined
  ) {
    // Issuance-bound server values, not a newly read current epoch supplied
    // as if it had been authenticated by the original token.
    if (
      !Number.isSafeInteger(metadata.oaSessionEpoch) ||
      metadata.oaSessionEpoch !== current.sessionEpoch ||
      !Number.isSafeInteger(metadata.oaIssuedAt) ||
      metadata.oaIssuedAt !== input.issuedAt
    )
      return false;
  }
  for (const [index, key] of keys.entries()) {
    const row = rows.results.find((entry) => entry.key === key);
    const expected =
      index === 0 ? metadata?.oaUserGeneration : metadata?.oaClientGeneration;
    if (!row) {
      // Only pre-coordination grants may rely on an uninitialized control.
      if (expected !== undefined) return false;
      continue;
    }
    let control: {
      v?: unknown;
      generation?: unknown;
      phase?: unknown;
      closingPurpose?: unknown;
      legacyAllowed?: unknown;
    };
    try {
      control = JSON.parse(row.value);
    } catch {
      return false;
    }
    if (
      control?.v !== 1 ||
      !canonicalId(control.generation) ||
      (control.phase !== "open" &&
        !(
          control.phase === "closing" &&
          control.closingPurpose === "replacement"
        )) ||
      (control.legacyAllowed !== undefined &&
        typeof control.legacyAllowed !== "boolean")
    )
      return false;
    if (
      expected === undefined
        ? control.legacyAllowed === false
        : expected !== control.generation
    )
      return false;
  }
  return true;
}

function owned(receipt: AuthorizationReceipt): Receipt {
  const current = receipts.get(receipt);
  if (!current || current.busy || current.uncertain) throw unavailable();
  return current;
}

function receiptDatabase(
  source: D1Database,
  route: { DB?: D1Database },
): D1Database {
  type Prepared = { sql: string; args: unknown[] };
  const prepared = new WeakMap<D1PreparedStatement, Prepared>();
  const actual = (db: D1Database, spec: Prepared) => {
    const value = db.prepare(spec.sql);
    return spec.args.length ? value.bind(...spec.args) : value;
  };
  const statement = (spec: Prepared): D1PreparedStatement => {
    const value = {
      bind: (...args: unknown[]) => statement({ ...spec, args }),
    } as unknown as D1PreparedStatement;
    for (const method of ["all", "first", "raw", "run"] as const) {
      (value as unknown as Record<string, unknown>)[method] = (
        ...args: unknown[]
      ) => {
        const current = actual(route.DB ?? source, spec);
        return (current[method] as (...values: unknown[]) => unknown).apply(
          current,
          args,
        );
      };
    }
    prepared.set(value, spec);
    return value;
  };
  // stmt.ts caches prepared statements by DB identity. Cache only these
  // immutable SQL/bind descriptors, never a statement bound to a previous
  // reservation; choose the actual metered DB at execution/submit time.
  return new Proxy(source, {
    get(_target, key) {
      if (key === "prepare")
        return (sql: string) => statement({ sql, args: [] });
      if (key === "batch")
        return (items: D1PreparedStatement[]) => {
          const db = route.DB ?? source;
          return db.batch(
            items.map((item) => {
              const spec = prepared.get(item);
              if (!spec) throw unavailable();
              return actual(db, spec);
            }),
          );
        };
      throw new Error("unsupported_receipt_database_operation");
    },
  });
}

/** Targets are the authenticated user and the canonical approved consent. */
async function prepareCurrentUserAuthorizationGeneration(
  env: Env,
  userId: string,
  captured?: string,
) {
  const value =
    captured ??
    (await env.DB.prepare("select value from settings where key=?")
      .bind(controlKey("user", userId))
      .first<string>("value"));
  if (value === null) return;
  const control = JSON.parse(value);
  assertKnownUserControl(control, userId);
  if (control.phase !== "retired") return;
  // Before acquiring either producer target. The existing fixed child owns
  // its own complete physical ledger and rechecks current policy/newer epoch,
  // exact positive cleanup and refs; this call cannot reopen unknown work.
  const ns = env.DIRECTORY_SYNC;
  if (!ns) throw unavailable();
  const result = await ns
    .get(ns.idFromName("install"))
    .maintenance({ job: "oauth-reopen", at: Date.now(), userId });
  if (
    result.boundary !== "oauth-reopen" ||
    result.held !== 0 ||
    result.census.statements > 50 ||
    !result.complete
  )
    throw unavailable();
  if (result.errors?.length)
    throw new AggregateError(result.errors, "oauth_generation_reopen_failed");
  // A subsequent admission still checks OPEN and both exact generations in
  // its original transaction; a not-eligible child is never mint authority.
}

export async function beginAuthorizationReceipt(
  env: Env,
  user: Member,
  approved: ApprovedConsent,
): Promise<AuthorizationReceipt> {
  assertRawAuthorizationBindings(env);
  const clientId = approved.request.clientId;
  if (!user.id || !clientId) throw unavailable();
  // Only this private receipt store uses the routed DB. Ordinary oauthEnv
  // and its per-binding cache policy are unchanged. Neither the router nor
  // a raw reservation is exposed by the provider's closed effect method.
  const route: { DB?: D1Database } = {};
  const DB = receiptDatabase(env.DB, route);
  const e = oauthEnv({ ...env, DB });
  const { authority } = await oauthStoreAuthority(e);
  const owner = newId();
  const key = `oauth:receipt:${owner}`;
  const userKey = controlKey("user", user.id);
  const clientKey = controlKey("client", clientId);
  const initial = () =>
    JSON.stringify({ v: 1, generation: newId(), phase: "open" });
  const auditId = newId();
  const requestDigest = await digestText(JSON.stringify(approved.request));
  // One D1 batch: close cannot interleave between target checks and permit
  // insertion. No provider effect is started if admission has no result.
  const admit = () =>
    e.DB.batch([
      // Return the existing control in this already-required statement. No
      // normal-open admission read is added to the physical effect budget.
      e.DB.prepare(
        "insert into settings(key,value) values (?,?) on conflict(key) do update set value=settings.value returning value",
      ).bind(userKey, initial()),
      e.DB.prepare(INIT_CONTROL).bind(clientKey, initial()),
      e.DB.prepare(ADMIT).bind(
        key,
        owner,
        user.id,
        clientId,
        authority,
        auditId,
        userKey,
        clientKey,
        requestDigest,
      ),
      e.DB.prepare(
        `insert into settings(key,value) select json_extract(j.value,'$.key'),json_extract(j.value,'$.value') from json_each(?) j where exists
       (select 1 from settings where key=? and json_extract(value,'$.owner')=?)`,
      ).bind(
        JSON.stringify([
          handoffReference(owner),
          ...proofReferences({ owner, clientId, auditId }),
        ]),
        key,
        owner,
      ),
    ]);
  let result = await admit();
  let value = (result[2]?.results[0] as { value?: string } | undefined)?.value;
  if (!value) {
    const captured = (result[0]?.results[0] as { value?: string } | undefined)
      ?.value;
    if (!captured) throw unavailable();
    const control = JSON.parse(captured);
    assertKnownUserControl(control, user.id);
    if (control.phase !== "retired") throw unavailable();
    // Only a definitively nonadmitted batch may take this path. Reuse the
    // same receipt/owner/audit/request identities; exceptions never retry.
    await prepareCurrentUserAuthorizationGeneration(env, user.id, captured);
    if ((await oauthStoreAuthority(e)).authority !== authority)
      throw unavailable();
    result = await admit();
    value = (result[2]?.results[0] as { value?: string } | undefined)?.value;
  }
  if (!value) throw unavailable();
  const cap = Object.freeze({ [receiptBrand]: true as const });
  receipts.set(cap, {
    env: e,
    api: oauthApi(e, true),
    key,
    userKey,
    clientKey,
    request: JSON.stringify(approved.request),
    record: JSON.parse(value) as RecordValue,
    value,
    possibleValues: new Set([value]),
    busy: false,
    uncertain: false,
    route,
    rawBindings: env,
  });
  return cap;
}

async function sameAuthority(r: Receipt) {
  if ((await oauthStoreAuthority(r.env)).authority !== r.record.authority)
    throw unavailable();
}

/** Prepare only nonsecret selection work. Does not mint or return a code. */
export async function prepareAuthorizationManifest(
  receipt: AuthorizationReceipt,
) {
  const r = owned(receipt);
  if (r.record.phase !== "admitted" || r.record.operation) throw unavailable();
  // Claim is a separate durable stage, not two47 reservations hidden in one
  // invocation. A queued owner retries that stage before preparing metadata.
  if (!r.record.producer) throw unavailable();
  const hold = reserveMaintenanceUnit(47);
  if (!hold) throw unavailable();
  r.busy = true;
  r.stageHold = true;
  if (hold && r.route) r.route.DB = withRetries({ ...r.env, DB: hold.DB }).DB;
  try {
    await sameAuthority(r);
    const selector = await r.api.describeAuthorizationReplacement(
      JSON.parse(r.request),
      r.record.userId,
    );
    await transition(r, { ...r.record, phase: "writing" });
    r.detached = true;
    await authorizationManifest(r, {
      stage: "start",
      userId: r.record.userId,
      clientId: r.record.clientId,
      grantId: newId(),
      selector,
    });
    return { claimed: true as const, outcome: "prepared" as const };
  } catch (error) {
    await drainOAuthEffects(r.env);
    // This entry can create metadata only, never provider material. Retain
    // uncertain metadata rather than treating a failed response as no effect.
    await retainUnknown(r);
    throw error;
  } finally {
    r.busy = false;
    r.stageHold = false;
    if (r.route) r.route.DB = undefined;
    hold?.release();
  }
}

const MANIFEST_CURSOR = "oauth:receipt-maintenance:manifest-cursor";
const replyReference = (owner: string, grantId: string) => ({
  key: `oauth:receipt-ref:${owner}:reply`,
  value: JSON.stringify({ v: 1, kind: "reply", owner, grantId }),
});

/** Only the original live capability may produce material for a sealed ID. */
export type LiveAuthorizationInput = {
  request: ApprovedConsent["request"];
  userId: string;
  scope: string[];
  props: { userId: string; clientName: string; issuedAt: number };
  metadata: { clientName?: string } & Partial<GrantIdentity>;
};
export async function producePreparedAuthorization(
  receipt: AuthorizationReceipt,
  input: LiveAuthorizationInput,
): Promise<void> {
  // The original request/props remain in this live flow only. Snapshot once
  // before awaits; never persist them or accept a mutable generic callback DTO.
  const options = JSON.parse(JSON.stringify(input)) as LiveAuthorizationInput;
  if (
    !options ||
    Object.keys(options).sort().join(",") !==
      "metadata,props,request,scope,userId" ||
    !options.props ||
    Object.keys(options.props).sort().join(",") !==
      "clientName,issuedAt,userId" ||
    !options.metadata ||
    Object.keys(options.metadata).some(
      (key) =>
        ![
          "clientName",
          "redirectKind",
          "redirectHost",
          "approvedFrom",
        ].includes(key),
    )
  )
    throw unavailable();
  const r = owned(receipt);
  if (
    !r.rawBindings ||
    !r.route ||
    r.liveResponse ||
    !maintenanceCensus() ||
    JSON.stringify(options.request) !== r.request ||
    options.userId !== r.record.userId ||
    JSON.stringify(options.scope) !== JSON.stringify(options.request.scope) ||
    options.props?.userId !== r.record.userId ||
    typeof options.props.clientName !== "string" ||
    !Number.isSafeInteger(options.props.issuedAt)
  )
    throw unavailable();
  const hold = reserveMaintenanceUnit(47);
  if (!hold) throw unavailable();
  r.busy = true;
  r.stageHold = true;
  r.route.DB = withRetries({ ...r.rawBindings, DB: hold.DB }).DB;
  // Fresh actual raw bindings: no cached client/grant policy from metadata
  // preparation and no StoreBase closure bound to an old reservation.
  r.env = oauthEnv({
    ...r.rawBindings,
    DB: receiptDatabase(r.rawBindings.DB, r.route),
  });
  r.api = oauthApi(r.env, true);
  try {
    const value = await r.env.DB.prepare(
      "select value from settings where key=?",
    )
      .bind(r.key)
      .first<string>("value");
    if (value === null) throw unavailable();
    const record = JSON.parse(value) as RecordValue,
      op = record.operation;
    if (
      record.owner !== r.record.owner ||
      record.userId !== r.record.userId ||
      record.clientId !== r.record.clientId ||
      record.userGeneration !== r.record.userGeneration ||
      record.clientGeneration !== r.record.clientGeneration ||
      record.authority !== r.record.authority ||
      record.phase !== "writing" ||
      op?.stage !== "prepared" ||
      op.execution !== "detached" ||
      op.requestDigest !== (await digestText(r.request)) ||
      !canonicalId(op.grantId) ||
      op.manifest !== manifestKey(record.owner)
    )
      throw unavailable();
    const headerValue =
      await r.env.DB.prepare(`select value from settings where key=?
      and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)`)
        .bind(
          op.manifest,
          manifestRef(record.owner).key,
          manifestRef(record.owner).value,
          handoffReference(record.owner).key,
          handoffReference(record.owner).value,
        )
        .first<string>("value");
    if (headerValue === null) throw unavailable();
    const header = JSON.parse(headerValue) as Manifest;
    if (
      header.owner !== record.owner ||
      header.userGeneration !== record.userGeneration ||
      header.clientGeneration !== record.clientGeneration ||
      header.authority !== record.authority ||
      header.phase !== "ready" ||
      header.count !== op.count ||
      header.remaining !== op.count ||
      header.digest !== op.digest ||
      header.requestDigest !== op.requestDigest ||
      (await digestText(JSON.stringify(header.selector))) !== op.selectorDigest
    )
      throw unavailable();
    r.record = record;
    r.value = value;
    r.possibleValues = new Set([value]);
    r.manifest = { key: op.manifest, value: headerValue, header };
    await sameAuthority(r);
    const user = await getUserWithEpoch(r.env, record.userId);
    if (
      !user ||
      !canConnect(user.user) ||
      (user.statusChangedAt !== null &&
        !(options.props.issuedAt > user.statusChangedAt))
    )
      throw unavailable();
    const mintingOperation: AuthorizationOperation = {
      ...op,
      stage: "minting",
      execution: "effects",
      cleanup: {
        v: 1,
        step: "member",
        after: null,
        completed: 0,
        grantId: null,
        index: 0,
        cursor: null,
      },
    };
    const minting: RecordValue = {
      ...record,
      clientName: auditText(options.props.clientName),
      operation: mintingOperation,
    };
    const next = JSON.stringify(minting),
      reply = replyReference(record.owner, op.grantId);
    r.possibleValues.add(next);
    const result = await r.env.DB.batch([
      r.env.DB.prepare(`update settings set value=? where key=? and value=? and ${OWNED}
        and ${PRODUCER_TARGETS}
        and exists(select 1 from settings where key=? and json_extract(value,'$.phase')='open')
        and exists(select 1 from settings where key=? and json_extract(value,'$.phase')='open')`).bind(
        next,
        r.key,
        value,
        ...ownedArgs(r),
        ...producerArgs(r),
        r.userKey,
        r.clientKey,
      ),
      r.env.DB.prepare(
        "insert into settings(key,value) select ?,? where exists(select 1 from settings where key=? and value=?)",
      ).bind(reply.key, reply.value, r.key, next),
    ]);
    if (result.some((part) => part.meta.changes !== 1)) throw unavailable();
    r.record = minting;
    r.value = next;
    r.possibleValues = new Set([next]);
    bindAuthorizationIntent(r);
    const response = await r.api.issuePreparedAuthorization(
      {
        ...options,
        props: { ...options.props, sessionEpoch: user.sessionEpoch },
        metadata: {
          ...options.metadata,
          oaReceiptOwner: record.owner,
          oaUserGeneration: record.userGeneration,
          oaClientGeneration: record.clientGeneration,
          oaSessionEpoch: user.sessionEpoch,
          oaIssuedAt: options.props.issuedAt,
        },
      },
      op.grantId,
      header.selector,
    );
    const parts = new URL(response.redirectTo).searchParams
      .get("code")
      ?.split(":");
    if (
      parts?.length !== 3 ||
      parts[0] !== record.userId ||
      parts[1] !== op.grantId ||
      (await drainOAuthEffects(r.env)).uncertain
    )
      throw unavailable();
    r.liveResponse = { redirectTo: response.redirectTo, grantId: op.grantId };
    await transition(r, {
      ...r.record,
      grantId: op.grantId,
      operation: { ...mintingOperation, stage: "issued" },
    });
  } catch (error) {
    const actual = await drainOAuthEffects(r.env);
    if (actual.initiated === 0 && !actual.uncertain) {
      try {
        await abortNoEffects(r);
      } catch {
        await retainUnknown(r);
      }
    } else await retainUnknown(r);
    throw error;
  } finally {
    if (r.effect?.evidence)
      finishAuthorizationStoreOutcome(r.env, r.effect.evidence);
    r.effect?.reservation?.release();
    r.effect = undefined;
    r.route.DB = undefined;
    r.stageHold = false;
    r.busy = false;
    hold.release();
  }
}

/** No rehydrated/background capability can reconstruct this one-shot reply. */
export async function takePreparedAuthorizationReply(
  receipt: AuthorizationReceipt,
) {
  const r = receipts.get(receipt);
  if (!r || r.busy || !r.liveResponse || !r.route || !maintenanceCensus())
    throw unavailable();
  const hold = reserveMaintenanceUnit(47);
  if (!hold) throw unavailable();
  r.busy = true;
  r.route.DB = withRetries({ ...r.env, DB: hold.DB }).DB;
  try {
    const value = await r.env.DB.prepare(
      "select value from settings where key=?",
    )
      .bind(r.key)
      .first<string>("value");
    if (value === null) throw unavailable();
    const record = JSON.parse(value) as RecordValue;
    if (
      record.phase !== "committed" ||
      record.owner !== r.record.owner ||
      record.userId !== r.record.userId ||
      record.clientId !== r.record.clientId ||
      record.grantId !== r.liveResponse.grantId ||
      record.operation?.requestDigest !== (await digestText(r.request)) ||
      record.operation?.stage !== "provider-returned"
    )
      throw unavailable();
    r.record = record;
    r.value = value;
    if (!(await committedHandoff(r))) throw unavailable();
    const ref = replyReference(record.owner, record.grantId);
    const deleted = await r.env.DB.prepare(
      "delete from settings where key=? and value=? and exists(select 1 from settings where key=? and value=?)",
    )
      .bind(ref.key, ref.value, r.key, r.value)
      .run();
    if (deleted.meta.changes !== 1) throw unavailable();
    const response = r.liveResponse;
    r.liveResponse = undefined;
    return response;
  } finally {
    r.route.DB = undefined;
    r.busy = false;
    hold.release();
  }
}
type ManifestAdvance = {
  outcome: "empty" | "advanced" | "prepared" | "unknown";
  owner?: string;
  /** Original error is retained for the internal owner, never an HTTP DTO. */
  error?: unknown;
  census?: MaintenanceCensus;
  checkpointed?: boolean;
};

/** One fixed durable selector-page or seal stage; never an opaque provider loop. */
export async function advanceAuthorizationManifest(env: Env) {
  assertRawAuthorizationBindings(env);
  if (!maintenanceCensus()) throw unavailable();
  return maintenanceUnit(
    env,
    47,
    async (reserved): Promise<ManifestAdvance> => {
      const initial = maintenanceCensus();
      const route: { DB?: D1Database } = {};
      // The reserved DB already retries through the parent physical ledger.
      // A second facade here would create nested retries and hidden attempts.
      const e = oauthEnv(reserved);
      const report: ManifestAdvance = { outcome: "empty" };
      const finish = () => {
        const current = maintenanceCensus();
        if (initial && current) {
          report.census = { ...current };
          for (const key of Object.keys(current) as (keyof MaintenanceCensus)[])
            report.census[key] -= initial[key];
        }
        return report;
      };
      // Whole-stage cold bound: cursor init/read 4, forward/wrap selection 6,
      // header+refs 6, authority 9, scan CAS 1, canonical page incl two dual
      // legacy reads 12, members/checkpoint 2, unknown suffix 1, cursor 1 =42.
      // Seal is smaller. The full47 stays reserved through both suffixes.
      await e.DB.prepare(INIT_CONTROL).bind(MANIFEST_CURSOR, "").run();
      const after = await e.DB.prepare("select value from settings where key=?")
        .bind(MANIFEST_CURSOR)
        .first<string>("value");
      if (
        after === null ||
        (after !== "" && !after.startsWith("oauth:receipt:"))
      )
        throw unavailable();
      const select = (from: string) =>
        e.DB.prepare(
          `select key,value from settings where key>? and key>='oauth:receipt:' and key<'oauth:receipt;'
       and json_valid(value) and json_extract(value,'$.phase')='writing'
       and json_extract(value,'$.operation.execution')='detached'
       and json_extract(value,'$.operation.stage')='building' order by key limit 1`,
        )
          .bind(from)
          .first<ReceiptRow>();
      let row = await select(after);
      if (!row && after) row = await select("");
      if (!row) return finish();
      let r: Receipt | undefined;
      try {
        const record = JSON.parse(row.value) as RecordValue;
        const operation = record.operation;
        if (
          record.v !== 1 ||
          !canonicalId(record.owner) ||
          row.key !== `oauth:receipt:${record.owner}` ||
          !canonicalId(record.userId) ||
          typeof record.clientId !== "string" ||
          !canonicalId(record.userGeneration) ||
          !canonicalId(record.clientGeneration) ||
          !operation ||
          operation.v !== 2 ||
          operation.kind !== "authorization" ||
          !canonicalId(operation.grantId) ||
          operation.manifest !== manifestKey(record.owner)
        )
          throw unavailable();
        report.owner = record.owner;
        const value = await e.DB.prepare(
          "select value from settings where key=?",
        )
          .bind(operation.manifest)
          .first<string>("value");
        if (value === null) throw unavailable();
        const header = JSON.parse(value) as Manifest;
        if (
          header.v !== 1 ||
          header.owner !== record.owner ||
          header.authority !== record.authority ||
          header.userGeneration !== record.userGeneration ||
          header.clientGeneration !== record.clientGeneration ||
          header.grantId !== operation.grantId ||
          header.phase !== "building" ||
          !Number.isSafeInteger(header.pages) ||
          header.pages < 0 ||
          !Number.isSafeInteger(header.count) ||
          header.count < 0 ||
          header.remaining !== header.count ||
          typeof header.requestDigest !== "string" ||
          !/^[a-f0-9]{64}$/.test(header.requestDigest) ||
          header.requestDigest !== operation.requestDigest ||
          (await digestText(JSON.stringify(header.selector))) !==
            operation.selectorDigest ||
          typeof header.digest !== "string" ||
          !/^[a-f0-9]{64}$/.test(header.digest) ||
          (header.cursor !== null && typeof header.cursor !== "string") ||
          header.selector?.userId !== record.userId ||
          header.selector.clientId !== record.clientId
        )
          throw unavailable();
        const refs = await e.DB.prepare(
          "select key,value from settings where key in (?,?)",
        )
          .bind(
            manifestRef(record.owner).key,
            handoffReference(record.owner).key,
          )
          .all<ReceiptRow>();
        if (
          [manifestRef(record.owner), handoffReference(record.owner)].some(
            (ref) =>
              !refs.results.some(
                (found) => found.key === ref.key && found.value === ref.value,
              ),
          )
        )
          throw unavailable();
        r = {
          env: e,
          api: oauthApi(e, true),
          key: row.key,
          userKey: controlKey("user", record.userId),
          clientKey: controlKey("client", record.clientId),
          request: "",
          record,
          value: row.value,
          possibleValues: new Set([row.value]),
          busy: true,
          uncertain: false,
          route,
          stageHold: true,
          detached: true,
          manifest: { key: operation.manifest, value, header },
        };
        if (header.pages > 0 && header.cursor === null) {
          await authorizationManifest(r, {
            stage: "seal",
            grantId: header.grantId,
          });
          report.outcome = "prepared";
        } else {
          await authorizationManifest(r, {
            stage: "scan",
            grantId: header.grantId,
            index: header.pages,
            cursor: header.cursor,
          });
          const page = await r.api.selectAuthorizationReplacementPage(
            header.selector,
            header.cursor ?? undefined,
          );
          await authorizationManifest(r, {
            stage: "page",
            grantId: header.grantId,
            index: header.pages,
            cursor: header.cursor,
            nextCursor: page.cursor ?? null,
            grantIds: page.grantIds,
          });
          report.outcome = "advanced";
        }
      } catch (error) {
        if (r) {
          await drainOAuthEffects(r.env);
          await retainUnknown(r);
        }
        report.outcome = "unknown";
        report.error = error;
      }
      try {
        const checkpoint = await e.DB.prepare(
          "update settings set value=? where key=? and value=?",
        )
          .bind(row.key, MANIFEST_CURSOR, after)
          .run();
        report.checkpointed = checkpoint.meta.changes === 1;
      } catch (checkpointError) {
        if (report.error !== undefined)
          throw new AggregateError(
            [report.error, checkpointError],
            "authorization_manifest_stage_and_cursor_failed",
          );
        throw checkpointError;
      }
      return finish();
    },
  );
}

async function transition(r: Receipt, record: RecordValue) {
  const value = JSON.stringify(record);
  r.possibleValues.add(value);
  const result = await r.env.DB.prepare(
    `update settings set value=? where key=? and value=?${record.phase === "writing" ? ` and ${OWNED} and ${PRODUCER_TARGETS}` : ""}`,
  )
    .bind(
      value,
      r.key,
      r.value,
      ...(record.phase === "writing" ? ownedArgs(r) : []),
      ...(record.phase === "writing" ? producerArgs(r) : []),
    )
    .run();
  if (result.meta.changes !== 1) throw unavailable();
  r.record = record;
  r.value = value;
  r.possibleValues = new Set([value]);
}

async function abortNoEffects(r: Receipt) {
  const record: RecordValue = { ...r.record, phase: "aborted" };
  const value = JSON.stringify(record);
  // An uncertain writing-CAS reply may have left either exact owned value.
  // Both are abortable here only because the enclosing call has settled and
  // the canonical store started zero mutations. A late CAS still requires
  // the old value and cannot overwrite this terminal abort.
  const result = await r.env.DB.batch([
    r.env.DB.prepare(
      "update settings set value=? where key=? and value in (select value from json_each(?))",
    ).bind(value, r.key, JSON.stringify([...r.possibleValues])),
    releaseHandoffReference(r.env, r.record.owner, r.key, value),
    releaseProducerStatement(r, value),
  ]);
  if (result[0]?.meta.changes !== 1) throw unavailable();
  r.record = record;
  r.value = value;
  r.possibleValues = new Set([value]);
}

async function retainUnknown(r: Receipt) {
  r.uncertain = true;
  try {
    await transition(r, {
      ...r.record,
      ...(r.record.phase === "unknown"
        ? {}
        : { lastDefinitivePhase: r.record.phase }),
      phase: "unknown",
    });
  } catch {
    // The original admitted/provider record still owns possible effects.
    // Failure to label it does not release it or replace the original error.
  }
}

const canonicalId = (id: unknown): id is string =>
  typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);

/**
 * The pinned canonical provider supplies identities, never storage payloads.
 * Capture the complete replace-grant set before its first mutation. The
 * callback is private to this receipt's canonical store, not a public API
 * accepting SQL, KV keys, arbitrary operations or a caller-chosen owner.
 */
function bindAuthorizationIntent(r: Receipt) {
  // JOIN the existing receipt, never allocate another producer. The SDK's
  // new lifecycle seam is observation/validation here: the original fixed
  // manifest/effect/handoff transaction remains the sole durable owner.
  Object.defineProperty(r.env.OAUTH_KV, "oauthWriterLifecycle", {
    value: {
      enter: async (input: unknown) => {
        if (
          !input ||
          typeof input !== "object" ||
          !r.busy ||
          r.uncertain ||
          r.record.phase !== "writing"
        )
          throw unavailable();
        const target = input as Record<string, unknown>;
        if (target.kind === "consent") {
          if (
            Object.keys(target).some(
              (key) => !["kind", "userId", "clientId", "grantId"].includes(key),
            ) ||
            target.userId !== r.record.userId ||
            target.clientId !== r.record.clientId ||
            (target.grantId !== undefined &&
              target.grantId !== r.record.operation?.grantId)
          )
            throw unavailable();
        } else if (target.kind === "grant-revoke") {
          if (
            Object.keys(target).sort().join(",") !== "grantId,kind,userId" ||
            target.userId !== r.record.userId ||
            target.grantId !== r.manifestAfter
          )
            throw unavailable();
        } else throw unavailable();
        return {
          completed: async () => {},
          failed: async (_error: unknown) => {},
        };
      },
      mutation: async (target: OAuthWriterMutation) => {
        const effect = r.effect?.effect;
        if (
          !r.busy ||
          r.uncertain ||
          !effect ||
          effect.phase !== "pending" ||
          !("userId" in target) ||
          target.userId !== r.record.userId ||
          target.grantId !== effect.grantId
        )
          throw unavailable();
        if (
          !(target.kind === "grant-put" && effect.kind === "new-grant-put") &&
          !(
            target.kind === "grant-delete" &&
            effect.kind === "replacement-grant-delete"
          ) &&
          !(
            target.kind === "token-delete" &&
            effect.kind === "replacement-token-page" &&
            effect.tokenIds.includes(target.tokenId)
          )
        )
          throw unavailable();
        return {
          enter: async () => {},
          completed: async () => {},
          failed: async (_error: unknown) => {},
        };
      },
    },
  });
  Object.defineProperty(r.env.OAUTH_KV, "oauthAuthorizationManifest", {
    value: (input: unknown) => authorizationManifest(r, input),
  });
  Object.defineProperty(r.env.OAUTH_KV, "oauthAuthorizationEffect", {
    value: (input: unknown) => authorizationEffect(r, input),
  });
  Object.defineProperty(r.env.OAUTH_KV, "oauthAuthorizationIntent", {
    value: async (input: unknown) => {
      if (!input || typeof input !== "object" || Array.isArray(input))
        throw unavailable();
      const v = input as Record<string, unknown>;
      if (
        Object.keys(v).sort().join(",") !== "clientId,grantId,stage,userId" ||
        v.userId !== r.record.userId ||
        v.clientId !== r.record.clientId ||
        !canonicalId(v.grantId) ||
        v.stage !== "provider-returned" ||
        !r.busy ||
        r.uncertain ||
        r.record.phase !== "writing"
      )
        throw unavailable();
      if (r.effect) throw unavailable();
      const old = r.record.operation;
      if (
        old?.stage !== "prepared" ||
        old.grantId !== v.grantId ||
        r.manifest?.header.phase !== "ready" ||
        (r.replacementsDone ?? 0) !== old.count
      )
        throw unavailable();
      await sameAuthority(r);
      await transition(r, {
        ...r.record,
        operation: { ...old, stage: "provider-returned" },
      });
    },
  });
}

const manifestKey = (owner: string) => `oauth:manifest:${owner}:header`;
const memberPrefix = (owner: string) => `oauth:manifest:${owner}:member:`;
const manifestRef = (owner: string) => ({
  key: `oauth:receipt-ref:${owner}:manifest`,
  value: JSON.stringify({
    v: 1,
    kind: "manifest",
    owner,
    key: manifestKey(owner),
  }),
});
async function digestText(value: string) {
  return [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    ),
  ]
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("");
}
function releaseMetadataHold(r: Receipt) {
  if (r.stageHold) return;
  if (r.route) r.route.DB = undefined;
  r.metadataHold?.release();
  r.metadataHold = undefined;
}
function holdMetadata(r: Receipt, n: number) {
  if (r.stageHold) return;
  if (!r.route || r.effect || r.metadataHold) throw unavailable();
  r.metadataHold = reserveMaintenanceUnit(n);
  if (r.metadataHold)
    r.route.DB = withRetries({ ...r.env, DB: r.metadataHold.DB }).DB;
}
async function updateManifest(r: Receipt, header: Manifest) {
  const state = r.manifest;
  if (!state) throw unavailable();
  const value = JSON.stringify(header);
  const result = await r.env.DB.prepare(
    `update settings set value=? where key=? and value=? and ${OWNED}`,
  )
    .bind(value, state.key, state.value, ...ownedArgs(r))
    .run();
  if (result.meta.changes !== 1) throw unavailable();
  state.header = header;
  state.value = value;
}
async function authorizationManifest(
  r: Receipt,
  input: unknown,
): Promise<unknown> {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    !r.busy ||
    r.uncertain ||
    r.record.phase !== "writing" ||
    r.effect
  )
    throw unavailable();
  const v = input as Record<string, unknown>;
  const fields: Record<string, string> = {
    start: "clientId,grantId,selector,stage,userId",
    scan: "cursor,grantId,index,stage",
    page: "cursor,grantId,grantIds,index,nextCursor,stage",
    seal: "grantId,stage",
    next: "after,grantId,stage",
  };
  if (
    typeof v.stage !== "string" ||
    !fields[v.stage] ||
    Object.keys(v).sort().join(",") !== fields[v.stage] ||
    !canonicalId(v.grantId)
  )
    throw unavailable();
  if (v.stage === "start") {
    if (
      r.record.operation ||
      r.manifest ||
      v.userId !== r.record.userId ||
      v.clientId !== r.record.clientId
    )
      throw unavailable();
    const selector = v.selector as Selector;
    const request = JSON.parse(r.request);
    if (
      !selector ||
      Object.keys(selector).sort().join(",") !==
        "clientId,policy,redirectUri,resource,userId,v" ||
      selector.v !== 1 ||
      selector.policy !== "oa-replacement-v1" ||
      selector.userId !== r.record.userId ||
      selector.clientId !== r.record.clientId ||
      typeof selector.resource !== "string" ||
      (selector.redirectUri !== null &&
        selector.redirectUri !== request.redirectUri)
    )
      throw unavailable();
    holdMetadata(r, 20);
    try {
      await sameAuthority(r);
      const digest = await digestText(
        JSON.stringify([
          "oa.authorization.manifest.v1",
          r.record.owner,
          r.record.userGeneration,
          r.record.clientGeneration,
          r.record.authority,
          r.request,
        ]),
      );
      const header: Manifest = {
        v: 1,
        owner: r.record.owner,
        userGeneration: r.record.userGeneration,
        clientGeneration: r.record.clientGeneration,
        authority: r.record.authority,
        requestDigest: await digestText(r.request),
        selector,
        grantId: v.grantId,
        phase: "building",
        pages: 0,
        count: 0,
        digest,
        cursor: null,
        remaining: 0,
      };
      const key = manifestKey(r.record.owner);
      await transition(r, {
        ...r.record,
        operation: {
          v: 2,
          kind: "authorization",
          grantId: v.grantId,
          manifest: key,
          count: 0,
          digest,
          requestDigest: header.requestDigest,
          selectorDigest: await digestText(JSON.stringify(selector)),
          stage: "building",
          ...(r.detached ? { execution: "detached" as const } : {}),
        },
      });
      const value = JSON.stringify(header);
      const ref = manifestRef(r.record.owner);
      const result = await r.env.DB.batch([
        r.env.DB.prepare(
          `insert into settings(key,value) select ?,? where ${OWNED}`,
        ).bind(key, value, ...ownedArgs(r)),
        r.env.DB.prepare(
          "insert into settings(key,value) select ?,? where exists(select 1 from settings where key=? and value=?)",
        ).bind(ref.key, ref.value, key, value),
      ]);
      if (result.some((part) => part.meta.changes !== 1)) throw unavailable();
      r.manifest = { key, value, header };
      return;
    } finally {
      releaseMetadataHold(r);
    }
  }
  const state = r.manifest;
  if (!state || v.grantId !== state.header.grantId) throw unavailable();
  if (v.stage === "scan") {
    if (
      state.header.phase !== "building" ||
      v.index !== state.header.pages ||
      v.cursor !== state.header.cursor
    )
      throw unavailable();
    holdMetadata(r, 28);
    await sameAuthority(r);
    await updateManifest(r, { ...state.header, phase: "scan" });
    return;
  }
  if (v.stage === "page") {
    if (
      state.header.phase !== "scan" ||
      v.index !== state.header.pages ||
      v.cursor !== state.header.cursor ||
      (v.nextCursor !== null && typeof v.nextCursor !== "string") ||
      !Array.isArray(v.grantIds) ||
      v.grantIds.length > 2 ||
      !v.grantIds.every(canonicalId) ||
      v.grantIds.includes(state.header.grantId)
    )
      throw unavailable();
    try {
      const ids = [...new Set(v.grantIds as string[])];
      const digest = await digestText(
        JSON.stringify([
          "oa.authorization.page.v1",
          state.header.digest,
          state.header.pages,
          v.cursor,
          v.nextCursor,
          ids,
        ]),
      );
      const member = (id: string) =>
        JSON.stringify({
          v: 1,
          owner: r.record.owner,
          userGeneration: r.record.userGeneration,
          clientGeneration: r.record.clientGeneration,
          authority: r.record.authority,
          grantId: id,
        });
      const entries = JSON.stringify(
        ids.map((id) => ({
          key: memberPrefix(r.record.owner) + id,
          value: member(id),
        })),
      );
      const consistent = `not exists(select 1 from json_each(?) j join settings s on s.key=json_extract(j.value,'$.key') where s.value!=json_extract(j.value,'$.value'))`;
      const result = await r.env.DB.batch([
        r.env.DB.prepare(`insert into settings(key,value) select json_extract(j.value,'$.key'),json_extract(j.value,'$.value') from json_each(?) j
          where ${OWNED} and exists(select 1 from settings where key=? and value=?) and ${consistent}
          on conflict(key) do nothing`).bind(
          entries,
          ...ownedArgs(r),
          state.key,
          state.value,
          entries,
        ),
        r.env.DB.prepare(`update settings set value=json_set(value,'$.phase','building','$.pages',?,'$.cursor',json(?),'$.digest',?,'$.count',json_extract(value,'$.count')+changes(),'$.remaining',json_extract(value,'$.remaining')+changes())
          where key=? and value=? and ${OWNED} and ${consistent} returning value`).bind(
          state.header.pages + 1,
          JSON.stringify(v.nextCursor),
          digest,
          state.key,
          state.value,
          ...ownedArgs(r),
          entries,
        ),
      ]);
      const value = (result[1]?.results[0] as { value?: string } | undefined)
        ?.value;
      if (result[1]?.meta.changes !== 1 || !value) throw unavailable();
      const header = JSON.parse(value) as Manifest;
      if (!Number.isSafeInteger(header.count) || header.count < 0)
        throw unavailable();
      state.value = value;
      state.header = header;
      return;
    } finally {
      releaseMetadataHold(r);
    }
  }
  if (v.stage === "seal") {
    if (
      state.header.phase !== "building" ||
      state.header.pages < 1 ||
      state.header.cursor !== null ||
      r.record.operation?.stage !== "building"
    )
      throw unavailable();
    holdMetadata(r, 16);
    try {
      await sameAuthority(r);
      const header: Manifest = { ...state.header, phase: "ready" };
      const value = JSON.stringify(header);
      const record: RecordValue = {
        ...r.record,
        operation: {
          ...r.record.operation,
          count: header.count,
          digest: header.digest,
          stage: "prepared",
        },
      };
      const root = JSON.stringify(record);
      r.possibleValues.add(root);
      const result = await r.env.DB.batch([
        r.env.DB.prepare(
          `update settings set value=? where key=? and value=? and ${OWNED}`,
        ).bind(value, state.key, state.value, ...ownedArgs(r)),
        r.env.DB.prepare(
          `update settings set value=? where key=? and value=? and ${OWNED} and exists(select 1 from settings where key=? and value=?)`,
        ).bind(root, r.key, r.value, ...ownedArgs(r), state.key, value),
      ]);
      if (result.some((part) => part.meta.changes !== 1)) throw unavailable();
      state.header = header;
      state.value = value;
      r.record = record;
      r.value = root;
      r.possibleValues = new Set([root]);
      return;
    } finally {
      releaseMetadataHold(r);
    }
  }
  if (v.stage === "next") {
    if (
      state.header.phase !== "ready" ||
      v.after !== (r.manifestAfter ?? null) ||
      (r.replacementsDone ?? 0) !== (r.manifestReturned ?? 0)
    )
      throw unavailable();
    holdMetadata(r, 16);
    try {
      await sameAuthority(r);
      const prefix = memberPrefix(r.record.owner);
      const found = await r.env.DB.prepare(
        `select value from settings where key>=? and key<? and key>? and ${OWNED} order by key limit 1`,
      )
        .bind(
          prefix,
          `${prefix.slice(0, -1)};`,
          v.after ? prefix + v.after : "",
          ...ownedArgs(r),
        )
        .first<string>("value");
      if (found === null) {
        if ((r.manifestReturned ?? 0) !== state.header.count)
          throw unavailable();
        return { grantId: null };
      }
      const member = JSON.parse(found);
      if (
        member.v !== 1 ||
        member.owner !== r.record.owner ||
        member.userGeneration !== r.record.userGeneration ||
        member.clientGeneration !== r.record.clientGeneration ||
        member.authority !== r.record.authority ||
        !canonicalId(member.grantId)
      )
        throw unavailable();
      r.manifestAfter = member.grantId;
      r.manifestReturned = (r.manifestReturned ?? 0) + 1;
      return { grantId: member.grantId };
    } finally {
      releaseMetadataHold(r);
    }
  }
  throw unavailable();
}

const EFFECT_CURSOR = "oauth:receipt-maintenance:effect-cursor";

/** One fixed member, token page or final delete under the same drained fence. */
export async function advanceAuthorizationEffects(env: Env) {
  assertRawAuthorizationBindings(env);
  if (!maintenanceCensus()) throw unavailable();
  return maintenanceUnit(env, 47, async (reserved) => {
    const initial = maintenanceCensus(),
      e = oauthEnv(reserved);
    const report: {
      outcome:
        | "empty"
        | "member"
        | "token-page"
        | "grant-delete"
        | "provider"
        | "unknown";
      owner?: string;
      checkpointed?: boolean;
      error?: unknown;
      census?: MaintenanceCensus;
    } = { outcome: "empty" };
    const finish = () => {
      const current = maintenanceCensus();
      if (initial && current) {
        report.census = { ...current };
        for (const key of Object.keys(current) as (keyof MaintenanceCensus)[])
          report.census[key] -= initial[key];
      }
      return report;
    };
    await e.DB.prepare(INIT_CONTROL).bind(EFFECT_CURSOR, "").run();
    const after = await e.DB.prepare("select value from settings where key=?")
      .bind(EFFECT_CURSOR)
      .first<string>("value");
    if (after === null || (after !== "" && !after.startsWith("oauth:receipt:")))
      throw unavailable();
    const select = (from: string) =>
      e.DB.prepare(`select key,value from settings where key>? and key>='oauth:receipt:' and key<'oauth:receipt;'
      and json_valid(value) and json_extract(value,'$.phase')='writing'
      and json_extract(value,'$.operation.execution')='effects' and json_extract(value,'$.operation.stage')='issued'
      order by key limit 1`)
        .bind(from)
        .first<ReceiptRow>();
    let row = await select(after);
    if (!row && after) row = await select("");
    if (!row) return finish();
    let r: Receipt | undefined;
    try {
      const record = JSON.parse(row.value) as RecordValue,
        op = record.operation,
        p = op?.cleanup;
      if (
        record.v !== 1 ||
        !canonicalId(record.owner) ||
        row.key !== `oauth:receipt:${record.owner}` ||
        !canonicalId(record.userId) ||
        typeof record.clientId !== "string" ||
        !canonicalId(record.userGeneration) ||
        !canonicalId(record.clientGeneration) ||
        !canonicalId(record.recoveryTag) ||
        !op ||
        op.v !== 2 ||
        !canonicalId(op.grantId) ||
        op.manifest !== manifestKey(record.owner) ||
        !Number.isSafeInteger(op.count) ||
        op.count < 0 ||
        !p ||
        p.v !== 1 ||
        !["member", "token-page", "grant-delete"].includes(p.step) ||
        !Number.isSafeInteger(p.completed) ||
        p.completed < 0 ||
        p.completed > op.count ||
        !Number.isSafeInteger(p.index) ||
        p.index < 0 ||
        (p.after !== null && !canonicalId(p.after)) ||
        (p.cursor !== null && typeof p.cursor !== "string") ||
        (p.step === "member"
          ? p.grantId !== null || p.index !== 0 || p.cursor !== null
          : !canonicalId(p.grantId) ||
            p.grantId === op.grantId ||
            p.completed >= op.count) ||
        (p.step === "grant-delete" && p.cursor !== null)
      )
        throw unavailable();
      report.owner = record.owner;
      // One fixed joined point-read family: do not charge a separate logical
      // read for each ref/member. Every conditional value is still checked.
      const ownMember = p.grantId
        ? JSON.stringify({
            v: 1,
            owner: record.owner,
            userGeneration: record.userGeneration,
            clientGeneration: record.clientGeneration,
            authority: record.authority,
            grantId: p.grantId,
          })
        : "";
      const loaded =
        await e.DB.prepare(`select h.value as header,c.value as closer from settings h join settings c on c.key=?
        where h.key=? and json_extract(c.value,'$.phase')='drained' and json_extract(c.value,'$.purpose')='replacement'
        and json_extract(c.value,'$.owner')=? and json_extract(c.value,'$.userGeneration')=? and json_extract(c.value,'$.clientGeneration')=?
        and json_extract(c.value,'$.checkpoint') is not null and ${CLOSING_TARGETS}
        and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)
        and exists(select 1 from settings where key=? and value=?)
        and (?=1 or exists(select 1 from settings where key=? and value=?))
        and exists(select 1 from settings where key=? and json_extract(value,'$.owner')=?
          and json_extract(value,'$.userGeneration')=? and json_extract(value,'$.clientGeneration')=? and json_extract(value,'$.authority')=?
          and json_extract(value,'$.effect.phase')='definite' and json_extract(value,'$.outcome.method')='settled'
          and json_extract(value,'$.outcome.authoritative')='applied')`)
          .bind(
            recoveryKey(record.owner),
            op.manifest,
            record.owner,
            record.userGeneration,
            record.clientGeneration,
            ...closingArgs({
              ...record,
              receipt: row.key,
              purpose: "replacement",
              phase: "drained",
            }),
            manifestRef(record.owner).key,
            manifestRef(record.owner).value,
            handoffReference(record.owner).key,
            handoffReference(record.owner).value,
            recoveryReference(record.owner).key,
            recoveryReference(record.owner).value,
            p.step === "member" ? 1 : 0,
            memberPrefix(record.owner) + (p.grantId ?? ""),
            ownMember,
            effectKey(record.owner, "new-grant-put", op.grantId, 0),
            record.owner,
            record.userGeneration,
            record.clientGeneration,
            record.authority,
          )
          .first<{ header: string; closer: string }>();
      if (!loaded) throw unavailable();
      const header = JSON.parse(loaded.header) as Manifest,
        close = JSON.parse(loaded.closer) as RecoveryClose;
      if (
        JSON.parse(close.checkpoint ?? "null")?.recoveryTag !==
          record.recoveryTag ||
        close.userId !== record.userId ||
        close.clientId !== record.clientId ||
        close.authority !== record.authority ||
        header.v !== 1 ||
        header.owner !== record.owner ||
        header.authority !== record.authority ||
        header.userGeneration !== record.userGeneration ||
        header.clientGeneration !== record.clientGeneration ||
        header.phase !== "ready" ||
        header.count !== op.count ||
        header.remaining !== op.count ||
        header.grantId !== op.grantId ||
        header.digest !== op.digest ||
        header.requestDigest !== op.requestDigest ||
        (await digestText(JSON.stringify(header.selector))) !==
          op.selectorDigest
      )
        throw unavailable();
      r = {
        env: e,
        api: oauthApi(e, true),
        key: row.key,
        record,
        value: row.value,
        userKey: controlKey("user", record.userId),
        clientKey: controlKey("client", record.clientId),
        request: "",
        possibleValues: new Set([row.value]),
        busy: true,
        uncertain: false,
        route: {},
        stageHold: true,
        manifest: { key: op.manifest, value: loaded.header, header },
        manifestAfter: p.grantId ?? undefined,
        replacementsDone: p.completed,
        manifestReturned: p.completed + (p.grantId ? 1 : 0),
      };
      if (p.step === "member") {
        await sameAuthority(r);
        const prefix = memberPrefix(record.owner);
        const member = await e.DB.prepare(
          `select value from settings where key>=? and key<? and key>? and ${OWNED} order by key limit 1`,
        )
          .bind(
            prefix,
            `${prefix.slice(0, -1)};`,
            p.after ? prefix + p.after : "",
            ...ownedArgs(r),
          )
          .first<string>("value");
        if (member === null) {
          if (p.completed !== op.count) throw unavailable();
          await transition(r, {
            ...record,
            phase: "provider",
            grantId: op.grantId,
            operation: { ...op, stage: "provider-returned" },
          });
          report.outcome = "provider";
        } else {
          const value = JSON.parse(member);
          if (
            p.completed >= op.count ||
            value.v !== 1 ||
            value.owner !== record.owner ||
            value.userGeneration !== record.userGeneration ||
            value.clientGeneration !== record.clientGeneration ||
            value.authority !== record.authority ||
            !canonicalId(value.grantId) ||
            value.grantId === op.grantId
          )
            throw unavailable();
          await transition(r, {
            ...record,
            operation: {
              ...op,
              cleanup: {
                ...p,
                step: "token-page",
                grantId: value.grantId,
                index: 0,
                cursor: null,
              },
            },
          });
          report.outcome = "member";
        }
      } else {
        bindAuthorizationIntent(r);
        await r.api.advanceAuthorizationReplacement({
          stage: p.step,
          userId: record.userId,
          grantId: p.grantId as string,
          index: p.index,
          cursor: p.cursor,
        });
        if (r.effect || (await drainOAuthEffects(e)).uncertain)
          throw unavailable();
        report.outcome = p.step;
      }
    } catch (error) {
      if (r) {
        await drainOAuthEffects(e);
        await retainUnknown(r);
      }
      report.outcome = "unknown";
      report.error = error;
    } finally {
      if (r?.effect?.evidence)
        finishAuthorizationStoreOutcome(e, r.effect.evidence);
      r?.effect?.reservation?.release();
    }
    try {
      const checkpoint = await e.DB.prepare(
        "update settings set value=? where key=? and value=?",
      )
        .bind(row.key, EFFECT_CURSOR, after)
        .run();
      report.checkpointed = checkpoint.meta.changes === 1;
    } catch (error) {
      if (report.error !== undefined)
        throw new AggregateError(
          [report.error, error],
          "authorization_effect_and_cursor_failed",
        );
      throw error;
    }
    return finish();
  });
}

const effectKey = (
  owner: string,
  kind: AuthorizationEffect["kind"],
  grantId: string,
  index: number,
) =>
  `oauth:effect:${owner}:${kind}:${grantId}:${String(index).padStart(16, "0")}`;

async function authorizationEffect(r: Receipt, input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw unavailable();
  const v = input as AuthorizationEffect;
  const operation = r.record.operation;
  if (
    Object.keys(v).sort().join(",") !==
      "cursor,grantId,index,kind,nextCursor,phase,tokenIds,v" ||
    v.v !== 1 ||
    ![
      "new-grant-put",
      "replacement-token-page",
      "replacement-grant-delete",
    ].includes(v.kind) ||
    !canonicalId(v.grantId) ||
    !Number.isSafeInteger(v.index) ||
    v.index < 0 ||
    !Array.isArray(v.tokenIds) ||
    v.tokenIds.length > 2 ||
    !v.tokenIds.every(canonicalId) ||
    new Set(v.tokenIds).size !== v.tokenIds.length ||
    (v.cursor !== null && typeof v.cursor !== "string") ||
    (v.nextCursor !== null && typeof v.nextCursor !== "string") ||
    !["scan", "pending", "definite"].includes(v.phase) ||
    (v.phase === "scan" &&
      (v.kind !== "replacement-token-page" ||
        v.tokenIds.length !== 0 ||
        v.nextCursor !== null)) ||
    !r.busy ||
    r.uncertain ||
    r.record.phase !== "writing" ||
    !operation ||
    !["prepared", "minting", "issued"].includes(operation.stage) ||
    (operation.stage === "minting" && v.kind !== "new-grant-put") ||
    !r.route ||
    (v.kind === "new-grant-put"
      ? v.grantId !== operation.grantId ||
        v.index !== 0 ||
        v.tokenIds.length !== 0 ||
        v.cursor !== null ||
        v.nextCursor !== null
      : v.grantId !== r.manifestAfter) ||
    (v.kind === "replacement-grant-delete" &&
      (v.tokenIds.length !== 0 || v.cursor !== null || v.nextCursor !== null))
  )
    throw unavailable();
  const effect: AuthorizationEffect = {
    v: 1,
    kind: v.kind,
    grantId: v.grantId,
    index: v.index,
    tokenIds: [...v.tokenIds],
    cursor: v.cursor,
    nextCursor: v.nextCursor,
    phase: v.phase,
  };
  const key = effectKey(
    r.record.owner,
    effect.kind,
    effect.grantId,
    effect.index,
  );
  const data = (
    e: AuthorizationEffect,
    outcome?: ReturnType<typeof finishAuthorizationStoreOutcome>,
  ) =>
    JSON.stringify({
      v: 1,
      owner: r.record.owner,
      userGeneration: r.record.userGeneration,
      clientGeneration: r.record.clientGeneration,
      authority: r.record.authority,
      effect: e,
      ...(outcome ? { outcome } : {}),
    });
  if (effect.phase === "pending" && effect.kind === "replacement-token-page") {
    const scan = r.effect;
    if (
      !scan ||
      scan.key !== key ||
      scan.effect.phase !== "scan" ||
      scan.effect.cursor !== effect.cursor
    )
      throw unavailable();
    await sameAuthority(r);
    const value = data(effect);
    const result = await r.env.DB.prepare(
      `update settings set value=? where key=? and value=? and ${OWNED}`,
    )
      .bind(value, key, scan.value, ...ownedArgs(r))
      .run();
    if (result.meta.changes !== 1) throw unavailable();
    scan.effect = effect;
    scan.value = value;
    scan.evidence = captureAuthorizationStoreOutcome(r.env, {
      owner: r.record.owner,
      effectId: key,
      kind: effect.kind,
      userId: r.record.userId,
      grantId: effect.grantId,
      tokenIds: effect.tokenIds,
      deleteProof: {
        family: "receipt",
        root: { key: r.key, value: r.value },
        effect: scan.value,
      },
    });
    return;
  }
  if (effect.phase === "scan" || effect.phase === "pending") {
    if (r.effect) throw unavailable();
    // The private DB router covers the intent, canonical store branches,
    // checkpoint and unknown suffix, not merely the callback's own SQL.
    const reservation = r.stageHold
      ? undefined
      : reserveMaintenanceUnit(
          effect.kind === "replacement-token-page" ? 30 : 22,
        );
    r.effect = { effect, key, value: data(effect), reservation };
    if (reservation)
      r.route.DB = withRetries({ ...r.env, DB: reservation.DB }).DB;
    await sameAuthority(r);
    let predecessor = "1";
    const args: unknown[] = [];
    if (effect.kind !== "new-grant-put") {
      const previousKind =
        effect.kind === "replacement-grant-delete" || effect.index > 0
          ? "replacement-token-page"
          : "new-grant-put";
      const previousGrant =
        previousKind === "new-grant-put" ? operation.grantId : effect.grantId;
      const previousIndex =
        effect.kind === "replacement-grant-delete"
          ? effect.index
          : Math.max(0, effect.index - 1);
      predecessor = `exists(select 1 from settings where key=? and json_extract(value,'$.effect.phase')='definite'`;
      args.push(
        effectKey(r.record.owner, previousKind, previousGrant, previousIndex),
      );
      if (previousKind === "replacement-token-page") {
        predecessor += " and json_extract(value,'$.effect.nextCursor') is ?";
        args.push(
          effect.kind === "replacement-grant-delete" ? null : effect.cursor,
        );
      } else if (effect.cursor !== null) throw unavailable();
      predecessor += ")";
    }
    const ref = {
      key: `oauth:receipt-ref:${r.record.owner}:effect:${effect.kind}:${effect.grantId}:${effect.index}`,
      value: JSON.stringify({
        v: 1,
        kind: "effect",
        owner: r.record.owner,
        key,
      }),
    };
    const result = await r.env.DB.batch([
      r.env.DB.prepare(
        `insert into settings(key,value) select ?,? where ${OWNED} and ${predecessor}`,
      ).bind(key, r.effect.value, ...ownedArgs(r), ...args),
      r.env.DB.prepare(
        "insert into settings(key,value) select ?,? where exists(select 1 from settings where key=? and value=?)",
      ).bind(ref.key, ref.value, key, r.effect.value),
    ]);
    if (result[0]?.meta.changes !== 1 || result[1]?.meta.changes !== 1)
      throw unavailable();
    if (effect.phase === "pending")
      r.effect.evidence = captureAuthorizationStoreOutcome(r.env, {
        owner: r.record.owner,
        effectId: key,
        kind: effect.kind,
        userId: r.record.userId,
        grantId: effect.grantId,
        tokenIds: effect.tokenIds,
        deleteProof: {
          family: "receipt",
          root: { key: r.key, value: r.value },
          effect: r.effect.value,
        },
      });
    return;
  }
  const pending = { ...effect, phase: "pending" as const };
  if (
    !r.effect ||
    r.effect.key !== key ||
    JSON.stringify(r.effect.effect) !== JSON.stringify(pending)
  )
    throw unavailable();
  if ((await drainOAuthEffects(r.env)).uncertain) throw unavailable();
  if (!r.effect.evidence) throw unavailable();
  const outcome = finishAuthorizationStoreOutcome(r.env, r.effect.evidence);
  r.effect.evidence = undefined;
  if (outcome.method !== "settled") throw unavailable();
  await sameAuthority(r);
  const definite = data(effect, outcome);
  const checkpoint = r.env.DB.prepare(
    `update settings set value=? where key=? and value=? and ${OWNED}`,
  ).bind(definite, key, r.effect.value, ...ownedArgs(r));
  if (operation.execution === "effects" && operation.stage === "issued") {
    const progress = operation.cleanup;
    if (
      !progress ||
      progress.grantId !== effect.grantId ||
      progress.index !== effect.index ||
      (effect.kind === "replacement-token-page"
        ? progress.step !== "token-page" || progress.cursor !== effect.cursor
        : effect.kind !== "replacement-grant-delete" ||
          progress.step !== "grant-delete")
    )
      throw unavailable();
    const nextProgress =
      effect.kind === "replacement-grant-delete"
        ? {
            ...progress,
            step: "member" as const,
            after: effect.grantId,
            completed: progress.completed + 1,
            grantId: null,
            index: 0,
            cursor: null,
          }
        : {
            ...progress,
            step:
              effect.nextCursor === null
                ? ("grant-delete" as const)
                : ("token-page" as const),
            index:
              effect.nextCursor === null ? progress.index : progress.index + 1,
            cursor: effect.nextCursor,
          };
    const next: RecordValue = {
      ...r.record,
      operation: { ...operation, cleanup: nextProgress },
    };
    const value = JSON.stringify(next);
    const result = await r.env.DB.batch([
      checkpoint,
      r.env.DB.prepare(`update settings set value=? where key=? and value=? and ${OWNED}
        and exists(select 1 from settings where key=? and value=?)`).bind(
        value,
        r.key,
        r.value,
        ...ownedArgs(r),
        key,
        definite,
      ),
    ]);
    if (result.some((part) => part.meta.changes !== 1)) throw unavailable();
    r.record = next;
    r.value = value;
    r.possibleValues = new Set([value]);
  } else if ((await checkpoint.run()).meta.changes !== 1) throw unavailable();
  if (effect.kind === "new-grant-put" && outcome.authoritative !== "applied")
    throw unavailable();
  if (effect.kind === "replacement-grant-delete")
    r.replacementsDone = (r.replacementsDone ?? 0) + 1;
  if (!r.stageHold) r.route.DB = undefined;
  r.effect.reservation?.release();
  r.effect = undefined;
}

/**
 * One canonical admitted orphan, without a lease or process-liveness guess.
 * The exact CAS also cancels a live caller: its first-effect writing CAS
 * then loses. Writing, provider and unknown rows are never selected here.
 */
export async function cancelAdmittedAuthorizationReceipt(
  env: Env,
): Promise<{ examined: boolean; cancelled: boolean }> {
  const row = await env.DB.prepare(
    `select key,value from settings where key like 'oauth:receipt:%'
     and json_valid(value) and json_extract(value,'$.v')=1
     and json_extract(value,'$.phase')='admitted' and json_type(value,'$.producer') is null and json_type(value,'$.queued') is null order by key limit 1`,
  ).first<{ key: string; value: string }>();
  if (!row) return { examined: false, cancelled: false };
  return cancelReceiptRow(env, row);
}

type ReceiptRow = { key: string; value: string };

function releaseHandoffReference(
  env: Env,
  owner: string,
  key: string,
  value: string,
) {
  const reference = handoffReference(owner);
  return env.DB.prepare(
    `delete from settings where key=? and value=? and exists
     (select 1 from settings where key=? and value=?
      and json_extract(value,'$.phase') in ('committed','aborted'))`,
  ).bind(reference.key, reference.value, key, value);
}

function releaseProducerStatement(r: Receipt, terminal: string) {
  // Both controls are changed by this ONE statement. A concurrent retirement
  // with a different closer, generation or owner makes the whole release a
  // no-op. No generation bump: the newly issued grant remains valid.
  const target = `json_extract(value,'$.producer')=?
    and ((key=? and json_extract(value,'$.generation')=?) or (key=? and json_extract(value,'$.generation')=?))
    and (json_extract(value,'$.phase')='open' or (json_extract(value,'$.phase')='closing' and json_extract(value,'$.closingPurpose')='replacement' and json_extract(value,'$.closer')=?))`;
  const args = [
    r.record.owner,
    r.userKey,
    r.record.userGeneration,
    r.clientKey,
    r.record.clientGeneration,
    r.record.owner,
  ];
  return r.env.DB.prepare(`with eligible as materialized
    (select count(*) as n from settings where key in (?,?) and ${target})
    update settings set value=json_remove(json_set(value,'$.phase','open'),'$.producer','$.closer','$.closingPurpose')
    where key in (?,?) and ${target} and (select n from eligible)=2
    and exists(select 1 from settings where key=? and value=? and json_extract(value,'$.phase') in ('committed','aborted'))`).bind(
    r.userKey,
    r.clientKey,
    ...args,
    r.userKey,
    r.clientKey,
    ...args,
    r.key,
    terminal,
  );
}

async function cancelReceiptRow(env: Env, row: ReceiptRow) {
  const record = JSON.parse(row.value) as RecordValue;
  if (
    !canonicalId(record.owner) ||
    row.key !== `oauth:receipt:${record.owner}` ||
    record.phase !== "admitted" ||
    record.operation !== undefined ||
    record.producer !== undefined ||
    record.queued !== undefined ||
    !record.userId ||
    !record.clientId ||
    !canonicalId(record.userGeneration) ||
    !canonicalId(record.clientGeneration) ||
    !canonicalId(record.auditId) ||
    typeof record.authority !== "string"
  )
    throw unavailable();
  const value = JSON.stringify({ ...record, phase: "aborted" });
  const result = await env.DB.batch([
    env.DB.prepare("update settings set value=? where key=? and value=?").bind(
      value,
      row.key,
      row.value,
    ),
    releaseHandoffReference(env, record.owner, row.key, value),
  ]);
  return { examined: true, cancelled: result[0]?.meta.changes === 1 };
}

/** One definite provider handoff, recovered from owned durable state only. */
export async function recoverAuthorizationHandoff(
  env: Env,
): Promise<{ examined: boolean; committed: boolean }> {
  const row = await env.DB.prepare(
    `select key,value from settings where key like 'oauth:receipt:%'
     and json_valid(value) and json_extract(value,'$.v')=1
     and json_extract(value,'$.phase')='provider' order by key limit 1`,
  ).first<{ key: string; value: string }>();
  if (!row) return { examined: false, committed: false };
  return recoverHandoffRow(env, row);
}

async function recoverHandoffRow(env: Env, row: ReceiptRow, finish = false) {
  const record = JSON.parse(row.value) as RecordValue;
  if (
    record.v !== 1 ||
    !["provider", "committed"].includes(record.phase) ||
    !canonicalId(record.owner) ||
    row.key !== `oauth:receipt:${record.owner}` ||
    !record.userId ||
    !record.clientId ||
    !canonicalId(record.userGeneration) ||
    !canonicalId(record.clientGeneration) ||
    !canonicalId(record.auditId) ||
    !canonicalId(record.grantId) ||
    typeof record.authority !== "string" ||
    typeof record.clientName !== "string" ||
    auditText(record.clientName) !== record.clientName ||
    record.operation?.v !== 2 ||
    record.operation.kind !== "authorization" ||
    record.operation.stage !== "provider-returned" ||
    record.operation.grantId !== record.grantId ||
    record.operation.manifest !== manifestKey(record.owner) ||
    !Number.isSafeInteger(record.operation.count) ||
    record.operation.count < 0 ||
    !/^[a-f0-9]{64}$/.test(record.operation.digest)
  )
    throw unavailable();
  const e = oauthEnv(env);
  const cap = Object.freeze({ [receiptBrand]: true as const });
  receipts.set(cap, {
    env: e,
    api: oauthApi(e, true),
    key: row.key,
    userKey: controlKey("user", record.userId),
    clientKey: controlKey("client", record.clientId),
    request: "",
    record,
    value: row.value,
    possibleValues: new Set([row.value]),
    busy: false,
    uncertain: false,
  });
  await commitAuthorizationReceipt(cap, { clientName: record.clientName });
  if (finish) await finishAuthorizationHandoff(cap);
  return { examined: true, committed: true };
}

type RecoveryClose = {
  v: 1;
  owner: string;
  receipt: string;
  userId: string;
  clientId: string;
  userGeneration: string;
  clientGeneration: string;
  authority: string;
  phase: "closing" | "drained" | "committed";
  purpose: "handoff" | "replacement";
  /** Exact post-fence value; no old producer can regain its previous CAS. */
  checkpoint?: string;
};
const recoveryKey = (owner: string) => `oauth:recovery:${owner}`;
const recoveryReference = (owner: string) => ({
  key: `oauth:receipt-ref:${owner}:recovery`,
  value: JSON.stringify({
    v: 1,
    kind: "recovery",
    owner,
    key: recoveryKey(owner),
  }),
});
const RECOVERY_CURSOR = "oauth:receipt-maintenance:recovery-cursor";
type RetirementCollection = {
  v: 1;
  terminal: "retired" | "cancelled";
  count: number;
  digest: string;
  pages: number;
  remaining: number;
  effects: number;
  effectsRemaining: number;
  effectProof: string;
  proof: string;
  headerProof: string | null;
  sealRemoved: boolean;
  manifestRemoved: boolean;
};
type ClientRetirement = {
  v: 1;
  kind: "ungranted-client";
  owner: string;
  clientId: string;
  generation: string;
  authority: string;
  day: string;
  phase: "closing" | "cancelled" | "ready-to-delete" | "retired";
  /** Absent on historical private candidates: never infer none from absence. */
  incomingProducer?: null | IncomingProducer;
  parentHandoff?:
    | { state: "pending" }
    | { state: "released"; proof: "no-producer" }
    | {
        state: "released";
        phase: "committed" | "aborted" | "interrupted" | "drained";
        proof: string;
      };
  collection?: RetirementCollection;
};
const retirementKey = (owner: string) => `oauth:retirement:${owner}`;
function parseClientRetirement(
  row: ReceiptRow,
  authority: string,
): ClientRetirement {
  const r = JSON.parse(row.value) as ClientRetirement;
  const keys = Object.keys(r).sort().join(",");
  if (
    (keys !== "authority,clientId,day,generation,kind,owner,phase,v" &&
      keys !==
        "authority,clientId,day,generation,incomingProducer,kind,owner,parentHandoff,phase,v" &&
      keys !==
        "authority,clientId,collection,day,generation,incomingProducer,kind,owner,parentHandoff,phase,v") ||
    r.v !== 1 ||
    r.kind !== "ungranted-client" ||
    !canonicalId(r.owner) ||
    row.key !== retirementKey(r.owner) ||
    !canonicalId(r.generation) ||
    r.authority !== authority ||
    typeof r.clientId !== "string" ||
    !r.clientId ||
    r.clientId.length > 256 ||
    !/^\d{4}-\d{2}-\d{2}$/.test(r.day) ||
    !["closing", "cancelled", "ready-to-delete", "retired"].includes(r.phase)
  )
    throw unavailable();
  if (keys === "authority,clientId,day,generation,kind,owner,phase,v") return r;
  const p = r.incomingProducer,
    h = r.parentHandoff;
  if (p !== null && !validIncomingProducer(p)) throw unavailable();
  if (
    !h ||
    (h.state === "pending"
      ? Object.keys(h).join(",") !== "state"
      : h.state !== "released" ||
        !["cancelled", "retired"].includes(r.phase) ||
        (p === null
          ? Object.keys(h).sort().join(",") !== "proof,state" ||
            h.proof !== "no-producer"
          : Object.keys(h).sort().join(",") !== "phase,proof,state" ||
            !("phase" in h) ||
            !(
              p?.family === "refresh-group"
                ? ["drained"]
                : p?.family === "writer"
                  ? ["committed", "aborted", "interrupted"]
                  : ["committed", "aborted"]
            ).includes(h.phase) ||
            !/^[a-f0-9]{64}$/.test(h.proof)))
  )
    throw unavailable();
  if (Object.hasOwn(r, "collection") && !r.collection) throw unavailable();
  if (r.collection) {
    const c = r.collection;
    if (
      Object.keys(c).sort().join(",") !==
        "count,digest,effectProof,effects,effectsRemaining,headerProof,manifestRemoved,pages,proof,remaining,sealRemoved,terminal,v" ||
      c.v !== 1 ||
      c.terminal !== r.phase ||
      !["retired", "cancelled"].includes(c.terminal) ||
      h.state !== "released" ||
      [c.count, c.pages, c.remaining, c.effects, c.effectsRemaining].some(
        (n) => !Number.isSafeInteger(n) || n < 0,
      ) ||
      c.remaining > c.count ||
      c.effectsRemaining > c.effects ||
      ![c.digest, c.proof, c.effectProof].every(
        (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s),
      ) ||
      (c.headerProof !== null && !/^[a-f0-9]{64}$/.test(c.headerProof)) ||
      typeof c.sealRemoved !== "boolean" ||
      typeof c.manifestRemoved !== "boolean" ||
      (c.manifestRemoved &&
        (c.remaining !== 0 || c.effectsRemaining !== 0 || !c.sealRemoved)) ||
      (c.headerProof === null &&
        (c.terminal !== "cancelled" ||
          c.count !== 0 ||
          c.pages !== 0 ||
          c.effects !== 0 ||
          !c.manifestRemoved ||
          !c.sealRemoved)) ||
      (c.terminal === "retired" &&
        (c.pages < 1 || c.effects < 1 || c.headerProof === null))
    )
      throw unavailable();
  }
  return r;
}
const retirementReference = (producer: string, owner: string) => ({
  key: `oauth:receipt-ref:${producer}:retirement:${owner}`,
  value: JSON.stringify({
    v: 1,
    kind: "retirement",
    owner: producer,
    retirement: owner,
  }),
});
const writerRetirementReference = (producer: string, owner: string) => ({
  ...retirementReference(producer, owner),
  key: `oauth:writer-ref:${producer}:retirement:${owner}`,
});

/** Server-owned eligibility, not a caller-supplied client/delete command. */
export async function beginUngrantedClientRetirement(env: Env) {
  assertRawAuthorizationBindings(env);
  return maintenanceUnit(env, 47, async (reserved) => {
    const e = oauthEnv(reserved),
      { authority } = await oauthStoreAuthority(e);
    const cutoff = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const cursor = "oauth:receipt-maintenance:client-admission-cursor";
    await e.DB.prepare(INIT_CONTROL).bind(cursor, "").run();
    const after = await e.DB.prepare("select value from settings where key=?")
      .bind(cursor)
      .first<string>("value");
    if (after === null || (after && !after.startsWith("client:")))
      throw unavailable();
    const select = (from: string) =>
      e.DB.prepare(
        "select key,day from counters where key>? and key like 'client:%' and n=0 and day<? order by key limit 1",
      )
        .bind(from, cutoff)
        .first<{ key: string; day: string }>();
    const eligible = (await select(after)) ?? (after ? await select("") : null);
    if (!eligible)
      return { outcome: "empty" as const, complete: false as const };
    let originalError: unknown;
    const report: {
      outcome: "pending" | "closed" | "unknown";
      complete: false;
      checkpointed: boolean;
      error?: unknown;
    } = {
      outcome: "pending",
      complete: false as const,
      checkpointed: false,
    };
    try {
      const clientId = eligible.key.slice(7),
        owner = newId(),
        key = retirementKey(owner),
        control = controlKey("client", clientId);
      if (!clientId || !/^\d{4}-\d{2}-\d{2}$/.test(eligible.day))
        throw unavailable();
      const result = await e.DB.batch([
        e.DB.prepare(INIT_CONTROL).bind(
          control,
          JSON.stringify({ v: 1, generation: newId(), phase: "open" }),
        ),
        e.DB.prepare(`insert into settings(key,value) select ?,json_object('v',1,'kind','ungranted-client','owner',?,'clientId',?,'generation',json_extract(c.value,'$.generation'),'authority',?,'day',?,'phase','closing',
          'incomingProducer',json(case when json_type(c.value,'$.producer') is null then 'null' else case when json_extract(c.value,'$.producerKind')='refresh-group' then json_object('family','refresh-group','owner',json_extract(c.value,'$.producer'),'sealId',json_extract(c.value,'$.producer')) else json_object('family',case when json_extract(c.value,'$.producerKind')='writer' then 'writer' else 'receipt' end,'owner',json_extract(c.value,'$.producer')) end end),'parentHandoff',json_object('state','pending'))
        from settings c where c.key=? and json_valid(c.value) and json_extract(c.value,'$.v')=1 and json_type(c.value,'$.generation')='text'
        and json_extract(c.value,'$.phase')='open' and (json_type(c.value,'$.producer') is null or (json_type(c.value,'$.producer')='text' and length(json_extract(c.value,'$.producer')) between 1 and 128 and json_extract(c.value,'$.producer') not glob '*[^A-Za-z0-9_-]*' and (json_type(c.value,'$.producerKind') is null or json_extract(c.value,'$.producerKind') in ('writer','refresh-group'))))
        and exists(select 1 from counters where key=? and n=0 and day=?)`).bind(
          key,
          owner,
          clientId,
          authority,
          eligible.day,
          control,
          eligible.key,
          eligible.day,
        ),
        e.DB.prepare(
          `update settings set value=json_set(value,'$.phase','closing','$.closingPurpose','retirement','$.closer',?) where key=? and changes()=1 and exists(select 1 from settings where key=?)`,
        ).bind(owner, control, key),
        // Take the existing producer's proof reference in the close transaction,
        // before a terminal writer/GC can race away the evidence we depend on.
        e.DB.prepare(`insert into settings(key,value) select case json_extract(value,'$.producerKind') when 'writer' then 'oauth:writer-ref:' when 'refresh-group' then 'oauth:refresh-group-ref:' else 'oauth:receipt-ref:' end||json_extract(value,'$.producer')||':retirement:'||?,json_patch(json_object('v',1,'kind','retirement','owner',json_extract(value,'$.producer'),'retirement',?),case when json_extract(value,'$.producerKind')='refresh-group' then json_object('sealId',json_extract(value,'$.producer')) else '{}' end)
        from settings where key=? and json_extract(value,'$.closer')=? and json_type(value,'$.producer')='text' and exists(select 1 from settings where key=?)`).bind(
          owner,
          owner,
          control,
          owner,
          key,
        ),
      ]);
      report.outcome =
        result[1]?.meta.changes === 1 && result[2]?.meta.changes === 1
          ? "closed"
          : "pending";
    } catch (error) {
      originalError = error;
      report.error = error;
      report.outcome = "unknown";
    }
    try {
      const checkpoint = await e.DB.prepare(
        "update settings set value=? where key=? and value=?",
      )
        .bind(eligible.key, cursor, after)
        .run();
      report.checkpointed = checkpoint.meta.changes === 1;
    } catch (error) {
      throw Object.assign(
        new AggregateError(
          originalError === undefined ? [error] : [originalError, error],
          "client_retirement_admission_cursor_failed",
        ),
        { progress: report },
      );
    }
    return report;
  });
}

/**
 * One close/drain/cancel-or-ready stage. Deliberately does NOT call the
 * provider's opaque deleteClient loop or certify all untracked HTTP drained.
 * Its ready state remains durable work for the bounded deletion executor.
 */
export async function advanceUngrantedClientRetirement(env: Env) {
  assertRawAuthorizationBindings(env);
  return maintenanceUnit(env, 47, async (reserved) => {
    const e = oauthEnv(reserved),
      cursor = "oauth:receipt-maintenance:retirement-cursor";
    await e.DB.prepare(INIT_CONTROL).bind(cursor, "").run();
    const after = await e.DB.prepare("select value from settings where key=?")
      .bind(cursor)
      .first<string>("value");
    if (after === null || (after && !after.startsWith("oauth:retirement:")))
      throw unavailable();
    const select = (from: string) =>
      e.DB.prepare(
        "select key,value from settings where key>? and key>='oauth:retirement:' and key<'oauth:retirement;' and json_valid(value) and json_extract(value,'$.phase')='closing' order by key limit 1",
      )
        .bind(from)
        .first<ReceiptRow>();
    const row = (await select(after)) ?? (after ? await select("") : null);
    if (!row)
      return {
        outcome: "empty" as const,
        complete: false as const,
        checkpointed: true,
      };
    const report: {
      outcome:
        | "pending"
        | "producer-committed"
        | "producer-drained"
        | "queued-cancelled"
        | "cancelled"
        | "ready"
        | "unknown";
      complete: false;
      checkpointed?: boolean;
      error?: unknown;
    } = { outcome: "pending", complete: false };
    try {
      const r = parseClientRetirement(
          row,
          (await oauthStoreAuthority(e)).authority,
        ),
        controlKeyValue = controlKey("client", r.clientId);
      if (
        r.phase !== "closing" ||
        r.incomingProducer === undefined ||
        r.parentHandoff?.state !== "pending"
      )
        throw unavailable();
      const current = await e.DB.prepare(
        "select value from settings where key=?",
      )
        .bind(controlKeyValue)
        .first<string>("value");
      if (current === null) throw unavailable();
      const control = JSON.parse(current);
      if (
        control.v !== 1 ||
        control.generation !== r.generation ||
        control.phase !== "closing" ||
        control.closingPurpose !== "retirement" ||
        control.closer !== r.owner
      )
        throw unavailable();
      let drained = control.producer === undefined;
      if (!drained) {
        if (!canonicalId(control.producer)) throw unavailable();
        if (
          !r.incomingProducer ||
          r.incomingProducer.owner !== control.producer ||
          r.incomingProducer.family !== producerFamily(control.producerKind)
        )
          throw unavailable();
        if (control.producerKind === "writer") {
          // This is a separate fixed frame, never appended to receipt
          // tracking or to final eligibility/deletion in the same invocation.
          const ref = writerRetirementReference(control.producer, r.owner);
          const key = sdkWriterKey(control.producer);
          const value = await e.DB.prepare(
            "select value from settings where key=? and exists(select 1 from settings where key=? and value=?)",
          )
            .bind(key, ref.key, ref.value)
            .first<string>("value");
          if (value !== null) {
            const writer = JSON.parse(value) as SDKWriterRecord;
            if (
              writer.v !== 1 ||
              writer.owner !== control.producer ||
              writer.clientId !== r.clientId ||
              writer.clientGeneration !== r.generation ||
              writer.authority !== r.authority
            )
              throw unavailable();
            if (writer.phase === "committed" || writer.phase === "aborted") {
              const targets = writerTargets(writer);
              const result = await e.DB.batch([
                e.DB.prepare(`update settings set value=json_remove(value,'$.producer','$.producerKind') where case when json_valid(value) then json_extract(value,'$.producer')=? and json_extract(value,'$.producerKind')='writer'
                  and exists(select 1 from json_each(?) j where settings.key=json_extract(j.value,'$.key') and json_extract(settings.value,'$.generation')=json_extract(j.value,'$.generation')) else 0 end
                  and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)`).bind(
                  writer.owner,
                  JSON.stringify(targets),
                  key,
                  value,
                  row.key,
                  row.value,
                  controlKeyValue,
                  current,
                ),
              ]);
              // The retirement still owns its handoff even after this
              // producer is drained. Its exact reference is collected only
              // after the referencing retirement is terminal/cancelled.
              if ((result[0]?.meta.changes ?? 0) > 0)
                report.outcome = "producer-drained";
            }
            // Writing/unknown is retained; neither absence nor an empty new
            // tracker is proof of a completed old store branch.
          }
        } else if (control.producerKind === "refresh-group") {
          // Only S/P/D on the original group can prove its own drainage.
          report.outcome = "pending";
        } else {
          if (control.producerKind !== undefined) throw unavailable();
          const ownerKey = `oauth:receipt:${control.producer}`;
          const ownedValue = await e.DB.prepare(
            "select value from settings where key=? and exists(select 1 from settings where key=? and value=?)",
          )
            .bind(
              ownerKey,
              retirementReference(control.producer, r.owner).key,
              retirementReference(control.producer, r.owner).value,
            )
            .first<string>("value");
          if (ownedValue !== null) {
            let writer = JSON.parse(ownedValue) as RecordValue;
            if (
              writer.owner !== control.producer ||
              writer.clientId !== r.clientId ||
              writer.clientGeneration !== r.generation ||
              writer.authority !== r.authority
            )
              throw unavailable();
            if (
              writer.phase === "admitted" &&
              writer.producer &&
              !writer.operation &&
              typeof writer.requestDigest === "string"
            ) {
              const aborted = JSON.stringify({ ...writer, phase: "aborted" });
              const stopped = await e.DB.batch([
                e.DB.prepare(
                  "update settings set value=? where key=? and value=? and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)",
                ).bind(
                  aborted,
                  ownerKey,
                  ownedValue,
                  row.key,
                  row.value,
                  controlKeyValue,
                  current,
                ),
                releaseHandoffReference(e, writer.owner, ownerKey, aborted),
              ]);
              if (stopped[0]?.meta.changes !== 1) throw unavailable();
              writer = { ...writer, phase: "aborted" };
            }
            if (writer.phase === "provider") {
              // Commit/tracking is one complete stage. Do not append control
              // release, queue cancellation and final eligibility to its suffix.
              await recoverHandoffRow(
                e,
                { key: ownerKey, value: ownedValue },
                true,
              );
              report.outcome = "producer-committed";
            } else if (
              writer.phase === "committed" ||
              writer.phase === "aborted"
            ) {
              if (writer.phase !== "aborted")
                await recoverHandoffRow(
                  e,
                  { key: ownerKey, value: ownedValue },
                  true,
                );
              const terminal = JSON.stringify({
                ...writer,
                phase: writer.phase === "aborted" ? "aborted" : "committed",
              });
              // Positive exact handoff only. Clear terminal producer ownership
              // without opening ANY closer; preserve every target generation.
              const result = await e.DB.batch([
                e.DB.prepare(`update settings set value=json_remove(value,'$.producer') where key in (?,?) and json_extract(value,'$.producer')=?
                and ((key=? and json_extract(value,'$.generation')=?) or (key=? and json_extract(value,'$.generation')=?))
                and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)
                and exists(select 1 from settings where key=? and json_extract(value,'$.generation')=? and json_extract(value,'$.closer')=? and json_extract(value,'$.phase')='closing' and json_extract(value,'$.closingPurpose')='retirement')
                and (?='aborted' or exists(select 1 from settings where key=? and value=?))`).bind(
                  controlKey("user", writer.userId),
                  controlKeyValue,
                  writer.owner,
                  controlKey("user", writer.userId),
                  writer.userGeneration,
                  controlKeyValue,
                  writer.clientGeneration,
                  row.key,
                  row.value,
                  ownerKey,
                  terminal,
                  controlKeyValue,
                  r.generation,
                  r.owner,
                  writer.phase,
                  proofReferences(writer, terminal)[0].key,
                  proofReferences(writer, terminal)[0].value,
                ),
              ]);
              if ((result[0]?.meta.changes ?? 0) > 0)
                report.outcome = "producer-drained";
              // A new invocation performs the independent no-writer/queue/n1
              // stage; there is no opaque continuation loop in this frame.
            }
          }
        }
      }
      if (drained) {
        const legacy =
          await e.DB.prepare(`select key from settings where key>='oauth:receipt:' and key<'oauth:receipt;' and case when not json_valid(value) then 1
          when json_extract(value,'$.v') is not 1 or json_type(value,'$.owner') is not 'text' or json_type(value,'$.userId') is not 'text'
            or json_type(value,'$.clientId') is not 'text' or json_type(value,'$.clientGeneration') is not 'text' or json_type(value,'$.phase') is not 'text' then 1
          else json_extract(value,'$.clientId')=? and json_extract(value,'$.clientGeneration')=?
            and json_extract(value,'$.phase') not in ('committed','aborted')
            and not (json_extract(value,'$.phase')='admitted' and json_type(value,'$.producer') is null and json_type(value,'$.operation') is null) end limit 1`)
            .bind(r.clientId, r.generation)
            .first();
        if (legacy) drained = false;
      }
      if (drained) {
        const queued =
          await e.DB.prepare(`select key,value from settings where key>='oauth:receipt:' and key<'oauth:receipt;' and json_valid(value)
          and json_extract(value,'$.clientId')=? and json_extract(value,'$.clientGeneration')=? and json_extract(value,'$.phase')='admitted'
          and json_type(value,'$.producer') is null and json_type(value,'$.operation') is null order by key limit 1`)
            .bind(r.clientId, r.generation)
            .first<ReceiptRow>();
        if (queued) {
          const q = JSON.parse(queued.value) as RecordValue,
            aborted = JSON.stringify({ ...q, phase: "aborted" });
          if (
            !canonicalId(q.owner) ||
            queued.key !== `oauth:receipt:${q.owner}`
          )
            throw unavailable();
          const result = await e.DB.batch([
            e.DB.prepare(`update settings set value=? where key=? and value=? and exists(select 1 from settings where key=? and value=?)
              and exists(select 1 from settings where key=? and json_extract(value,'$.closer')=? and json_extract(value,'$.generation')=? and json_extract(value,'$.phase')='closing' and json_extract(value,'$.closingPurpose')='retirement' and json_type(value,'$.producer') is null)`).bind(
              aborted,
              queued.key,
              queued.value,
              row.key,
              row.value,
              controlKeyValue,
              r.owner,
              r.generation,
            ),
            releaseHandoffReference(e, q.owner, queued.key, aborted),
          ]);
          if (result[0]?.meta.changes !== 1) throw unavailable();
          report.outcome = "queued-cancelled";
        } else {
          const counter = await e.DB.prepare(
            "select n,day from counters where key=?",
          )
            .bind(`client:${r.clientId}`)
            .first<{ n: number; day: string }>();
          // Missing/changed eligibility is NOT proof of deletion. Cancel only
          // positive n1; otherwise retain the exact original n0/day contract.
          if (counter?.n === 1 || (counter?.n === 0 && counter.day === r.day)) {
            const cancel = counter.n === 1,
              value = JSON.stringify({
                ...r,
                phase: cancel ? "cancelled" : "ready-to-delete",
              });
            const result = await e.DB.batch([
              e.DB.prepare(`update settings set value=? where key=? and value=? and exists(select 1 from counters where key=? and n=? and day=?)
                and exists(select 1 from settings where key=? and json_extract(value,'$.closer')=? and json_extract(value,'$.generation')=? and json_extract(value,'$.phase')='closing' and json_extract(value,'$.closingPurpose')='retirement' and json_type(value,'$.producer') is null)`).bind(
                value,
                row.key,
                row.value,
                `client:${r.clientId}`,
                counter.n,
                counter.day,
                controlKeyValue,
                r.owner,
                r.generation,
              ),
              ...(cancel
                ? [
                    e.DB.prepare(`update settings set value=json_remove(json_set(value,'$.phase','open'),'$.closer','$.closingPurpose') where key=? and changes()=1 and json_extract(value,'$.closer')=?
                and json_extract(value,'$.generation')=? and exists(select 1 from settings where key=? and value=?)`).bind(
                      controlKeyValue,
                      r.owner,
                      r.generation,
                      row.key,
                      value,
                    ),
                  ]
                : []),
            ]);
            if (result.some((part) => part.meta.changes !== 1))
              throw unavailable();
            report.outcome = cancel ? "cancelled" : "ready";
          }
        }
      }
    } catch (error) {
      report.outcome = "unknown";
      report.error = error;
    }
    try {
      const changed = await e.DB.prepare(
        "update settings set value=? where key=? and value=?",
      )
        .bind(row.key, cursor, after)
        .run();
      report.checkpointed = changed.meta.changes === 1;
    } catch (error) {
      throw Object.assign(
        new AggregateError(
          report.error === undefined ? [error] : [report.error, error],
          "client_retirement_and_cursor_failed",
        ),
        { progress: report },
      );
    }
    return report;
  });
}
const CLOSING_TARGETS = `exists(select 1 from settings where key=? and json_extract(value,'$.generation')=?
  and json_extract(value,'$.phase')='closing' and json_extract(value,'$.closingPurpose')='replacement' and json_extract(value,'$.producer')=json_extract(value,'$.closer') and json_extract(value,'$.closer')=?)
  and exists(select 1 from settings where key=? and json_extract(value,'$.generation')=?
  and json_extract(value,'$.phase')='closing' and json_extract(value,'$.closingPurpose')='replacement' and json_extract(value,'$.producer')=json_extract(value,'$.closer') and json_extract(value,'$.closer')=?)`;
const closingArgs = (close: RecoveryClose) => [
  controlKey("user", close.userId),
  close.userGeneration,
  close.owner,
  controlKey("client", close.clientId),
  close.clientGeneration,
  close.owner,
];

/** The original live caller cannot finish delivery; retain, never replay it. */
export async function retainAuthorizationHandoff(
  receipt: AuthorizationReceipt,
) {
  const r = owned(receipt);
  if (
    (r.record.phase !== "provider" &&
      !(
        r.record.phase === "writing" &&
        r.record.operation?.stage === "issued" &&
        r.liveResponse
      )) ||
    !maintenanceCensus()
  )
    throw unavailable();
  const hold = reserveMaintenanceUnit(47);
  if (!hold) throw unavailable();
  r.busy = true;
  const previous = r.route?.DB;
  if (r.route) r.route.DB = withRetries({ ...r.env, DB: hold.DB }).DB;
  try {
    await drainOAuthEffects(r.env);
    await retainUnknown(r);
  } finally {
    if (r.route) r.route.DB = previous;
    r.busy = false;
    hold.release();
  }
}

/** Close this actual settled producer's targets; no caller-selected target/actor. */
export function beginAuthorizationRecoveryClose(receipt: AuthorizationReceipt) {
  return beginReceiptClose(receipt, "handoff");
}
export function beginPreparedAuthorizationClose(receipt: AuthorizationReceipt) {
  return beginReceiptClose(receipt, "replacement");
}
async function beginReceiptClose(
  receipt: AuthorizationReceipt,
  purpose: RecoveryClose["purpose"],
) {
  const r = receipts.get(receipt);
  if (!r || r.busy || !maintenanceCensus()) throw unavailable();
  const hold = reserveMaintenanceUnit(47);
  if (!hold) throw unavailable();
  r.busy = true;
  try {
    // The original live store, not a fresh tracker. Rejections retain unknown
    // ownership; drainage merely establishes these actual branches settled.
    await drainOAuthEffects(r.env);
    const e = withRetries({ ...r.env, DB: hold.DB });
    const value = await e.DB.prepare("select value from settings where key=?")
      .bind(r.key)
      .first<string>("value");
    if (value === null) throw unavailable();
    const record = JSON.parse(value) as RecordValue;
    if (
      record.owner !== r.record.owner ||
      record.userId !== r.record.userId ||
      record.clientId !== r.record.clientId ||
      record.userGeneration !== r.record.userGeneration ||
      record.clientGeneration !== r.record.clientGeneration ||
      !(
        purpose === "handoff" ? ["provider", "unknown"] : ["writing", "unknown"]
      ).includes(record.phase) ||
      !(
        purpose === "handoff" ? ["provider-returned"] : ["minting", "issued"]
      ).includes(record.operation?.stage ?? "") ||
      typeof record.clientName !== "string" ||
      auditText(record.clientName) !== record.clientName ||
      (await oauthStoreAuthority(e)).authority !== record.authority
    )
      throw unavailable();
    const closed: RecoveryClose = {
      v: 1,
      owner: record.owner,
      receipt: r.key,
      userId: record.userId,
      clientId: record.clientId,
      userGeneration: record.userGeneration,
      clientGeneration: record.clientGeneration,
      authority: record.authority,
      phase: "closing",
      purpose,
    };
    const closeValue = JSON.stringify(closed);
    const key = recoveryKey(record.owner);
    const reference = recoveryReference(record.owner);
    const result = await e.DB.batch([
      e.DB.prepare(`insert into settings(key,value) select ?,? where exists(select 1 from settings where key=? and value=?)
        and exists(select 1 from settings where key=? and json_extract(value,'$.phase')='open' and json_extract(value,'$.generation')=? and json_extract(value,'$.producer')=?)
        and exists(select 1 from settings where key=? and json_extract(value,'$.phase')='open' and json_extract(value,'$.generation')=? and json_extract(value,'$.producer')=?)`).bind(
        key,
        closeValue,
        r.key,
        value,
        r.userKey,
        record.userGeneration,
        record.owner,
        r.clientKey,
        record.clientGeneration,
        record.owner,
      ),
      ...[r.userKey, r.clientKey].map((target) =>
        e.DB.prepare(`update settings set value=json_set(value,'$.phase','closing','$.closingPurpose','replacement','$.closer',?)
        where key=? and exists(select 1 from settings where key=? and value=?)`).bind(
          record.owner,
          target,
          key,
          closeValue,
        ),
      ),
      e.DB.prepare(
        "insert into settings(key,value) select ?,? where exists(select 1 from settings where key=? and value=?)",
      ).bind(reference.key, reference.value, key, closeValue),
    ]);
    if (result.some((part) => part.meta.changes !== 1)) throw unavailable();
  } finally {
    r.busy = false;
    hold.release();
  }
}

/**
 * One receipt-writer drain/positive handoff stage. Inactive until every issuer
 * is enrolled in these admissions; this is not proof about untracked HTTP.
 * Controls remain closing: a legitimate new-generation reopen is separate.
 */
export async function advanceAuthorizationRecoveryClose(env: Env) {
  assertRawAuthorizationBindings(env);
  if (!maintenanceCensus()) throw unavailable();
  return maintenanceUnit(env, 47, async (reserved) => {
    const initial = maintenanceCensus();
    const e = oauthEnv(reserved);
    const report: {
      outcome:
        | "empty"
        | "cancelled-admission"
        | "pending"
        | "receipt-writers-drained"
        | "committed"
        | "unknown";
      owner?: string;
      checkpointed?: boolean;
      error?: unknown;
      census?: MaintenanceCensus;
    } = { outcome: "empty" };
    const finish = () => {
      const current = maintenanceCensus();
      if (initial && current) {
        report.census = { ...current };
        for (const key of Object.keys(current) as (keyof MaintenanceCensus)[])
          report.census[key] -= initial[key];
      }
      return report;
    };
    await e.DB.prepare(INIT_CONTROL).bind(RECOVERY_CURSOR, "").run();
    const after = await e.DB.prepare("select value from settings where key=?")
      .bind(RECOVERY_CURSOR)
      .first<string>("value");
    if (
      after === null ||
      (after !== "" && !after.startsWith("oauth:recovery:"))
    )
      throw unavailable();
    const select = (from: string) =>
      e.DB.prepare(`select key,value from settings where key>? and key>='oauth:recovery:' and key<'oauth:recovery;'
      and json_valid(value) and json_extract(value,'$.phase') in ('closing','drained') order by key limit 1`)
        .bind(from)
        .first<ReceiptRow>();
    let row = await select(after);
    if (!row && after) row = await select("");
    if (!row) return finish();
    try {
      const close = JSON.parse(row.value) as RecoveryClose;
      if (
        close.v !== 1 ||
        !canonicalId(close.owner) ||
        row.key !== recoveryKey(close.owner) ||
        close.receipt !== `oauth:receipt:${close.owner}` ||
        !canonicalId(close.userId) ||
        typeof close.clientId !== "string" ||
        !canonicalId(close.userGeneration) ||
        !canonicalId(close.clientGeneration)
      )
        throw unavailable();
      report.owner = close.owner;
      const value = await e.DB.prepare(
        `select value from settings where key=? and exists(select 1 from settings where key=? and value=?)`,
      )
        .bind(
          close.receipt,
          recoveryReference(close.owner).key,
          recoveryReference(close.owner).value,
        )
        .first<string>("value");
      if (value === null) throw unavailable();
      const record = JSON.parse(value) as RecordValue;
      if (
        record.owner !== close.owner ||
        record.userId !== close.userId ||
        record.clientId !== close.clientId ||
        record.userGeneration !== close.userGeneration ||
        record.clientGeneration !== close.clientGeneration ||
        record.authority !== close.authority ||
        !["handoff", "replacement"].includes(close.purpose) ||
        !(
          close.purpose === "handoff"
            ? ["provider-returned"]
            : ["minting", "issued", "provider-returned"]
        ).includes(record.operation?.stage ?? "") ||
        typeof record.clientName !== "string" ||
        auditText(record.clientName) !== record.clientName ||
        (await oauthStoreAuthority(e)).authority !== close.authority
      )
        throw unavailable();
      if (record.phase === "committed") {
        // Positive terminal proof survives a released gate and a new owner.
        // Finish this immutable receipt only; never reopen another closer.
        await recoverHandoffRow(e, { key: close.receipt, value }, true);
        const marked = await e.DB.prepare(
          "update settings set value=? where key=? and value=?",
        )
          .bind(
            JSON.stringify({ ...close, phase: "committed", checkpoint: value }),
            row.key,
            row.value,
          )
          .run();
        if (marked.meta.changes !== 1) throw unavailable();
        report.outcome = "committed";
      } else {
        const userKey = controlKey("user", close.userId),
          clientKey = controlKey("client", close.clientId);
        const controls = await e.DB.prepare(
          "select key,value from settings where key in (?,?)",
        )
          .bind(userKey, clientKey)
          .all<ReceiptRow>();
        if (
          [
            [userKey, close.userGeneration],
            [clientKey, close.clientGeneration],
          ].some(
            ([key, generation]) =>
              !controls.results.some((entry) => {
                const control = JSON.parse(entry.value);
                return (
                  entry.key === key &&
                  control.v === 1 &&
                  control.generation === generation &&
                  control.phase === "closing" &&
                  control.closingPurpose === "replacement" &&
                  control.producer === close.owner &&
                  control.closer === close.owner
                );
              }),
          )
        )
          throw unavailable();
        if (close.phase === "drained") {
          if (
            close.purpose === "replacement" &&
            record.operation?.stage !== "provider-returned"
          ) {
            report.outcome = "pending";
          } else {
            if (
              close.purpose === "replacement"
                ? !record.recoveryTag ||
                  record.recoveryTag !==
                    JSON.parse(close.checkpoint ?? "null")?.recoveryTag
                : value !== close.checkpoint
            )
              throw unavailable();
            await recoverHandoffRow(e, { key: close.receipt, value }, true);
            const result = await e.DB.prepare(
              "update settings set value=? where key=? and value=?",
            )
              .bind(
                JSON.stringify({ ...close, phase: "committed" }),
                row.key,
                row.value,
              )
              .run();
            if (result.meta.changes !== 1) throw unavailable();
            report.outcome = "committed";
          }
        } else {
          const relevant = `(json_extract(value,'$.userId')=? and json_extract(value,'$.userGeneration')=?)
          or (json_extract(value,'$.clientId')=? and json_extract(value,'$.clientGeneration')=?)`;
          const args = [
            close.userId,
            close.userGeneration,
            close.clientId,
            close.clientGeneration,
          ];
          // Queued calls have no operation/producer and cannot enter a writing
          // CAS without owning BOTH controls. They are not retirement victims.
          const blocker =
            await e.DB.prepare(`select key from settings s where key>='oauth:receipt:' and key<'oauth:receipt;'
            and key!=? and case when not json_valid(value) then 1
            when json_type(value,'$.userId') is not 'text' or json_type(value,'$.clientId') is not 'text'
              or json_type(value,'$.userGeneration') is not 'text' or json_type(value,'$.clientGeneration') is not 'text'
              or json_type(value,'$.phase') is not 'text' or json_extract(value,'$.v') is not 1 then 1
            else (${relevant}) and json_extract(value,'$.phase') not in ('committed','aborted')
              and not (json_extract(value,'$.phase')='admitted' and json_type(value,'$.operation') is null
                and json_type(value,'$.producer') is null) end limit 1`)
              .bind(close.receipt, ...args)
              .first();
          if (blocker) report.outcome = "pending";
          else {
            // Positive canonical proof, never a missing grant/token/page.
            const op = record.operation;
            if (
              !op ||
              !canonicalId(op.grantId) ||
              !(
                close.purpose === "handoff"
                  ? ["provider", "unknown"]
                  : ["writing", "unknown"]
              ).includes(record.phase)
            )
              throw unavailable();
            const proof =
              await e.DB.prepare(`select effect.value as effect,header.value as header from settings effect join settings header on header.key=?
              where effect.key=? and exists(select 1 from settings where key=? and value=?)`)
                .bind(
                  op.manifest,
                  effectKey(close.owner, "new-grant-put", op.grantId, 0),
                  manifestRef(close.owner).key,
                  manifestRef(close.owner).value,
                )
                .first<{ effect: string; header: string }>();
            if (!proof) {
              report.outcome = "pending";
            } else {
              const effect = JSON.parse(proof.effect),
                header = JSON.parse(proof.header) as Manifest;
              const grant = await e.OAUTH_KV.get<{
                id: string;
                userId: string;
                clientId: string;
                metadata?: { oaReceiptOwner?: string };
              }>(`grant:${close.userId}:${op.grantId}`, "json");
              if (
                effect.owner !== close.owner ||
                effect.userGeneration !== close.userGeneration ||
                effect.clientGeneration !== close.clientGeneration ||
                effect.authority !== close.authority ||
                effect.effect?.kind !== "new-grant-put" ||
                effect.effect.phase !== "definite" ||
                effect.effect.grantId !== op.grantId ||
                effect.outcome?.method !== "settled" ||
                effect.outcome.authoritative !== "applied" ||
                effect.outcome.owner !== close.owner ||
                header.owner !== close.owner ||
                header.authority !== close.authority ||
                header.userGeneration !== close.userGeneration ||
                header.clientGeneration !== close.clientGeneration ||
                header.phase !== "ready" ||
                header.count !== op.count ||
                header.digest !== op.digest ||
                header.requestDigest !== op.requestDigest ||
                (await digestText(JSON.stringify(header.selector))) !==
                  op.selectorDigest ||
                grant?.id !== op.grantId ||
                grant.userId !== close.userId ||
                grant.clientId !== close.clientId ||
                grant.metadata?.oaReceiptOwner !== close.owner
              ) {
                report.outcome = "pending";
              } else {
                const next: RecordValue = {
                  ...record,
                  phase: close.purpose === "handoff" ? "provider" : "writing",
                  grantId: op.grantId,
                  recoveryTag: newId(),
                  ...(close.purpose === "replacement"
                    ? { operation: { ...op, stage: "issued" as const } }
                    : {}),
                };
                const checkpoint = JSON.stringify(next);
                const result = await e.DB.batch([
                  e.DB.prepare(
                    `update settings set value=? where key=? and value=? and exists(select 1 from settings where key=? and value=?) and ${CLOSING_TARGETS}`,
                  ).bind(
                    checkpoint,
                    close.receipt,
                    value,
                    row.key,
                    row.value,
                    ...closingArgs(close),
                  ),
                  e.DB.prepare(
                    `update settings set value=? where key=? and value=? and exists(select 1 from settings where key=? and value=?) and ${CLOSING_TARGETS}`,
                  ).bind(
                    JSON.stringify({ ...close, phase: "drained", checkpoint }),
                    row.key,
                    row.value,
                    close.receipt,
                    checkpoint,
                    ...closingArgs(close),
                  ),
                ]);
                if (result.some((part) => part.meta.changes !== 1))
                  throw unavailable();
                report.outcome = "receipt-writers-drained";
              }
            }
          }
        }
      }
    } catch (error) {
      report.outcome = "unknown";
      report.error = error;
    }
    try {
      const checkpoint = await e.DB.prepare(
        "update settings set value=? where key=? and value=?",
      )
        .bind(row.key, RECOVERY_CURSOR, after)
        .run();
      report.checkpointed = checkpoint.meta.changes === 1;
    } catch (error) {
      if (report.error !== undefined)
        throw new AggregateError(
          [report.error, error],
          "authorization_recovery_and_cursor_failed",
        );
      throw error;
    }
    return finish();
  });
}

/** The caller has completed the fixed handoff; future work needs its own reference. */
export async function finishAuthorizationHandoff(
  receipt: AuthorizationReceipt,
) {
  const r = owned(receipt);
  if (r.record.phase !== "committed" || !(await committedHandoff(r)))
    throw unavailable();
  await releaseHandoffReference(r.env, r.record.owner, r.key, r.value).run();
}

async function collectReceiptRow(
  env: Env,
  row: ReceiptRow,
): Promise<false | "receipt" | "effect" | "manifest-member" | "manifest"> {
  const r = JSON.parse(row.value) as RecordValue;
  if (
    r.v !== 1 ||
    !canonicalId(r.owner) ||
    row.key !== `oauth:receipt:${r.owner}` ||
    (r.phase !== "committed" && r.phase !== "aborted")
  )
    throw unavailable();
  const prefix = `oauth:receipt-ref:${r.owner}:`;
  const end = `${prefix.slice(0, -1)};`;
  const effectPrefix = `oauth:effect:${r.owner}:`;
  const effectRefPrefix = `${prefix}effect:`;
  const proof = `(?='aborted' or exists
       (select 1 from counters c where c.key=? and c.n=1 and (exists
        (select 1 from audit_events a where a.id=? and a.actor_kind='user' and a.actor_id=?
          and a.action='agent.grant' and a.target_type='agent_grant'
          and a.target_id=? and json_extract(a.detail,'$.clientId')=?
          and json_extract(a.detail,'$.clientName')=?) or exists
        (select 1 from settings where key=? and value=?))))`;
  const proofArgs = [
    r.phase,
    `client:${r.clientId}`,
    r.auditId,
    r.userId,
    r.grantId ?? null,
    r.clientId,
    r.clientName ?? null,
    proofReferences(r, row.value)[0].key,
    proofReferences(r, row.value)[0].value,
  ];
  const manifest =
    r.operation?.v === 2
      ? await env.DB.prepare("select value from settings where key=?")
          .bind(manifestKey(r.owner))
          .first<string>("value")
      : null;
  const header = manifest ? (JSON.parse(manifest) as Manifest) : undefined;
  if (
    header &&
    (header.v !== 1 ||
      header.owner !== r.owner ||
      header.userGeneration !== r.userGeneration ||
      header.clientGeneration !== r.clientGeneration ||
      header.authority !== r.authority ||
      !Number.isSafeInteger(header.remaining) ||
      header.remaining < 0 ||
      header.remaining > header.count ||
      (r.phase === "committed" &&
        (header.phase !== "ready" ||
          header.count !== r.operation?.count ||
          header.digest !== r.operation?.digest)))
  )
    return false;
  const mref = manifestRef(r.owner);
  const child = await env.DB.prepare(
    "select key,value from settings where key>=? and key<? order by key limit 1",
  )
    .bind(effectPrefix, `${effectPrefix.slice(0, -1)};`)
    .first<ReceiptRow>();
  if (child) {
    const v = JSON.parse(child.value);
    const effect = v.effect as AuthorizationEffect;
    if (
      v.v !== 1 ||
      v.owner !== r.owner ||
      v.userGeneration !== r.userGeneration ||
      v.clientGeneration !== r.clientGeneration ||
      v.authority !== r.authority ||
      !effect ||
      effect.v !== 1 ||
      ![
        "new-grant-put",
        "replacement-token-page",
        "replacement-grant-delete",
      ].includes(effect.kind) ||
      !canonicalId(effect.grantId) ||
      !Number.isSafeInteger(effect.index) ||
      effect.index < 0 ||
      (effect.kind === "new-grant-put"
        ? effect.grantId !== r.operation?.grantId
        : false) ||
      child.key !==
        effectKey(r.owner, effect.kind, effect.grantId, effect.index) ||
      (r.phase !== "aborted" && effect.phase !== "definite")
    )
      return false;
    if (!header) return false;
    if (effect.kind !== "new-grant-put") {
      const member = await env.DB.prepare(
        "select value from settings where key=?",
      )
        .bind(memberPrefix(r.owner) + effect.grantId)
        .first<string>("value");
      if (
        member !==
        JSON.stringify({
          v: 1,
          owner: r.owner,
          userGeneration: r.userGeneration,
          clientGeneration: r.clientGeneration,
          authority: r.authority,
          grantId: effect.grantId,
        })
      )
        return false;
    }
    const refKey = `${effectRefPrefix}${effect.kind}:${effect.grantId}:${effect.index}`;
    const refValue = JSON.stringify({
      v: 1,
      kind: "effect",
      owner: r.owner,
      key: child.key,
    });
    const result = await env.DB.batch([
      env.DB.prepare(`delete from settings where key=? and value=?
        and exists(select 1 from settings where key=? and value=?)
        and exists(select 1 from settings where key=? and value=?)
        and not exists(select 1 from settings where key>=? and key<? and not (key>=? and key<?) and not (key=? and value=?))
        and ${proof}`).bind(
        child.key,
        child.value,
        row.key,
        row.value,
        refKey,
        refValue,
        prefix,
        end,
        effectRefPrefix,
        `${effectRefPrefix.slice(0, -1)};`,
        mref.key,
        mref.value,
        ...proofArgs,
      ),
      env.DB.prepare(
        "delete from settings where key=? and value=? and changes()=1",
      ).bind(refKey, refValue),
    ]);
    return result[0]?.meta.changes === 1 ? "effect" : false;
  }
  if (header && manifest) {
    const prefixMembers = memberPrefix(r.owner);
    const member = await env.DB.prepare(
      "select key,value from settings where key>=? and key<? order by key limit 1",
    )
      .bind(prefixMembers, `${prefixMembers.slice(0, -1)};`)
      .first<ReceiptRow>();
    const noForeign = `not exists(select 1 from settings where key>=? and key<? and not (key=? and value=?))`;
    if (member) {
      const value = JSON.parse(member.value);
      if (
        header.remaining < 1 ||
        value.v !== 1 ||
        value.owner !== r.owner ||
        value.userGeneration !== r.userGeneration ||
        value.clientGeneration !== r.clientGeneration ||
        value.authority !== r.authority ||
        !canonicalId(value.grantId) ||
        member.key !== prefixMembers + value.grantId
      )
        return false;
      const next = JSON.stringify({
        ...header,
        remaining: header.remaining - 1,
      });
      const result = await env.DB.batch([
        env.DB.prepare(
          `delete from settings where key=? and value=? and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?) and ${noForeign} and ${proof}`,
        ).bind(
          member.key,
          member.value,
          row.key,
          row.value,
          manifestKey(r.owner),
          manifest,
          prefix,
          end,
          mref.key,
          mref.value,
          ...proofArgs,
        ),
        env.DB.prepare(
          "update settings set value=? where key=? and value=? and changes()=1",
        ).bind(next, manifestKey(r.owner), manifest),
      ]);
      return result[0]?.meta.changes === 1 && result[1]?.meta.changes === 1
        ? "manifest-member"
        : false;
    }
    if (header.remaining !== 0) return false;
    const result = await env.DB.batch([
      env.DB.prepare(
        `delete from settings where key=? and value=? and exists(select 1 from settings where key=? and value=?) and ${noForeign} and ${proof}`,
      ).bind(
        manifestKey(r.owner),
        manifest,
        row.key,
        row.value,
        prefix,
        end,
        mref.key,
        mref.value,
        ...proofArgs,
      ),
      env.DB.prepare(
        "delete from settings where key=? and value=? and changes()=1",
      ).bind(mref.key, mref.value),
    ]);
    return result[0]?.meta.changes === 1 && result[1]?.meta.changes === 1
      ? "manifest"
      : false;
  }
  const result = await env.DB.batch([
    env.DB.prepare(`delete from settings where key=? and value=?
     and not exists(select 1 from settings where key>=? and key<?) and ${proof}`).bind(
      row.key,
      row.value,
      prefix,
      end,
      ...proofArgs,
    ),
    env.DB.prepare(`delete from settings where changes()=1 and exists(select 1 from json_each(?) j
      where settings.key=json_extract(j.value,'$.key') and settings.value=json_extract(j.value,'$.value'))
      and not exists(select 1 from settings where key=?)`).bind(
      JSON.stringify(
        proofReferences(r, r.phase === "committed" ? row.value : undefined),
      ),
      row.key,
    ),
  ]);
  return result[0]?.meta.changes === 1 ? "receipt" : false;
}

type ReceiptMaintenanceOutcome =
  | "empty"
  | "cancelled"
  | "committed"
  | "collected"
  | "effect-collected"
  | "manifest-member-collected"
  | "manifest-collected"
  | "retained"
  | "deferred";
export interface ReceiptMaintenanceReport {
  outcome: ReceiptMaintenanceOutcome;
  complete: boolean;
  checkpointed: boolean;
  reason?: "malformed" | "pending" | "referenced" | "operation_failed";
  /** Internal owned work only: retain the original exception, never HTTP. */
  error?: unknown;
}
const RECEIPT_CURSOR = "oauth:receipt-maintenance:cursor";

export type AuthorizationMaintenanceStage =
  | "receipt"
  | "manifest"
  | "effects"
  | "receipt-close"
  | "client-admit"
  | "client-close"
  | "client-effects"
  | "writer-recovery"
  | "writer-gc"
  | "retirement-handoff"
  | "retirement-gc"
  | "user-close"
  | "user-effects"
  | "user-terminal"
  | "user-gc";

/**
 * One fixed child in the existing owned/credentialed parent frame. There is
 * no new ledger, SQL, callable callback or ACK here. A parent must acquire
 * its actual job owner before calling and account that statement in this
 * same ambient ledger. Local queue-empty is never global writer drainage.
 */
export async function runAuthorizationMaintenanceStage(
  env: Env,
  stage: AuthorizationMaintenanceStage,
) {
  if (!maintenanceCensus()) throw unavailable();
  try {
    let progress: {
      outcome: string;
      checkpointed?: boolean;
      reason?: string;
      error?: unknown;
    };
    if (stage === "receipt")
      progress = await maintainAuthorizationReceipts(env);
    else {
      const child =
        stage === "manifest"
          ? await advanceAuthorizationManifest(env)
          : stage === "effects"
            ? await advanceAuthorizationEffects(env)
            : stage === "receipt-close"
              ? await advanceAuthorizationRecoveryClose(env)
              : stage === "client-admit"
                ? await beginUngrantedClientRetirement(env)
                : stage === "client-close"
                  ? await advanceUngrantedClientRetirement(env)
                  : stage === "client-effects"
                    ? await advanceClientRetirementEffects(env)
                    : stage === "writer-recovery"
                      ? await recoverSettledOAuthWriter(env)
                      : stage === "writer-gc"
                        ? await collectTerminalOAuthWriter(env)
                        : stage === "retirement-handoff"
                          ? await advanceTerminalRetirementHandoff(env)
                          : stage === "retirement-gc"
                            ? await collectTerminalClientRetirement(env)
                            : stage === "user-close"
                              ? await advanceCutoffUserGrantRetirement(env)
                              : stage === "user-effects"
                                ? await advanceCutoffUserGrantEffects(env)
                                : stage === "user-terminal"
                                  ? await advanceUserGrantTerminal(env)
                                  : stage === "user-gc"
                                    ? await collectTerminalUserGrantRetirement(
                                        env,
                                      )
                                    : undefined;
      if (!child) throw unavailable();
      if (!child.admitted)
        return {
          stage,
          admitted: false as const,
          complete: false as const,
          localEmpty: false,
        };
      progress = child.value;
    }
    if (
      progress.error !== undefined ||
      progress.outcome === "unknown" ||
      progress.outcome === "pending-error" ||
      progress.reason === "malformed" ||
      progress.reason === "operation_failed"
    )
      maintenanceFailed();
    return {
      stage,
      admitted: progress.outcome !== "deferred",
      complete: false as const,
      localEmpty:
        progress.outcome === "empty" && progress.checkpointed !== false,
      progress,
    };
  } catch (error) {
    maintenanceFailed();
    throw error;
  }
}

/**
 * One fair, closed maintenance unit. Cursor state confers no authority over
 * a receipt: every mutation still compares that exact receipt value. Scan
 * hints may be reset, but no unresolved receipt or control is deleted.
 */
export async function maintainAuthorizationReceipts(
  env: Env,
): Promise<ReceiptMaintenanceReport> {
  // Cold envelope: cursor init/read/reset5 + forward/wrap6 + authority9 +
  // commit5 (including atomic two-control release) + positive readback3 +
  // finish/ref4 + checkpoint1 =33. The
  // unknown-label1 branch excludes finish/ref4, so is smaller. Every batch
  // member is charged; the owned commit proof does not raise this ceiling.
  // This is reserved in full before any processing/checkpoint side effect.
  const unit = await maintenanceUnit(env, 33, async (e) => {
    const initial = JSON.stringify({ v: 1, after: "" });
    await e.DB.prepare(INIT_CONTROL).bind(RECEIPT_CURSOR, initial).run();
    let cursor = await e.DB.prepare("select value from settings where key=?")
      .bind(RECEIPT_CURSOR)
      .first<string>("value");
    if (cursor === null) throw unavailable();
    let after = "";
    try {
      const v = JSON.parse(cursor);
      if (
        !v ||
        Object.keys(v).sort().join(",") !== "after,v" ||
        v.v !== 1 ||
        typeof v.after !== "string" ||
        (v.after !== "" && !v.after.startsWith("oauth:receipt:"))
      )
        throw unavailable();
      after = v.after;
    } catch {
      const reset = await e.DB.prepare(
        "update settings set value=? where key=? and value=?",
      )
        .bind(initial, RECEIPT_CURSOR, cursor)
        .run();
      if (reset.meta.changes !== 1) throw unavailable();
      cursor = initial;
    }
    const select = (from: string) =>
      e.DB.prepare(
        `select key,value from settings where key>?
         and key>='oauth:receipt:' and key<'oauth:receipt;'
         order by key limit 1`,
      )
        .bind(from)
        .first<ReceiptRow>();
    let row = await select(after);
    if (!row && after) row = await select("");
    let outcome: ReceiptMaintenanceOutcome = "empty";
    let reason: ReceiptMaintenanceReport["reason"];
    let operationError: unknown;
    if (row) {
      let record: RecordValue | undefined;
      try {
        record = JSON.parse(row.value) as RecordValue;
        if (
          record?.v !== 1 ||
          !canonicalId(record.owner) ||
          row.key !== `oauth:receipt:${record.owner}`
        )
          throw unavailable();
      } catch (error) {
        record = undefined;
        reason = "malformed";
        operationError = error;
      }
      outcome = "retained";
      if (record) {
        try {
          if (
            record.phase === "admitted" &&
            !record.queued &&
            !record.producer
          ) {
            if ((await cancelReceiptRow(e, row)).cancelled)
              outcome = "cancelled";
          } else if (record.phase === "provider") {
            if ((await recoverHandoffRow(e, row, true)).committed)
              outcome = "committed";
          } else if (
            record.phase === "committed" ||
            record.phase === "aborted"
          ) {
            const collected = await collectReceiptRow(e, row);
            if (collected)
              outcome =
                collected === "receipt"
                  ? "collected"
                  : `${collected}-collected`;
            else reason = "referenced";
          } else reason = "pending";
        } catch (error) {
          // Preserve malformed/authority-failed work and move the scan hint
          // forward. A retained result is never successful completion/ACK.
          reason = "operation_failed";
          operationError = error;
        }
      }
    }
    const next = JSON.stringify({ v: 1, after: row?.key ?? "" });
    let checkpoint: D1Result;
    try {
      checkpoint = await e.DB.prepare(
        "update settings set value=? where key=? and value=?",
      )
        .bind(next, RECEIPT_CURSOR, cursor)
        .run();
    } catch (error) {
      // The stage may already be durable. Preserve both failures plus its
      // outcome; an unavailable cursor write is not a rollback certificate.
      const failure = new AggregateError(
        operationError === undefined ? [error] : [operationError, error],
        "authorization_maintenance_and_cursor_failed",
      );
      throw Object.assign(failure, {
        progress: { outcome, reason, checkpointed: false, complete: false },
      });
    }
    const checkpointed = checkpoint.meta.changes === 1;
    return {
      outcome,
      complete: checkpointed && outcome === "empty",
      checkpointed,
      ...(reason ? { reason } : {}),
      ...(operationError === undefined ? {} : { error: operationError }),
    };
  });
  return unit.admitted
    ? unit.value
    : { outcome: "deferred", complete: false, checkpointed: false };
}

/**
 * Positive same-transaction evidence only. A missing row/marker/audit is not
 * proof of failure and never authorizes repeating an uncertain mutation.
 */
async function committedHandoff(r: Receipt): Promise<boolean> {
  const value = JSON.stringify({ ...r.record, phase: "committed" });
  const hit = await r.env.DB.prepare(
    `select 1 as committed from settings r
     join counters c on c.key=? and c.n=1
     where r.key=? and r.value=? and (exists(select 1 from audit_events a where a.id=? and a.actor_kind='user'
       and a.actor_id=? and a.action='agent.grant'
       and a.target_type='agent_grant' and a.target_id=?
       and json_extract(a.detail,'$.clientId')=?
       and json_extract(a.detail,'$.clientName')=?) or exists(select 1 from settings where key=? and value=?))`,
  )
    .bind(
      `client:${r.record.clientId}`,
      r.key,
      value,
      r.record.auditId,
      r.record.userId,
      r.record.grantId,
      r.record.clientId,
      r.record.clientName,
      proofReferences(r.record, value)[0].key,
      proofReferences(r.record, value)[0].value,
    )
    .first();
  if (!hit) return false;
  r.record = { ...r.record, phase: "committed" };
  r.value = value;
  r.possibleValues = new Set([value]);
  return true;
}

/** The caller must not issue the redirect until commitAuthorizationReceipt. */
export async function completeAuthorizationWithReceipt(
  receipt: AuthorizationReceipt,
  options: CompleteAuthorizationOptions,
): Promise<{ redirectTo: string; grantId: string }> {
  const r = owned(receipt);
  if (
    r.record.phase !== "admitted" ||
    options.userId !== r.record.userId ||
    JSON.stringify(options.request) !== r.request ||
    JSON.stringify(options.scope) !== JSON.stringify(options.request.scope) ||
    options.props?.userId !== r.record.userId ||
    typeof options.props?.clientName !== "string" ||
    !Number.isSafeInteger(options.props?.issuedAt) ||
    options.revokeExistingGrants === false
  )
    throw unavailable();
  if (
    !r.record.producer &&
    !(await claimAuthorizationProducer(receipt)).claimed
  )
    throw unavailable(); // Durable admitted contender; retry claim, never re-mint.
  r.busy = true;
  try {
    await sameAuthority(r);
    if (
      !(await r.env.DB.prepare(`select 1 as allowed where ${OWNED}`)
        .bind(...ownedArgs(r))
        .first())
    )
      throw unavailable();
    // Discovery is not permission. Re-read complete current policy and client
    // after admission; do not substitute a role/status-only SQL predicate.
    const user = await getUserWithEpoch(r.env, r.record.userId);
    if (
      !user ||
      !canConnect(user.user) ||
      (user.statusChangedAt !== null &&
        !(options.props.issuedAt > user.statusChangedAt))
    )
      throw unavailable();
    // Any future closer may cancel an admitted/no-effect record by CAS.
    // Once this CAS wins it must instead drain the writer; no provider
    // lookup/cache, decrypt or write is started from the admitted phase.
    await transition(r, {
      ...r.record,
      phase: "writing",
      clientName: auditText(options.props.clientName),
    });
    if (!(await r.api.lookupClient(r.record.clientId))) throw unavailable();
    bindAuthorizationIntent(r);
    const result = await r.api.completeAuthorization({
      ...options,
      props: { ...options.props, sessionEpoch: user.sessionEpoch },
      metadata: {
        ...options.metadata,
        oaReceiptOwner: r.record.owner,
        oaUserGeneration: r.record.userGeneration,
        oaClientGeneration: r.record.clientGeneration,
        oaSessionEpoch: user.sessionEpoch,
        oaIssuedAt: options.props.issuedAt,
      },
    });
    const code = new URL(result.redirectTo).searchParams.get("code");
    const parts = code?.split(":");
    if (
      parts?.length !== 3 ||
      parts[0] !== r.record.userId ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(parts[1] ?? "")
    )
      throw unavailable();
    const { uncertain } = await drainOAuthEffects(r.env);
    if (uncertain) throw unavailable();
    const grantId = parts[1] as string;
    if (
      r.record.operation?.stage !== "provider-returned" ||
      r.record.operation.grantId !== grantId
    )
      throw unavailable();
    await transition(r, {
      ...r.record,
      phase: "provider",
      grantId,
      clientName: auditText(options.props.clientName),
    });
    return { redirectTo: result.redirectTo, grantId };
  } catch (error) {
    const effects = await drainOAuthEffects(r.env);
    if (effects.initiated === 0 && !effects.uncertain) {
      // The enclosing provider call has returned/rejected, and this private
      // canonical store has started no mutation. This is a no-effect abort,
      // not an inference from an absent KV read or an expired writer lease.
      try {
        await abortNoEffects(r);
      } catch {
        await retainUnknown(r);
      }
    } else await retainUnknown(r);
    throw error;
  } finally {
    // This only excludes concurrent calls on the private capability. It
    // never releases persisted receipt/target ownership.
    if (r.effect) {
      if (r.effect.evidence)
        finishAuthorizationStoreOutcome(r.env, r.effect.evidence);
      if (r.route) r.route.DB = undefined;
      r.effect.reservation?.release();
      r.effect = undefined;
    }
    releaseMetadataHold(r);
    r.busy = false;
  }
}

/** Fixed n1 + original audit + exact receipt + owned proof, one D1 batch. */
export async function commitAuthorizationReceipt(
  receipt: AuthorizationReceipt,
  context: { clientName: string },
): Promise<void> {
  const r = owned(receipt);
  if (r.record.phase === "committed") return;
  if (
    r.record.phase !== "provider" ||
    !r.record.grantId ||
    r.record.clientName !== auditText(context.clientName)
  )
    throw unavailable();
  r.busy = true;
  try {
    await sameAuthority(r);
    const effects = await drainOAuthEffects(r.env);
    if (effects.uncertain) throw unavailable();
    const args = ownedArgs(r);
    const record: RecordValue = { ...r.record, phase: "committed" };
    const value = JSON.stringify(record);
    const result = await r.env.DB.batch([
      r.env.DB.prepare(
        `insert into counters(key,n,day) select ?,1,? where ${OWNED}
         on conflict(key) do update set n=1 where ${OWNED}`,
      ).bind(
        `client:${r.record.clientId}`,
        new Date().toISOString().slice(0, 10),
        ...args,
        ...args,
      ),
      audit(
        r.env,
        "agent.grant",
        { type: "agent_grant", id: r.record.grantId },
        userActor(r.record.userId),
        {
          id: r.record.auditId,
          detail: {
            clientId: r.record.clientId,
            clientName: auditText(context.clientName),
          },
          when: { sql: OWNED, args },
        },
      ),
      r.env.DB.prepare(
        `update settings set value=? where key=? and value=? and ${OWNED}
         and exists(select 1 from counters where key=? and n=1)
         and exists(select 1 from audit_events where id=? and actor_kind='user' and actor_id=?
           and action='agent.grant' and target_type='agent_grant' and target_id=?
           and json_extract(detail,'$.clientId')=? and json_extract(detail,'$.clientName')=?)`,
      ).bind(
        value,
        r.key,
        r.value,
        ...args,
        `client:${r.record.clientId}`,
        r.record.auditId,
        r.record.userId,
        r.record.grantId,
        r.record.clientId,
        r.record.clientName,
      ),
      r.env.DB.prepare(`update settings set value=? where key=? and value=? and changes()=1
        and exists(select 1 from settings where key=? and value=?)`).bind(
        proofReferences(record, value)[0].value,
        proofReferences(record)[0].key,
        proofReferences(record)[0].value,
        r.key,
        value,
      ),
      releaseProducerStatement(r, value),
    ]);
    if (result[2]?.meta.changes !== 1 || result[3]?.meta.changes !== 1)
      throw unavailable();
    r.record = record;
    r.value = value;
    r.possibleValues = new Set([value]);
  } catch (error) {
    try {
      if (await committedHandoff(r)) return;
    } catch {
      // Preserve the first error. An unavailable readback proves nothing.
    }
    await retainUnknown(r);
    throw error;
  } finally {
    r.busy = false;
  }
}
// Finite canonical SDK request coordination. Inactive until every live
// entrypoint/closer is enrolled; this is not a generic replay or job engine.
type SDKWriterTarget = {
  kind:
    | "authorization-code"
    | "refresh"
    | "token-revoke"
    | "grant-revoke"
    | "client-register"
    | "client-create"
    | "client-update"
    | "client-renew";
  clientId?: string;
  userId?: string;
  grantId?: string;
  clientDigest?: string;
  grantDigest?: string;
  authProofId?: string;
  requestDigest?: string;
  registrationDate?: number;
};
type SDKWriterRecord = {
  v: 1;
  owner: string;
  kind: SDKWriterTarget["kind"];
  clientId: string;
  userId?: string;
  grantId?: string;
  authority: string;
  clientGeneration: string;
  userGeneration?: string;
  digest: string;
  phase:
    | "admitted"
    | "writing"
    | "committed"
    | "interrupted"
    | "unknown"
    | "aborted";
  count: number;
  registrationDay?: string;
  lifetimeSettled?: true;
  recovery?: { v: 1; count: number; checked: number; complete?: true };
  gc?: { v: 1; removed: number };
  claim?: string;
  httpRevoke?: { auditId: string; clientName: string };
  refresh?: RefreshWriter["refresh"];
  negative?: { v: 1; pin: string; invalidation: string | null };
  noStart?: { v: 1; kind: "authenticated-refresh-refusal" };
};
type SDKWriter = {
  record: SDKWriterRecord;
  value: string;
  key: string;
  tail: Promise<void>;
  effects: Set<Promise<void>>;
  failed: boolean;
  error?: unknown;
  issuanceVerified?: true;
  policyStamp?: string;
  originalRefresh?: OriginalRefresh;
  negativeInvalidation?: Awaited<ReturnType<typeof invalidatePinnedGrant>>;
};
type RefreshPreparation = {
  target: SDKWriterTarget;
  parentId: string;
  initialCurrentId: string;
  grantPolicyDigest: string;
  epoch: number;
  used: boolean;
};
type SDKRequest = {
  raw: Env;
  env: OAuthEnv;
  writers: SDKWriter[];
  admissions: Promise<void>;
  calls: Set<Promise<void>>;
  background: Promise<unknown>[];
  closed: boolean;
  failed: boolean;
  error?: unknown;
  deferred: boolean;
  primaryPending: boolean;
  primaryReady: Promise<void>;
  settlePrimary(): void;
  httpRevocations: Map<string, { clientName: string }>;
  refreshPreparations: WeakMap<object, RefreshPreparation>;
  refusedRefresh?: { target: SDKWriterTarget; owner: string };
};
// The original request's private store owns its promises. No module cache
// retains worker I/O across request contexts (including request re-entry).
const sdkRequestState = Symbol("oauthOriginalRequest");
function sdkRequest(store: object | undefined): SDKRequest | undefined {
  return (store as { [sdkRequestState]?: SDKRequest } | undefined)?.[
    sdkRequestState
  ];
}

/** Only the provider's verified bearer handler calls this fixed checker. */
export async function checkOAuthWriterAccess(
  env: Env,
  input: {
    userId: string;
    grantId: string | null;
    issuedAt: number | undefined;
    sessionEpoch: number | undefined;
  },
): Promise<boolean | undefined> {
  env = oauthRequestEnv(env);
  if (sdkRequest(env.OAUTH_KV as object) === undefined) return undefined;
  if (
    !input ||
    Object.keys(input).sort().join(",") !==
      "grantId,issuedAt,sessionEpoch,userId" ||
    !canonicalId(input.userId) ||
    !canonicalId(input.grantId)
  )
    return false;
  const user = await getUserWithEpoch(env, input.userId);
  if (
    !user ||
    (input.sessionEpoch !== undefined &&
      input.sessionEpoch !== user.sessionEpoch)
  )
    return false;
  return checkAuthorizationAccess(env, {
    userId: input.userId,
    grantId: input.grantId,
    issuedAt: input.issuedAt,
  });
}
const sdkWriterKey = (owner: string) => `oauth:writer:${owner}`;
const sdkEffectKey = (owner: string, index: number) =>
  `oauth:writer-effect:${owner}:${String(index).padStart(16, "0")}`;
function writerTargets(record: SDKWriterRecord) {
  return [
    ...(record.userId
      ? [
          {
            key: controlKey("user", record.userId),
            generation: record.userGeneration,
          },
        ]
      : []),
    {
      key: controlKey("client", record.clientId),
      generation: record.clientGeneration,
    },
  ];
}
function sdkTarget(input: unknown): SDKWriterTarget {
  if (!input || typeof input !== "object") throw unavailable();
  const value = input as SDKWriterTarget;
  const allowed: Record<string, string[]> = {
    "authorization-code": [
      "kind",
      "userId",
      "clientId",
      "grantId",
      "clientDigest",
      "grantDigest",
      "authProofId",
    ],
    refresh: [
      "kind",
      "userId",
      "clientId",
      "grantId",
      "clientDigest",
      "grantDigest",
      "authProofId",
    ],
    "token-revoke": [
      "kind",
      "userId",
      "clientId",
      "grantId",
      "clientDigest",
      "grantDigest",
      "authProofId",
    ],
    "grant-revoke": ["kind", "userId", "grantId"],
    "client-register": ["kind", "clientId", "registrationDate"],
    "client-create": ["kind", "clientId"],
    "client-update": ["kind", "clientId", "requestDigest"],
    "client-renew": ["kind", "clientId", "clientDigest"],
  };
  const fields = allowed[value.kind];
  if (
    !fields ||
    Object.keys(value).some((key) => !fields.includes(key)) ||
    (value.kind !== "grant-revoke" &&
      (typeof value.clientId !== "string" || !value.clientId)) ||
    (["authorization-code", "refresh", "token-revoke", "grant-revoke"].includes(
      value.kind,
    ) &&
      (!canonicalId(value.userId) || !canonicalId(value.grantId))) ||
    (["authorization-code", "refresh"].includes(value.kind) &&
      [value.clientDigest, value.grantDigest, value.authProofId].some(
        (x) => x === undefined,
      )) ||
    (value.kind === "token-revoke" &&
      (value.clientDigest === undefined || value.authProofId === undefined)) ||
    (value.kind === "client-update" && value.requestDigest === undefined) ||
    (value.kind === "client-register" &&
      (!Number.isSafeInteger(value.registrationDate) ||
        (value.registrationDate as number) < 0 ||
        !Number.isFinite(
          new Date((value.registrationDate as number) * 1000).getTime(),
        ))) ||
    [
      value.clientDigest,
      value.grantDigest,
      value.authProofId,
      value.requestDigest,
    ].some(
      (x) =>
        x !== undefined && (typeof x !== "string" || !/^[a-f0-9]{64}$/.test(x)),
    )
  )
    throw unavailable();
  return JSON.parse(JSON.stringify(value)) as SDKWriterTarget;
}
function writerFailure(request: SDKRequest, writer: SDKWriter, error: unknown) {
  if (!writer.failed) writer.error = error;
  writer.failed = true;
  if (!request.failed) request.error = error;
  request.failed = true;
}
async function writerSerial<T>(
  writer: SDKWriter,
  run: () => Promise<T>,
): Promise<T> {
  const before = writer.tail;
  let release = () => {};
  writer.tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  await before;
  try {
    return await run();
  } finally {
    release();
  }
}
function assertNegativeSDKRecord(root: SDKWriterRecord) {
  const n = root.negative;
  if (
    !n ||
    Object.keys(n).sort().join(",") !== "invalidation,pin,v" ||
    n.v !== 1 ||
    !["grant-revoke", "token-revoke"].includes(root.kind) ||
    !canonicalId(root.userId) ||
    !canonicalId(root.grantId) ||
    n.pin !== refreshPinKey(root.userId, root.grantId) ||
    (n.invalidation !== null && n.invalidation !== root.owner)
  )
    throw unavailable();
}
function negativeSDKGuard(root: SDKWriterRecord) {
  assertNegativeSDKRecord(root);
  const n = root.negative!;
  let sql =
    "exists(select 1 from settings pin where pin.key=? and json_valid(pin.value) and json_extract(pin.value,'$.v')=1 and json_extract(pin.value,'$.family')='refresh-pin' and json_extract(pin.value,'$.userId')=? and json_extract(pin.value,'$.grantId')=? and json_type(pin.value,'$.revoked')='true' and ((select count(*) from json_each(pin.value))=5 or ((select count(*) from json_each(pin.value))=6 and json_type(pin.value,'$.releaseAfter')='integer' and json_extract(pin.value,'$.releaseAfter')>=0)))";
  const args: unknown[] = [n.pin, root.userId, root.grantId];
  if (n.invalidation !== null) {
    sql +=
      " and exists(select 1 from settings where key=? and json_valid(value) and json_extract(value,'$.v')=1 and json_extract(value,'$.family')='refresh-invalidation' and json_extract(value,'$.owner')=? and json_extract(value,'$.originalSDK')=? and json_extract(value,'$.userId')=? and json_extract(value,'$.grantId')=? and json_extract(value,'$.phase')='invalidating' and json_extract(value,'$.physical')='pending')";
    args.push(
      "oauth:refresh-invalidation:" + n.invalidation,
      root.owner,
      root.owner,
      root.userId,
      root.grantId,
    );
  }
  return { sql, args };
}
/** An authenticated SDK grant negative is not a second positive producer.
 * It can only delete this exact grant/tokens under the monotonic Pin/V fence;
 * the old refresh and every unknown original remain physically retained.
 * No token-only revocation is widened into grant revocation here. */
async function enterNegativeSDKGrant(
  request: SDKRequest,
  target: SDKWriterTarget,
  admission: {
    owner: string;
    key: string;
    reference: string;
    claim: string;
    digest: string;
    authority: string;
    clientId: string;
  },
) {
  if (
    !target.userId ||
    !target.grantId ||
    !(
      target.kind === "grant-revoke" ||
      (target.kind === "token-revoke" && target.grantDigest !== undefined)
    )
  )
    return undefined;
  const { owner, key, reference, claim, digest, authority, clientId } =
    admission;
  const invalidation = await invalidatePinnedGrant(
    request.env,
    `grant:${target.userId}:${target.grantId}`,
    owner,
  );
  const pinKey = refreshPinKey(target.userId, target.grantId);
  const snapshot = await request.env.DB.prepare(
    "select (select value from settings where key=?1) as root,(select value from settings where key=?2) as pin",
  )
    .bind(key, pinKey)
    .first<{ root: string | null; pin: string | null }>();
  if (!snapshot?.root || !snapshot.pin) return undefined;
  const pin = parseRefreshPin(snapshot.pin, pinKey);
  if (!pin.revoked) return undefined;
  const old = JSON.parse(snapshot.root) as SDKWriterRecord;
  if (
    old.v !== 1 ||
    old.owner !== owner ||
    old.kind !== target.kind ||
    old.userId !== target.userId ||
    old.grantId !== target.grantId ||
    old.clientId !== clientId ||
    old.digest !== digest ||
    old.authority !== authority ||
    old.phase !== "admitted" ||
    old.count !== 0 ||
    old.negative !== undefined ||
    old.refresh !== undefined
  )
    throw unavailable();
  const next: SDKWriterRecord = {
    ...old,
    phase: "writing",
    claim,
    negative: { v: 1, pin: pinKey, invalidation: invalidation?.owner ?? null },
  };
  const value = JSON.stringify(next),
    guard = negativeSDKGuard(next),
    refValue = JSON.stringify({ v: 1, owner, kind: "request" });
  const negativeRef = {
    key: `oauth:writer-ref:${owner}:negative-invalidation`,
    value: JSON.stringify({
      v: 1,
      owner,
      kind: "negative-invalidation",
      invalidation: owner,
    }),
  };
  try {
    await request.env.DB.batch([
      request.env.DB.prepare(
        `update settings set value=? where key=? and value=? and ${guard.sql}`,
      ).bind(value, key, snapshot.root, ...guard.args),
      request.env.DB.prepare(
        "insert into settings(key,value) select ?,? where exists(select 1 from settings where key=? and value=?) on conflict(key) do nothing",
      ).bind(reference, refValue, key, value),
      ...(invalidation
        ? [
            request.env.DB.prepare(
              "insert into settings(key,value) select ?,? where exists(select 1 from settings where key=? and value=?) on conflict(key) do nothing",
            ).bind(negativeRef.key, negativeRef.value, key, value),
          ]
        : []),
      request.env.DB.prepare(
        "select json(case when exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)" +
          (invalidation
            ? " and exists(select 1 from settings where key=? and value=?)"
            : "") +
          " then 'true' else '!' end)",
      ).bind(
        key,
        value,
        reference,
        refValue,
        ...(invalidation ? [negativeRef.key, negativeRef.value] : []),
      ),
    ]);
  } catch (error) {
    // No producing body started. Keep the committed negative fence and the
    // possible SDK root; unknown transaction replies never release either.
    await invalidation?.failed();
    request.deferred = true;
    return undefined;
  }
  return { value, invalidation };
}

/** Same original47 driver and reservation, positive original negative-effect
 * receipts only. This never executes another delete or calls a provider. */
async function recoverNegativeSDKGrant(
  e: OAuthEnv,
  row: ReceiptRow,
  root: SDKWriterRecord,
) {
  assertNegativeSDKRecord(root);
  if (root.lifetimeSettled !== true) return "pending-original-lifetime";
  if (
    root.httpRevoke &&
    (await e.DB.prepare("select value from settings where key=?")
      .bind(httpRevocationProof(root).key)
      .first<string>("value")) !== httpRevocationProof(root).value
  )
    return "pending-original-oa-completion";
  if (root.count === 0) return "pending-positive-effect";
  const p = root.recovery ?? { v: 1 as const, count: root.count, checked: 0 };
  if (
    p.v !== 1 ||
    p.count !== root.count ||
    !Number.isSafeInteger(p.checked) ||
    p.checked < 0 ||
    p.checked > root.count ||
    p.complete !== undefined
  )
    throw unavailable();
  if (p.checked < root.count) {
    const key = sdkEffectKey(root.owner, p.checked),
      value = await e.DB.prepare("select value from settings where key=?")
        .bind(key)
        .first<string>("value");
    if (!value) return "pending-positive-effect";
    const effect = JSON.parse(value);
    assertOAuthWriterMutation(effect.target);
    if (
      effect.v !== 1 ||
      effect.owner !== root.owner ||
      effect.authority !== root.authority ||
      effect.userGeneration !== root.userGeneration ||
      effect.clientGeneration !== root.clientGeneration ||
      effect.index !== p.checked ||
      !["grant-delete", "token-delete"].includes(effect.target.kind) ||
      effect.target.userId !== root.userId ||
      effect.target.grantId !== root.grantId
    )
      throw unavailable();
    if (
      effect.phase !== "definite" ||
      effect.outcome?.v !== 1 ||
      effect.outcome.owner !== root.owner ||
      effect.outcome.effectId !== key ||
      effect.outcome.method !== "settled" ||
      effect.outcome.authoritative !== "applied"
    )
      return "pending-positive-effect";
    const out = await e.DB.prepare(
      "update settings set value=? where key=? and value=? and exists(select 1 from settings where key=? and value=?)",
    )
      .bind(
        JSON.stringify({ ...root, recovery: { ...p, checked: p.checked + 1 } }),
        row.key,
        row.value,
        key,
        value,
      )
      .run();
    return out.meta.changes === 1 ? "negative-effect-proven" : "pending-cas";
  }
  const next = JSON.stringify({
    ...root,
    phase: "interrupted",
    recovery: { ...p, complete: true },
  });
  const invalidation = root.negative!.invalidation;
  const vkey =
    invalidation === null ? null : `oauth:refresh-invalidation:${invalidation}`;
  const vvalue = vkey
    ? await e.DB.prepare("select value from settings where key=?")
        .bind(vkey)
        .first<string>("value")
    : null;
  let settled: string | undefined;
  if (vkey) {
    if (!vvalue) return "pending-negative-owner";
    const v = JSON.parse(vvalue);
    if (
      v.v !== 1 ||
      v.family !== "refresh-invalidation" ||
      v.owner !== root.owner ||
      v.originalSDK !== root.owner ||
      v.userId !== root.userId ||
      v.grantId !== root.grantId ||
      !["pending", "unknown", "settled"].includes(v.physical)
    )
      throw unavailable();
    settled = JSON.stringify({ ...v, physical: "settled" });
  }
  await e.DB.batch([
    e.DB.prepare("update settings set value=? where key=? and value=?").bind(
      next,
      row.key,
      row.value,
    ),
    ...(vkey
      ? [
          e.DB.prepare(
            "update settings set value=? where key=? and value=? and exists(select 1 from settings where key=? and value=?)",
          ).bind(settled as string, vkey, vvalue, row.key, next),
        ]
      : []),
    e.DB.prepare(
      "delete from settings where key=? and value=? and exists(select 1 from settings where key=? and value=?)",
    ).bind(
      `oauth:writer-ref:${root.owner}:request`,
      JSON.stringify({ v: 1, owner: root.owner, kind: "request" }),
      row.key,
      next,
    ),
  ]);
  return "negative-original-reconciled";
}

function writerGuard(
  record: SDKWriterRecord,
  policy?: { stamp: string; ownerEmail: string },
) {
  if (record.noStart !== undefined) throw unavailable();
  if (record.negative) return negativeSDKGuard(record);
  // Fixed domain cardinality: one client, optionally its authenticated user.
  const targets = writerTargets(record);
  let sql = targets
    .map(
      () =>
        "exists(select 1 from settings where key=? and json_valid(value) and json_extract(value,'$.v')=1 and json_extract(value,'$.generation')=? and json_extract(value,'$.phase')='open' and json_extract(value,'$.producer')=?)",
    )
    .join(" and ");
  const args: unknown[] = targets.flatMap((target) => [
    target.key,
    target.generation,
    record.refresh?.group ?? record.owner,
  ]);
  if (record.refresh) {
    const r = record.refresh;
    sql +=
      " and exists(select 1 from settings g where g.key=? and json_valid(g.value) and json_extract(g.value,'$.phase')='open' and json_type(g.value,'$.seal')='null'" +
      " and json_extract(g.value,'$.userId')=? and json_extract(g.value,'$.clientId')=? and json_extract(g.value,'$.grantId')=?" +
      " and json_extract(g.value,'$.userGeneration')=? and json_extract(g.value,'$.clientGeneration')=?" +
      " and json_extract(g.value,'$.authority')=? and json_extract(g.value,'$.clientDigest')=? and json_extract(g.value,'$.grantPolicyDigest')=?)" +
      " and exists(select 1 from settings m where m.key=? and json_valid(m.value) and json_extract(m.value,'$.owner')=?" +
      " and json_extract(m.value,'$.phase')='joined' and json_type(m.value,'$.finish')='null' and json_extract(m.value,'$.admissionDigest')=?)" +
      " and exists(select 1 from settings where key=? and value=?)";
    args.push(
      "oauth:refresh-group:" + r.group,
      record.userId,
      record.clientId,
      record.grantId,
      record.userGeneration,
      record.clientGeneration,
      record.authority,
      r.clientDigest,
      r.grantPolicyDigest,
      "oauth:refresh-member:" +
        r.group +
        ":" +
        String(r.ordinal).padStart(16, "0"),
      record.owner,
      record.digest,
      "oauth:writer-ref:" + record.owner + ":refresh:" + r.group,
      JSON.stringify({
        v: 1,
        family: "refresh-member-ref",
        group: r.group,
        owner: record.owner,
        ordinal: r.ordinal,
      }),
    );
    // Both fixed controls must be this group, not a scalar or another family.
    sql +=
      " and not exists(select 1 from settings where key in (?,?) and json_extract(value,'$.producerKind') is not 'refresh-group')";
    args.push(
      controlKey("user", record.userId as string),
      controlKey("client", record.clientId),
    );
  }
  if (record.userId) {
    if (!policy) throw unavailable();
    // Fixed canonical policy only. Expand its numbered parameters in order
    // after the target-control parameters; no caller supplies SQL or args.
    const stamp = PRODUCER_POLICY.replace(/\?([12])/g, (_match, index) => {
      args.push(index === "1" ? record.userId : policy.ownerEmail);
      return "?";
    });
    sql += ` and (${stamp})=?`;
    args.push(policy.stamp);
  }
  return { sql, args };
}

function sdkWriterGuard(request: SDKRequest, writer: SDKWriter) {
  return writerGuard(
    writer.record,
    writer.policyStamp === undefined
      ? undefined
      : {
          stamp: writer.policyStamp,
          ownerEmail: configuredOwnerEmail(request.env),
        },
  );
}

/** Fresh original request store with private fixed canonical lifecycle hooks. */
export function prepareOAuthWriterEnv(
  env: Env,
  options?: { tokenRequest: true },
): OAuthEnv {
  assertRawAuthorizationBindings(env);
  if (
    options &&
    (Object.keys(options).join(",") !== "tokenRequest" ||
      options.tokenRequest !== true)
  )
    throw unavailable();
  // Bounded maintenance uses its fixed existing owner, never this live mint
  // path. Reject before SQL rather than running an opaque SDK loop in Cron.
  if (maintenanceCensus()) throw unavailable();
  const e = oauthEnv(
    { ...env },
    { tokenEndpoint: options?.tokenRequest === true },
  );
  let settlePrimary = () => {};
  const primaryReady = new Promise<void>((resolve) => {
    settlePrimary = resolve;
  });
  const request: SDKRequest = {
    raw: env,
    env: e,
    writers: [],
    admissions: Promise.resolve(),
    calls: new Set(),
    background: [],
    closed: false,
    failed: false,
    deferred: false,
    primaryPending: options?.tokenRequest === true,
    primaryReady,
    settlePrimary,
    httpRevocations: new Map(),
    refreshPreparations: new WeakMap(),
  };
  Object.defineProperty(e.OAUTH_KV, sdkRequestState, { value: request });
  Object.defineProperty(e.OAUTH_KV, "oauthWriterLifecycle", {
    value: {
      readClient: async (input: { clientId: string }) => {
        if (
          !input ||
          Object.keys(input).join(",") !== "clientId" ||
          typeof input.clientId !== "string" ||
          !input.clientId
        )
          throw unavailable();
        return oauthEnv({ ...env }).OAUTH_KV.get(
          `client:${input.clientId}`,
          "json",
        );
      },
      readGrant: async (input: { userId: string; grantId: string }) => {
        if (
          !input ||
          Object.keys(input).sort().join(",") !== "grantId,userId" ||
          !canonicalId(input.userId) ||
          !canonicalId(input.grantId)
        )
          throw unavailable();
        return (options?.tokenRequest ? e : oauthEnv({ ...env })).OAUTH_KV.get(
          `grant:${input.userId}:${input.grantId}`,
          "json",
        );
      },
      prepareRefresh: (input: unknown) =>
        prepareOriginalRefresh(request, input),
      enterRefresh: (cap: object, input: unknown) =>
        enterOriginalRefresh(request, cap, input),
      enter: (input: unknown) => enterSDKWriter(request, input),
      mutation: (input: OAuthWriterMutation) =>
        prepareSDKMutation(request, input),
      verifyIssuance: async (input: {
        userId: string;
        grantId: string;
        issuedAt: unknown;
        sessionEpoch: unknown;
        propsUserId: unknown;
      }) => {
        if (
          !input ||
          Object.keys(input).sort().join(",") !==
            "grantId,issuedAt,propsUserId,sessionEpoch,userId" ||
          input.propsUserId !== input.userId ||
          !canonicalId(input.userId) ||
          !canonicalId(input.grantId) ||
          (input.issuedAt !== undefined &&
            !Number.isSafeInteger(input.issuedAt))
        )
          return false;
        const writer = request.writers.find(
          (w) =>
            !w.failed &&
            w.record.userId === input.userId &&
            w.record.grantId === input.grantId &&
            (w.record.kind === "authorization-code" ||
              w.record.kind === "refresh"),
        );
        if (!writer || request.closed || request.failed) return false;
        const user = await getUserWithEpoch(request.env, input.userId);
        if (
          !user ||
          (input.sessionEpoch !== undefined &&
            input.sessionEpoch !== user.sessionEpoch) ||
          !(await checkAuthorizationAccess(request.env, {
            userId: input.userId,
            grantId: input.grantId,
            issuedAt: input.issuedAt as number | undefined,
          }))
        )
          return false;
        writer.issuanceVerified = true;
        return true;
      },
    },
  });
  return e;
}

async function enterSDKWriter(request: SDKRequest, input: unknown) {
  const target = sdkTarget(input);
  // Refresh has exactly one entry: canonical single-use original preparation.
  // No old descriptor may silently fall back to scalar exclusion.
  if (target.kind === "refresh") throw unavailable();
  if (target.kind === "authorization-code")
    await prepareCurrentUserAuthorizationGeneration(
      request.raw,
      target.userId as string,
    );
  // A provider getClient can schedule its ordinary90-day renewal before code
  // verification reaches the primary writer. Wait BEFORE the admission queue
  // and before acquiring any durable target, so no client-only owner can block
  // the same original request's atomic user+client admission.
  if (
    target.kind === "client-renew" &&
    (request.primaryPending ||
      request.writers.some((w) => w.record.refresh !== undefined))
  )
    return undefined;
  let release = () => {};
  const before = request.admissions;
  request.admissions = new Promise<void>((resolve) => {
    release = resolve;
  });
  await before;
  try {
    if (request.closed || request.failed) return undefined;
    let clientId = target.clientId;
    if (!clientId && target.kind === "grant-revoke")
      clientId = request.writers.find(
        (w) =>
          w.record.negative &&
          w.record.userId === target.userId &&
          w.record.grantId === target.grantId,
      )?.record.clientId;

    if (!clientId && target.kind === "grant-revoke") {
      const grant = await oauthEnv({ ...request.raw }).OAUTH_KV.get<{
        clientId?: string;
      }>(`grant:${target.userId}:${target.grantId}`, "json");
      clientId = grant?.clientId;
      // An orphan cannot be assigned an invented client authority. The
      // bounded retirement executor has its own sealed membership proof.
      if (!clientId) return undefined;
    }
    if (!clientId) throw unavailable();
    let writer = request.writers.find(
      (w) =>
        w.record.clientId === clientId &&
        (target.kind === "client-renew" ||
          (w.record.userId === target.userId &&
            (!target.grantId || w.record.grantId === target.grantId))),
    );
    if (writer) {
      const guard = sdkWriterGuard(request, writer);
      if (
        !(await request.env.DB.prepare(`select 1 where ${guard.sql}`)
          .bind(...guard.args)
          .first())
      )
        return undefined;
    } else {
      const { authority } = await oauthStoreAuthority(request.env);
      // A retry of this same provider-verified code/token/client identity can
      // claim its nonproducing ticket; it cannot adopt writing or unknown.
      const httpRevoke =
        target.kind === "grant-revoke"
          ? request.httpRevocations.get(`${target.userId}:${target.grantId}`)
          : undefined;
      const digest = await digestText(
        JSON.stringify({
          ...target,
          clientId,
          ...(httpRevoke ? { completion: "http-grant-revoke" } : {}),
        }),
      );
      const userKey = target.userId
          ? controlKey("user", target.userId)
          : undefined,
        clientKey = controlKey("client", clientId);
      // Terminal attempts are not a permanent denial of future legitimate
      // updates or of the provider's authenticated code-replay revocation.
      // Only a positively never-producing ticket can be resumed.
      const queued =
        await request.env.DB.prepare(`select json_extract(w.value,'$.owner') as owner from settings w
        where w.key>='oauth:writer:' and w.key<'oauth:writer;' and case when json_valid(w.value) then
          json_extract(w.value,'$.digest')=? and json_extract(w.value,'$.authority')=? and json_extract(w.value,'$.phase')='admitted'
          and json_extract(w.value,'$.count')=0 and exists(select 1 from settings c where c.key=? and json_extract(c.value,'$.generation')=json_extract(w.value,'$.clientGeneration'))
          ${userKey ? "and exists(select 1 from settings u where u.key=? and json_extract(u.value,'$.generation')=json_extract(w.value,'$.userGeneration'))" : ""}
        else 0 end order by w.key limit 1`)
          .bind(digest, authority, clientKey, ...(userKey ? [userKey] : []))
          .first<string>("owner");
      if (queued !== null && !canonicalId(queued)) throw unavailable();
      const owner = queued ?? `w_${newId()}`,
        claim = newId();
      let stamp: string | null = null;
      if (target.userId) {
        stamp = await request.env.DB.prepare(
          `select ${PRODUCER_POLICY} as stamp`,
        )
          .bind(target.userId, configuredOwnerEmail(request.env))
          .first<string>("stamp");
        const user = await getUserWithEpoch(request.env, target.userId);
        if (
          !stamp ||
          !user ||
          (!canConnect(user.user) &&
            target.kind !== "grant-revoke" &&
            target.kind !== "token-revoke")
        )
          return undefined;
      }
      await releaseQuiescentRefreshControls(request.env, {
        userId: target.userId,
        clientId,
      });
      const key = sdkWriterKey(owner),
        reference = `oauth:writer-ref:${owner}:request`;
      const controlShape =
        "json_valid(value) and json_extract(value,'$.v')=1 and json_type(value,'$.generation')='text'";
      const result = await request.env.DB.batch([
        ...(userKey
          ? [
              request.env.DB.prepare(INIT_CONTROL).bind(
                userKey,
                JSON.stringify({ v: 1, generation: newId(), phase: "open" }),
              ),
            ]
          : []),
        request.env.DB.prepare(INIT_CONTROL).bind(
          clientKey,
          JSON.stringify({ v: 1, generation: newId(), phase: "open" }),
        ),
        request.env.DB.prepare(`insert into settings(key,value)
          select ?,json_patch(json_object('v',1,'owner',?,'kind',?,'clientId',?,'clientGeneration',json_extract(value,'$.generation'),
            'authority',?,'digest',?,'phase','admitted','count',0,'userId',?,'grantId',?,
            'userGeneration',(select json_extract(value,'$.generation') from settings where key=?),'registrationDay',?),?)
          from settings where key=? and ${controlShape} and json_extract(value,'$.phase')='open'
          ${userKey ? "and exists(select 1 from settings u where u.key=? and json_valid(u.value) and json_extract(u.value,'$.v')=1 and (json_extract(u.value,'$.phase')='open' or (json_extract(u.value,'$.phase')='closing' and json_extract(u.value,'$.closingPurpose')='replacement')))" : ""}
          on conflict(key) do nothing`).bind(
          key,
          owner,
          target.kind,
          clientId,
          authority,
          digest,
          target.userId ?? null,
          target.grantId ?? null,
          userKey ?? null,
          target.registrationDate === undefined
            ? null
            : new Date(target.registrationDate * 1000)
                .toISOString()
                .slice(0, 10),
          JSON.stringify(
            httpRevoke
              ? {
                  httpRevoke: {
                    auditId: newId(),
                    clientName: auditText(httpRevoke.clientName),
                  },
                }
              : {},
          ),
          clientKey,
          ...(userKey ? [userKey] : []),
        ),
        request.env.DB.prepare(`update settings set value=json_set(value,'$.phase','writing','$.claim',?) where key=?
          and json_extract(value,'$.digest')=? and json_extract(value,'$.authority')=? and json_extract(value,'$.phase')='admitted'
          and exists(select 1 from settings c where c.key=? and json_valid(c.value) and json_extract(c.value,'$.v')=1
            and json_extract(c.value,'$.generation')=json_extract(settings.value,'$.clientGeneration')
            and json_extract(c.value,'$.phase')='open' and json_type(c.value,'$.producer') is null)
          ${
            userKey
              ? `and ${NO_CUTOFF_DEMAND("?6")} and (${PRODUCER_POLICY.replaceAll("?1", "?6").replaceAll("?2", "?7")})=? and exists(select 1 from settings u where u.key=? and json_valid(u.value) and json_extract(u.value,'$.v')=1
            and json_extract(u.value,'$.generation')=json_extract(settings.value,'$.userGeneration')
            and json_extract(u.value,'$.phase')='open' and json_type(u.value,'$.producer') is null)`
              : ""
          }
          returning value`).bind(
          claim,
          key,
          digest,
          authority,
          clientKey,
          ...(userKey
            ? [target.userId, configuredOwnerEmail(request.env), stamp, userKey]
            : []),
        ),
        request.env.DB.prepare(`update settings set value=json_set(value,'$.producer',?,'$.producerKind','writer') where key in (select value from json_each(?))
          and exists(select 1 from settings where key=? and json_extract(value,'$.phase')='writing' and json_extract(value,'$.claim')=?)`).bind(
          owner,
          JSON.stringify([...(userKey ? [userKey] : []), clientKey]),
          key,
          claim,
        ),
        request.env.DB.prepare(
          "insert into settings(key,value) select ?,? where exists(select 1 from settings where key=? and json_extract(value,'$.phase')='writing' and json_extract(value,'$.claim')=?) on conflict(key) do nothing",
        ).bind(
          reference,
          JSON.stringify({ v: 1, owner, kind: "request" }),
          key,
          claim,
        ),
      ]);
      const admitted = result[userKey ? 3 : 2];
      let value = (admitted?.results[0] as { value?: string } | undefined)
        ?.value;
      let negativeInvalidation: Awaited<
        ReturnType<typeof invalidatePinnedGrant>
      >;
      if (
        !value &&
        (target.kind === "grant-revoke" ||
          (target.kind === "token-revoke" && target.grantDigest !== undefined))
      ) {
        const fallback = await enterNegativeSDKGrant(request, target, {
          owner,
          key,
          reference,
          claim,
          digest,
          authority,
          clientId,
        });
        value = fallback?.value;
        negativeInvalidation = fallback?.invalidation;
      }
      if (!value) {
        request.deferred = true;
        return undefined;
      }
      writer = {
        record: JSON.parse(value) as SDKWriterRecord,
        value,
        key,
        tail: Promise.resolve(),
        effects: new Set(),
        failed: false,
        policyStamp: stamp ?? undefined,
        negativeInvalidation,
      };
      request.writers.push(writer);
    }
    if (target.kind !== "client-renew") {
      request.primaryPending = false;
      request.settlePrimary();
    }
    let done = () => {};
    const settled = new Promise<void>((resolve) => {
      done = resolve;
    });
    request.calls.add(settled);
    let ended = false;
    const finish = () => {
      if (ended) throw unavailable();
      ended = true;
      request.calls.delete(settled);
      done();
    };
    return {
      completed: async () => finish(),
      failed: async (error: unknown) => {
        writerFailure(request, writer, error);
        finish();
      },
    };
  } finally {
    release();
  }
}

async function prepareSDKMutation(
  request: SDKRequest,
  input: OAuthWriterMutation,
) {
  // Validation happens in canonical outcome capture BEFORE any storage
  // effect; the durable descriptor never stores values/props/credentials.
  const target = JSON.parse(JSON.stringify(input)) as OAuthWriterMutation;
  assertOAuthWriterMutation(target);
  const userId = "userId" in target ? target.userId : undefined;
  const clientId = "clientId" in target ? target.clientId : undefined;
  const grantId = "grantId" in target ? target.grantId : undefined;
  const writer = request.writers.find((w) =>
    clientId
      ? w.record.clientId === clientId
      : w.record.userId === userId && w.record.grantId === grantId,
  );
  if (!writer || writer.failed || request.closed || request.failed)
    return undefined;
  if (
    writer.record.negative &&
    (!["grant-delete", "token-delete"].includes(target.kind) ||
      !("userId" in target) ||
      target.userId !== writer.record.userId ||
      !("grantId" in target) ||
      target.grantId !== writer.record.grantId)
  )
    return undefined;
  if (
    writer.record.refresh &&
    !["grant-put", "token-put"].includes(target.kind)
  )
    return undefined;
  if (
    (writer.record.kind === "grant-revoke" ||
      writer.record.kind === "token-revoke") &&
    !["grant-delete", "token-delete", "client-put"].includes(target.kind)
  )
    throw unavailable();
  if (
    target.kind.endsWith("-put") &&
    (writer.record.kind === "authorization-code" ||
      writer.record.kind === "refresh") &&
    !writer.issuanceVerified
  )
    throw unavailable();
  return writerSerial(writer, async () => {
    if (writer.failed || request.failed) return undefined;
    if (
      (await oauthStoreAuthority(request.env)).authority !==
      writer.record.authority
    )
      throw unavailable();
    const index = writer.record.count;
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= Number.MAX_SAFE_INTEGER
    )
      throw unavailable();
    const key = sdkEffectKey(writer.record.owner, index),
      guard = sdkWriterGuard(request, writer);
    const effect = {
      v: 1,
      owner: writer.record.owner,
      userGeneration: writer.record.userGeneration,
      clientGeneration: writer.record.clientGeneration,
      authority: writer.record.authority,
      index,
      target,
      phase: "prepared",
    };
    const value = JSON.stringify(effect),
      next = { ...writer.record, count: index + 1 },
      root = JSON.stringify(next);
    const admitted = await request.env.DB.batch([
      request.env.DB.prepare(
        `update settings set value=? where key=? and value=? and json_extract(value,'$.phase')='writing' and ${guard.sql}`,
      ).bind(root, writer.key, writer.value, ...guard.args),
      request.env.DB.prepare(
        "insert into settings(key,value) select ?,? where changes()=1 and exists(select 1 from settings where key=? and value=?)",
      ).bind(key, value, writer.key, root),
    ]);
    if (admitted.some((part) => part.meta.changes !== 1)) return undefined;
    writer.record = next;
    writer.value = root;
    let cap: AuthorizationStoreOutcome | undefined,
      entered = false,
      bodyAllowed = false,
      ended = false;
    let settle = () => {};
    const completion = new Promise<void>((resolve) => {
      settle = resolve;
    });
    writer.effects.add(completion);
    const finish = () => {
      ended = true;
      writer.effects.delete(completion);
      settle();
    };
    return {
      enter: async () => {
        if (entered || ended) throw unavailable();
        if (
          (await oauthStoreAuthority(request.env)).authority !==
          writer.record.authority
        )
          throw unavailable();
        const result =
          await request.env.DB.prepare(`update settings set value=? where key=? and value=? and ${guard.sql}
          and exists(select 1 from settings where key=? and json_extract(value,'$.phase')='writing' and json_extract(value,'$.owner')=?)`)
            .bind(
              JSON.stringify({ ...effect, phase: "executing" }),
              key,
              value,
              ...guard.args,
              writer.key,
              writer.record.owner,
            )
            .run();
        if (result.meta.changes !== 1) {
          const error = unavailable();
          writerFailure(request, writer, error);
          if (!writer.originalRefresh) finish();
          throw error;
        }
        entered = true;
        try {
          cap = captureOAuthWriterOutcome(
            request.env,
            writer.record.owner,
            key,
            target,
            {
              family: "sdk",
              root: { key: writer.key, value: writer.value },
              effect: JSON.stringify({ ...effect, phase: "executing" }),
            },
          );
          bodyAllowed = true;
        } catch (error) {
          writerFailure(request, writer, error);
          if (!writer.originalRefresh) finish();
          throw error;
        }
      },
      completed: async () => {
        if (!entered || ended || !cap) throw unavailable();
        try {
          const outcome = finishOAuthWriterOutcome(request.env, cap);
          cap = undefined;
          if (
            outcome.method !== "settled" ||
            (outcome.authoritative !== "applied" &&
              outcome.authoritative !== "not-required")
          )
            throw unavailable();
          const result = await request.env.DB.prepare(
            "update settings set value=? where key=? and value=?",
          )
            .bind(
              JSON.stringify({ ...effect, phase: "definite", outcome }),
              key,
              JSON.stringify({ ...effect, phase: "executing" }),
            )
            .run();
          if (result.meta.changes !== 1) throw unavailable();
        } catch (error) {
          writerFailure(request, writer, error);
          throw error;
        } finally {
          finish();
        }
      },
      failed: async (error: unknown) => {
        if (ended) {
          writerFailure(request, writer, error);
          return;
        }
        writerFailure(request, writer, error);
        try {
          if (writer.originalRefresh && !bodyAllowed) {
            const outcome = {
              v: 1,
              owner: writer.record.owner,
              effectId: key,
              method: "not-started",
              authoritative: "not-required",
            };
            const out = await request.env.DB.prepare(
              "update settings set value=? where key=? and value in (?,?)" +
                " and exists(select 1 from settings where key=? and value=?)",
            )
              .bind(
                JSON.stringify({ ...effect, phase: "definite", outcome }),
                key,
                value,
                JSON.stringify({ ...effect, phase: "executing" }),
                writer.key,
                writer.value,
              )
              .run();
            if (out.meta.changes !== 1) throw unavailable();
          }
          if (cap) {
            const outcome = finishOAuthWriterOutcome(request.env, cap);
            cap = undefined;
            if (
              writer.originalRefresh &&
              "physical" in outcome &&
              outcome.physical === "settled"
            ) {
              const out = await request.env.DB.prepare(
                "update settings set value=? where key=? and value=?",
              )
                .bind(
                  JSON.stringify({ ...effect, phase: "definite", outcome }),
                  key,
                  JSON.stringify({ ...effect, phase: "executing" }),
                )
                .run();
              if (out.meta.changes !== 1) throw unavailable();
            }
          }
        } finally {
          finish();
        }
      },
    };
  });
}

/** Captures/forwards original work; never replaces production waitUntil. */
export function oauthWriterExecutionContext(
  env: OAuthEnv,
  ctx: ExecutionContext,
): ExecutionContext {
  const request = sdkRequest(env.OAUTH_KV);
  if (!request) throw unavailable();
  return new Proxy(ctx, {
    get(target, key) {
      if (key === "waitUntil")
        return (work: Promise<unknown>) => {
          request.background.push(work);
          target.waitUntil(work);
        };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** A genuine asynchronous OA202 keeps its original private lifetime alive.
 * No admitted OAuth writer/HTTP revoke/token mint may take this path. The
 * late work still JOINs this same request; its completion/errors stay on
 * waitUntil instead of delaying an unrelated queued-email response.
 */
export async function retainAsyncOAuthCompletion(
  env: OAuthEnv,
  ctx: ExecutionContext,
): Promise<boolean> {
  const request = sdkRequest(env.OAUTH_KV);
  if (!request || request.closed) throw unavailable();
  await request.admissions;
  if (
    request.primaryPending ||
    request.failed ||
    request.writers.length ||
    request.calls.size ||
    request.httpRevocations.size ||
    !request.background.length
  )
    return false;
  const work = finishOAuthWriterRequest(env).then((result) => {
    if (!result.complete)
      throw ("error" in result ? result.error : undefined) ?? unavailable();
  });
  // Register the completion with the original platform context, not the
  // capturing proxy: the drain must never wait on its own completion promise.
  ctx.waitUntil(work);
  return true;
}

/** Preserve an original OA failure in this SAME live request's durable outcome. */
export function recordOAuthWriterRequestFailure(
  env: Env,
  error: unknown,
): void {
  const request = sdkRequest(oauthRequestEnv(env).OAUTH_KV as object);
  if (!request || request.closed) return;
  if (request.failed && request.error !== error)
    request.error = new AggregateError(
      [request.error, error],
      "oauth_request_failures",
    );
  else request.error = error;
  request.failed = true;
}

/** Fresh ownGrant's fixed HTTP obligation, before the provider enters. */
export function enrollHttpGrantRevocation(
  env: Env,
  input: { userId: string; grantId: string; clientName: string },
): void {
  const request = sdkRequest(oauthRequestEnv(env).OAUTH_KV as object);
  if (
    !request ||
    request.closed ||
    !input ||
    Object.keys(input).sort().join(",") !== "clientName,grantId,userId" ||
    !canonicalId(input.userId) ||
    !canonicalId(input.grantId) ||
    typeof input.clientName !== "string"
  )
    throw unavailable();
  request.httpRevocations.set(`${input.userId}:${input.grantId}`, {
    clientName: auditText(input.clientName),
  });
}
function httpRevocationProof(root: SDKWriterRecord) {
  if (
    !root.httpRevoke ||
    root.kind !== "grant-revoke" ||
    !canonicalId(root.userId) ||
    !canonicalId(root.grantId) ||
    Object.keys(root.httpRevoke).sort().join(",") !== "auditId,clientName" ||
    !canonicalId(root.httpRevoke.auditId) ||
    typeof root.httpRevoke.clientName !== "string" ||
    auditText(root.httpRevoke.clientName) !== root.httpRevoke.clientName
  )
    throw unavailable();
  return {
    key: `oauth:writer-proof:${root.owner}:http-revoke`,
    value: JSON.stringify({
      v: 1,
      kind: "http-grant-revoke",
      owner: root.owner,
      userId: root.userId,
      grantId: root.grantId,
      auditId: root.httpRevoke.auditId,
    }),
  };
}
/** Original usage→audit→bus completion, owned through every started branch. */
export async function completeHttpGrantRevocation(
  env: Env,
  input: { userId: string; grantId: string },
): Promise<void> {
  const request = sdkRequest(oauthRequestEnv(env).OAUTH_KV as object);
  if (
    !request ||
    request.closed ||
    !input ||
    Object.keys(input).sort().join(",") !== "grantId,userId"
  )
    throw unavailable();
  const writer = request.writers.find(
    (w) =>
      w.record.kind === "grant-revoke" &&
      w.record.userId === input.userId &&
      w.record.grantId === input.grantId &&
      w.record.httpRevoke,
  );
  if (!writer || !writer.record.httpRevoke) throw unavailable();
  const root = writer.record,
    obligation = writer.record.httpRevoke,
    proof = httpRevocationProof(root);
  // Original-owned settlement may finish while a real closer waits. It does
  // not reopen, mint or borrow current actor policy from a changed generation.
  const targets = writerTargets(root);
  const guard = `exists(select 1 from settings where key=? and value=?) and ${targets.map(() => "exists(select 1 from settings where key=? and json_valid(value) and json_extract(value,'$.generation')=? and json_extract(value,'$.producer')=? and json_extract(value,'$.phase') in ('open','closing'))").join(" and ")}`;
  const args = [
    writer.key,
    writer.value,
    ...targets.flatMap((t) => [t.key, t.generation, root.owner]),
  ];
  await request.env.DB.batch([
    request.env.DB.prepare(
      `delete from agent_grants where grant_id=? and user_id=? and ${guard}`,
    ).bind(input.grantId, input.userId, ...args),
    audit(
      request.env,
      "agent.revoke",
      { type: "agent_grant", id: input.grantId },
      userActor(input.userId),
      {
        id: obligation.auditId,
        detail: { clientName: obligation.clientName },
        when: { sql: guard, args },
      },
    ),
  ]);
  const accounted = await request.env.DB.prepare(
    `select 1 where ${guard} and exists(select 1 from audit_events where id=? and action='agent.revoke' and actor_id=? and target_id=?) and not exists(select 1 from agent_grants where grant_id=? and user_id=?)`,
  )
    .bind(
      ...args,
      obligation.auditId,
      input.userId,
      input.grantId,
      input.grantId,
      input.userId,
    )
    .first();
  if (!accounted) throw unavailable();
  const bus = await expireBusRoleProposalsOf(env, input.userId, {
    kind: "grant",
    id: input.grantId,
  });
  if (!bus.complete) throw bus.error;
  await request.env.DB.prepare(
    `insert into settings(key,value) select ?,? where ${guard} and exists(select 1 from audit_events where id=? and action='agent.revoke' and actor_id=? and target_id=?) on conflict(key) do nothing`,
  )
    .bind(
      proof.key,
      proof.value,
      ...args,
      obligation.auditId,
      input.userId,
      input.grantId,
    )
    .run();
  if (
    (await request.env.DB.prepare("select value from settings where key=?")
      .bind(proof.key)
      .first<string>("value")) !== proof.value
  )
    throw unavailable();
}

/** Original DCR counters plus a positive owner proof in one transaction. */
export async function trackOAuthWriterRegistration(
  env: Env,
  clientId: string,
  day: string,
): Promise<boolean> {
  const request = sdkRequest(env.OAUTH_KV as object);
  if (!request) return false;
  const writer = request.writers.find(
    (w) =>
      w.record.kind === "client-register" && w.record.clientId === clientId,
  );
  if (
    !writer ||
    request.failed ||
    writer.failed ||
    request.closed ||
    !/^\d{4}-\d{2}-\d{2}$/.test(day)
  )
    throw unavailable();
  await writerSerial(writer, async () => {
    const registrationDay = writer.record.registrationDay;
    if (
      typeof registrationDay !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(registrationDay)
    )
      throw unavailable();
    const guard = sdkWriterGuard(request, writer);
    const proof = `oauth:writer-proof:${writer.record.owner}:registered`;
    const value = JSON.stringify({
      v: 1,
      owner: writer.record.owner,
      clientId,
      day: registrationDay,
      kind: "registered",
    });
    const result = await request.env.DB.batch([
      request.env.DB.prepare(
        `insert into settings(key,value) select ?,? where exists(select 1 from settings where key=? and value=?) and ${guard.sql} on conflict(key) do nothing`,
      ).bind(proof, value, writer.key, writer.value, ...guard.args),
      request.env.DB.prepare(`insert into counters(key,n,day) select 'oauth_register',1,? where changes()=1
        on conflict(key) do update set n=case when counters.day=excluded.day then counters.n+1 when counters.day<excluded.day then 1 else counters.n end,day=max(counters.day,excluded.day)`).bind(
        registrationDay,
      ),
      request.env.DB.prepare(
        `insert into counters(key,n,day) select ?,0,? where exists(select 1 from settings where key=? and value=?) on conflict(key) do nothing`,
      ).bind(`client:${clientId}`, registrationDay, proof, value),
    ]);
    if (result[0]?.meta.changes !== 1) {
      // Repeating a positively recorded tracking batch is safe. A missing
      // proof does not justify counting again after a possibly lost reply.
      if (
        (await request.env.DB.prepare("select value from settings where key=?")
          .bind(proof)
          .first<string>("value")) !== value
      )
        throw unavailable();
    }
  });
  return true;
}

/** Full original lifetime, not a method return or an expiring writer lease. */
export async function finishOAuthWriterRequest(env: OAuthEnv) {
  const request = sdkRequest(env.OAUTH_KV);
  if (!request || request.closed) throw unavailable();
  request.primaryPending = false;
  request.settlePrimary();
  let consumed = 0;
  for (;;) {
    const admissions = request.admissions;
    await admissions;
    if (
      consumed === request.background.length &&
      request.calls.size === 0 &&
      request.writers.every((w) => w.effects.size === 0) &&
      admissions === request.admissions
    )
      break;
    const pending = request.background.slice(consumed);
    consumed = request.background.length;
    const results = await Promise.allSettled([
      ...pending,
      ...request.calls,
      ...request.writers.flatMap((w) => [...w.effects]),
    ]);
    for (const result of results)
      if (result.status === "rejected" && !request.failed) {
        request.failed = true;
        request.error = result.reason;
      }
  }
  const drained = await drainOAuthEffects(request.env);
  const stored = oauthEffectsFailure(request.env);
  if (stored.failed && !request.failed) {
    request.failed = true;
    request.error = stored.error;
  }
  request.closed = true;
  try {
    await persistAuthenticatedRefreshRefusal(request);
    for (const writer of request.writers)
      await writerSerial(writer, async () => {
        if (
          (await oauthStoreAuthority(request.env)).authority !==
          writer.record.authority
        )
          writerFailure(request, writer, unavailable());
        if (
          writer.record.kind === "client-register" &&
          !(await request.env.DB.prepare(
            "select 1 from settings where key=? and json_extract(value,'$.owner')=? and json_extract(value,'$.clientId')=?",
          )
            .bind(
              `oauth:writer-proof:${writer.record.owner}:registered`,
              writer.record.owner,
              writer.record.clientId,
            )
            .first())
        )
          writerFailure(request, writer, unavailable());
        if (writer.record.httpRevoke && writer.record.count > 0) {
          const proof = httpRevocationProof(writer.record);
          if (
            (await request.env.DB.prepare(
              "select value from settings where key=?",
            )
              .bind(proof.key)
              .first<string>("value")) !== proof.value
          )
            writerFailure(request, writer, unavailable());
        }
        // This witness belongs to the SAME original live request, after every
        // method, admitted effect and captured task settled and admission closed.
        // A recovery invocation's fresh tracker is never such a witness.
        const liveNoEffects =
          writer.record.count === 0 &&
          drained.initiated === 0 &&
          !drained.uncertain;
        const next = {
          ...writer.record,
          lifetimeSettled: true as const,
          phase:
            request.failed || writer.failed
              ? liveNoEffects
                ? ("aborted" as const)
                : ("unknown" as const)
              : ("committed" as const),
        };
        if (writer.negativeInvalidation) {
          if (drained.uncertain || writer.failed || request.failed)
            await writer.negativeInvalidation.failed();
          else await writer.negativeInvalidation.completed();
          writer.negativeInvalidation = undefined;
        }
        const value = JSON.stringify(next);
        if (writer.originalRefresh) {
          const result = await finishOriginalRefresh(
            request.env,
            writer.originalRefresh,
            request,
            request.env.OAUTH_KV,
            writer.value,
            value,
          );
          writer.value = result.value;
          writer.record = parseRefreshWriter(result.value);
          return;
        }
        const targets = writerTargets(next);
        const result = await request.env.DB.batch([
          request.env.DB.prepare(
            "update settings set value=? where key=? and value=?",
          ).bind(value, writer.key, writer.value),
          request.env.DB.prepare(`with eligible as materialized(select count(*) as n from settings s where case when json_valid(s.value) then exists(select 1 from json_each(?) j where s.key=json_extract(j.value,'$.key') and json_extract(s.value,'$.generation')=json_extract(j.value,'$.generation')) and json_extract(s.value,'$.producer')=? and json_extract(s.value,'$.phase')='open' else 0 end)
        update settings set value=json_remove(value,'$.producer','$.producerKind') where case when json_valid(settings.value) then exists(select 1 from json_each(?) j where settings.key=json_extract(j.value,'$.key') and json_extract(settings.value,'$.generation')=json_extract(j.value,'$.generation')) else 0 end and (select n from eligible)=?
          and exists(select 1 from settings where key=? and value=? and json_extract(value,'$.phase') in ('committed','aborted'))`).bind(
            JSON.stringify(targets),
            next.owner,
            JSON.stringify(targets),
            targets.length,
            writer.key,
            value,
          ),
          request.env.DB.prepare(
            "delete from settings where key=? and value=? and exists(select 1 from settings where key=? and value=? and json_extract(value,'$.phase') in ('committed','aborted'))",
          ).bind(
            `oauth:writer-ref:${next.owner}:request`,
            JSON.stringify({ v: 1, owner: next.owner, kind: "request" }),
            writer.key,
            value,
          ),
        ]);
        if (result[0]?.meta.changes !== 1) throw unavailable();
        writer.record = next;
        writer.value = value;
      });
  } catch (error) {
    // Finishing storage can itself have an unknown reply. Preserve the
    // original SDK/store error and every retained owner, not just this suffix.
    throw Object.assign(
      new AggregateError(
        request.failed && request.error !== error
          ? [request.error, error]
          : [error],
        "oauth_writer_request_finish_failed",
      ),
      {
        progress: {
          complete: false,
          owners: request.writers.map((w) => ({
            owner: w.record.owner,
            phase: w.record.phase,
            count: w.record.count,
          })),
        },
      },
    );
  }
  return request.failed
    ? {
        complete: false as const,
        error: request.error,
        // Original-live, fully drained, exact positive aborts only. This is
        // never a fresh recovery tracker or permission to send a success.
        outcome:
          drained.initiated === 0 &&
          !drained.uncertain &&
          request.writers.every((w) => w.record.phase === "aborted")
            ? ("refused" as const)
            : ("unknown" as const),
      }
    : request.deferred
      ? { complete: false as const, outcome: "queued" as const }
      : { complete: true as const };
}

/** One positive-evidence SDK reconciliation stage; never re-enters the SDK. */
export async function recoverSettledOAuthWriter(env: Env) {
  assertRawAuthorizationBindings(env);
  if (!maintenanceCensus()) throw unavailable();
  return maintenanceUnit(env, 47, async (reserved) => {
    const e = oauthEnv(reserved);
    const authoritySnapshot = await oauthStoreAuthority(e),
      authority = authoritySnapshot.authority;
    const cursor = "oauth:receipt-maintenance:writer-recovery-cursor";
    await e.DB.prepare(INIT_CONTROL).bind(cursor, "").run();
    const after = await e.DB.prepare("select value from settings where key=?")
      .bind(cursor)
      .first<string>("value");
    if (
      after === null ||
      (after &&
        ![
          "oauth:writer:",
          "oauth:refresh-group:",
          "oauth:refresh-member:",
          "oauth:refresh-pin:",
        ].some((prefix) => after.startsWith(prefix)))
    )
      throw unavailable();
    const select = (from: string) =>
      e.DB.prepare(refreshRecoverySelector).bind(from).first<ReceiptRow>();
    const row = (await select(after)) ?? (after ? await select("") : null);
    const report: {
      complete: false;
      outcome: string;
      owner?: string;
      checkpointed: boolean;
      error?: unknown;
    } = { complete: false, outcome: "empty", checkpointed: true };
    if (row)
      try {
        const refreshOutcome = await advanceSelectedRefresh(
          e,
          row,
          authoritySnapshot,
          parseRefreshClosingParent,
          releaseQueuedRefreshClose,
        );
        if (refreshOutcome !== undefined) report.outcome = refreshOutcome;
        else {
          const root = JSON.parse(row.value) as SDKWriterRecord;
          if (
            root.v !== 1 ||
            !canonicalId(root.owner) ||
            row.key !== sdkWriterKey(root.owner) ||
            root.authority !== authority ||
            !canonicalId(root.clientGeneration) ||
            typeof root.clientId !== "string" ||
            !root.clientId ||
            (root.userId != null &&
              (!canonicalId(root.userId) ||
                !canonicalId(root.userGeneration))) ||
            !Number.isSafeInteger(root.count) ||
            root.count < 0 ||
            !["unknown", "writing"].includes(root.phase)
          )
            throw unavailable();
          report.owner = root.owner;
          if (root.negative)
            report.outcome = await recoverNegativeSDKGrant(e, row, root);
          else if (root.lifetimeSettled !== true)
            report.outcome = "pending-original-lifetime";
          else if (root.count === 0) report.outcome = "pending-positive-effect";
          else if (
            root.httpRevoke &&
            (await e.DB.prepare("select value from settings where key=?")
              .bind(httpRevocationProof(root).key)
              .first<string>("value")) !== httpRevocationProof(root).value
          )
            report.outcome = "pending-original-oa-completion";
          else {
            const targets = writerTargets(root),
              encodedTargets = JSON.stringify(targets);
            const controls = (
              await e.DB.prepare(
                "select key,value from settings where key in (select json_extract(value,'$.key') from json_each(?))",
              )
                .bind(encodedTargets)
                .all<ReceiptRow>()
            ).results;
            const snapshots = targets.map((t) => {
              const c = controls.find((v) => v.key === t.key);
              if (!c) throw unavailable();
              const v = JSON.parse(c.value);
              if (
                v.v !== 1 ||
                v.generation !== t.generation ||
                v.producer !== root.owner ||
                v.producerKind !== "writer" ||
                (v.closingPurpose === "user-retirement" &&
                  t.key !== controlKey("user", root.userId as string)) ||
                !["open", "closing"].includes(v.phase) ||
                (v.phase === "closing" &&
                  (!canonicalId(v.closer) ||
                    ![
                      "retirement",
                      "replacement",
                      "sdk-recovery",
                      "refresh-invalidation",
                      "user-retirement",
                    ].includes(v.closingPurpose)))
              )
                throw unavailable();
              return { ...c, parsed: v };
            });
            const refKey = `oauth:writer-ref:${root.owner}:recovery`,
              refValue = JSON.stringify({
                v: 1,
                owner: root.owner,
                kind: "recovery",
              });
            const guard = snapshots
              .map(
                () => "exists(select 1 from settings where key=? and value=?)",
              )
              .join(" and ");
            const args = snapshots.flatMap((s) => [s.key, s.value]);
            const rootGuard = `exists(select 1 from settings where key=? and value=?) and ${guard}`;
            const rootArgs = [row.key, row.value, ...args];
            if (!root.recovery) {
              const next = JSON.stringify({
                ...root,
                recovery: { v: 1, count: root.count, checked: 0 },
              });
              const out = await e.DB.batch([
                e.DB.prepare(
                  `update settings set value=? where key=? and value=? and ${guard}`,
                ).bind(next, row.key, row.value, ...args),
                e.DB.prepare(
                  "insert into settings(key,value) select ?,? where changes()=1 on conflict(key) do nothing",
                ).bind(refKey, refValue),
                e.DB.prepare(
                  `update settings set value=case when json_extract(value,'$.phase')='open' then json_set(value,'$.phase','closing','$.closingPurpose','sdk-recovery','$.closer',?) else value end where key in (select json_extract(value,'$.key') from json_each(?)) and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)`,
                ).bind(
                  root.owner,
                  encodedTargets,
                  row.key,
                  next,
                  refKey,
                  refValue,
                ),
              ]);
              if (
                out[0]?.meta.changes !== 1 ||
                out[1]?.meta.changes !== 1 ||
                out[2]?.meta.changes !== targets.length
              )
                throw unavailable();
              report.outcome = "closed-owned-generation";
            } else {
              const p = root.recovery;
              if (
                p.v !== 1 ||
                p.count !== root.count ||
                !Number.isSafeInteger(p.checked) ||
                p.checked < 0 ||
                p.checked > p.count ||
                p.complete !== undefined ||
                snapshots.some((s) => s.parsed.phase !== "closing")
              )
                throw unavailable();
              const proofGuard = `${rootGuard} and exists(select 1 from settings where key=? and value=?)`,
                proofArgs = [...rootArgs, refKey, refValue];
              if (p.checked < p.count) {
                const key = sdkEffectKey(root.owner, p.checked),
                  value = await e.DB.prepare(
                    "select value from settings where key=?",
                  )
                    .bind(key)
                    .first<string>("value");
                if (!value) throw unavailable();
                const effect = JSON.parse(value);
                assertOAuthWriterMutation(effect.target);
                if (
                  effect.v !== 1 ||
                  effect.owner !== root.owner ||
                  effect.authority !== root.authority ||
                  effect.clientGeneration !== root.clientGeneration ||
                  effect.userGeneration !== root.userGeneration ||
                  effect.index !== p.checked ||
                  (effect.target.clientId !== undefined &&
                    effect.target.clientId !== root.clientId) ||
                  (effect.target.userId !== undefined &&
                    effect.target.userId !== root.userId) ||
                  (root.grantId !== undefined &&
                    effect.target.grantId !== undefined &&
                    effect.target.grantId !== root.grantId) ||
                  (root.kind === "client-register" &&
                    (effect.target.kind !== "client-put" || p.count !== 1))
                )
                  throw unavailable();
                if (
                  effect.phase !== "definite" ||
                  effect.outcome?.v !== 1 ||
                  effect.outcome?.owner !== root.owner ||
                  effect.outcome?.effectId !== key ||
                  effect.outcome?.method !== "settled" ||
                  effect.outcome?.authoritative !== "applied"
                )
                  report.outcome = "pending-positive-effect";
                else {
                  const result = await e.DB.prepare(
                    `update settings set value=? where key=? and value=? and ${proofGuard} and exists(select 1 from settings where key=? and value=?)`,
                  )
                    .bind(
                      JSON.stringify({
                        ...root,
                        recovery: { ...p, checked: p.checked + 1 },
                      }),
                      row.key,
                      row.value,
                      ...proofArgs,
                      key,
                      value,
                    )
                    .run();
                  if (result.meta.changes !== 1) throw unavailable();
                  report.outcome = "effect-proven";
                }
              } else {
                const proof = `oauth:writer-proof:${root.owner}:registered`;
                const registration = root.kind === "client-register";
                if (
                  registration &&
                  (typeof root.registrationDay !== "string" ||
                    !/^\d{4}-\d{2}-\d{2}$/.test(root.registrationDay) ||
                    root.count !== 1)
                )
                  throw unavailable();
                const registered = JSON.stringify({
                  v: 1,
                  owner: root.owner,
                  clientId: root.clientId,
                  day: root.registrationDay,
                  kind: "registered",
                });
                const statements = [];
                if (registration)
                  statements.push(
                    e.DB.prepare(
                      `insert into settings(key,value) select ?,? where ${proofGuard} on conflict(key) do nothing`,
                    ).bind(proof, registered, ...proofArgs),
                    e.DB.prepare(
                      "insert into counters(key,n,day) select 'oauth_register',1,? where changes()=1 on conflict(key) do update set n=case when counters.day=excluded.day then counters.n+1 when counters.day<excluded.day then 1 else counters.n end,day=max(counters.day,excluded.day)",
                    ).bind(root.registrationDay),
                    e.DB.prepare(
                      `insert into counters(key,n,day) select ?,0,? where exists(select 1 from settings where key=? and value=?) on conflict(key) do nothing`,
                    ).bind(
                      `client:${root.clientId}`,
                      root.registrationDay,
                      proof,
                      registered,
                    ),
                  );
                const next = JSON.stringify({
                  ...root,
                  phase: "interrupted",
                  recovery: { ...p, complete: true },
                });
                statements.push(
                  e.DB.prepare(
                    `update settings set value=? where key=? and value=? and ${proofGuard}${registration ? " and exists(select 1 from settings where key=? and value=?)" : ""}`,
                  ).bind(
                    next,
                    row.key,
                    row.value,
                    ...proofArgs,
                    ...(registration ? [proof, registered] : []),
                  ),
                  e.DB.prepare(
                    `update settings set value=case when json_extract(value,'$.closingPurpose')='sdk-recovery' and json_extract(value,'$.closer')=? then json_remove(json_set(value,'$.phase','open'),'$.producer','$.producerKind','$.closer','$.closingPurpose') else json_remove(value,'$.producer','$.producerKind') end where key in (select json_extract(value,'$.key') from json_each(?)) and json_extract(value,'$.producer')=? and exists(select 1 from settings where key=? and value=?)`,
                  ).bind(root.owner, encodedTargets, root.owner, row.key, next),
                  e.DB.prepare(
                    "delete from settings where (key=? and value=? or key=? and value=?) and exists(select 1 from settings where key=? and value=?)",
                  ).bind(
                    refKey,
                    refValue,
                    `oauth:writer-ref:${root.owner}:request`,
                    JSON.stringify({
                      v: 1,
                      owner: root.owner,
                      kind: "request",
                    }),
                    row.key,
                    next,
                  ),
                );
                const out = await e.DB.batch(statements),
                  offset = registration ? 3 : 0;
                if (
                  out[offset]?.meta.changes !== 1 ||
                  out[offset + 1]?.meta.changes !== targets.length
                )
                  throw unavailable();
                report.outcome = "positive-owned-interrupted";
              }
            }
          }
        }
      } catch (error) {
        report.outcome = "pending-error";
        report.error = error;
      }
    if (row)
      try {
        const result = await e.DB.prepare(
          "update settings set value=? where key=? and value=?",
        )
          .bind(row.key, cursor, after)
          .run();
        report.checkpointed = result.meta.changes === 1;
      } catch (error) {
        throw Object.assign(
          new AggregateError(
            report.error === undefined ? [error] : [report.error, error],
            "oauth_writer_recovery_and_cursor_failed",
          ),
          { progress: report },
        );
      }
    return report;
  });
}

/** One reference-safe terminal SDK collection stage, with no provider entry. */
/** Fixed two-root terminal handoff; no caller-selected SQL or work callback. */
async function releaseRetirementConsumer(
  env: OAuthEnv,
  parentRow: ReceiptRow,
  authority: string,
  supplied?: { family: ProducerFamily; row: ReceiptRow },
): Promise<boolean> {
  const parent = parseClientRetirement(parentRow, authority),
    incoming = parent.incomingProducer;
  if (
    incoming === undefined ||
    parent.parentHandoff?.state !== "pending" ||
    !["cancelled", "retired"].includes(parent.phase)
  )
    return false;
  let producer: ReceiptRow | undefined,
    phase: "committed" | "aborted" | "interrupted" | "drained" | undefined;
  let proofSQL = "1",
    proofArgs: unknown[] = [];
  let targets = [{ key: controlKey("client", parent.clientId) }];
  let reference: { key: string; value: string } | undefined;
  if (incoming !== null) {
    const key = producerRootKey(incoming.family, incoming.owner);
    if (
      supplied &&
      (supplied.family !== incoming.family || supplied.row.key !== key)
    )
      throw unavailable();
    producer =
      supplied?.row ??
      (await env.DB.prepare(
        "select key,value from settings where key=? and " +
          REFRESH_PRODUCER_CERTIFICATE_SQL,
      )
        .bind(key)
        .first<ReceiptRow>()) ??
      undefined;
    if (!producer) return false;
    if (incoming.family === "writer") {
      const observed = (JSON.parse(producer.value) as { phase?: unknown })
        ?.phase;
      if (
        observed === "admitted" ||
        observed === "writing" ||
        observed === "unknown"
      )
        return false;
      const root = parseTerminalSDKRecord(producer, authority);
      if (
        root.owner !== incoming.owner ||
        root.clientId !== parent.clientId ||
        root.clientGeneration !== parent.generation
      )
        throw unavailable();
      targets = writerTargets(root).map((t) => ({ key: t.key }));
      phase = root.phase as "committed" | "aborted" | "interrupted";
      reference = writerRetirementReference(root.owner, parent.owner);
    } else if (incoming.family === "refresh-group") {
      const g = positiveRefreshProducer(producer.value, authority);
      if (
        g.id !== incoming.owner ||
        g.seal?.id !== incoming.sealId ||
        g.clientId !== parent.clientId ||
        g.clientGeneration !== parent.generation
      )
        throw unavailable();
      phase = "drained";
      targets = [{ key: g.userControl }, { key: g.clientControl }];
      reference = groupRetirementReference(g.id, parent.owner);
    } else {
      const r = JSON.parse(producer.value) as RecordValue;
      if (
        r.v !== 1 ||
        r.owner !== incoming.owner ||
        producer.key !== `oauth:receipt:${r.owner}` ||
        r.clientId !== parent.clientId ||
        r.clientGeneration !== parent.generation ||
        r.authority !== authority ||
        !canonicalId(r.userId) ||
        !canonicalId(r.userGeneration) ||
        !canonicalId(r.auditId) ||
        !["committed", "aborted"].includes(r.phase)
      )
        return false;
      phase = r.phase as "committed" | "aborted";
      targets = [
        { key: controlKey("user", r.userId) },
        { key: controlKey("client", r.clientId) },
      ];
      reference = retirementReference(r.owner, parent.owner);
      // Same fixed positive committed proof as collectReceiptRow. Aborted
      // receipts rely on their canonical never-producing terminal state.
      proofSQL = `(?='aborted' or exists(select 1 from counters c where c.key=? and c.n=1 and (exists
        (select 1 from audit_events a where a.id=? and a.actor_kind='user' and a.actor_id=?
          and a.action='agent.grant' and a.target_type='agent_grant' and a.target_id=?
          and json_extract(a.detail,'$.clientId')=? and json_extract(a.detail,'$.clientName')=?)
        or exists(select 1 from settings where key=? and value=?))))`;
      const stable = proofReferences(r, producer.value)[0];
      proofArgs = [
        r.phase,
        `client:${r.clientId}`,
        r.auditId,
        r.userId,
        r.grantId ?? null,
        r.clientId,
        r.clientName ?? null,
        stable.key,
        stable.value,
      ];
    }
  } else if (supplied) return false;
  const controls = (
    await env.DB.prepare(
      "select key,value from settings where key in (select json_extract(value,'$.key') from json_each(?))",
    )
      .bind(JSON.stringify(targets))
      .all<ReceiptRow>()
  ).results;
  const snapshots = targets.map((t) => {
    const row = controls.find((c) => c.key === t.key);
    if (!row) throw unavailable();
    const c = JSON.parse(row.value);
    if (
      c.v !== 1 ||
      (c.closingPurpose === "user-retirement" &&
        !t.key.startsWith("oauth:control:user:")) ||
      !canonicalId(c.generation) ||
      !["open", "closing", "retired"].includes(c.phase) ||
      (c.producer !== undefined && !canonicalId(c.producer)) ||
      (c.producerKind !== undefined &&
        (c.producer === undefined ||
          (c.producerKind !== "writer" &&
            c.producerKind !== "refresh-group"))) ||
      (c.phase === "closing"
        ? !canonicalId(c.closer) ||
          ![
            "replacement",
            "retirement",
            "sdk-recovery",
            "refresh-invalidation",
            "user-retirement",
          ].includes(c.closingPurpose)
        : c.closer !== undefined || c.closingPurpose !== undefined) ||
      (c.phase === "retired" &&
        (c.legacyAllowed !== false || c.producer !== undefined))
    )
      throw unavailable();
    if (
      c.producer === parent.owner ||
      c.closer === parent.owner ||
      (incoming &&
        (c.producer === incoming.owner || c.closer === incoming.owner))
    )
      return undefined;
    return row;
  });
  if (snapshots.some((s) => s === undefined)) return false;
  const current = snapshots as ReceiptRow[];
  const next: ClientRetirement = {
    ...parent,
    parentHandoff:
      incoming === null
        ? { state: "released", proof: "no-producer" }
        : {
            state: "released",
            phase: phase as "committed" | "aborted" | "interrupted",
            proof: await digestText((producer as ReceiptRow).value),
          },
  };
  const value = JSON.stringify(next);
  // Recheck the current canonical marker tuple after all lookups, including
  // the full read-retry bound in the frame reservation.
  if ((await oauthStoreAuthority(env)).authority !== authority)
    throw unavailable();
  const guard = current
    .map(() => "exists(select 1 from settings where key=? and value=?)")
    .join(" and ");
  const args = current.flatMap((c) => [c.key, c.value]);
  const writes = [
    env.DB.prepare(`update settings set value=? where key=? and value=? and ${guard}
    ${producer ? "and exists(select 1 from settings where key=? and value=?)" : ""}
    ${reference ? "and exists(select 1 from settings where key=? and value=?)" : ""} and ${proofSQL}`).bind(
      value,
      parentRow.key,
      parentRow.value,
      ...args,
      ...(producer ? [producer.key, producer.value] : []),
      ...(reference ? [reference.key, reference.value] : []),
      ...proofArgs,
    ),
  ];
  if (reference && producer)
    writes.push(
      env.DB.prepare(
        "delete from settings where key=? and value=? and changes()=1 and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)",
      ).bind(
        reference.key,
        reference.value,
        parentRow.key,
        value,
        producer.key,
        producer.value,
      ),
    );
  const out = await env.DB.batch(writes);
  if (out.every((v) => v.meta.changes === 0)) return false;
  if (out.some((v) => v.meta.changes !== 1)) throw unavailable();
  return true;
}

/** One owned parent handoff, never a namespace scan for a missing producer. */
export async function advanceTerminalRetirementHandoff(env: Env) {
  assertRawAuthorizationBindings(env);
  if (!maintenanceCensus()) throw unavailable();
  // cursor10 + authority9 + producer3 + controls3 + final authority3 +
  // checkpoint/ref batch2 + cursor1 =31 (null producer branch is smaller).
  return maintenanceUnit(env, 32, async (reserved) => {
    const e = oauthEnv(reserved),
      authority = (await oauthStoreAuthority(e)).authority;
    const cursor = "oauth:receipt-maintenance:retirement-handoff-cursor";
    await e.DB.prepare(INIT_CONTROL).bind(cursor, "").run();
    const after = await e.DB.prepare("select value from settings where key=?")
      .bind(cursor)
      .first<string>("value");
    if (after === null || (after && !after.startsWith("oauth:retirement:")))
      throw unavailable();
    const select = (from: string) =>
      e.DB.prepare(
        `select key,value from settings where key>? and key>='oauth:retirement:' and key<'oauth:retirement;' and case when json_valid(value) then json_extract(value,'$.phase') in ('retired','cancelled') and coalesce(json_extract(value,'$.parentHandoff.state'),'')<>'released' else 1 end order by key limit 1`,
      )
        .bind(from)
        .first<ReceiptRow>();
    const row = (await select(after)) ?? (after ? await select("") : null);
    const report: {
      complete: false;
      outcome: string;
      checkpointed: boolean;
      error?: unknown;
    } = { complete: false, outcome: "empty", checkpointed: true };
    if (row)
      try {
        const parent = parseClientRetirement(row, authority);
        report.outcome =
          parent.incomingProducer === undefined
            ? "unknown-legacy"
            : (await releaseRetirementConsumer(e, row, authority))
              ? "handoff-released"
              : "pending";
      } catch (error) {
        report.outcome = "pending-error";
        report.error = error;
      }
    if (row)
      try {
        const out = await e.DB.prepare(
          "update settings set value=? where key=? and value=?",
        )
          .bind(row.key, cursor, after)
          .run();
        report.checkpointed = out.meta.changes === 1;
      } catch (error) {
        throw Object.assign(
          new AggregateError(
            report.error === undefined ? [error] : [report.error, error],
            "retirement_handoff_and_cursor_failed",
          ),
          { progress: report },
        );
      }
    return report;
  });
}

function parseTerminalSDKRecord(
  row: ReceiptRow,
  authority: string,
): SDKWriterRecord {
  const root = JSON.parse(row.value) as SDKWriterRecord;
  if (root.refresh !== undefined) {
    const r = parseRefreshWriter(row.value);
    if (
      row.key !== sdkWriterKey(r.owner) ||
      r.authority !== authority ||
      !r.lifetimeSettled ||
      !(
        r.phase === "committed" ||
        (r.phase === "aborted" && r.count === 0) ||
        (r.phase === "interrupted" &&
          r.recovery?.complete === true &&
          r.recovery.checked === r.count &&
          r.recovery.count === r.count)
      )
    )
      throw unavailable();
    return r;
  }
  if (
    Object.keys(root).some(
      (k) =>
        ![
          "v",
          "owner",
          "kind",
          "clientId",
          "userId",
          "grantId",
          "authority",
          "clientGeneration",
          "userGeneration",
          "digest",
          "phase",
          "count",
          "registrationDay",
          "httpRevoke",
          "lifetimeSettled",
          "recovery",
          "gc",
          "claim",
          "negative",
          "noStart",
        ].includes(k),
    ) ||
    ![
      "authorization-code",
      "refresh",
      "token-revoke",
      "grant-revoke",
      "client-register",
      "client-create",
      "client-update",
      "client-renew",
    ].includes(root.kind) ||
    root.v !== 1 ||
    !canonicalId(root.owner) ||
    row.key !== sdkWriterKey(root.owner) ||
    root.authority !== authority ||
    !canonicalId(root.clientGeneration) ||
    typeof root.clientId !== "string" ||
    !root.clientId ||
    (root.userId != null &&
      (!canonicalId(root.userId) || !canonicalId(root.userGeneration))) ||
    !Number.isSafeInteger(root.count) ||
    root.count < 0
  )
    throw unavailable();
  if (
    root.noStart !== undefined &&
    (!root.noStart ||
      Object.keys(root.noStart).sort().join(",") !== "kind,v" ||
      root.noStart.v !== 1 ||
      root.noStart.kind !== "authenticated-refresh-refusal" ||
      root.kind !== "refresh" ||
      root.phase !== "aborted" ||
      root.count !== 0 ||
      root.lifetimeSettled !== true ||
      root.claim !== undefined ||
      root.refresh !== undefined ||
      root.negative !== undefined)
  )
    throw unavailable();
  if (root.negative !== undefined) assertNegativeSDKRecord(root);
  if (
    root.httpRevoke !== undefined &&
    (root.kind !== "grant-revoke" ||
      !root.httpRevoke ||
      Object.keys(root.httpRevoke).sort().join(",") !== "auditId,clientName" ||
      !canonicalId(root.httpRevoke.auditId) ||
      typeof root.httpRevoke.clientName !== "string" ||
      auditText(root.httpRevoke.clientName) !== root.httpRevoke.clientName)
  )
    throw unavailable();
  const userKind = [
    "authorization-code",
    "refresh",
    "token-revoke",
    "grant-revoke",
  ].includes(root.kind);
  if (
    !/^[a-f0-9]{64}$/.test(root.digest) ||
    (root.claim !== undefined && !canonicalId(root.claim)) ||
    (root.lifetimeSettled !== undefined && root.lifetimeSettled !== true) ||
    (userKind
      ? !canonicalId(root.userId) ||
        !canonicalId(root.grantId) ||
        !canonicalId(root.userGeneration)
      : root.userId != null ||
        root.grantId != null ||
        root.userGeneration != null) ||
    (root.phase === "interrupted"
      ? !root.recovery ||
        Object.keys(root.recovery).sort().join(",") !==
          "checked,complete,count,v"
      : root.recovery !== undefined)
  )
    throw unavailable();
  const terminal =
    root.phase === "committed"
      ? root.lifetimeSettled === true
      : root.phase === "interrupted"
        ? root.lifetimeSettled === true &&
          root.recovery?.v === 1 &&
          root.recovery.complete === true &&
          root.recovery.count === root.count &&
          root.recovery.checked === root.count
        : root.phase === "aborted" &&
          root.count === 0 &&
          (root.lifetimeSettled === true || root.claim === undefined);
  if (!terminal) throw unavailable();
  const removed = root.gc?.removed ?? 0;
  if (
    (root.gc &&
      (root.gc.v !== 1 ||
        Object.keys(root.gc).sort().join(",") !== "removed,v")) ||
    !Number.isSafeInteger(removed) ||
    removed < 0 ||
    removed > root.count
  )
    throw unavailable();
  return root;
}

export async function collectTerminalOAuthWriter(env: Env) {
  assertRawAuthorizationBindings(env);
  if (!maintenanceCensus()) throw unavailable();
  // Ordinary child/tail remains31. The terminal reference branch is now34:
  // authority9 + cursor10 + ref3 + parent3 + controls3 + fresh authority3
  // + parent-CAS/ref-delete2 + cursor1. Reserve the WHOLE new branch first.
  return maintenanceUnit(env, 35, async (reserved) => {
    const before = maintenanceCensus(),
      e = oauthEnv(reserved);
    const authoritySnapshot = await oauthStoreAuthority(e),
      authority = authoritySnapshot.authority;
    const cursor = "oauth:receipt-maintenance:writer-gc-cursor";
    await e.DB.prepare(INIT_CONTROL).bind(cursor, "").run();
    const after = await e.DB.prepare("select value from settings where key=?")
      .bind(cursor)
      .first<string>("value");
    if (after === null || (after && !after.startsWith("oauth:writer:")))
      throw unavailable();
    // One indexed PK row per forward/wrap seek; phase is interpreted after
    // the bounded read, never by scanning past an unbounded active prefix.
    const select = (from: string) =>
      e.DB.prepare(
        `select key,value from settings where key>? and key>='oauth:writer:' and key<'oauth:writer;' order by key limit 1`,
      )
        .bind(from)
        .first<ReceiptRow>();
    const row = (await select(after)) ?? (after ? await select("") : null);
    const report: {
      complete: false;
      outcome: string;
      owner?: string;
      checkpointed: boolean;
      error?: unknown;
      census?: MaintenanceCensus;
    } = { complete: false, outcome: "empty", checkpointed: true };
    if (row)
      try {
        const candidate = JSON.parse(row.value) as SDKWriterRecord;
        if (
          !["committed", "aborted", "interrupted"].includes(candidate.phase)
        ) {
          // Bounded inventory advances, but no terminal work was selected.
          if (canonicalId(candidate.owner)) report.owner = candidate.owner;
        } else {
          const root = parseTerminalSDKRecord(row, authority);
          const removed = root.gc?.removed ?? 0;
          report.owner = root.owner;
          report.outcome = "retained";
          const targets = JSON.stringify(writerTargets(root));
          const noControl = `not exists(select 1 from settings c where exists(select 1 from json_each(?) t where c.key=json_extract(t.value,'$.key')) and case when json_valid(c.value) then json_extract(c.value,'$.producer')=? or json_extract(c.value,'$.closer')=? else 1 end)`;
          const controlArgs = [targets, root.owner, root.owner];
          const refPrefix = `oauth:writer-ref:${root.owner}:`,
            refEnd = `oauth:writer-ref:${root.owner};`;
          const ref = await e.DB.prepare(
            "select key,value from settings where key>=? and key<? order by key limit 1",
          )
            .bind(refPrefix, refEnd)
            .first<ReceiptRow>();
          if (ref) {
            const value = JSON.parse(ref.value);
            if (
              root.refresh &&
              root.phase === "interrupted" &&
              (await releaseRecoveredRefreshRequest(
                e,
                row,
                ref,
                authoritySnapshot,
              ))
            ) {
              report.outcome = "request-reference-collected";
            } else if (
              value.v === 1 &&
              value.kind === "retirement" &&
              value.owner === root.owner &&
              canonicalId(value.retirement) &&
              ref.key ===
                writerRetirementReference(root.owner, value.retirement).key &&
              ref.value ===
                writerRetirementReference(root.owner, value.retirement).value
            ) {
              const retirement = await e.DB.prepare(
                "select value from settings where key=?",
              )
                .bind(retirementKey(value.retirement))
                .first<string>("value");
              if (
                retirement &&
                (await releaseRetirementConsumer(
                  e,
                  { key: retirementKey(value.retirement), value: retirement },
                  authority,
                  { family: "writer", row },
                ))
              )
                report.outcome = "reference-collected";
            }
          } else {
            const refreshEvidence = root.refresh
              ? await refreshCollectionEvidence(e, row)
              : undefined;
            const effectPrefix = `oauth:writer-effect:${root.owner}:`,
              effectEnd = `oauth:writer-effect:${root.owner};`;
            const child = await e.DB.prepare(
              "select key,value from settings where key>=? and key<? order by key limit 1",
            )
              .bind(effectPrefix, effectEnd)
              .first<ReceiptRow>();
            const proofPrefix = `oauth:writer-proof:${root.owner}:`,
              proofEnd = `oauth:writer-proof:${root.owner};`;
            let registeredKey = `${proofPrefix}registered`;
            let proofValue: string | null = null;
            if (root.httpRevoke && root.count > 0 && root.phase !== "aborted") {
              const proof = httpRevocationProof(root);
              registeredKey = proof.key;
              proofValue = proof.value;
              if (
                (await e.DB.prepare("select value from settings where key=?")
                  .bind(proof.key)
                  .first<string>("value")) !== proof.value
              )
                throw unavailable();
            }
            if (root.kind === "client-register" && root.phase !== "aborted") {
              if (
                typeof root.registrationDay !== "string" ||
                !/^\d{4}-\d{2}-\d{2}$/.test(root.registrationDay)
              )
                throw unavailable();
              proofValue = JSON.stringify({
                v: 1,
                owner: root.owner,
                clientId: root.clientId,
                day: root.registrationDay,
                kind: "registered",
              });
              const actual = await e.DB.prepare(
                "select value from settings where key=?",
              )
                .bind(registeredKey)
                .first<string>("value");
              if (actual !== proofValue) throw unavailable();
            }
            const guards =
              (refreshEvidence
                ? "exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?) and "
                : "") +
              `exists(select 1 from settings where key=? and value=?) and ${noControl}
          and not exists(select 1 from settings where key>=? and key<?)
          and not exists(select 1 from settings where key>=? and key<? and not(key=? and value is ?))
          ${proofValue === null ? "" : "and exists(select 1 from settings where key=? and value=?)"}`;
            const args = [
              ...(refreshEvidence
                ? [
                    refreshEvidence.memberKey,
                    refreshEvidence.memberValue,
                    "oauth:refresh-group:" + refreshEvidence.group.id,
                    refreshEvidence.groupValue,
                    "oauth:refresh-seal:" + refreshEvidence.group.id,
                    JSON.stringify(refreshEvidence.group.seal),
                  ]
                : []),
              row.key,
              row.value,
              ...controlArgs,
              refPrefix,
              refEnd,
              proofPrefix,
              proofEnd,
              registeredKey,
              proofValue,
              ...(proofValue === null ? [] : [registeredKey, proofValue]),
            ];
            if (child) {
              const effect = JSON.parse(child.value);
              assertOAuthWriterMutation(effect.target);
              if (
                effect.v !== 1 ||
                effect.owner !== root.owner ||
                effect.authority !== root.authority ||
                effect.clientGeneration !== root.clientGeneration ||
                effect.userGeneration !== root.userGeneration ||
                effect.index !== removed ||
                child.key !== sdkEffectKey(root.owner, removed) ||
                removed >= root.count ||
                (effect.target.clientId !== undefined &&
                  effect.target.clientId !== root.clientId) ||
                (effect.target.userId !== undefined &&
                  effect.target.userId !== root.userId) ||
                (root.grantId != null &&
                  effect.target.grantId !== undefined &&
                  effect.target.grantId !== root.grantId)
              )
                throw unavailable();
              if (
                effect.phase === "definite" &&
                effect.outcome?.v === 1 &&
                effect.outcome.owner === root.owner &&
                effect.outcome.effectId === child.key &&
                ((effect.outcome.method === "settled" &&
                  effect.outcome.authoritative === "applied") ||
                  (root.refresh !== undefined &&
                    positiveRefreshEffect(
                      effect,
                      parseRefreshWriter(row.value),
                      child.key,
                      removed,
                    )))
              ) {
                const next = JSON.stringify({
                  ...(root.refresh ? JSON.parse(row.value) : root),
                  gc: { v: 1, removed: removed + 1 },
                });
                const out = await e.DB.batch([
                  e.DB.prepare(
                    `delete from settings where key=? and value=? and ${guards}`,
                  ).bind(child.key, child.value, ...args),
                  e.DB.prepare(
                    "update settings set value=? where key=? and value=? and changes()=1",
                  ).bind(next, row.key, row.value),
                ]);
                if (out[0]?.meta.changes === 1 && out[1]?.meta.changes === 1)
                  report.outcome = "effect-collected";
                else if (out.some((v) => v.meta.changes !== 0))
                  throw unavailable();
              }
            } else if (removed === root.count) {
              if (root.refresh) {
                report.outcome = await collectRefreshWriter(
                  e,
                  row,
                  root,
                  guards,
                  args,
                  effectPrefix,
                  effectEnd,
                  refreshEvidence ?? (await refreshCollectionEvidence(e, row)),
                );
              } else {
                const out = await e.DB.batch([
                  e.DB.prepare(
                    `delete from settings where key=? and value=? and ${guards} and not exists(select 1 from settings where key>=? and key<?)`,
                  ).bind(row.key, row.value, ...args, effectPrefix, effectEnd),
                  e.DB.prepare(
                    "delete from settings where key=? and value=? and changes()=1 and not exists(select 1 from settings where key=?)",
                  ).bind(registeredKey, proofValue, row.key),
                ]);
                if (out[0]?.meta.changes === 1)
                  report.outcome = "root-collected";
              }
            }
          }
        }
      } catch (error) {
        report.outcome = "pending-error";
        report.error = error;
      }
    if (row)
      try {
        const result = await e.DB.prepare(
          "update settings set value=? where key=? and value=?",
        )
          .bind(row.key, cursor, after)
          .run();
        report.checkpointed = result.meta.changes === 1;
      } catch (error) {
        throw Object.assign(
          new AggregateError(
            report.error === undefined ? [error] : [report.error, error],
            "oauth_writer_collection_and_cursor_failed",
          ),
          { progress: report },
        );
      }
    const current = maintenanceCensus();
    if (before && current) {
      report.census = { ...current };
      for (const k of Object.keys(current) as (keyof MaintenanceCensus)[])
        report.census[k] -= before[k];
    }
    return report;
  });
}

// Fixed client-retirement continuation. There is no caller-selected target,
// raw SQL/DB callback, minting, transport or generic replay surface here.
type RetireMember = { userId: string; grantId: string };
type RetireProgress = {
  key: string;
  userId: string;
  grantId: string;
  step: "token-page" | "grant-delete";
  index: number;
  cursor: string | null;
};
type RetireHeader = {
  v: 1;
  owner: string;
  clientId: string;
  generation: string;
  authority: string;
  day: string;
  phase: "building" | "manifest-ready" | "executing" | "retired";
  pages: number;
  count: number;
  digest: string;
  cursor: string | null;
  completed: number;
  effects: number;
  after: string | null;
  member: RetireProgress | null;
  attempt: string | null;
};
type RetireEffect = {
  v: 1;
  family: "client-retirement";
  owner: string;
  generation: string;
  authority: string;
  attempt: string;
  kind: "replacement-token-page" | "replacement-grant-delete" | "client-delete";
  userId: string | null;
  grantId: string | null;
  index: number;
  tokenIds: string[];
  cursor: string | null;
  nextCursor: string | null;
  phase: "scan" | "pending" | "definite";
  outcome?: ReturnType<typeof finishAuthorizationStoreOutcome>;
};
type RetireFrame = {
  env: OAuthEnv;
  root: ClientRetirement;
  key: string;
  value: string;
  control: string;
  header: RetireHeader;
  headerValue: string;
  seal: string | null;
  effect?: {
    key: string;
    value: string;
    effect: RetireEffect;
    capture?: AuthorizationStoreOutcome;
  };
};
const retireHeaderKey = (owner: string) =>
  `oauth:retire-manifest:${owner}:header`;
const retireMemberPrefix = (owner: string) =>
  `oauth:retire-manifest:${owner}:member:`;
const retireReference = (owner: string) => ({
  key: `oauth:retire-ref:${owner}:manifest`,
  value: JSON.stringify({
    v: 1,
    owner,
    kind: "manifest",
    key: retireHeaderKey(owner),
  }),
});
const retireSeal = (h: RetireHeader) => ({
  key: `oauth:retire-proof:${h.owner}:seal`,
  value: JSON.stringify({
    v: 1,
    owner: h.owner,
    clientId: h.clientId,
    generation: h.generation,
    authority: h.authority,
    day: h.day,
    pages: h.pages,
    count: h.count,
    digest: h.digest,
  }),
});
function clientRetirementGuard(f: RetireFrame) {
  const ref = retireReference(f.root.owner);
  return {
    sql: `exists(select 1 from settings where key=? and value=?)
    and exists(select 1 from settings where key=? and value=? and json_extract(value,'$.v')=1 and json_extract(value,'$.generation')=?
      and json_extract(value,'$.phase')='closing' and json_extract(value,'$.closingPurpose')='retirement' and json_extract(value,'$.closer')=? and json_type(value,'$.producer') is null)
    and exists(select 1 from counters where key=? and n=0 and day=?)
    and exists(select 1 from settings where key=? and value=?)`,
    args: [
      f.key,
      f.value,
      controlKey("client", f.root.clientId),
      f.control,
      f.root.generation,
      f.root.owner,
      `client:${f.root.clientId}`,
      f.root.day,
      ref.key,
      ref.value,
    ],
  };
}
function parseRetireHeader(
  value: string,
  root: ClientRetirement,
): RetireHeader {
  const h = JSON.parse(value) as RetireHeader;
  if (
    Object.keys(h).sort().join(",") !==
      "after,attempt,authority,clientId,completed,count,cursor,day,digest,effects,generation,member,owner,pages,phase,v" ||
    h.v !== 1 ||
    h.owner !== root.owner ||
    h.clientId !== root.clientId ||
    h.generation !== root.generation ||
    h.authority !== root.authority ||
    h.day !== root.day ||
    !["building", "manifest-ready", "executing", "retired"].includes(h.phase) ||
    ![h.pages, h.count, h.completed, h.effects].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) ||
    h.completed > h.count ||
    (h.phase === "building" && h.effects !== 0) ||
    !/^[a-f0-9]{64}$/.test(h.digest) ||
    (h.cursor !== null && typeof h.cursor !== "string") ||
    (h.after !== null && !h.after.startsWith(retireMemberPrefix(h.owner))) ||
    (h.phase === "executing" ? !canonicalId(h.attempt) : h.attempt !== null)
  )
    throw unavailable();
  if (
    h.member &&
    (Object.keys(h.member).sort().join(",") !==
      "cursor,grantId,index,key,step,userId" ||
      !canonicalId(h.member.userId) ||
      !canonicalId(h.member.grantId) ||
      h.member.key !==
        retireMemberPrefix(h.owner) +
          h.member.userId +
          ":" +
          h.member.grantId ||
      !["token-page", "grant-delete"].includes(h.member.step) ||
      !Number.isSafeInteger(h.member.index) ||
      h.member.index < 0 ||
      (h.member.cursor !== null && typeof h.member.cursor !== "string") ||
      (h.member.step === "grant-delete" && h.member.cursor !== null) ||
      h.completed >= h.count)
  )
    throw unavailable();
  return h;
}
async function retireAuthority(f: RetireFrame) {
  if ((await oauthStoreAuthority(f.env)).authority !== f.root.authority)
    throw unavailable();
}
async function setRetireHeader(f: RetireFrame, next: RetireHeader) {
  const guard = clientRetirementGuard(f),
    value = JSON.stringify(next);
  const result = await f.env.DB.prepare(
    `update settings set value=? where key=? and value=? and ${guard.sql}`,
  )
    .bind(value, retireHeaderKey(f.root.owner), f.headerValue, ...guard.args)
    .run();
  if (result.meta.changes !== 1) throw unavailable();
  f.header = next;
  f.headerValue = value;
}

/** One canonical global scan/seal/member/effect/client action, never a loop. */
export async function advanceClientRetirementEffects(env: Env) {
  assertRawAuthorizationBindings(env);
  if (!maintenanceCensus()) throw unavailable();
  return maintenanceUnit(env, 47, async (reserved) => {
    const before = maintenanceCensus(),
      e = oauthEnv(reserved);
    const report: {
      outcome: string;
      complete: false;
      targetComplete: boolean;
      owner?: string;
      checkpointed: boolean;
      error?: unknown;
      census?: MaintenanceCensus;
    } = {
      outcome: "empty",
      complete: false,
      targetComplete: false,
      checkpointed: true,
    };
    const cursor = "oauth:receipt-maintenance:client-effect-cursor";
    const authority = (await oauthStoreAuthority(e)).authority;
    await e.DB.prepare(INIT_CONTROL).bind(cursor, "").run();
    const after = await e.DB.prepare("select value from settings where key=?")
      .bind(cursor)
      .first<string>("value");
    if (after === null || (after && !after.startsWith("oauth:retirement:")))
      throw unavailable();
    const select = (from: string) =>
      e.DB.prepare(`with roots as materialized(select key,value from settings where key>? and key>='oauth:retirement:' and key<'oauth:retirement;'
      and case when json_valid(value) then json_extract(value,'$.phase')='ready-to-delete' else 1 end order by key limit 1)
      select r.key,r.value,h.value as header,c.value as control,p.value as reference,s.value as seal,n.n as n,n.day as counterDay
      from roots r
      left join settings h on h.key='oauth:retire-manifest:'||json_extract(case when json_valid(r.value) then r.value else '{}' end,'$.owner')||':header'
      left join settings c on c.key='oauth:control:client:'||json_extract(case when json_valid(r.value) then r.value else '{}' end,'$.clientId')
      left join settings p on p.key='oauth:retire-ref:'||json_extract(case when json_valid(r.value) then r.value else '{}' end,'$.owner')||':manifest'
      left join settings s on s.key='oauth:retire-proof:'||json_extract(case when json_valid(r.value) then r.value else '{}' end,'$.owner')||':seal'
      left join counters n on n.key='client:'||json_extract(case when json_valid(r.value) then r.value else '{}' end,'$.clientId')`)
        .bind(from)
        .first<
          ReceiptRow & {
            header: string | null;
            control: string | null;
            reference: string | null;
            seal: string | null;
            n: number | null;
            counterDay: string | null;
          }
        >();
    const row = (await select(after)) ?? (after ? await select("") : null);
    let frame: RetireFrame | undefined;
    if (row)
      try {
        const root = parseClientRetirement(row, authority);
        if (
          root.incomingProducer === undefined ||
          root.parentHandoff?.state !== "pending" ||
          root.phase !== "ready-to-delete" ||
          !row.control
        )
          throw unavailable();
        report.owner = root.owner;
        const control = JSON.parse(row.control);
        if (
          control.v !== 1 ||
          control.generation !== root.generation ||
          control.phase !== "closing" ||
          control.closingPurpose !== "retirement" ||
          control.closer !== root.owner ||
          control.producer !== undefined
        )
          throw unavailable();
        const header = row.header ? parseRetireHeader(row.header, root) : null;
        if (row.n === 1 && header?.phase !== "executing") {
          // No mutation can enter after this exact root/header cancellation;
          // an executing/unknown intent never reaches this path.
          const next = JSON.stringify({ ...root, phase: "cancelled" });
          const out = await e.DB.batch([
            e.DB.prepare(`update settings set value=? where key=? and value=? and exists(select 1 from counters where key=? and n=1)
            and exists(select 1 from settings where key=? and value=?) and (? is null and not exists(select 1 from settings where key=?) or exists(select 1 from settings where key=? and value=?))`).bind(
              next,
              row.key,
              row.value,
              `client:${root.clientId}`,
              controlKey("client", root.clientId),
              row.control,
              row.header,
              retireHeaderKey(root.owner),
              retireHeaderKey(root.owner),
              row.header,
            ),
            e.DB.prepare(
              `update settings set value=json_remove(json_set(value,'$.phase','open'),'$.closer','$.closingPurpose') where key=? and value=? and changes()=1 and exists(select 1 from settings where key=? and value=?)`,
            ).bind(
              controlKey("client", root.clientId),
              row.control,
              row.key,
              next,
            ),
          ]);
          if (out.some((v) => v.meta.changes !== 1)) throw unavailable();
          report.outcome = "cancelled";
          report.targetComplete = true;
        } else if (row.n !== 0 || row.counterDay !== root.day)
          report.outcome = "pending-eligibility";
        else if (!header) {
          if (row.reference !== null || row.seal !== null) throw unavailable();
          const queued = await e.DB.prepare(
            `select key,value from settings where key>='oauth:writer:' and key<'oauth:writer;' and case when json_valid(value) then json_extract(value,'$.v')=1 and json_extract(value,'$.clientId')=? and json_extract(value,'$.clientGeneration')=? and json_extract(value,'$.authority')=? and json_extract(value,'$.phase')='admitted' and json_extract(value,'$.count')=0 else 0 end order by key limit 1`,
          )
            .bind(root.clientId, root.generation, root.authority)
            .first<ReceiptRow>();
          if (queued) {
            const ticket = JSON.parse(queued.value) as SDKWriterRecord;
            if (
              !canonicalId(ticket.owner) ||
              queued.key !== sdkWriterKey(ticket.owner)
            )
              throw unavailable();
            const out = await e.DB.prepare(
              `update settings set value=? where key=? and value=? and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?) and not exists(select 1 from settings where key>=? and key<?) and not exists(select 1 from settings where key=? and json_extract(value,'$.producer')=?)`,
            )
              .bind(
                JSON.stringify({ ...ticket, phase: "aborted" }),
                queued.key,
                queued.value,
                row.key,
                row.value,
                controlKey("client", root.clientId),
                row.control,
                `oauth:writer-effect:${ticket.owner}:`,
                `oauth:writer-effect:${ticket.owner};`,
                controlKey("client", root.clientId),
                ticket.owner,
              )
              .run();
            if (out.meta.changes !== 1) throw unavailable();
            report.outcome = "queued-ticket-cancelled";
          } else {
            const h: RetireHeader = {
              v: 1,
              owner: root.owner,
              clientId: root.clientId,
              generation: root.generation,
              authority: root.authority,
              day: root.day,
              phase: "building",
              pages: 0,
              count: 0,
              digest: await digestText(
                JSON.stringify([
                  "oa.client-retire.v1",
                  root.owner,
                  root.clientId,
                  root.generation,
                  root.authority,
                  root.day,
                ]),
              ),
              cursor: null,
              completed: 0,
              effects: 0,
              after: null,
              member: null,
              attempt: null,
            };
            const value = JSON.stringify(h),
              ref = retireReference(root.owner);
            const result = await e.DB.batch([
              e.DB.prepare(
                `insert into settings(key,value) select ?,? where exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?) and exists(select 1 from counters where key=? and n=0 and day=?)`,
              ).bind(
                retireHeaderKey(root.owner),
                value,
                row.key,
                row.value,
                controlKey("client", root.clientId),
                row.control,
                `client:${root.clientId}`,
                root.day,
              ),
              e.DB.prepare(
                "insert into settings(key,value) select ?,? where changes()=1 and exists(select 1 from settings where key=? and value=?)",
              ).bind(ref.key, ref.value, retireHeaderKey(root.owner), value),
            ]);
            if (result.some((v) => v.meta.changes !== 1)) throw unavailable();
            report.outcome = "manifest-initialized";
          }
        } else {
          if (row.reference !== retireReference(root.owner).value)
            throw unavailable();
          frame = {
            env: e,
            root,
            key: row.key,
            value: row.value,
            control: row.control,
            header,
            headerValue: row.header as string,
            seal: row.seal,
          };
          report.outcome = await advanceClientRetirementFrame(frame);
          report.targetComplete = report.outcome === "retired";
        }
      } catch (error) {
        report.outcome = "unknown";
        report.error = error;
      }
    if (frame?.effect?.capture) {
      await drainOAuthEffects(e);
      finishAuthorizationStoreOutcome(e, frame.effect.capture);
      frame.effect.capture = undefined;
    }
    if (row)
      try {
        const result = await e.DB.prepare(
          "update settings set value=? where key=? and value=?",
        )
          .bind(row.key, cursor, after)
          .run();
        report.checkpointed = result.meta.changes === 1;
      } catch (error) {
        throw Object.assign(
          new AggregateError(
            report.error === undefined ? [error] : [report.error, error],
            "client_retirement_effect_and_cursor_failed",
          ),
          { progress: report },
        );
      }
    const current = maintenanceCensus();
    if (before && current) {
      report.census = { ...current };
      for (const k of Object.keys(current) as (keyof MaintenanceCensus)[])
        report.census[k] -= before[k];
    }
    return report;
  });
}

async function advanceClientRetirementFrame(f: RetireFrame): Promise<string> {
  const h = f.header,
    guard = clientRetirementGuard(f),
    api = oauthApi(f.env, true);
  if (h.phase === "building") {
    if (h.member || h.completed !== 0 || h.after !== null) throw unavailable();
    if (h.pages > 0 && h.cursor === null) {
      const next = { ...h, phase: "manifest-ready" as const },
        value = JSON.stringify(next),
        seal = retireSeal(next);
      const out = await f.env.DB.batch([
        f.env.DB.prepare(
          `update settings set value=? where key=? and value=? and ${guard.sql}`,
        ).bind(value, retireHeaderKey(h.owner), f.headerValue, ...guard.args),
        f.env.DB.prepare(
          "insert into settings(key,value) select ?,? where changes()=1 and exists(select 1 from settings where key=? and value=?)",
        ).bind(seal.key, seal.value, retireHeaderKey(h.owner), value),
      ]);
      if (out.some((v) => v.meta.changes !== 1)) throw unavailable();
      return "manifest-sealed";
    }
    if (h.pages >= Number.MAX_SAFE_INTEGER) throw unavailable();
    const page = await api.selectClientRetirementPage(
      h.clientId,
      h.cursor ?? undefined,
    );
    await retireAuthority(f);
    const members = [
      ...new Map(
        page.members.map((m) => [`${m.userId}:${m.grantId}`, m]),
      ).values(),
    ];
    if (
      members.length > 2 ||
      !Number.isSafeInteger(h.count + members.length) ||
      members.some((m) => !canonicalId(m.userId) || !canonicalId(m.grantId))
    )
      throw unavailable();
    const entries = JSON.stringify(
      members.map((m) => ({
        key: `${retireMemberPrefix(h.owner)}${m.userId}:${m.grantId}`,
        value: JSON.stringify({
          v: 1,
          owner: h.owner,
          clientId: h.clientId,
          generation: h.generation,
          authority: h.authority,
          ...m,
        }),
      })),
    );
    const digest = await digestText(
      JSON.stringify([
        "oa.client-retire.page.v1",
        h.digest,
        h.pages,
        h.cursor,
        page.cursor ?? null,
        members,
      ]),
    );
    const consistent =
      "not exists(select 1 from json_each(?) j join settings s on s.key=json_extract(j.value,'$.key') where s.value!=json_extract(j.value,'$.value'))";
    const out = await f.env.DB.batch([
      f.env.DB.prepare(
        `insert into settings(key,value) select json_extract(j.value,'$.key'),json_extract(j.value,'$.value') from json_each(?) j where ${guard.sql} and exists(select 1 from settings where key=? and value=?) and ${consistent} on conflict(key) do nothing`,
      ).bind(
        entries,
        ...guard.args,
        retireHeaderKey(h.owner),
        f.headerValue,
        entries,
      ),
      f.env.DB.prepare(
        `update settings set value=json_set(value,'$.pages',?,'$.cursor',json(?),'$.digest',?,'$.count',json_extract(value,'$.count')+changes()) where key=? and value=? and ${guard.sql} and ${consistent} returning value`,
      ).bind(
        h.pages + 1,
        JSON.stringify(page.cursor ?? null),
        digest,
        retireHeaderKey(h.owner),
        f.headerValue,
        ...guard.args,
        entries,
      ),
    ]);
    const value = (out[1]?.results[0] as { value?: string } | undefined)?.value;
    if (out[1]?.meta.changes !== 1 || !value) throw unavailable();
    parseRetireHeader(value, f.root);
    return "manifest-page";
  }
  if (f.seal !== retireSeal(h).value || h.pages < 1 || h.cursor !== null)
    throw unavailable();
  if (h.phase === "executing") {
    const key = h.member
      ? effectKey(
          h.owner,
          h.member.step === "token-page"
            ? "replacement-token-page"
            : "replacement-grant-delete",
          h.member.grantId,
          h.member.index,
        )
      : `oauth:retire-effect:${h.owner}:client`;
    const value = await f.env.DB.prepare(
      "select value from settings where key=?",
    )
      .bind(key)
      .first<string>("value");
    if (value) {
      const effect = JSON.parse(value) as RetireEffect;
      if (
        effect.family !== "client-retirement" ||
        effect.owner !== h.owner ||
        effect.generation !== h.generation ||
        effect.authority !== h.authority ||
        effect.attempt !== h.attempt
      )
        throw unavailable();
      // Scan is read-only. Fence its late pending CAS with a unique attempt;
      // pending/executing KV outcomes are NEVER cancelled this way.
      if (effect.phase === "scan" && effect.kind === "replacement-token-page") {
        const next = JSON.stringify({
          ...h,
          phase: "manifest-ready",
          attempt: null,
        });
        const out = await f.env.DB.batch([
          f.env.DB.prepare(
            `update settings set value=? where key=? and value=? and ${guard.sql} and exists(select 1 from settings where key=? and value=?)`,
          ).bind(
            next,
            retireHeaderKey(h.owner),
            f.headerValue,
            ...guard.args,
            key,
            value,
          ),
          f.env.DB.prepare(
            "delete from settings where key=? and value=? and changes()=1",
          ).bind(key, value),
        ]);
        if (out.some((v) => v.meta.changes !== 1)) throw unavailable();
        return "scan-fenced";
      }
    }
    return "pending-effect";
  }
  if (h.phase !== "manifest-ready") throw unavailable();
  if (!h.member) {
    const prefix = retireMemberPrefix(h.owner);
    const row = await f.env.DB.prepare(
      "select key,value from settings where key>=? and key<? and key>? order by key limit 1",
    )
      .bind(prefix, `${prefix.slice(0, -1)};`, h.after ?? "")
      .first<ReceiptRow>();
    if (row) {
      const m = JSON.parse(row.value) as RetireMember & {
        v: number;
        owner: string;
        clientId: string;
        generation: string;
        authority: string;
      };
      if (
        m.v !== 1 ||
        m.owner !== h.owner ||
        m.clientId !== h.clientId ||
        m.generation !== h.generation ||
        m.authority !== h.authority ||
        !canonicalId(m.userId) ||
        !canonicalId(m.grantId) ||
        row.key !== `${prefix}${m.userId}:${m.grantId}` ||
        h.completed >= h.count
      )
        throw unavailable();
      await setRetireHeader(f, {
        ...h,
        member: {
          key: row.key,
          userId: m.userId,
          grantId: m.grantId,
          step: "token-page",
          index: 0,
          cursor: null,
        },
      });
      return "member";
    }
    if (h.completed !== h.count) throw unavailable();
    Object.defineProperty(f.env.OAUTH_KV, "oauthRetirementClient", {
      value: (input: { clientId: string; phase: "pending" | "definite" }) => {
        if (
          !input ||
          Object.keys(input).sort().join(",") !== "clientId,phase" ||
          input.clientId !== h.clientId ||
          !["pending", "definite"].includes(input.phase)
        )
          throw unavailable();
        return clientRetirementEffect(f, {
          v: 1,
          kind: "client-delete",
          grantId: null,
          index: 0,
          tokenIds: [],
          cursor: null,
          nextCursor: null,
          phase: input.phase,
        });
      },
    });
    await api.deleteRetiredClient(h.clientId);
    if (f.effect || (await drainOAuthEffects(f.env)).uncertain)
      throw unavailable();
    return "retired";
  }
  const p = h.member;
  if (p.step === "token-page" && p.index >= Number.MAX_SAFE_INTEGER)
    throw unavailable();
  Object.defineProperty(f.env.OAUTH_KV, "oauthAuthorizationEffect", {
    value: (input: unknown) => clientRetirementEffect(f, input),
  });
  await api.advanceAuthorizationReplacement({
    stage: p.step,
    userId: p.userId,
    grantId: p.grantId,
    index: p.index,
    cursor: p.cursor,
  });
  if (f.effect || (await drainOAuthEffects(f.env)).uncertain)
    throw unavailable();
  return p.step;
}

async function clientRetirementEffect(f: RetireFrame, input: unknown) {
  if (!input || typeof input !== "object") throw unavailable();
  const v = input as {
    v: number;
    kind: RetireEffect["kind"];
    grantId: string | null;
    index: number;
    tokenIds: string[];
    cursor: string | null;
    nextCursor: string | null;
    phase: RetireEffect["phase"];
  };
  const p = f.header.member,
    isClient = v.kind === "client-delete";
  if (
    Object.keys(v).sort().join(",") !==
      "cursor,grantId,index,kind,nextCursor,phase,tokenIds,v" ||
    v.v !== 1 ||
    !["scan", "pending", "definite"].includes(v.phase) ||
    !Number.isSafeInteger(v.index) ||
    v.index < 0 ||
    !Array.isArray(v.tokenIds) ||
    v.tokenIds.length > 2 ||
    !v.tokenIds.every(canonicalId) ||
    (v.cursor !== null && typeof v.cursor !== "string") ||
    (v.nextCursor !== null && typeof v.nextCursor !== "string") ||
    (isClient
      ? p !== null ||
        v.grantId !== null ||
        v.index !== 0 ||
        v.cursor !== null ||
        v.nextCursor !== null ||
        v.tokenIds.length !== 0 ||
        v.phase === "scan"
      : !p ||
        v.grantId !== p.grantId ||
        v.index !== p.index ||
        v.cursor !== p.cursor ||
        v.kind !==
          (p.step === "token-page"
            ? "replacement-token-page"
            : "replacement-grant-delete") ||
        (v.kind === "replacement-grant-delete" &&
          (v.tokenIds.length !== 0 ||
            v.nextCursor !== null ||
            v.phase === "scan")))
  )
    throw unavailable();
  await retireAuthority(f);
  const guard = clientRetirementGuard(f);
  const key = isClient
    ? `oauth:retire-effect:${f.root.owner}:client`
    : effectKey(
        f.root.owner,
        v.kind as AuthorizationEffect["kind"],
        v.grantId as string,
        v.index,
      );
  if (!f.effect) {
    if (f.header.effects >= Number.MAX_SAFE_INTEGER) throw unavailable();
    if (f.header.phase !== "manifest-ready" || v.phase === "definite")
      throw unavailable();
    const attempt = newId(),
      next = { ...f.header, phase: "executing" as const, attempt },
      value = JSON.stringify(next);
    const effect: RetireEffect = {
      ...v,
      v: 1,
      family: "client-retirement",
      owner: f.root.owner,
      generation: f.root.generation,
      authority: f.root.authority,
      attempt,
      userId: p?.userId ?? null,
    };
    const serialized = JSON.stringify(effect);
    const out = await f.env.DB.batch([
      f.env.DB.prepare(
        `update settings set value=? where key=? and value=? and ${guard.sql} and exists(select 1 from settings where key=? and value=?)`,
      ).bind(
        value,
        retireHeaderKey(f.root.owner),
        f.headerValue,
        ...guard.args,
        retireSeal(f.header).key,
        f.seal,
      ),
      f.env.DB.prepare(
        "insert into settings(key,value) select ?,? where changes()=1 and exists(select 1 from settings where key=? and value=?)",
      ).bind(key, serialized, retireHeaderKey(f.root.owner), value),
    ]);
    if (out.some((v) => v.meta.changes !== 1)) throw unavailable();
    f.header = next;
    f.headerValue = value;
    f.effect = { key, value: serialized, effect };
  } else if (v.phase === "pending") {
    if (
      f.effect.key !== key ||
      f.effect.effect.phase !== "scan" ||
      v.kind !== "replacement-token-page"
    )
      throw unavailable();
    const effect = { ...f.effect.effect, ...v, v: 1 as const },
      value = JSON.stringify(effect);
    const result = await f.env.DB.prepare(
      `update settings set value=? where key=? and value=? and ${guard.sql} and exists(select 1 from settings where key=? and value=?)`,
    )
      .bind(
        value,
        key,
        f.effect.value,
        ...guard.args,
        retireHeaderKey(f.root.owner),
        f.headerValue,
      )
      .run();
    if (result.meta.changes !== 1) throw unavailable();
    f.effect.effect = effect;
    f.effect.value = value;
  }
  const active = f.effect;
  if (!active || active.key !== key) throw unavailable();
  if (v.phase === "scan") return;
  if (v.phase === "pending") {
    active.capture = isClient
      ? captureClientRetirementOutcome(f.env, {
          owner: f.root.owner,
          effectId: key,
          clientId: f.root.clientId,
        })
      : captureAuthorizationStoreOutcome(f.env, {
          owner: f.root.owner,
          effectId: key,
          kind: v.kind as AuthorizationEffect["kind"],
          userId: p?.userId as string,
          grantId: v.grantId as string,
          tokenIds: [...v.tokenIds],
          deleteProof: {
            family: "client-retirement",
            root: { key: f.key, value: f.value },
            effect: active.value,
          },
        });
    return;
  }
  if (
    active.effect.phase !== "pending" ||
    !active.capture ||
    JSON.stringify({ ...active.effect, phase: "definite" }) !==
      JSON.stringify({ ...active.effect, ...v })
  )
    throw unavailable();
  if ((await drainOAuthEffects(f.env)).uncertain) throw unavailable();
  const outcome = finishAuthorizationStoreOutcome(f.env, active.capture);
  active.capture = undefined;
  if (
    outcome.method !== "settled" ||
    (outcome.authoritative !== "applied" &&
      outcome.authoritative !== "not-required")
  )
    throw unavailable();
  const definite = JSON.stringify({
    ...active.effect,
    phase: "definite",
    outcome,
  });
  const next: RetireHeader = isClient
    ? {
        ...f.header,
        phase: "retired",
        attempt: null,
        effects: f.header.effects + 1,
      }
    : {
        ...f.header,
        phase: "manifest-ready",
        attempt: null,
        effects: f.header.effects + 1,
        member:
          v.kind === "replacement-token-page"
            ? {
                ...(p as RetireProgress),
                step: v.nextCursor === null ? "grant-delete" : "token-page",
                index: v.nextCursor === null ? v.index : v.index + 1,
                cursor: v.nextCursor,
              }
            : null,
        ...(v.kind === "replacement-grant-delete"
          ? { completed: f.header.completed + 1, after: p?.key as string }
          : {}),
      };
  const value = JSON.stringify(next);
  const stmts = [
    f.env.DB.prepare(
      `update settings set value=? where key=? and value=? and ${guard.sql} and exists(select 1 from settings where key=? and value=?)`,
    ).bind(
      definite,
      key,
      active.value,
      ...guard.args,
      retireHeaderKey(f.root.owner),
      f.headerValue,
    ),
    f.env.DB.prepare(
      "update settings set value=? where key=? and value=? and changes()=1 and exists(select 1 from settings where key=? and value=?)",
    ).bind(value, retireHeaderKey(f.root.owner), f.headerValue, key, definite),
  ];
  if (isClient) {
    const terminal = JSON.stringify({ ...f.root, phase: "retired" }),
      generation = newId();
    stmts.push(
      f.env.DB.prepare(
        "update settings set value=? where key=? and value=? and changes()=1 and exists(select 1 from settings where key=? and value=?)",
      ).bind(terminal, f.key, f.value, retireHeaderKey(f.root.owner), value),
      f.env.DB.prepare(
        "update settings set value=? where key=? and value=? and changes()=1 and exists(select 1 from settings where key=? and value=?)",
      ).bind(
        JSON.stringify({
          v: 1,
          generation,
          phase: "retired",
          legacyAllowed: false,
        }),
        controlKey("client", f.root.clientId),
        f.control,
        f.key,
        terminal,
      ),
      f.env.DB.prepare(
        "delete from counters where key=? and n=0 and day=? and changes()=1 and exists(select 1 from settings where key=? and json_extract(value,'$.generation')=? and json_extract(value,'$.phase')='retired' and json_extract(value,'$.legacyAllowed')=0)",
      ).bind(
        `client:${f.root.clientId}`,
        f.root.day,
        controlKey("client", f.root.clientId),
        generation,
      ),
    );
  }
  const result = await f.env.DB.batch(stmts);
  if (result.some((part) => part.meta.changes !== 1)) throw unavailable();
  f.header = next;
  f.headerValue = value;
  f.effect = undefined;
}

type RetirementGCMetadata = {
  header: string | null;
  seal: string | null;
  reference: string | null;
  control: string | null;
  effect: string | null;
  clientEffect: string | null;
  member: string | null;
  outgoing: string | null;
  foreignRefs: number;
  foreignProofs: number;
  unknownManifest: number;
};

/** One known parent child/proof checkpoint. No OAuth/KV mutation or replay. */
export async function collectTerminalClientRetirement(env: Env) {
  assertRawAuthorizationBindings(env);
  if (!maintenanceCensus()) throw unavailable();
  // authority9 + cursor10 + fixed indexed metadata3 + fresh authority3 +
  // at most three batch members3 + cursor1 =29. Entire suffix admitted first.
  return maintenanceUnit(env, 30, async (reserved) => {
    const before = maintenanceCensus(),
      e = oauthEnv(reserved);
    const authority = (await oauthStoreAuthority(e)).authority;
    const cursor = "oauth:receipt-maintenance:retirement-gc-cursor";
    await e.DB.prepare(INIT_CONTROL).bind(cursor, "").run();
    const after = await e.DB.prepare("select value from settings where key=?")
      .bind(cursor)
      .first<string>("value");
    if (after === null || (after && !after.startsWith("oauth:retirement:")))
      throw unavailable();
    const select = (from: string) =>
      e.DB.prepare(
        `select key,value from settings where key>? and key>='oauth:retirement:' and key<'oauth:retirement;' and case when json_valid(value) then json_extract(value,'$.phase') in ('retired','cancelled') else 1 end order by key limit 1`,
      )
        .bind(from)
        .first<ReceiptRow>();
    const row = (await select(after)) ?? (after ? await select("") : null);
    const report: {
      outcome: string;
      complete: false;
      checkpointed: boolean;
      error?: unknown;
      census?: MaintenanceCensus;
    } = { outcome: "empty", complete: false, checkpointed: true };
    if (row)
      try {
        const root = parseClientRetirement(row, authority);
        report.outcome = "retained";
        if (root.incomingProducer === undefined)
          report.outcome = "unknown-legacy";
        else if (root.parentHandoff?.state === "released") {
          const ownRef = retireReference(root.owner);
          const mp = `oauth:retire-manifest:${root.owner}:`,
            members = retireMemberPrefix(root.owner);
          const effects = `oauth:effect:${root.owner}:`,
            clients = `oauth:retire-effect:${root.owner}:`;
          const refs = `oauth:retire-ref:${root.owner}:`,
            proofs = `oauth:retire-proof:${root.owner}:`;
          const k = {
            header: retireHeaderKey(root.owner),
            seal: `${proofs}seal`,
            reference: ownRef.key,
            referenceValue: ownRef.value,
            control: controlKey("client", root.clientId),
            mp,
            mpEnd: `oauth:retire-manifest:${root.owner};`,
            members,
            membersEnd: `oauth:retire-manifest:${root.owner}:member;`,
            effects,
            effectsEnd: `oauth:effect:${root.owner};`,
            clients,
            clientsEnd: `oauth:retire-effect:${root.owner};`,
            refs,
            refsEnd: `oauth:retire-ref:${root.owner};`,
            proofs,
            proofsEnd: `oauth:retire-proof:${root.owner};`,
            outgoing:
              root.incomingProducer === null
                ? null
                : (root.incomingProducer.family === "refresh-group"
                    ? groupRetirementReference(
                        root.incomingProducer.owner,
                        root.owner,
                      )
                    : root.incomingProducer.family === "writer"
                      ? writerRetirementReference(
                          root.incomingProducer.owner,
                          root.owner,
                        )
                      : retirementReference(
                          root.incomingProducer.owner,
                          root.owner,
                        )
                  ).key,
          };
          const m = await e.DB.prepare(`with input as(select json(?) f) select
          (select value from settings where key=json_extract(f,'$.header')) header,
          (select value from settings where key=json_extract(f,'$.seal')) seal,
          (select value from settings where key=json_extract(f,'$.reference')) reference,
          (select value from settings where key=json_extract(f,'$.control')) control,
          (select value from settings where key=json_extract(f,'$.outgoing')) outgoing,
          (select json_object('key',key,'value',value) from settings where key>=json_extract(f,'$.effects') and key<json_extract(f,'$.effectsEnd') order by key limit 1) effect,
          (select json_object('key',key,'value',value) from settings where key>=json_extract(f,'$.clients') and key<json_extract(f,'$.clientsEnd') order by key limit 1) clientEffect,
          (select json_object('key',key,'value',value) from settings where key>=json_extract(f,'$.members') and key<json_extract(f,'$.membersEnd') order by key limit 1) member,
          exists(select 1 from settings where key>=json_extract(f,'$.refs') and key<json_extract(f,'$.refsEnd') and not(key=json_extract(f,'$.reference') and value=json_extract(f,'$.referenceValue'))) foreignRefs,
          exists(select 1 from settings where key>=json_extract(f,'$.proofs') and key<json_extract(f,'$.proofsEnd') and key<>json_extract(f,'$.seal')) foreignProofs,
          (exists(select 1 from settings where key>=json_extract(f,'$.mp') and key<json_extract(f,'$.header'))
            or exists(select 1 from settings where key>json_extract(f,'$.header') and key<json_extract(f,'$.members'))
            or exists(select 1 from settings where key>=json_extract(f,'$.membersEnd') and key<json_extract(f,'$.mpEnd'))) unknownManifest
          from input`)
            .bind(JSON.stringify(k))
            .first<RetirementGCMetadata>();
          if (!m?.control) throw unavailable();
          const control = JSON.parse(m.control);
          if (
            control.v !== 1 ||
            !canonicalId(control.generation) ||
            !["open", "closing", "retired"].includes(control.phase) ||
            (control.producer !== undefined &&
              !canonicalId(control.producer)) ||
            (control.producerKind !== undefined &&
              (control.producer === undefined ||
                !["writer", "refresh-group"].includes(control.producerKind))) ||
            (control.phase === "closing"
              ? !canonicalId(control.closer) ||
                ![
                  "replacement",
                  "retirement",
                  "sdk-recovery",
                  "refresh-invalidation",
                ].includes(control.closingPurpose)
              : control.closer !== undefined ||
                control.closingPurpose !== undefined) ||
            (control.phase === "retired" &&
              (control.legacyAllowed !== false ||
                control.producer !== undefined)) ||
            (root.phase === "retired" &&
              (control.generation === root.generation ||
                control.legacyAllowed !== false))
          )
            throw unavailable();
          const active =
            control.producer === root.owner ||
            control.closer === root.owner ||
            (root.incomingProducer &&
              (control.producer === root.incomingProducer.owner ||
                control.closer === root.incomingProducer.owner));
          if (
            !active &&
            !m.outgoing &&
            !m.foreignRefs &&
            !m.foreignProofs &&
            !m.unknownManifest
          ) {
            const decode = (s: string | null): ReceiptRow | null =>
              s === null ? null : (JSON.parse(s) as ReceiptRow);
            const effect = decode(m.effect),
              client = decode(m.clientEffect),
              member = decode(m.member);
            const h =
              m.header === null ? null : parseRetireHeader(m.header, root);
            if (m.reference !== null && m.reference !== ownRef.value)
              throw unavailable();
            if (
              h &&
              (m.reference !== ownRef.value ||
                h.phase === "executing" ||
                (root.phase === "retired" &&
                  (h.phase !== "retired" ||
                    h.completed !== h.count ||
                    h.member !== null ||
                    h.cursor !== null ||
                    h.attempt !== null)))
            )
              throw unavailable();
            if (h && m.seal !== null && m.seal !== retireSeal(h).value)
              throw unavailable();
            if (
              !h &&
              (m.reference !== null ||
                m.seal !== null ||
                effect ||
                client ||
                member) &&
              !root.collection?.manifestRemoved
            )
              throw unavailable();
            const c = root.collection;
            if (c) {
              if (
                c.manifestRemoved
                  ? m.header !== null || m.reference !== null
                  : !h ||
                    (await digestText(m.header as string)) !== c.headerProof ||
                    h.count !== c.count ||
                    h.digest !== c.digest ||
                    h.pages !== c.pages ||
                    h.effects !== c.effects
              )
                throw unavailable();
              if (
                c.sealRemoved
                  ? m.seal !== null
                  : !h || m.seal !== retireSeal(h).value
              )
                throw unavailable();
            }
            const guardSQL = `exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)
            and (? is null or not exists(select 1 from settings where key=?))
            and not exists(select 1 from settings where key>=? and key<? and not(key=? and value is ?))
            and not exists(select 1 from settings where key>=? and key<? and not(key=? and value is ?))
            and not exists(select 1 from settings where key>=? and key<?)
            and not exists(select 1 from settings where key>? and key<?)
            and not exists(select 1 from settings where key>=? and key<?)
            and ((? is null and not exists(select 1 from settings where key=?)) or exists(select 1 from settings where key=? and value=?))
            and ((? is null and not exists(select 1 from settings where key=?)) or exists(select 1 from settings where key=? and value=?))
            and ((? is null and not exists(select 1 from settings where key=?)) or exists(select 1 from settings where key=? and value=?))`;
            const guardArgs = [
              row.key,
              row.value,
              k.control,
              m.control,
              k.outgoing,
              k.outgoing,
              k.refs,
              k.refsEnd,
              k.reference,
              m.reference,
              k.proofs,
              k.proofsEnd,
              k.seal,
              m.seal,
              k.mp,
              k.header,
              k.header,
              k.members,
              k.membersEnd,
              k.mpEnd,
              m.header,
              k.header,
              k.header,
              m.header,
              m.seal,
              k.seal,
              k.seal,
              m.seal,
              m.reference,
              k.reference,
              k.reference,
              m.reference,
            ];
            const emptyEffects = `not exists(select 1 from settings where key>=? and key<?) and not exists(select 1 from settings where key>=? and key<?)`;
            const effectArgs = [
              k.effects,
              k.effectsEnd,
              k.clients,
              k.clientsEnd,
            ];
            const emptyMembers = `not exists(select 1 from settings where key>=? and key<?)`;
            let writes: D1PreparedStatement[] = [];
            if (!c) {
              if (
                root.phase === "retired" &&
                (!h || m.seal !== retireSeal(h).value || !client)
              )
                throw unavailable();
              if (
                root.phase === "cancelled" &&
                (h?.phase === "retired" || client)
              )
                throw unavailable();
              if (root.phase === "retired") {
                const final = JSON.parse(
                  (client as ReceiptRow).value,
                ) as RetireEffect;
                if (
                  (client as ReceiptRow).key !== `${k.clients}client` ||
                  final.v !== 1 ||
                  final.family !== "client-retirement" ||
                  final.owner !== root.owner ||
                  final.generation !== root.generation ||
                  final.authority !== root.authority ||
                  !canonicalId(final.attempt) ||
                  final.kind !== "client-delete" ||
                  final.phase !== "definite" ||
                  final.userId !== null ||
                  final.grantId !== null ||
                  final.index !== 0 ||
                  final.cursor !== null ||
                  final.nextCursor !== null ||
                  !Array.isArray(final.tokenIds) ||
                  final.tokenIds.length !== 0 ||
                  final.outcome?.v !== 1 ||
                  final.outcome.owner !== root.owner ||
                  final.outcome.effectId !== (client as ReceiptRow).key ||
                  final.outcome.method !== "settled" ||
                  final.outcome.authoritative !== "applied" ||
                  !(h as RetireHeader).effects
                )
                  throw unavailable();
              }
              const proof = await digestText(
                JSON.stringify([
                  row.value,
                  m.header,
                  m.seal,
                  root.phase === "retired" ? m.clientEffect : null,
                ]),
              );
              const initial: RetirementCollection = {
                v: 1,
                terminal: root.phase as "retired" | "cancelled",
                count: h?.count ?? 0,
                digest:
                  h?.digest ??
                  (await digestText(
                    JSON.stringify([
                      "oa.cancelled-empty.v1",
                      root.owner,
                      root.generation,
                    ]),
                  )),
                pages: h?.pages ?? 0,
                remaining: h?.count ?? 0,
                effects: h?.effects ?? 0,
                effectsRemaining: h?.effects ?? 0,
                effectProof: proof,
                proof,
                headerProof:
                  m.header === null ? null : await digestText(m.header),
                sealRemoved: m.seal === null,
                manifestRemoved: m.header === null,
              };
              writes = [
                e.DB.prepare(
                  `update settings set value=? where key=? and value=? and ${guardSQL} ${root.phase === "retired" ? "and exists(select 1 from settings where key=? and value=?)" : ""}`,
                ).bind(
                  JSON.stringify({ ...root, collection: initial }),
                  row.key,
                  row.value,
                  ...guardArgs,
                  ...(root.phase === "retired"
                    ? [(client as ReceiptRow).key, (client as ReceiptRow).value]
                    : []),
                ),
              ];
              report.outcome = "collection-checkpointed";
            } else if (effect || client) {
              const child = (effect ?? client) as ReceiptRow,
                x = JSON.parse(child.value) as RetireEffect;
              if (c.effectsRemaining === 0) throw unavailable();
              const isClient = x.kind === "client-delete";
              if (
                Object.keys(x).sort().join(",") !==
                  "attempt,authority,cursor,family,generation,grantId,index,kind,nextCursor,outcome,owner,phase,tokenIds,userId,v" ||
                x.v !== 1 ||
                x.family !== "client-retirement" ||
                x.owner !== root.owner ||
                x.generation !== root.generation ||
                x.authority !== root.authority ||
                !canonicalId(x.attempt) ||
                ![
                  "replacement-token-page",
                  "replacement-grant-delete",
                  "client-delete",
                ].includes(x.kind) ||
                !Number.isSafeInteger(x.index) ||
                x.index < 0 ||
                !Array.isArray(x.tokenIds) ||
                x.tokenIds.length > 2 ||
                !x.tokenIds.every(canonicalId) ||
                new Set(x.tokenIds).size !== x.tokenIds.length ||
                (x.cursor !== null && typeof x.cursor !== "string") ||
                (x.nextCursor !== null && typeof x.nextCursor !== "string") ||
                (isClient
                  ? child.key !== `${k.clients}client` ||
                    x.userId !== null ||
                    x.grantId !== null ||
                    x.index !== 0 ||
                    x.cursor !== null ||
                    x.nextCursor !== null ||
                    x.tokenIds.length !== 0
                  : !canonicalId(x.userId) ||
                    !canonicalId(x.grantId) ||
                    child.key !==
                      effectKey(
                        root.owner,
                        x.kind as AuthorizationEffect["kind"],
                        x.grantId,
                        x.index,
                      ) ||
                    (x.kind === "replacement-grant-delete" &&
                      (x.tokenIds.length !== 0 ||
                        x.cursor !== null ||
                        x.nextCursor !== null)))
              )
                throw unavailable();
              if (
                x.phase === "definite" &&
                x.outcome?.v === 1 &&
                x.outcome.owner === root.owner &&
                x.outcome.effectId === child.key &&
                x.outcome.method === "settled" &&
                (x.outcome.authoritative === "applied" ||
                  (x.kind === "replacement-token-page" &&
                    x.tokenIds.length === 0 &&
                    x.outcome.authoritative === "not-required"))
              ) {
                const next = {
                  ...c,
                  effectsRemaining: c.effectsRemaining - 1,
                  effectProof: await digestText(
                    JSON.stringify([
                      c.effectProof,
                      child.key,
                      await digestText(child.value),
                    ]),
                  ),
                };
                const memberProof = isClient
                  ? "1"
                  : `exists(select 1 from settings where key=? and json_valid(value) and json_extract(value,'$.v')=1 and json_extract(value,'$.owner')=? and json_extract(value,'$.clientId')=? and json_extract(value,'$.generation')=? and json_extract(value,'$.authority')=? and json_extract(value,'$.userId')=? and json_extract(value,'$.grantId')=? and json_remove(value,'$.v','$.owner','$.clientId','$.generation','$.authority','$.userId','$.grantId')='{}')`;
                writes = [
                  e.DB.prepare(
                    `delete from settings where key=? and value=? and ${guardSQL} and ${memberProof}`,
                  ).bind(
                    child.key,
                    child.value,
                    ...guardArgs,
                    ...(isClient
                      ? []
                      : [
                          `${k.members}${x.userId}:${x.grantId}`,
                          root.owner,
                          root.clientId,
                          root.generation,
                          root.authority,
                          x.userId,
                          x.grantId,
                        ]),
                  ),
                  e.DB.prepare(
                    "update settings set value=? where key=? and value=? and changes()=1",
                  ).bind(
                    JSON.stringify({ ...root, collection: next }),
                    row.key,
                    row.value,
                  ),
                ];
                report.outcome = "effect-collected";
              }
            } else if (c.effectsRemaining === 0 && member) {
              const x = JSON.parse(member.value);
              if (
                c.remaining < 1 ||
                Object.keys(x).sort().join(",") !==
                  "authority,clientId,generation,grantId,owner,userId,v" ||
                x.v !== 1 ||
                x.owner !== root.owner ||
                x.clientId !== root.clientId ||
                x.generation !== root.generation ||
                x.authority !== root.authority ||
                !canonicalId(x.userId) ||
                !canonicalId(x.grantId) ||
                member.key !== `${k.members}${x.userId}:${x.grantId}`
              )
                throw unavailable();
              writes = [
                e.DB.prepare(
                  `delete from settings where key=? and value=? and ${guardSQL} and ${emptyEffects}`,
                ).bind(member.key, member.value, ...guardArgs, ...effectArgs),
                e.DB.prepare(
                  "update settings set value=? where key=? and value=? and changes()=1",
                ).bind(
                  JSON.stringify({
                    ...root,
                    collection: { ...c, remaining: c.remaining - 1 },
                  }),
                  row.key,
                  row.value,
                ),
              ];
              report.outcome = "member-collected";
            } else if (
              c.effectsRemaining === 0 &&
              c.remaining === 0 &&
              !member
            ) {
              const empty = `${emptyEffects} and ${emptyMembers}`,
                emptyArgs = [...effectArgs, k.members, k.membersEnd];
              if (!c.sealRemoved) {
                writes = [
                  e.DB.prepare(
                    `delete from settings where key=? and value=? and ${guardSQL} and ${empty}`,
                  ).bind(k.seal, m.seal, ...guardArgs, ...emptyArgs),
                  e.DB.prepare(
                    "update settings set value=? where key=? and value=? and changes()=1",
                  ).bind(
                    JSON.stringify({
                      ...root,
                      collection: { ...c, sealRemoved: true },
                    }),
                    row.key,
                    row.value,
                  ),
                ];
                report.outcome = "seal-collected";
              } else if (!c.manifestRemoved) {
                writes = [
                  e.DB.prepare(
                    `delete from settings where key=? and value=? and ${guardSQL} and ${empty}`,
                  ).bind(k.header, m.header, ...guardArgs, ...emptyArgs),
                  e.DB.prepare(
                    "delete from settings where key=? and value=? and changes()=1",
                  ).bind(k.reference, m.reference),
                  e.DB.prepare(
                    "update settings set value=? where key=? and value=? and changes()=1",
                  ).bind(
                    JSON.stringify({
                      ...root,
                      collection: { ...c, manifestRemoved: true },
                    }),
                    row.key,
                    row.value,
                  ),
                ];
                report.outcome = "manifest-collected";
              } else {
                writes = [
                  e.DB.prepare(
                    `delete from settings where key=? and value=? and ${guardSQL} and ${empty}`,
                  ).bind(row.key, row.value, ...guardArgs, ...emptyArgs),
                ];
                report.outcome = "root-collected";
              }
            }
            if (writes.length) {
              if ((await oauthStoreAuthority(e)).authority !== authority)
                throw unavailable();
              const out = await e.DB.batch(writes);
              if (out.every((v) => v.meta.changes === 0))
                report.outcome = "retained";
              else if (out.some((v) => v.meta.changes !== 1))
                throw unavailable();
            }
          }
        }
      } catch (error) {
        report.outcome = "pending-error";
        report.error = error;
      }
    if (row)
      try {
        const out = await e.DB.prepare(
          "update settings set value=? where key=? and value=?",
        )
          .bind(row.key, cursor, after)
          .run();
        report.checkpointed = out.meta.changes === 1;
      } catch (error) {
        throw Object.assign(
          new AggregateError(
            report.error === undefined ? [error] : [report.error, error],
            "parent_collection_and_cursor_failed",
          ),
          { progress: report },
        );
      }
    const now = maintenanceCensus();
    if (before && now) {
      report.census = { ...now };
      for (const key of Object.keys(now) as (keyof MaintenanceCensus)[])
        report.census[key] -= before[key];
    }
    return report;
  });
}

/** Fixed post-cutoff callers only. Active identity reset has separate authority. */
type UserGrantRetirementPurpose =
  | PostCutoffGrantCleanupPurpose
  | "identity-reset";
type UserGrantCutoff = {
  reset?: {
    actorId: string;
    provider: string;
    subject: string;
    created: number;
  };
  id: string;
  epoch: number;
  status: string;
  changed: number | null;
  role: string;
  erased: number | null;
  guestLapsed: number;
};
type UserGrantRetirementRoot = {
  v: 1;
  kind: "user-grants";
  purpose: UserGrantRetirementPurpose;
  owner: string;
  userId: string;
  generation: string;
  authority: string;
  cutoff: UserGrantCutoff;
  cutoffDigest: string;
  phase: "closing" | "drained" | "cleanup-complete" | "terminal";
  terminal?: { v: 1; proof: string };
  verification?: {
    v: 1;
    phase: "effects" | "members" | "complete";
    after: string | null;
    effects: number;
    members: number;
    proof: string;
  };
  collection?: {
    v: 1;
    remaining: number;
    effectsRemaining: number;
    proof: string;
    sealRemoved: boolean;
    manifestRemoved: boolean;
  };
  reopened?: { v: 1; generation: string; epoch: number };
  cleanup?: {
    v: 1;
    count: number;
    pages: number;
    digest: string;
    effects: number;
    headerProof: string;
  };
  producerProof?:
    | { family: "none"; proof: "captured-none" }
    | {
        family: ProducerFamily;
        phase: "committed" | "aborted" | "interrupted" | "drained";
        proof: string;
      };
  predecessor?: UserCleanupCheckpoint;
  demand?: { key: string; value: string };
  incomingProducer: null | IncomingProducer;
  parentHandoff: { state: "pending" } | { state: "released"; proof: string };
};
const userRetirementKey = (owner: string) => `oauth:user-retirement:${owner}`;
const USER_GRANT_CUTOFF = `select id,session_epoch as epoch,status,status_changed_at as changed,
  role,erased_at as erased,guest_lapsed as guestLapsed from users where id=?`;
function validUserGrantCutoff(
  value: UserGrantCutoff,
  purpose: UserGrantRetirementPurpose,
): boolean {
  if (
    !value ||
    Object.keys(value)
      .filter((key) => key !== "reset")
      .sort()
      .join(",") !== "changed,epoch,erased,guestLapsed,id,role,status" ||
    !canonicalId(value.id) ||
    !Number.isSafeInteger(value.epoch) ||
    value.epoch < 0 ||
    !["active", "suspended", "removed"].includes(value.status) ||
    !RoleSchema.safeParse(value.role).success ||
    ![value.changed, value.erased].every(
      (n) => n === null || (Number.isSafeInteger(n) && n >= 0),
    ) ||
    ![0, 1].includes(value.guestLapsed)
  )
    return false;
  if (purpose === "identity-reset") {
    const reset = value.reset;
    return (
      !!reset &&
      Object.keys(reset).sort().join(",") ===
        "actorId,created,provider,subject" &&
      canonicalId(reset.actorId) &&
      ["google", "microsoft", "github", "apple", "access"].includes(
        reset.provider,
      ) &&
      typeof reset.subject === "string" &&
      reset.subject.length > 0 &&
      reset.subject.length <= 2048 &&
      Number.isSafeInteger(reset.created) &&
      reset.created >= 0 &&
      identityResetCleanupTargetAllowed(RoleSchema.parse(value.role))
    );
  }
  if (value.reset !== undefined) return false;
  return grantCleanupCutoffAllowed(
    { ...value, role: RoleSchema.parse(value.role) },
    purpose,
  );
}
const userRetirementReference = (r: UserGrantRetirementRoot) => {
  const p = r.incomingProducer;
  return p === null
    ? null
    : {
        key: `oauth:${p.family}-ref:${p.owner}:user-retirement:${r.owner}`,
        value: JSON.stringify({
          v: 1,
          kind: "user-retirement",
          owner: p.owner,
          retirement: r.owner,
          userId: r.userId,
          generation: r.generation,
          ...(p.family === "refresh-group" ? { sealId: p.sealId } : {}),
        }),
      };
};

/**
 * Inactive integration seam for real post-cutoff callers. Derives the entire
 * authority from current canonical D1 fields: no actor/system/canConnect flag,
 * supplied epoch, SQL, callback or client n0 eligibility. It only closes one
 * user admission target and captures its exact incoming producer atomically.
 * It does not certify drainage, deletion, reopening, parent ACK or HTTP success.
 */
export function beginCutoffUserGrantRetirement(
  env: Env,
  input: { userId: string; purpose: UserGrantRetirementPurpose },
) {
  return admitUserGrantRetirement(env, input);
}

async function admitUserGrantRetirement(
  env: Env,
  input:
    | { userId: string; purpose: UserGrantRetirementPurpose }
    | { demandKey: string },
) {
  if (!input || typeof input !== "object") throw unavailable();
  const fromDemand = "demandKey" in input;
  assertRawAuthorizationBindings(env);
  if (
    fromDemand
      ? Object.keys(input).join(",") !== "demandKey" ||
        !validDemandKey(input.demandKey)
      : !input ||
        Object.keys(input).sort().join(",") !== "purpose,userId" ||
        !canonicalId(input.userId) ||
        ![
          "status",
          "role-guest",
          "erase",
          "guest-lapse",
          "directory",
          "outbox",
        ].includes(input.purpose)
  )
    throw unavailable();
  const fixed = Object.freeze({ ...input });
  if (!maintenanceCensus()) throw unavailable();
  // Cold authority9 + canonical cutoff3 + control init1/read3 + root3 +
  // fresh authority3 + three atomic members3 + positive readback3 =28.
  // Gateway cutoff/known-row closure adds2: direct30, demand31.
  // Demand adoption replaces cutoff3 with demand/receipt3 and adds ref1.
  // Completion: cold9 + demand3 + init1/control3/root3 + authority3 + batch3
  // + positive receipt readback3 =28. Hold35 covers each WHOLE chosen stage.
  // Recaptured completed tuple: cold9 + demand/receipt3 + fresh authority3
  // + exact consumption1 + positive readback3 =19, no new root/effects.
  // Ref/predicate checks add no physical statements. No parent-budget claim.
  // Reserve the readback/error suffix before closing admission or writing refs.
  return maintenanceUnit(env, fromDemand ? 35 : 31, async (reserved) => {
    const before = maintenanceCensus(),
      e = oauthEnv(reserved),
      authority = (await oauthStoreAuthority(e)).authority;
    const report: {
      outcome:
        | "not-eligible"
        | "pending"
        | "closed"
        | "unknown"
        | "cleanup-complete";
      complete: false;
      owner?: string;
      error?: unknown;
      errors?: unknown[];
      operationFailed: boolean;
      census?: MaintenanceCensus;
    } = { outcome: "not-eligible", complete: false, operationFailed: false };
    const finish = () => {
      const current = maintenanceCensus();
      if (before && current) {
        report.census = { ...current };
        for (const key of Object.keys(current) as (keyof MaintenanceCensus)[])
          report.census[key] -= before[key];
      }
      return report;
    };
    const demand =
      "demandKey" in fixed
        ? await readCommittedUserDemand(e, fixed.demandKey, authority)
        : undefined;
    if (demand?.complete)
      return {
        ...finish(),
        outcome: "cleanup-complete" as const,
        demandComplete: true,
      };
    const cutoff =
      demand?.cutoff ??
      ("userId" in fixed
        ? await e.DB.prepare(USER_GRANT_CUTOFF)
            .bind(fixed.userId)
            .first<UserGrantCutoff>()
        : null);
    const purpose =
      demand?.purpose ?? ("purpose" in fixed ? fixed.purpose : undefined);
    if (!cutoff || !purpose || !validUserGrantCutoff(cutoff, purpose))
      return finish();
    // A historical nullable tuple carries no wall-clock authority. New
    // captures bind an immutable per-demand timestamp in the same statement.
    // Legacy status/outbox cutoffs may use their proven status-change time;
    // role and active identity-reset cutoffs cannot borrow that timestamp.
    const gatewayCutoffAt = demand
      ? (demand.gatewayCutoffAt ??
        (demand.gatewayWitnessMissing &&
        purpose !== "role-guest" &&
        purpose !== "identity-reset"
          ? cutoff.changed
          : null))
      : Date.now();
    if (gatewayCutoffAt === null) {
      report.outcome = "unknown";
      return finish();
    }
    const ckey = controlKey("user", cutoff.id);
    await e.DB.prepare(INIT_CONTROL)
      .bind(ckey, JSON.stringify({ v: 1, generation: newId(), phase: "open" }))
      .run();
    const controlValue = await e.DB.prepare(
      "select value from settings where key=?",
    )
      .bind(ckey)
      .first<string>("value");
    if (controlValue === null) throw unavailable();
    const c = JSON.parse(controlValue);
    if (
      c.v !== 1 ||
      !canonicalId(c.generation) ||
      !["open", "closing", "retired"].includes(c.phase) ||
      (c.producer !== undefined && !canonicalId(c.producer)) ||
      (c.producerKind !== undefined &&
        (c.producer === undefined ||
          (c.producerKind !== "writer" &&
            c.producerKind !== "refresh-group"))) ||
      (c.phase === "open" &&
        (c.closer !== undefined || c.closingPurpose !== undefined)) ||
      (c.phase === "closing" &&
        (!canonicalId(c.closer) ||
          ![
            "replacement",
            "retirement",
            "sdk-recovery",
            "refresh-invalidation",
            "user-retirement",
          ].includes(c.closingPurpose))) ||
      (c.phase === "retired" &&
        (c.legacyAllowed !== false || c.producer !== undefined))
    )
      throw unavailable();
    const cutoffDigest = await digestText(JSON.stringify(cutoff));
    // Stable nonsecret identity makes a lost admission response discoverable
    // by a fresh canonical retry; a process-local random owner is not a receipt.
    const owner = await digestText(
      JSON.stringify([
        "oa.user-grants.cutoff.v1",
        authority,
        c.generation,
        purpose,
        cutoffDigest,
      ]),
    );
    report.owner = owner;
    let predecessor: UserCleanupCheckpoint | undefined;
    if (
      c.phase === "retired" &&
      c.userCleanup !== undefined &&
      c.userCleanup.authority !== authority
    ) {
      assertKnownUserControl(c, cutoff.id);
      if (typeof c.userCleanup.authority !== "string") throw unavailable();
      const prior = parseUserCleanupCheckpoint(
        c.userCleanup,
        cutoff.id,
        c.userCleanup.authority,
      );
      report.outcome = "pending";
      if (
        prior.generation !== c.generation ||
        prior.epoch > cutoff.epoch ||
        !demand ||
        !(await prepareCopiedUserLineage(
          e,
          prior,
          authority,
          ckey,
          controlValue,
        ))
      )
        return finish();
      predecessor = prior;
    }
    let completedCheckpoint: UserCleanupCheckpoint | undefined;
    if (!predecessor && c.phase === "retired" && c.userCleanup !== undefined) {
      assertKnownUserControl(c, cutoff.id);
      const checkpoint = parseUserCleanupCheckpoint(
        c.userCleanup,
        cutoff.id,
        authority,
      );
      if (
        checkpoint.owner === owner &&
        checkpoint.generation === c.generation &&
        checkpoint.purpose === purpose &&
        checkpoint.cutoffDigest === cutoffDigest &&
        checkpoint.epoch === cutoff.epoch
      ) {
        if (!demand) {
          report.outcome = "cleanup-complete";
          return finish();
        }
        completedCheckpoint = checkpoint;
      }
    }
    report.outcome = "pending";
    const key = userRetirementKey(owner);
    const existing = await e.DB.prepare(
      "select value from settings where key=?",
    )
      .bind(key)
      .first<string>("value");
    if (
      demand &&
      completedCheckpoint &&
      (await finishLegacyUserDemand(
        e,
        demand,
        completedCheckpoint,
        ckey,
        controlValue,
        { key, value: existing },
      ))
    )
      return {
        ...finish(),
        outcome: "cleanup-complete" as const,
        demandComplete: true,
      };
    if (existing !== null) {
      // Exact retries cannot adopt a different shape/purpose/generation,
      // fabricate none from a later empty control or reopen a closed target.
      const prior = await parseUserGrantRetirement(
        { key, value: existing },
        authority,
      );
      if (
        prior.owner !== owner ||
        prior.userId !== cutoff.id ||
        prior.generation !== c.generation ||
        prior.purpose !== purpose ||
        prior.cutoffDigest !== cutoffDigest ||
        JSON.stringify(prior.cutoff) !== JSON.stringify(cutoff)
      )
        throw unavailable();
      if (
        demand &&
        prior.demand?.key === demand.key &&
        prior.demand.value === demand.value &&
        (await finishOwnedUserDemand(
          e,
          prior,
          { key, value: existing },
          controlValue,
        ))
      )
        return {
          ...finish(),
          outcome: "cleanup-complete" as const,
          demandComplete: true,
        };
      // Pending includes another same-generation root. Never steal its closer.
      return finish();
    }
    if (c.phase !== "open") {
      // Another real cutoff may follow while the generation remains closed.
      // It gets a new owned root, never an admission/mint/reopen permission.
      if (c.phase !== "retired" || c.userCleanup === undefined) return finish();
      const checkpoint =
        predecessor ??
        parseUserCleanupCheckpoint(c.userCleanup, cutoff.id, authority);
      if (
        checkpoint.generation !== c.generation ||
        checkpoint.epoch > cutoff.epoch
      )
        return finish();
    }
    const root: UserGrantRetirementRoot = {
      v: 1,
      kind: "user-grants",
      purpose: purpose,
      owner,
      userId: cutoff.id,
      generation: c.generation,
      authority,
      cutoff,
      cutoffDigest,
      phase: "closing",
      incomingProducer: captureProducer(c.producer, c.producerKind),
      ...(predecessor ? { predecessor } : {}),
      ...(demand ? { demand: { key: demand.key, value: demand.value } } : {}),
      parentHandoff: { state: "pending" },
    };
    const value = JSON.stringify(root),
      ref = userRetirementReference(root),
      demandRef = userDemandReference(root),
      closed = JSON.stringify({
        ...c,
        phase: "closing",
        closingPurpose: "user-retirement",
        closer: owner,
      });
    if ((await oauthStoreAuthority(e)).authority !== authority)
      throw unavailable();
    // The current canonical cutoff is compared again inside the closing
    // transaction. A restored user/changed epoch cannot lend stale authority.
    const unchanged = demand
      ? `exists(select 1 from settings where key=? and value=?)
        and not exists(select 1 from settings q where
          q.key>='oauth:cutoff-demand:'||hex(cast(json_extract(?2,'$.userId') as blob))||':'
          and q.key<'oauth:cutoff-demand:'||hex(cast(json_extract(?2,'$.userId') as blob))||';'
          and case when json_valid(q.value) then coalesce(json_type(q.value,'$.cutoff.epoch')<>'integer' or json_extract(q.value,'$.cutoff.epoch')<json_extract(?2,'$.cutoff.epoch'),1) else 1 end)${demand.gatewayCutoffAt !== null ? " and exists(select 1 from settings where key=? and value=?)" : ""}`
      : `exists(select 1 from users where id=? and session_epoch=? and status=?
      and status_changed_at is ? and role=? and erased_at is ? and guest_lapsed=?)`;
    let batchFailed = false;
    try {
      const result = await e.DB.batch([
        e.DB.prepare(
          `insert into settings(key,value) select ?,? where ${unchanged} and exists(select 1 from settings where key=? and value=?) ${predecessor ? "and exists(select 1 from settings where key=? and value=?) and not exists(select 1 from settings where key=?)" : ""}`,
        ).bind(
          key,
          value,
          ...(demand
            ? [
                demand.key,
                demand.value,
                ...(demand.gatewayCutoffAt !== null
                  ? [
                      gatewayDemandCutoffKey(demand.key),
                      String(demand.gatewayCutoffAt),
                    ]
                  : []),
              ]
            : [
                cutoff.id,
                cutoff.epoch,
                cutoff.status,
                cutoff.changed,
                cutoff.role,
                cutoff.erased,
                cutoff.guestLapsed,
              ]),
          ckey,
          controlValue,
          ...(predecessor
            ? [
                cleanupLineageKey(predecessor),
                cleanupLineageValue(predecessor),
                userRetirementKey(predecessor.owner),
              ]
            : []),
        ),
        e.DB.prepare(
          "update settings set value=? where key=? and value=? and changes()=1 and exists(select 1 from settings where key=? and value=?)",
        ).bind(closed, ckey, controlValue, key, value),
        e.DB.prepare(
          "insert into settings(key,value) select ?,? where changes()=1 and ? is not null and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)",
        ).bind(
          ref?.key ?? null,
          ref?.value ?? null,
          ref?.key ?? null,
          key,
          value,
          ckey,
          closed,
        ),
        ...(demandRef
          ? [
              e.DB.prepare(
                "insert into settings(key,value) select ?,? where exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)",
              ).bind(demandRef.key, demandRef.value, key, value, ckey, closed),
            ]
          : []),
        // Gateway grants are a distinct D1 store. The original cutoff capture
        // already fences unseen grants; this owned transaction also closes
        // known pre-cutoff rows without touching a later restored grant.
        e.DB.prepare(`insert into settings(key,value) select 'gateway_revoked:'||?1,cast(?2 as text)
          where exists(select 1 from settings where key=?3 and value=?4)
            and exists(select 1 from settings where key=?5 and value=?6)
          on conflict(key) do update set value=cast(max(cast(settings.value as integer),cast(excluded.value as integer)) as text)`).bind(
          cutoff.id,
          gatewayCutoffAt,
          key,
          value,
          ckey,
          closed,
        ),
        e.DB.prepare(`update gateway_grants set revoked_at=?2
          where user_id=?1 and revoked_at is null and first_seen_at<=?2
            and exists(select 1 from settings where key=?3 and value=?4)
            and exists(select 1 from settings where key=?5 and value=?6)`).bind(
          cutoff.id,
          gatewayCutoffAt,
          key,
          value,
          ckey,
          closed,
        ),
      ]);
      const expected = [1, 1, ref === null ? 0 : 1, ...(demand ? [1] : [])];
      if (
        !result
          .slice(0, expected.length)
          .every((row, index) => row.meta.changes === expected[index]) &&
        !result.every((row) => row.meta.changes === 0)
      )
        throw unavailable();
    } catch (error) {
      batchFailed = true;
      report.operationFailed = true;
      report.errors = [error];
      report.error = error;
      report.outcome = "unknown";
    }
    try {
      const proof = await e.DB.prepare(`select
        (select value from settings where key=?) root,
        (select value from settings where key=?) control,
        (select value from settings where key=?) reference`)
        .bind(key, ckey, ref?.key ?? null)
        .first<{
          root: string | null;
          control: string | null;
          reference: string | null;
        }>();
      if (!batchFailed)
        report.outcome =
          proof?.root === value &&
          proof.control === closed &&
          proof.reference === (ref?.value ?? null)
            ? "closed"
            : "pending";
    } catch (error) {
      report.outcome = "unknown";
      report.operationFailed = true;
      report.errors = [...(report.errors ?? []), error];
      report.error =
        report.errors.length === 1
          ? error
          : new AggregateError(
              report.errors,
              "user_retirement_admission_and_readback_failed",
            );
    }
    // Negative/failed readback never cancels a potentially committed root,
    // drops a reference or releases the admission fence. No timestamp expiry.
    return finish();
  });
}

async function parseUserGrantRetirement(
  row: ReceiptRow,
  authority: string,
): Promise<UserGrantRetirementRoot> {
  const r = JSON.parse(row.value) as UserGrantRetirementRoot;
  const keys = Object.keys(r)
    .filter(
      (k) =>
        ![
          "terminal",
          "verification",
          "collection",
          "reopened",
          "demand",
          "predecessor",
        ].includes(k),
    )
    .sort()
    .join(",");
  if (
    (keys !==
      "authority,cutoff,cutoffDigest,generation,incomingProducer,kind,owner,parentHandoff,phase,purpose,userId,v" &&
      keys !==
        "authority,cutoff,cutoffDigest,generation,incomingProducer,kind,owner,parentHandoff,phase,producerProof,purpose,userId,v" &&
      keys !==
        "authority,cleanup,cutoff,cutoffDigest,generation,incomingProducer,kind,owner,parentHandoff,phase,producerProof,purpose,userId,v") ||
    r.v !== 1 ||
    r.kind !== "user-grants" ||
    ![
      "status",
      "role-guest",
      "erase",
      "guest-lapse",
      "directory",
      "outbox",
      "identity-reset",
    ].includes(r.purpose) ||
    !canonicalId(r.userId) ||
    !canonicalId(r.generation) ||
    r.authority !== authority ||
    !/^[a-f0-9]{64}$/.test(r.owner) ||
    row.key !== userRetirementKey(r.owner) ||
    !["closing", "drained", "cleanup-complete", "terminal"].includes(r.phase) ||
    !validUserGrantCutoff(r.cutoff, r.purpose) ||
    r.cutoff.id !== r.userId ||
    r.cutoffDigest !== (await digestText(JSON.stringify(r.cutoff))) ||
    r.owner !==
      (await digestText(
        JSON.stringify([
          "oa.user-grants.cutoff.v1",
          authority,
          r.generation,
          r.purpose,
          r.cutoffDigest,
        ]),
      )) ||
    !r.parentHandoff ||
    (r.parentHandoff.state === "pending"
      ? JSON.stringify(r.parentHandoff) !== '{"state":"pending"}'
      : r.phase !== "terminal" ||
        r.parentHandoff.state !== "released" ||
        Object.keys(r.parentHandoff).sort().join(",") !== "proof,state" ||
        r.parentHandoff.proof !== r.terminal?.proof)
  )
    throw unavailable();
  if (Object.hasOwn(r, "predecessor")) {
    const p = r.predecessor;
    if (!p || typeof p.authority !== "string") throw unavailable();
    parseUserCleanupCheckpoint(p, r.userId, p.authority);
    if (
      p.authority === r.authority ||
      p.generation !== r.generation ||
      p.epoch > r.cutoff.epoch ||
      !oauthCleanupCopySuccessor(p.authority, r.authority)
    )
      throw unavailable();
  }
  if (Object.hasOwn(r, "demand")) {
    const d = r.demand;
    if (
      !d ||
      Object.keys(d).sort().join(",") !== "key,value" ||
      d.value !== userDemandValue(r.cutoff, r.purpose) ||
      d.key !== userDemandKey(r.cutoff, r.purpose)
    )
      throw unavailable();
  }
  const p = r.incomingProducer;
  if (p !== null && !validIncomingProducer(p)) throw unavailable();
  const proof = r.producerProof;
  if (Object.hasOwn(r, "producerProof") && !proof) throw unavailable();
  if (
    proof &&
    (p === null
      ? Object.keys(proof).sort().join(",") !== "family,proof" ||
        proof.family !== "none" ||
        proof.proof !== "captured-none"
      : Object.keys(proof).sort().join(",") !== "family,phase,proof" ||
        proof.family !== p.family ||
        !("phase" in proof) ||
        !(
          p.family === "refresh-group"
            ? ["drained"]
            : p.family === "writer"
              ? ["committed", "aborted", "interrupted"]
              : ["committed", "aborted"]
        ).includes(proof.phase) ||
        !/^[a-f0-9]{64}$/.test(proof.proof))
  )
    throw unavailable();
  if (r.phase !== "closing" && !proof) throw unavailable();
  if (["cleanup-complete", "terminal"].includes(r.phase)) {
    const c = r.cleanup;
    if (
      !c ||
      Object.keys(c).sort().join(",") !==
        "count,digest,effects,headerProof,pages,v" ||
      c.v !== 1 ||
      ![c.count, c.pages, c.effects].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) ||
      c.pages < 1 ||
      c.effects < 2 * c.count ||
      ![c.digest, c.headerProof].every(
        (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v),
      )
    )
      throw unavailable();
  } else if (Object.hasOwn(r, "cleanup")) throw unavailable();
  if (r.phase === "terminal") {
    if (
      !r.terminal ||
      Object.keys(r.terminal).sort().join(",") !== "proof,v" ||
      r.terminal.v !== 1 ||
      !/^[a-f0-9]{64}$/.test(r.terminal.proof)
    )
      throw unavailable();
  } else if (
    Object.hasOwn(r, "terminal") ||
    Object.hasOwn(r, "collection") ||
    Object.hasOwn(r, "reopened")
  )
    throw unavailable();
  if (Object.hasOwn(r, "verification")) {
    const q = r.verification;
    if (
      !q ||
      !r.cleanup ||
      !["cleanup-complete", "terminal"].includes(r.phase) ||
      Object.keys(q).sort().join(",") !==
        "after,effects,members,phase,proof,v" ||
      q.v !== 1 ||
      !["effects", "members", "complete"].includes(q.phase) ||
      ![q.effects, q.members].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      q.effects > r.cleanup.effects ||
      q.members > r.cleanup.count ||
      !/^[a-f0-9]{64}$/.test(q.proof) ||
      (q.after !== null &&
        (typeof q.after !== "string" ||
          !q.after.startsWith(
            q.phase === "effects"
              ? `oauth:effect:${r.owner}:`
              : userRetireMemberPrefix(r.owner),
          ))) ||
      (q.phase === "effects" && q.members !== 0) ||
      (q.phase !== "effects" && q.effects !== r.cleanup.effects) ||
      (q.phase === "complete" &&
        (q.members !== r.cleanup.count || q.after !== null))
    )
      throw unavailable();
  }
  if (r.phase === "terminal" && r.verification?.phase !== "complete")
    throw unavailable();
  if (Object.hasOwn(r, "collection")) {
    const c = r.collection;
    if (
      !c ||
      !r.cleanup ||
      r.parentHandoff.state !== "released" ||
      Object.keys(c).sort().join(",") !==
        "effectsRemaining,manifestRemoved,proof,remaining,sealRemoved,v" ||
      c.v !== 1 ||
      ![c.remaining, c.effectsRemaining].every(
        (n) => Number.isSafeInteger(n) && n >= 0,
      ) ||
      c.remaining > r.cleanup.count ||
      c.effectsRemaining > r.cleanup.effects ||
      !/^[a-f0-9]{64}$/.test(c.proof) ||
      typeof c.sealRemoved !== "boolean" ||
      typeof c.manifestRemoved !== "boolean" ||
      (c.manifestRemoved &&
        (!c.sealRemoved || c.remaining !== 0 || c.effectsRemaining !== 0))
    )
      throw unavailable();
  }
  if (Object.hasOwn(r, "reopened")) {
    const q = r.reopened;
    if (
      !q ||
      r.parentHandoff.state !== "released" ||
      Object.keys(q).sort().join(",") !== "epoch,generation,v" ||
      q.v !== 1 ||
      !canonicalId(q.generation) ||
      q.generation === r.generation ||
      !Number.isSafeInteger(q.epoch) ||
      q.epoch <= r.cutoff.epoch
    )
      throw unavailable();
  }
  return r;
}

/** Only this current closed receipt shape can prove provider entry never began. */
function neverEnteredUserReceipt(value: RecordValue): boolean {
  return (
    Object.keys(value).every((k) =>
      [
        "v",
        "owner",
        "phase",
        "userId",
        "clientId",
        "userGeneration",
        "clientGeneration",
        "authority",
        "auditId",
        "requestDigest",
        "queued",
        "producer",
        "producerClaim",
      ].includes(k),
    ) &&
    value.v === 1 &&
    value.phase === "admitted" &&
    canonicalId(value.owner) &&
    canonicalId(value.userId) &&
    typeof value.clientId === "string" &&
    !!value.clientId &&
    canonicalId(value.userGeneration) &&
    canonicalId(value.clientGeneration) &&
    canonicalId(value.auditId) &&
    typeof value.requestDigest === "string" &&
    /^[a-f0-9]{64}$/.test(value.requestDigest) &&
    (value.queued === undefined || value.queued === true) &&
    (value.producer === true
      ? canonicalId(value.producerClaim)
      : value.producer === undefined && value.producerClaim === undefined) &&
    value.operation === undefined
  );
}

/** One known user-family ticket/producer stage. No provider effect is replayed. */
export async function advanceCutoffUserGrantRetirement(env: Env) {
  assertRawAuthorizationBindings(env);
  if (!maintenanceCensus()) throw unavailable();
  // Whole largest suffix: cold authority9 + fair cursor10 + user control3 +
  // producer3 + provider commit authority3/batch5/readback3/unknown label1 +
  // cursor1 =38. Other branches (controls3/queued3/authority3/batch2) <=38.
  return maintenanceUnit(env, 40, async (reserved) => {
    const before = maintenanceCensus(),
      e = oauthEnv(reserved),
      authority = (await oauthStoreAuthority(e)).authority;
    const cursor = "oauth:receipt-maintenance:user-retirement-cursor";
    await e.DB.prepare(INIT_CONTROL).bind(cursor, "").run();
    const after = await e.DB.prepare("select value from settings where key=?")
      .bind(cursor)
      .first<string>("value");
    if (
      after === null ||
      (after && !after.startsWith("oauth:user-retirement:"))
    )
      throw unavailable();
    const select = (from: string) =>
      e.DB.prepare(
        `select key,value from settings where key>? and key>='oauth:user-retirement:' and key<'oauth:user-retirement;' and case when json_valid(value) then json_extract(value,'$.phase')='closing' else 1 end order by key limit 1`,
      )
        .bind(from)
        .first<ReceiptRow>();
    const row = (await select(after)) ?? (after ? await select("") : null);
    const report: {
      outcome: string;
      complete: false;
      checkpointed: boolean;
      operationFailed: boolean;
      owner?: string;
      error?: unknown;
      errors?: unknown[];
      census?: MaintenanceCensus;
    } = {
      outcome: "empty",
      complete: false,
      checkpointed: true,
      operationFailed: false,
    };
    if (row)
      retireFrame: try {
        const root = await parseUserGrantRetirement(row, authority);
        report.owner = root.owner;
        report.outcome = "pending";
        const userKey = controlKey("user", root.userId);
        const snap = await e.DB.prepare(
          "select (select value from settings where key=?) userValue, (select value from settings where key=?) rootValue",
        )
          .bind(userKey, row.key)
          .first<{ userValue: string | null; rootValue: string | null }>();
        if (!snap) throw unavailable();
        if (snap.rootValue !== row.value) break retireFrame;
        const userValue = snap.userValue;
        if (userValue === null) throw unavailable();
        const user = JSON.parse(userValue);
        if (
          user.v !== 1 ||
          user.generation !== root.generation ||
          user.phase !== "closing" ||
          user.closingPurpose !== "user-retirement" ||
          user.closer !== root.owner ||
          (user.producer !== undefined &&
            (!root.incomingProducer ||
              user.producer !== root.incomingProducer.owner ||
              user.producerKind !== producerKind(root.incomingProducer.family)))
        )
          throw unavailable();
        const ownGuard =
          "exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)";
        const ownArgs = [row.key, row.value, userKey, userValue];
        const ref = userRetirementReference(root);
        let producer: ReceiptRow | undefined,
          terminalPhase:
            | "committed"
            | "aborted"
            | "interrupted"
            | "drained"
            | undefined;
        let targets: { key: string; generation: string }[] = [
          { key: userKey, generation: root.generation },
        ];
        let terminalSQL = "1",
          terminalArgs: unknown[] = [];
        if (root.incomingProducer !== null) {
          const incoming = root.incomingProducer;
          const key = producerRootKey(incoming.family, incoming.owner);
          producer =
            (await e.DB.prepare(
              "select key,value from settings where key=? and " +
                REFRESH_PRODUCER_CERTIFICATE_SQL +
                " and exists(select 1 from settings where key=? and value=?)",
            )
              .bind(key, ref?.key, ref?.value)
              .first<ReceiptRow>()) ?? undefined;
          if (!producer) report.outcome = "pending-positive-producer";
          else if (incoming.family === "writer") {
            const value = JSON.parse(producer.value) as SDKWriterRecord;
            if (["committed", "aborted", "interrupted"].includes(value.phase)) {
              const terminal = parseTerminalSDKRecord(producer, authority);
              if (
                terminal.owner !== incoming.owner ||
                terminal.userId !== root.userId ||
                terminal.userGeneration !== root.generation
              )
                throw unavailable();
              terminalPhase = terminal.phase as typeof terminalPhase;
              targets = writerTargets(terminal) as typeof targets;
            } else {
              // A fresh request/tracker, absent KV key or count0 is not the
              // original writer's completion witness. Dedicated owned recovery
              // is a separate stage; never nest a new47 frame here.
              report.outcome =
                value.lifetimeSettled === true
                  ? "pending-owned-recovery"
                  : "pending-original-lifetime";
            }
          } else if (incoming.family === "refresh-group") {
            const group = parseRefreshGroup(producer.value);
            if (
              group.id !== incoming.owner ||
              group.authority !== authority ||
              group.userId !== root.userId ||
              group.userGeneration !== root.generation
            )
              throw unavailable();
            if (group.phase === "drained") {
              if (group.seal?.id !== incoming.sealId) throw unavailable();
              terminalPhase = "drained";
              targets = [
                { key: group.userControl, generation: group.userGeneration },
                {
                  key: group.clientControl,
                  generation: group.clientGeneration,
                },
              ];
            } else report.outcome = "pending-original-lifetime";
          } else {
            const value = JSON.parse(producer.value) as RecordValue;
            if (
              value.v !== 1 ||
              value.owner !== incoming.owner ||
              producer.key !== `oauth:receipt:${incoming.owner}` ||
              value.userId !== root.userId ||
              value.userGeneration !== root.generation ||
              value.authority !== authority ||
              !canonicalId(value.clientGeneration) ||
              !canonicalId(value.auditId) ||
              typeof value.clientId !== "string" ||
              !value.clientId
            )
              throw unavailable();
            targets = [
              { key: userKey, generation: root.generation },
              {
                key: controlKey("client", value.clientId),
                generation: value.clientGeneration,
              },
            ];
            if (neverEnteredUserReceipt(value) && value.producer === true) {
              const aborted = JSON.stringify({ ...value, phase: "aborted" });
              if ((await oauthStoreAuthority(e)).authority !== authority)
                throw unavailable();
              const out = await e.DB.batch([
                e.DB.prepare(
                  `update settings set value=? where key=? and value=? and ${ownGuard} and exists(select 1 from settings where key=? and value=?) and not exists(select 1 from settings where key=?) and not exists(select 1 from settings where key>=? and key<?)`,
                ).bind(
                  aborted,
                  producer.key,
                  producer.value,
                  ...ownArgs,
                  ref?.key,
                  ref?.value,
                  manifestKey(value.owner),
                  `oauth:effect:${value.owner}:`,
                  `oauth:effect:${value.owner};`,
                ),
                releaseHandoffReference(e, value.owner, producer.key, aborted),
              ]);
              report.outcome =
                out[0]?.meta.changes === 1
                  ? "producer-never-entered-cancelled"
                  : "pending";
            } else if (value.phase === "provider") {
              // Positive durable provider-returned record, not a replay of the
              // original consent or a freshly invented store/lifetime witness.
              await recoverHandoffRow(e, producer, false);
              report.outcome = "producer-committed";
            } else if (
              value.phase === "committed" ||
              value.phase === "aborted"
            ) {
              terminalPhase = value.phase;
              const stable = proofReferences(value, producer.value)[0];
              terminalSQL = `(?='aborted' or exists(select 1 from counters c where c.key=? and c.n=1 and (exists(select 1 from audit_events a where a.id=? and a.actor_kind='user' and a.actor_id=? and a.action='agent.grant' and a.target_type='agent_grant' and a.target_id=? and json_extract(a.detail,'$.clientId')=? and json_extract(a.detail,'$.clientName')=?) or exists(select 1 from settings where key=? and value=?))))`;
              terminalArgs = [
                value.phase,
                `client:${value.clientId}`,
                value.auditId,
                value.userId,
                value.grantId ?? null,
                value.clientId,
                value.clientName ?? null,
                stable.key,
                stable.value,
              ];
            } else report.outcome = "pending-positive-producer";
          }
        } else {
          if (user.producer !== undefined || user.producerKind !== undefined)
            throw unavailable();
        }
        const positive =
          root.incomingProducer === null || terminalPhase !== undefined;
        if (positive) {
          const proof: NonNullable<UserGrantRetirementRoot["producerProof"]> =
            root.incomingProducer === null
              ? { family: "none", proof: "captured-none" }
              : {
                  family: root.incomingProducer.family,
                  phase: terminalPhase as
                    | "committed"
                    | "aborted"
                    | "interrupted"
                    | "drained",
                  proof: await digestText((producer as ReceiptRow).value),
                };
          if (
            root.producerProof &&
            JSON.stringify(root.producerProof) !== JSON.stringify(proof)
          )
            throw unavailable();
          const baseSQL = `${ownGuard} ${producer ? "and exists(select 1 from settings where key=? and value=?)" : ""} ${ref ? "and exists(select 1 from settings where key=? and value=?)" : ""} and ${terminalSQL}`;
          const baseArgs = [
            ...ownArgs,
            ...(producer ? [producer.key, producer.value] : []),
            ...(ref ? [ref.key, ref.value] : []),
            ...terminalArgs,
          ];
          if (!root.producerProof) {
            const snapshots = (
              await e.DB.prepare(
                "select key,value from settings where key in (select json_extract(value,'$.key') from json_each(?))",
              )
                .bind(JSON.stringify(targets))
                .all<ReceiptRow>()
            ).results;
            const next = targets.map((target) => {
              const snapshot = snapshots.find((s) => s.key === target.key);
              if (!snapshot) throw unavailable();
              const c = JSON.parse(snapshot.value);
              if (
                c.v !== 1 ||
                (c.closingPurpose === "user-retirement" &&
                  target.key !== userKey) ||
                !canonicalId(c.generation) ||
                !["open", "closing", "retired"].includes(c.phase) ||
                (c.producer !== undefined && !canonicalId(c.producer)) ||
                (c.producerKind !== undefined &&
                  (c.producer === undefined ||
                    (c.producerKind !== "writer" &&
                      c.producerKind !== "refresh-group"))) ||
                (c.phase === "closing"
                  ? !canonicalId(c.closer) ||
                    ![
                      "replacement",
                      "retirement",
                      "sdk-recovery",
                      "refresh-invalidation",
                      "user-retirement",
                    ].includes(c.closingPurpose)
                  : c.closer !== undefined || c.closingPurpose !== undefined) ||
                (c.phase === "retired" &&
                  (c.legacyAllowed !== false || c.producer !== undefined))
              )
                throw unavailable();
              if (
                root.incomingProducer !== null &&
                c.producer === root.incomingProducer.owner
              ) {
                if (
                  c.generation !== target.generation ||
                  c.producerKind !== producerKind(root.incomingProducer.family)
                )
                  throw unavailable();
                delete c.producer;
                delete c.producerKind;
              }
              return {
                key: target.key,
                old: snapshot.value,
                value: JSON.stringify(c),
              };
            });
            const snapshotGuard = next
              .map(
                () => "exists(select 1 from settings where key=? and value=?)",
              )
              .join(" and ");
            const snapshotArgs = next.flatMap((s) => [s.key, s.old]);
            const afterGuard = next
              .map(
                () => "exists(select 1 from settings where key=? and value=?)",
              )
              .join(" and ");
            const afterArgs = next.flatMap((s) => [s.key, s.value]);
            const guardWithoutOldUser = `exists(select 1 from settings where key=? and value=?) ${producer ? "and exists(select 1 from settings where key=? and value=?)" : ""} ${ref ? "and exists(select 1 from settings where key=? and value=?)" : ""} and ${terminalSQL}`;
            const afterBase = [
              row.key,
              row.value,
              ...(producer ? [producer.key, producer.value] : []),
              ...(ref ? [ref.key, ref.value] : []),
              ...terminalArgs,
            ];
            if ((await oauthStoreAuthority(e)).authority !== authority)
              throw unavailable();
            const out = await e.DB.batch([
              e.DB.prepare(
                `update settings set value=case key ${next.map(() => "when ? then ?").join(" ")} end where key in (select json_extract(value,'$.key') from json_each(?)) and ${baseSQL} and ${snapshotGuard}`,
              ).bind(
                ...next.flatMap((s) => [s.key, s.value]),
                JSON.stringify(targets),
                ...baseArgs,
                ...snapshotArgs,
              ),
              e.DB.prepare(
                `update settings set value=? where key=? and value=? and changes()=? and ${guardWithoutOldUser} and ${afterGuard}`,
              ).bind(
                JSON.stringify({ ...root, producerProof: proof }),
                row.key,
                row.value,
                next.length,
                ...afterBase,
                ...afterArgs,
              ),
            ]);
            if (out.every((s) => s.meta.changes === 0))
              report.outcome = "pending";
            else if (
              out[0]?.meta.changes !== next.length ||
              out[1]?.meta.changes !== 1
            )
              throw unavailable();
            else report.outcome = "producer-drained";
            // Keep BOTH incoming ref and parent handoff pending. A drained
            // producer is not a terminal grant-cleanup parent or GC permission.
          } else {
            if (user.producer !== undefined || user.producerKind !== undefined)
              throw unavailable();
            const queued = await e.DB.prepare(`select family,key,value from (
            select 'receipt' family,key,value from settings where key>='oauth:receipt:' and key<'oauth:receipt;' and case when json_valid(value) then json_extract(value,'$.userId')=? and json_extract(value,'$.userGeneration')=? and coalesce(json_extract(value,'$.phase') not in ('committed','aborted'),1) else 1 end
            union all select 'writer' family,key,value from settings where key>='oauth:writer:' and key<'oauth:writer;' and case when json_valid(value) then json_extract(value,'$.userId')=? and json_extract(value,'$.userGeneration')=? and coalesce(json_extract(value,'$.phase') not in ('committed','aborted','interrupted'),1) else 1 end
          ) order by key limit 1`)
              .bind(root.userId, root.generation, root.userId, root.generation)
              .first<ReceiptRow & { family: "writer" | "receipt" }>();
            if (queued) {
              const q = JSON.parse(queued.value);
              const neverEntered =
                q.v === 1 &&
                canonicalId(q.owner) &&
                q.userId === root.userId &&
                q.userGeneration === root.generation &&
                q.authority === authority &&
                q.phase === "admitted" &&
                (queued.family === "receipt"
                  ? queued.key === `oauth:receipt:${q.owner}` &&
                    q.producer === undefined &&
                    q.operation === undefined
                  : queued.key === sdkWriterKey(q.owner) &&
                    q.claim === undefined &&
                    q.count === 0);
              if (neverEntered) {
                if (
                  typeof q.clientId !== "string" ||
                  !q.clientId ||
                  !canonicalId(q.clientGeneration)
                )
                  throw unavailable();
                const noProducer =
                  "not exists(select 1 from settings where key in (?,?) and json_extract(value,'$.producer')=?)";
                const neverEnteredStorage =
                  "not exists(select 1 from settings where key=?) and not exists(select 1 from settings where key>=? and key<?)";
                const neverEnteredArgs =
                  queued.family === "writer"
                    ? [
                        `oauth:writer-ref:${q.owner}:request`,
                        `oauth:writer-effect:${q.owner}:`,
                        `oauth:writer-effect:${q.owner};`,
                      ]
                    : [
                        manifestKey(q.owner),
                        `oauth:effect:${q.owner}:`,
                        `oauth:effect:${q.owner};`,
                      ];
                const aborted = JSON.stringify({ ...q, phase: "aborted" });
                if (queued.family === "writer")
                  parseTerminalSDKRecord(
                    { key: queued.key, value: aborted },
                    authority,
                  );
                else if (!neverEnteredUserReceipt(q)) throw unavailable();
                if ((await oauthStoreAuthority(e)).authority !== authority)
                  throw unavailable();
                const out = await e.DB.batch([
                  e.DB.prepare(
                    `update settings set value=? where key=? and value=? and ${baseSQL} and ${noProducer} and ${neverEnteredStorage}`,
                  ).bind(
                    aborted,
                    queued.key,
                    queued.value,
                    ...baseArgs,
                    userKey,
                    controlKey("client", q.clientId),
                    q.owner,
                    ...neverEnteredArgs,
                  ),
                  ...(queued.family === "receipt"
                    ? [releaseHandoffReference(e, q.owner, queued.key, aborted)]
                    : []),
                ]);
                report.outcome =
                  out[0]?.meta.changes === 1
                    ? "queued-ticket-cancelled"
                    : "pending";
              } else report.outcome = "pending-unresolved-ticket";
            } else {
              if ((await oauthStoreAuthority(e)).authority !== authority)
                throw unavailable();
              const out = await e.DB.prepare(
                `update settings set value=? where key=? and value=? and ${baseSQL}`,
              )
                .bind(
                  JSON.stringify({ ...root, phase: "drained" }),
                  row.key,
                  row.value,
                  ...baseArgs,
                )
                .run();
              report.outcome =
                out.meta.changes === 1 ? "writers-drained" : "pending";
            }
          }
        }
      } catch (error) {
        report.outcome = "unknown";
        report.operationFailed = true;
        report.error = error;
        report.errors = [error];
      }
    if (row)
      try {
        const out = await e.DB.prepare(
          "update settings set value=? where key=? and value=?",
        )
          .bind(row.key, cursor, after)
          .run();
        report.checkpointed = out.meta.changes === 1;
      } catch (error) {
        const errors = [...(report.errors ?? []), error];
        throw Object.assign(
          new AggregateError(errors, "user_retirement_and_cursor_failed"),
          { progress: { ...report, checkpointed: false }, errors },
        );
      }
    const current = maintenanceCensus();
    if (before && current) {
      report.census = { ...current };
      for (const key of Object.keys(current) as (keyof MaintenanceCensus)[])
        report.census[key] -= before[key];
    }
    return report;
  });
}

class UserRetireDeferred extends Error {}
type UserRetireMember = {
  v: 1;
  owner: string;
  userId: string;
  generation: string;
  authority: string;
  grantId: string;
  clientId: string;
};
type UserRetireProgress = {
  key: string;
  grantId: string;
  step: "token-page" | "grant-delete";
  index: number;
  cursor: string | null;
};
type UserRetireHeader = {
  v: 1;
  family: "user-retirement";
  owner: string;
  userId: string;
  generation: string;
  authority: string;
  cutoffDigest: string;
  phase: "building" | "members-sealed" | "executing" | "complete";
  pages: number;
  count: number;
  digest: string;
  cursor: string | null;
  completed: number;
  effects: number;
  after: string | null;
  member: UserRetireProgress | null;
  attempt: string | null;
};
type UserRetireEffect = {
  v: 1;
  family: "user-retirement";
  owner: string;
  userId: string;
  generation: string;
  authority: string;
  cutoffDigest: string;
  attempt: string;
  kind: "replacement-token-page" | "replacement-grant-delete";
  grantId: string;
  index: number;
  tokenIds: string[];
  cursor: string | null;
  nextCursor: string | null;
  phase: "scan" | "pending" | "definite";
  outcome?: ReturnType<typeof finishAuthorizationStoreOutcome>;
};
type UserRetireFrame = {
  env: OAuthEnv;
  root: UserGrantRetirementRoot;
  row: ReceiptRow;
  control: string;
  header: UserRetireHeader;
  headerValue: string;
  seal: string | null;
  producer?: ReceiptRow;
  reference?: { key: string; value: string };
  proofSQL: string;
  proofArgs: unknown[];
  effect?: {
    key: string;
    value: string;
    record: UserRetireEffect;
    capture?: AuthorizationStoreOutcome;
  };
};
const userRetireHeaderKey = (owner: string) =>
  `oauth:user-retire-manifest:${owner}:header`;
const userRetireMemberPrefix = (owner: string) =>
  `oauth:user-retire-manifest:${owner}:member:`;
const userRetireManifestRef = (owner: string) => ({
  key: `oauth:user-retire-ref:${owner}:manifest`,
  value: JSON.stringify({
    v: 1,
    owner,
    kind: "user-manifest",
    key: userRetireHeaderKey(owner),
  }),
});
const userRetireSeal = (h: UserRetireHeader) => ({
  key: `oauth:user-retire-proof:${h.owner}:seal`,
  value: JSON.stringify({
    v: 1,
    family: "user-retirement",
    owner: h.owner,
    userId: h.userId,
    generation: h.generation,
    authority: h.authority,
    cutoffDigest: h.cutoffDigest,
    pages: h.pages,
    count: h.count,
    digest: h.digest,
  }),
});
function parseUserRetireHeader(
  value: string,
  r: UserGrantRetirementRoot,
): UserRetireHeader {
  const h = JSON.parse(value) as UserRetireHeader;
  if (
    Object.keys(h).sort().join(",") !==
      "after,attempt,authority,completed,count,cursor,cutoffDigest,digest,effects,family,generation,member,owner,pages,phase,userId,v" ||
    h.v !== 1 ||
    h.family !== "user-retirement" ||
    h.owner !== r.owner ||
    h.userId !== r.userId ||
    h.generation !== r.generation ||
    h.authority !== r.authority ||
    h.cutoffDigest !== r.cutoffDigest ||
    !["building", "members-sealed", "executing", "complete"].includes(
      h.phase,
    ) ||
    ![h.pages, h.count, h.completed, h.effects].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) ||
    h.completed > h.count ||
    h.effects < 2 * h.completed ||
    (h.completed === 0 ? h.after !== null : h.after === null) ||
    !/^[a-f0-9]{64}$/.test(h.digest) ||
    (h.cursor !== null && typeof h.cursor !== "string") ||
    (h.after !== null &&
      (typeof h.after !== "string" ||
        !h.after.startsWith(userRetireMemberPrefix(h.owner)))) ||
    (h.phase === "executing" ? !canonicalId(h.attempt) : h.attempt !== null) ||
    (h.phase === "building" &&
      (h.completed !== 0 ||
        h.effects !== 0 ||
        h.member !== null ||
        h.after !== null)) ||
    (h.phase !== "building" && (h.pages < 1 || h.cursor !== null)) ||
    (h.member !== null &&
      (typeof h.member !== "object" || Array.isArray(h.member))) ||
    (h.phase === "complete" && (h.completed !== h.count || h.member !== null))
  )
    throw unavailable();
  if (
    h.member &&
    (Object.keys(h.member).sort().join(",") !==
      "cursor,grantId,index,key,step" ||
      !canonicalId(h.member.grantId) ||
      h.member.key !== userRetireMemberPrefix(h.owner) + h.member.grantId ||
      !["token-page", "grant-delete"].includes(h.member.step) ||
      !Number.isSafeInteger(h.member.index) ||
      h.member.index < 0 ||
      (h.after !== null && h.member.key <= h.after) ||
      (h.member.cursor !== null && typeof h.member.cursor !== "string") ||
      (h.member.step === "grant-delete" && h.member.cursor !== null) ||
      h.completed >= h.count)
  )
    throw unavailable();
  return h;
}
function userRetireGuard(
  f: UserRetireFrame,
  stage: "owned" | "bootstrap" = "owned",
) {
  const ref = userRetireManifestRef(f.root.owner),
    demandRef = userDemandReference(f.root);
  return {
    sql: `exists(select 1 from settings where key=? and value=? and json_extract(value,'$.phase')='drained')
      and exists(select 1 from settings where key=? and value=? and json_extract(value,'$.generation')=? and json_extract(value,'$.phase')='closing' and json_extract(value,'$.closingPurpose')='user-retirement' and json_extract(value,'$.closer')=? and json_type(value,'$.producer') is null and json_type(value,'$.producerKind') is null)
      ${stage === "bootstrap" ? "and not exists(select 1 from settings where key=?)" : "and exists(select 1 from settings where key=? and value=?)"}
      ${f.producer ? "and exists(select 1 from settings where key=? and value=?)" : ""}
      ${f.reference ? "and exists(select 1 from settings where key=? and value=?)" : ""} ${demandRef ? "and exists(select 1 from settings where key=? and value=?)" : ""} and ${f.proofSQL}`,
    args: [
      f.row.key,
      f.row.value,
      controlKey("user", f.root.userId),
      f.control,
      f.root.generation,
      f.root.owner,
      ref.key,
      ...(stage === "owned" ? [ref.value] : []),
      ...(f.producer ? [f.producer.key, f.producer.value] : []),
      ...(f.reference ? [f.reference.key, f.reference.value] : []),
      ...(demandRef ? [demandRef.key, demandRef.value] : []),
      ...f.proofArgs,
    ],
  };
}
async function userRetireAuthority(f: UserRetireFrame) {
  if ((await oauthStoreAuthority(f.env)).authority !== f.root.authority)
    throw unavailable();
}
async function setUserRetireHeader(f: UserRetireFrame, next: UserRetireHeader) {
  const guard = userRetireGuard(f),
    value = JSON.stringify(next);
  await userRetireAuthority(f);
  const out = await f.env.DB.prepare(
    `update settings set value=? where key=? and value=? and ${guard.sql}`,
  )
    .bind(
      value,
      userRetireHeaderKey(f.root.owner),
      f.headerValue,
      ...guard.args,
    )
    .run();
  if (out.meta.changes === 0) throw new UserRetireDeferred();
  if (out.meta.changes !== 1) throw unavailable();
  f.header = next;
  f.headerValue = value;
}

/** One complete, pre-admitted user page/seal/member/token/grant frame. */
export async function advanceCutoffUserGrantEffects(env: Env) {
  assertRawAuthorizationBindings(env);
  if (!maintenanceCensus()) throw unavailable();
  // Cold authority9 + fair cursor10 + effect entry authority3/batch2 +
  // one canonical token page authority3/read3 + pending authority3/write1 +
  // at most2 physical flush members + definite authority3/batch2 + cursor1
  // =42. Combined selector metadata is part of its one indexed SELECT.
  return maintenanceUnit(env, 43, async (reserved) => {
    const before = maintenanceCensus(),
      e = oauthEnv(reserved),
      authority = (await oauthStoreAuthority(e)).authority;
    const cursor = "oauth:receipt-maintenance:user-effect-cursor";
    await e.DB.prepare(INIT_CONTROL).bind(cursor, "").run();
    const after = await e.DB.prepare("select value from settings where key=?")
      .bind(cursor)
      .first<string>("value");
    if (
      after === null ||
      (after && !after.startsWith("oauth:user-retirement:"))
    )
      throw unavailable();
    type Selected = ReceiptRow & {
      control: string | null;
      header: string | null;
      seal: string | null;
      reference: string | null;
      producer: string | null;
      producerRef: string | null;
    };
    const select = (from: string) =>
      e.DB.prepare(`select r.key,r.value,
      case when json_valid(r.value) then (select value from settings where key='oauth:control:user:'||json_extract(r.value,'$.userId')) end control,
      case when json_valid(r.value) then (select value from settings where key='oauth:user-retire-manifest:'||json_extract(r.value,'$.owner')||':header') end header,
      case when json_valid(r.value) then (select value from settings where key='oauth:user-retire-proof:'||json_extract(r.value,'$.owner')||':seal') end seal,
      case when json_valid(r.value) then (select value from settings where key='oauth:user-retire-ref:'||json_extract(r.value,'$.owner')||':manifest') end reference,
      case when json_valid(r.value) then (select value from settings where key=(case json_extract(r.value,'$.incomingProducer.family') when 'writer' then 'oauth:writer:' when 'receipt' then 'oauth:receipt:' when 'refresh-group' then 'oauth:refresh-group:' end)||json_extract(r.value,'$.incomingProducer.owner') and ${REFRESH_PRODUCER_CERTIFICATE_SQL}) end producer,
      case when json_valid(r.value) then (select value from settings where key=(case json_extract(r.value,'$.incomingProducer.family') when 'writer' then 'oauth:writer-ref:' when 'receipt' then 'oauth:receipt-ref:' when 'refresh-group' then 'oauth:refresh-group-ref:' end)||json_extract(r.value,'$.incomingProducer.owner')||':user-retirement:'||json_extract(r.value,'$.owner')) end producerRef
      from settings r where r.key>? and r.key>='oauth:user-retirement:' and r.key<'oauth:user-retirement;' and case when json_valid(r.value) then coalesce(json_extract(r.value,'$.phase') not in ('closing','cleanup-complete','terminal'),1) else 1 end order by r.key limit 1`)
        .bind(from)
        .first<Selected>();
    const row = (await select(after)) ?? (after ? await select("") : null);
    const report: {
      outcome: string;
      complete: false;
      targetComplete: boolean;
      checkpointed: boolean;
      operationFailed: boolean;
      owner?: string;
      error?: unknown;
      errors?: unknown[];
      census?: MaintenanceCensus;
    } = {
      outcome: "empty",
      complete: false,
      targetComplete: false,
      checkpointed: true,
      operationFailed: false,
    };
    let frame: UserRetireFrame | undefined;
    const fail = (error: unknown) => {
      report.outcome = "unknown";
      report.operationFailed = true;
      report.errors = [...(report.errors ?? []), error];
      report.error =
        report.errors.length === 1
          ? error
          : new AggregateError(report.errors, "user_retirement_effects_failed");
    };
    if (row)
      try {
        const root = await parseUserGrantRetirement(row, authority);
        report.owner = root.owner;
        if (root.phase !== "drained" || !root.producerProof || !row.control)
          throw unavailable();
        const control = JSON.parse(row.control);
        if (
          control.v !== 1 ||
          control.generation !== root.generation ||
          control.phase !== "closing" ||
          control.closingPurpose !== "user-retirement" ||
          control.closer !== root.owner ||
          control.producer !== undefined ||
          control.producerKind !== undefined
        )
          throw unavailable();
        const reference = userRetirementReference(root);
        let producer: ReceiptRow | undefined,
          proofSQL = "1",
          proofArgs: unknown[] = [];
        if (root.incomingProducer !== null) {
          if (
            row.producer === null ||
            row.producerRef !== reference?.value ||
            (await digestText(row.producer)) !== root.producerProof.proof
          )
            throw unavailable();
          producer = {
            key: producerRootKey(
              root.incomingProducer.family,
              root.incomingProducer.owner,
            ),
            value: row.producer,
          };
          if (root.incomingProducer.family === "writer") {
            const p = parseTerminalSDKRecord(producer, authority);
            if (
              p.owner !== root.incomingProducer.owner ||
              p.userId !== root.userId ||
              p.userGeneration !== root.generation ||
              !("phase" in root.producerProof) ||
              p.phase !== root.producerProof.phase
            )
              throw unavailable();
          } else if (root.incomingProducer.family === "refresh-group") {
            const p = positiveRefreshProducer(row.producer, authority);
            if (
              p.id !== root.incomingProducer.owner ||
              p.seal?.id !== root.incomingProducer.sealId ||
              p.userId !== root.userId ||
              p.userGeneration !== root.generation ||
              !("phase" in root.producerProof) ||
              root.producerProof.phase !== "drained"
            )
              throw unavailable();
          } else {
            const p = JSON.parse(row.producer) as RecordValue;
            if (
              p.v !== 1 ||
              p.owner !== root.incomingProducer.owner ||
              p.userId !== root.userId ||
              p.userGeneration !== root.generation ||
              p.authority !== authority ||
              !canonicalId(p.clientGeneration) ||
              !canonicalId(p.auditId) ||
              typeof p.clientId !== "string" ||
              !p.clientId ||
              !["committed", "aborted"].includes(p.phase) ||
              !("phase" in root.producerProof) ||
              p.phase !== root.producerProof.phase
            )
              throw unavailable();
            const stable = proofReferences(p, row.producer)[0];
            proofSQL = `(?='aborted' or exists(select 1 from counters c where c.key=? and c.n=1 and (exists(select 1 from audit_events a where a.id=? and a.actor_kind='user' and a.actor_id=? and a.action='agent.grant' and a.target_type='agent_grant' and a.target_id=? and json_extract(a.detail,'$.clientId')=? and json_extract(a.detail,'$.clientName')=?) or exists(select 1 from settings where key=? and value=?))))`;
            proofArgs = [
              p.phase,
              `client:${p.clientId}`,
              p.auditId,
              p.userId,
              p.grantId ?? null,
              p.clientId,
              p.clientName ?? null,
              stable.key,
              stable.value,
            ];
          }
        } else if (
          row.producer !== null ||
          row.producerRef !== null ||
          root.producerProof.family !== "none"
        )
          throw unavailable();
        const h =
          row.header === null ? null : parseUserRetireHeader(row.header, root);
        const ref = userRetireManifestRef(root.owner);
        if (!h) {
          if (row.reference !== null || row.seal !== null) throw unavailable();
          const initial: UserRetireHeader = {
            v: 1,
            family: "user-retirement",
            owner: root.owner,
            userId: root.userId,
            generation: root.generation,
            authority,
            cutoffDigest: root.cutoffDigest,
            phase: "building",
            pages: 0,
            count: 0,
            digest: await digestText(
              JSON.stringify([
                "oa.user-retire.v1",
                root.owner,
                root.userId,
                root.generation,
                authority,
                root.cutoffDigest,
              ]),
            ),
            cursor: null,
            completed: 0,
            effects: 0,
            after: null,
            member: null,
            attempt: null,
          };
          // Fixed frame object is private; its temporary no-header value is
          // never passed into a provider operation or exported as authority.
          frame = {
            env: e,
            root,
            row,
            control: row.control,
            header: initial,
            headerValue: "",
            seal: null,
            producer,
            reference: reference ?? undefined,
            proofSQL,
            proofArgs,
          };
          const guard = userRetireGuard(frame, "bootstrap"),
            value = JSON.stringify(initial);
          await userRetireAuthority(frame);
          const out = await e.DB.batch([
            e.DB.prepare(
              `insert into settings(key,value) select ?,? where ${guard.sql} and not exists(select 1 from settings where key>=? and key<?) and not exists(select 1 from settings where key>=? and key<?) and not exists(select 1 from settings where key>=? and key<? and not(key is ? and value is ?)) and not exists(select 1 from settings where key>=? and key<?)`,
            ).bind(
              userRetireHeaderKey(root.owner),
              value,
              ...guard.args,
              `oauth:user-retire-manifest:${root.owner}:`,
              `oauth:user-retire-manifest:${root.owner};`,
              `oauth:user-retire-proof:${root.owner}:`,
              `oauth:user-retire-proof:${root.owner};`,
              `oauth:user-retire-ref:${root.owner}:`,
              `oauth:user-retire-ref:${root.owner};`,
              userDemandReference(root)?.key ?? null,
              userDemandReference(root)?.value ?? null,
              `oauth:effect:${root.owner}:`,
              `oauth:effect:${root.owner};`,
            ),
            e.DB.prepare(
              "insert into settings(key,value) select ?,? where changes()=1 and exists(select 1 from settings where key=? and value=?)",
            ).bind(ref.key, ref.value, userRetireHeaderKey(root.owner), value),
          ]);
          if (out.every((v) => v.meta.changes === 0))
            throw new UserRetireDeferred();
          if (out.some((v) => v.meta.changes !== 1)) throw unavailable();
          report.outcome = "manifest-initialized";
        } else {
          if (row.reference !== ref.value) throw unavailable();
          frame = {
            env: e,
            root,
            row,
            control: row.control,
            header: h,
            headerValue: row.header as string,
            seal: row.seal,
            producer,
            reference: reference ?? undefined,
            proofSQL,
            proofArgs,
          };
          report.outcome = await advanceUserRetireFrame(frame);
          report.targetComplete = report.outcome === "cleanup-complete";
        }
      } catch (error) {
        if (error instanceof UserRetireDeferred) report.outcome = "pending";
        else fail(error);
      }
    if (frame?.effect?.capture)
      try {
        await drainOAuthEffects(e);
        finishAuthorizationStoreOutcome(e, frame.effect.capture);
        frame.effect.capture = undefined;
      } catch (error) {
        fail(error);
      }
    if (row)
      try {
        const out = await e.DB.prepare(
          "update settings set value=? where key=? and value=?",
        )
          .bind(row.key, cursor, after)
          .run();
        report.checkpointed = out.meta.changes === 1;
      } catch (error) {
        throw Object.assign(
          new AggregateError(
            [...(report.errors ?? []), error],
            "user_retirement_effect_and_cursor_failed",
          ),
          { progress: { ...report, checkpointed: false } },
        );
      }
    const current = maintenanceCensus();
    if (before && current) {
      report.census = { ...current };
      for (const key of Object.keys(current) as (keyof MaintenanceCensus)[])
        report.census[key] -= before[key];
    }
    return report;
  });
}

async function advanceUserRetireFrame(f: UserRetireFrame): Promise<string> {
  const h = f.header,
    guard = userRetireGuard(f),
    api = oauthApi(f.env, true);
  if (h.phase === "building") {
    if (h.pages > 0 && h.cursor === null) {
      const next = { ...h, phase: "members-sealed" as const },
        value = JSON.stringify(next),
        seal = userRetireSeal(next);
      await userRetireAuthority(f);
      const out = await f.env.DB.batch([
        f.env.DB.prepare(
          `update settings set value=? where key=? and value=? and ${guard.sql}`,
        ).bind(
          value,
          userRetireHeaderKey(h.owner),
          f.headerValue,
          ...guard.args,
        ),
        f.env.DB.prepare(
          "insert into settings(key,value) select ?,? where changes()=1 and exists(select 1 from settings where key=? and value=?)",
        ).bind(seal.key, seal.value, userRetireHeaderKey(h.owner), value),
      ]);
      if (out.every((v) => v.meta.changes === 0))
        throw new UserRetireDeferred();
      if (out.some((v) => v.meta.changes !== 1)) throw unavailable();
      return "manifest-sealed";
    }
    if (h.pages >= Number.MAX_SAFE_INTEGER) throw unavailable();
    const page = await api.listUserGrantsPage(
      h.userId,
      h.cursor === null ? undefined : { cursor: h.cursor },
    );
    if (!Array.isArray(page.items) || page.items.length > 2)
      throw unavailable();
    const unique = new Map<string, (typeof page.items)[number]>();
    for (const member of page.items) {
      const prior = unique.get(member.id);
      if (prior && prior.clientId !== member.clientId) throw unavailable();
      unique.set(member.id, member);
    }
    const members = [...unique.values()];
    if (
      members.length > 2 ||
      !Number.isSafeInteger(h.count + members.length) ||
      members.some(
        (m) =>
          !canonicalId(m.id) || typeof m.clientId !== "string" || !m.clientId,
      )
    )
      throw unavailable();
    const entries = JSON.stringify(
      members.map((m) => ({
        key: userRetireMemberPrefix(h.owner) + m.id,
        value: JSON.stringify({
          v: 1,
          owner: h.owner,
          userId: h.userId,
          generation: h.generation,
          authority: h.authority,
          grantId: m.id,
          clientId: m.clientId,
        }),
      })),
    );
    const consistent =
      "not exists(select 1 from json_each(?) j join settings s on s.key=json_extract(j.value,'$.key') where s.value!=json_extract(j.value,'$.value'))";
    const digest = await digestText(
      JSON.stringify([
        "oa.user-retire.page.v1",
        h.digest,
        h.pages,
        h.cursor,
        page.cursor ?? null,
        members.map((m) => ({ grantId: m.id, clientId: m.clientId })),
      ]),
    );
    await userRetireAuthority(f);
    const out = await f.env.DB.batch([
      f.env.DB.prepare(
        `insert into settings(key,value) select json_extract(j.value,'$.key'),json_extract(j.value,'$.value') from json_each(?) j where ${guard.sql} and exists(select 1 from settings where key=? and value=?) and ${consistent} on conflict(key) do nothing`,
      ).bind(
        entries,
        ...guard.args,
        userRetireHeaderKey(h.owner),
        f.headerValue,
        entries,
      ),
      f.env.DB.prepare(
        `update settings set value=json_set(value,'$.pages',?,'$.cursor',json(?),'$.digest',?,'$.count',json_extract(value,'$.count')+changes()) where key=? and value=? and ${guard.sql} and ${consistent} returning value`,
      ).bind(
        h.pages + 1,
        JSON.stringify(page.cursor ?? null),
        digest,
        userRetireHeaderKey(h.owner),
        f.headerValue,
        ...guard.args,
        entries,
      ),
    ]);
    const value = (out[1]?.results[0] as { value?: string } | undefined)?.value;
    if (out.every((v) => v.meta.changes === 0)) throw new UserRetireDeferred();
    if (out[1]?.meta.changes !== 1 || !value) throw unavailable();
    parseUserRetireHeader(value, f.root);
    return "manifest-page";
  }
  if (f.seal !== userRetireSeal(h).value || h.pages < 1 || h.cursor !== null)
    throw unavailable();
  if (h.phase === "executing") {
    if (!h.member || !h.attempt) throw unavailable();
    const key = effectKey(
      h.owner,
      h.member.step === "token-page"
        ? "replacement-token-page"
        : "replacement-grant-delete",
      h.member.grantId,
      h.member.index,
    );
    const value = await f.env.DB.prepare(
      "select value from settings where key=?",
    )
      .bind(key)
      .first<string>("value");
    if (value) {
      const effect = JSON.parse(value) as UserRetireEffect;
      if (
        effect.family !== "user-retirement" ||
        effect.owner !== h.owner ||
        effect.userId !== h.userId ||
        effect.generation !== h.generation ||
        effect.authority !== h.authority ||
        effect.cutoffDigest !== h.cutoffDigest ||
        effect.attempt !== h.attempt
      )
        throw unavailable();
      if (effect.phase === "scan" && effect.kind === "replacement-token-page") {
        const next = JSON.stringify({
          ...h,
          phase: "members-sealed",
          attempt: null,
        });
        await userRetireAuthority(f);
        const out = await f.env.DB.batch([
          f.env.DB.prepare(
            `update settings set value=? where key=? and value=? and ${guard.sql} and exists(select 1 from settings where key=? and value=?)`,
          ).bind(
            next,
            userRetireHeaderKey(h.owner),
            f.headerValue,
            ...guard.args,
            key,
            value,
          ),
          f.env.DB.prepare(
            "delete from settings where key=? and value=? and changes()=1",
          ).bind(key, value),
        ]);
        if (out.every((v) => v.meta.changes === 0))
          throw new UserRetireDeferred();
        if (out.some((v) => v.meta.changes !== 1)) throw unavailable();
        return "scan-fenced";
      }
    }
    return "pending-effect";
  }
  if (h.phase !== "members-sealed" && h.phase !== "complete")
    throw unavailable();
  if (!h.member) {
    const prefix = userRetireMemberPrefix(h.owner);
    const row = await f.env.DB.prepare(
      "select key,value from settings where key>=? and key<? and key>? order by key limit 1",
    )
      .bind(prefix, `${prefix.slice(0, -1)};`, h.after ?? "")
      .first<ReceiptRow>();
    if (row) {
      const m = JSON.parse(row.value) as UserRetireMember;
      if (
        h.phase !== "members-sealed" ||
        Object.keys(m).sort().join(",") !==
          "authority,clientId,generation,grantId,owner,userId,v" ||
        m.v !== 1 ||
        m.owner !== h.owner ||
        m.userId !== h.userId ||
        m.generation !== h.generation ||
        m.authority !== h.authority ||
        !canonicalId(m.grantId) ||
        typeof m.clientId !== "string" ||
        !m.clientId ||
        row.key !== prefix + m.grantId ||
        h.completed >= h.count
      )
        throw unavailable();
      await setUserRetireHeader(f, {
        ...h,
        member: {
          key: row.key,
          grantId: m.grantId,
          step: "token-page",
          index: 0,
          cursor: null,
        },
      });
      return "member";
    }
    if (h.completed !== h.count) throw unavailable();
    const next = { ...h, phase: "complete" as const },
      value = JSON.stringify(next);
    const root = JSON.stringify({
      ...f.root,
      phase: "cleanup-complete",
      cleanup: {
        v: 1,
        count: h.count,
        pages: h.pages,
        digest: h.digest,
        effects: h.effects,
        headerProof: await digestText(value),
      },
    });
    await userRetireAuthority(f);
    const out = await f.env.DB.batch([
      f.env.DB.prepare(
        `update settings set value=? where key=? and value=? and ${guard.sql}`,
      ).bind(value, userRetireHeaderKey(h.owner), f.headerValue, ...guard.args),
      f.env.DB.prepare(
        "update settings set value=? where key=? and value=? and changes()=1 and exists(select 1 from settings where key=? and value=?)",
      ).bind(root, f.row.key, f.row.value, userRetireHeaderKey(h.owner), value),
    ]);
    if (out.every((v) => v.meta.changes === 0)) throw new UserRetireDeferred();
    if (out.some((v) => v.meta.changes !== 1)) throw unavailable();
    return "cleanup-complete";
  }
  const p = h.member;
  if (p.step === "token-page" && p.index >= Number.MAX_SAFE_INTEGER)
    throw unavailable();
  Object.defineProperty(f.env.OAUTH_KV, "oauthAuthorizationEffect", {
    value: (input: unknown) => userRetirementEffect(f, input),
  });
  await api.advanceAuthorizationReplacement({
    stage: p.step,
    userId: h.userId,
    grantId: p.grantId,
    index: p.index,
    cursor: p.cursor,
  });
  if (f.effect || (await drainOAuthEffects(f.env)).uncertain)
    throw unavailable();
  return p.step;
}

async function userRetirementEffect(f: UserRetireFrame, input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw unavailable();
  const v = input as Pick<
      UserRetireEffect,
      | "v"
      | "kind"
      | "grantId"
      | "index"
      | "tokenIds"
      | "cursor"
      | "nextCursor"
      | "phase"
    >,
    p = f.header.member;
  if (
    !p ||
    Object.keys(v).sort().join(",") !==
      "cursor,grantId,index,kind,nextCursor,phase,tokenIds,v" ||
    v.v !== 1 ||
    !["scan", "pending", "definite"].includes(v.phase) ||
    !["replacement-token-page", "replacement-grant-delete"].includes(v.kind) ||
    v.grantId !== p.grantId ||
    v.index !== p.index ||
    !Number.isSafeInteger(v.index) ||
    v.index < 0 ||
    v.cursor !== p.cursor ||
    !Array.isArray(v.tokenIds) ||
    v.tokenIds.length > 2 ||
    !v.tokenIds.every(canonicalId) ||
    new Set(v.tokenIds).size !== v.tokenIds.length ||
    (v.cursor !== null && typeof v.cursor !== "string") ||
    (v.nextCursor !== null && typeof v.nextCursor !== "string") ||
    v.kind !==
      (p.step === "token-page"
        ? "replacement-token-page"
        : "replacement-grant-delete") ||
    (v.kind === "replacement-grant-delete" &&
      (v.cursor !== null ||
        v.nextCursor !== null ||
        v.tokenIds.length !== 0 ||
        v.phase === "scan"))
  )
    throw unavailable();
  await userRetireAuthority(f);
  const guard = userRetireGuard(f),
    key = effectKey(f.root.owner, v.kind, p.grantId, p.index);
  if (!f.effect) {
    if (
      f.header.phase !== "members-sealed" ||
      v.phase === "definite" ||
      f.header.effects >= Number.MAX_SAFE_INTEGER
    )
      throw unavailable();
    const attempt = newId(),
      next = { ...f.header, phase: "executing" as const, attempt },
      value = JSON.stringify(next);
    const record: UserRetireEffect = {
      ...v,
      v: 1,
      family: "user-retirement",
      owner: f.root.owner,
      userId: f.root.userId,
      generation: f.root.generation,
      authority: f.root.authority,
      cutoffDigest: f.root.cutoffDigest,
      attempt,
    };
    const serialized = JSON.stringify(record);
    const out = await f.env.DB.batch([
      f.env.DB.prepare(
        `update settings set value=? where key=? and value=? and ${guard.sql} and exists(select 1 from settings where key=? and value=?)`,
      ).bind(
        value,
        userRetireHeaderKey(f.root.owner),
        f.headerValue,
        ...guard.args,
        userRetireSeal(f.header).key,
        f.seal,
      ),
      f.env.DB.prepare(
        "insert into settings(key,value) select ?,? where changes()=1 and exists(select 1 from settings where key=? and value=?)",
      ).bind(key, serialized, userRetireHeaderKey(f.root.owner), value),
    ]);
    if (out.every((v) => v.meta.changes === 0)) throw new UserRetireDeferred();
    if (out.some((v) => v.meta.changes !== 1)) throw unavailable();
    f.header = next;
    f.headerValue = value;
    f.effect = { key, value: serialized, record };
  } else if (v.phase === "pending") {
    if (
      f.effect.key !== key ||
      f.effect.record.phase !== "scan" ||
      v.kind !== "replacement-token-page"
    )
      throw unavailable();
    const record = { ...f.effect.record, ...v },
      value = JSON.stringify(record);
    const out = await f.env.DB.prepare(
      `update settings set value=? where key=? and value=? and ${guard.sql} and exists(select 1 from settings where key=? and value=?)`,
    )
      .bind(
        value,
        key,
        f.effect.value,
        ...guard.args,
        userRetireHeaderKey(f.root.owner),
        f.headerValue,
      )
      .run();
    if (out.meta.changes === 0) throw new UserRetireDeferred();
    if (out.meta.changes !== 1) throw unavailable();
    f.effect.record = record;
    f.effect.value = value;
  }
  const active = f.effect;
  if (!active || active.key !== key) throw unavailable();
  if (v.phase === "scan") return;
  if (v.phase === "pending") {
    active.capture = captureAuthorizationStoreOutcome(f.env, {
      owner: f.root.owner,
      effectId: key,
      kind: v.kind,
      userId: f.root.userId,
      grantId: p.grantId,
      tokenIds: [...v.tokenIds],
      deleteProof: {
        family: "user-retirement",
        root: f.row,
        effect: active.value,
      },
    });
    return;
  }
  if (
    active.record.phase !== "pending" ||
    !active.capture ||
    JSON.stringify({ ...active.record, phase: "definite" }) !==
      JSON.stringify({ ...active.record, ...v })
  )
    throw unavailable();
  if ((await drainOAuthEffects(f.env)).uncertain) throw unavailable();
  const outcome = finishAuthorizationStoreOutcome(f.env, active.capture);
  active.capture = undefined;
  if (
    outcome.method !== "settled" ||
    (outcome.authoritative !== "applied" &&
      !(
        v.kind === "replacement-token-page" &&
        v.tokenIds.length === 0 &&
        outcome.authoritative === "not-required"
      ))
  )
    throw unavailable();
  const definite = JSON.stringify({
    ...active.record,
    phase: "definite",
    outcome,
  });
  const next: UserRetireHeader = {
    ...f.header,
    phase: "members-sealed",
    attempt: null,
    effects: f.header.effects + 1,
    member:
      v.kind === "replacement-token-page"
        ? {
            ...p,
            step: v.nextCursor === null ? "grant-delete" : "token-page",
            index: v.nextCursor === null ? p.index : p.index + 1,
            cursor: v.nextCursor,
          }
        : null,
    ...(v.kind === "replacement-grant-delete"
      ? { completed: f.header.completed + 1, after: p.key }
      : {}),
  };
  const value = JSON.stringify(next);
  const out = await f.env.DB.batch([
    f.env.DB.prepare(
      `update settings set value=? where key=? and value=? and ${guard.sql} and exists(select 1 from settings where key=? and value=?)`,
    ).bind(
      definite,
      key,
      active.value,
      ...guard.args,
      userRetireHeaderKey(f.root.owner),
      f.headerValue,
    ),
    f.env.DB.prepare(
      "update settings set value=? where key=? and value=? and changes()=1 and exists(select 1 from settings where key=? and value=?)",
    ).bind(
      value,
      userRetireHeaderKey(f.root.owner),
      f.headerValue,
      key,
      definite,
    ),
  ]);
  if (out.some((v) => v.meta.changes !== 1)) throw unavailable();
  f.header = next;
  f.headerValue = value;
  f.effect = undefined;
}

/** A positive canonical checkpoint survives root-last collection. No secret/reply. */
type UserCleanupCheckpoint = {
  v: 1;
  kind: "user-grants";
  userId: string;
  owner: string;
  generation: string;
  authority: string;
  purpose: UserGrantRetirementPurpose;
  cutoffDigest: string;
  epoch: number;
  proof: string;
};
function userCleanupCheckpoint(
  r: UserGrantRetirementRoot,
): UserCleanupCheckpoint {
  if (!r.terminal || r.phase !== "terminal") throw unavailable();
  return {
    v: 1,
    kind: "user-grants",
    userId: r.userId,
    owner: r.owner,
    generation: r.generation,
    authority: r.authority,
    purpose: r.purpose,
    cutoffDigest: r.cutoffDigest,
    epoch: r.cutoff.epoch,
    proof: r.terminal.proof,
  };
}
function parseUserCleanupCheckpoint(
  value: unknown,
  userId: string,
  authority: string,
): UserCleanupCheckpoint {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw unavailable();
  const c = value as UserCleanupCheckpoint;
  if (
    Object.keys(c).sort().join(",") !==
      "authority,cutoffDigest,epoch,generation,kind,owner,proof,purpose,userId,v" ||
    c.v !== 1 ||
    c.kind !== "user-grants" ||
    c.userId !== userId ||
    c.authority !== authority ||
    !canonicalId(c.generation) ||
    ![
      "status",
      "role-guest",
      "erase",
      "guest-lapse",
      "directory",
      "outbox",
      "identity-reset",
    ].includes(c.purpose) ||
    !Number.isSafeInteger(c.epoch) ||
    c.epoch < 0 ||
    ![c.owner, c.cutoffDigest, c.proof].every(
      (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v),
    )
  )
    throw unavailable();
  return c;
}
type UserTerminalMetadata = {
  root: string | null;
  lineage: string | null;
  demandRef: string | null;
  control: string | null;
  header: string | null;
  seal: string | null;
  reference: string | null;
  producer: string | null;
  producerRef: string | null;
  effect: string | null;
  effectMember: string | null;
  member: string | null;
  memberGrant: string | null;
  memberToken: string | null;
  extraGrant: number;
  foreignRefs: number;
  foreignProofs: number;
  unknownManifest: number;
};
function userTerminalKeys(r: UserGrantRetirementRoot) {
  const mp = `oauth:user-retire-manifest:${r.owner}:`,
    members = userRetireMemberPrefix(r.owner),
    effects = `oauth:effect:${r.owner}:`,
    refs = `oauth:user-retire-ref:${r.owner}:`,
    proofs = `oauth:user-retire-proof:${r.owner}:`;
  const incoming = r.incomingProducer;
  return {
    owner: r.owner,
    userId: r.userId,
    generation: r.generation,
    authority: r.authority,
    cutoffDigest: r.cutoffDigest,
    root: userRetirementKey(r.owner),
    control: controlKey("user", r.userId),
    header: userRetireHeaderKey(r.owner),
    seal: `${proofs}seal`,
    reference: userRetireManifestRef(r.owner).key,
    referenceValue: userRetireManifestRef(r.owner).value,
    producer:
      incoming === null
        ? null
        : producerRootKey(incoming.family, incoming.owner),
    producerRef: userRetirementReference(r)?.key ?? null,
    lineage: cleanupLineageKey(r),
    effectAfter:
      r.phase === "cleanup-complete" && r.verification?.phase === "effects"
        ? (r.verification.after ?? "")
        : "",
    memberAfter:
      r.phase === "cleanup-complete" && r.verification?.phase === "members"
        ? (r.verification.after ?? "")
        : "",
    mp,
    mpEnd: `oauth:user-retire-manifest:${r.owner};`,
    members,
    membersEnd: `oauth:user-retire-manifest:${r.owner}:member;`,
    effects,
    effectsEnd: `oauth:effect:${r.owner};`,
    demandRef: userDemandReference(r)?.key ?? null,
    demandRefValue: userDemandReference(r)?.value ?? null,
    refs,
    refsEnd: `oauth:user-retire-ref:${r.owner};`,
    proofs,
    proofsEnd: `oauth:user-retire-proof:${r.owner};`,
  };
}
/** Fixed next-record/PK reads only. Even terminal verification has no full count/JSON aggregate. */
async function readUserTerminalMetadata(
  e: OAuthEnv,
  r: UserGrantRetirementRoot,
) {
  const k = userTerminalKeys(r);
  const out = await e.DB.prepare(`with input as(select json(?) f),
    nextEffect as(select key,value from settings,input where key>=json_extract(f,'$.effects') and key<json_extract(f,'$.effectsEnd') and key>json_extract(f,'$.effectAfter') order by key limit 1),
    nextMember as(select key,value from settings,input where key>=json_extract(f,'$.members') and key<json_extract(f,'$.membersEnd') and key>json_extract(f,'$.memberAfter') order by key limit 1),
    grantProof as(select s.key,s.value from settings s,nextMember m,input where json_valid(m.value) and s.key>=json_extract(f,'$.effects')||'replacement-grant-delete:'||json_extract(m.value,'$.grantId')||':' and s.key<json_extract(f,'$.effects')||'replacement-grant-delete:'||json_extract(m.value,'$.grantId')||';' order by s.key limit 2)
    select
    (select value from settings where key=json_extract(f,'$.root')) root,
    (select value from settings where key=json_extract(f,'$.control')) control,
    (select value from settings where key=json_extract(f,'$.header')) header,
    (select value from settings where key=json_extract(f,'$.seal')) seal,
    (select value from settings where key=json_extract(f,'$.reference')) reference,
    (select value from settings where key=json_extract(f,'$.producer') and ${REFRESH_PRODUCER_CERTIFICATE_SQL}) producer,
    (select value from settings where key=json_extract(f,'$.producerRef')) producerRef,
    (select value from settings where key=json_extract(f,'$.demandRef')) demandRef,
    (select value from settings where key=json_extract(f,'$.lineage')) lineage,
    (select json_object('key',key,'value',value) from nextEffect) effect,
    (select s.value from settings s,nextEffect t where s.key=json_extract(f,'$.members')||case when json_valid(t.value) then json_extract(t.value,'$.grantId') end) effectMember,
    (select json_object('key',key,'value',value) from nextMember) member,
    (select json_object('key',key,'value',value) from grantProof order by key limit 1) memberGrant,
    (select json_object('key',s.key,'value',s.value) from settings s,nextMember m where s.key=json_extract(f,'$.effects')||'replacement-token-page:'||case when json_valid(m.value) then json_extract(m.value,'$.grantId') end||':0000000000000000') memberToken,
    exists(select 1 from grantProof limit 1 offset 1) extraGrant,
    exists(select 1 from settings where key>=json_extract(f,'$.refs') and key<json_extract(f,'$.refsEnd') and not((key=json_extract(f,'$.reference') and value=json_extract(f,'$.referenceValue')) or (key is json_extract(f,'$.demandRef') and value is json_extract(f,'$.demandRefValue')))) foreignRefs,
    exists(select 1 from settings where key>=json_extract(f,'$.proofs') and key<json_extract(f,'$.proofsEnd') and key<>json_extract(f,'$.seal')) foreignProofs,
    (exists(select 1 from settings where key>=json_extract(f,'$.mp') and key<json_extract(f,'$.header')) or exists(select 1 from settings where key>json_extract(f,'$.header') and key<json_extract(f,'$.members')) or exists(select 1 from settings where key>=json_extract(f,'$.membersEnd') and key<json_extract(f,'$.mpEnd'))) unknownManifest
    from input`)
    .bind(JSON.stringify(k))
    .first<UserTerminalMetadata>();
  if (!out) throw unavailable();
  return out;
}
/** Exact snapshots plus known-namespace exclusion make late consumers win or defer GC. */
function userTerminalGuard(
  row: ReceiptRow,
  r: UserGrantRetirementRoot,
  m: UserTerminalMetadata,
) {
  const k = userTerminalKeys(r);
  const snapshots = [
    { key: k.control, value: m.control },
    { key: k.header, value: m.header },
    { key: k.seal, value: m.seal },
    { key: k.reference, value: m.reference },
    { key: k.demandRef, value: m.demandRef },
    { key: k.lineage, value: m.lineage },
  ];
  return {
    sql: `exists(select 1 from settings where key=? and value=?) and ${snapshots.map(() => "((? is null and not exists(select 1 from settings where key=?)) or exists(select 1 from settings where key=? and value=?))").join(" and ")}
    and not exists(select 1 from settings where key>=? and key<? and not((key=? and value is ?) or (key is ? and value is ?)))
    and not exists(select 1 from settings where key>=? and key<? and key<>?)
    and not exists(select 1 from settings where key>=? and key<?)
    and not exists(select 1 from settings where key>? and key<?)
    and not exists(select 1 from settings where key>=? and key<?)
    and not exists(select 1 from settings where key>='oauth:receipt:' and key<'oauth:receipt;' and case when json_valid(value) then json_extract(value,'$.userId')=? and json_extract(value,'$.userGeneration')=? and coalesce(json_extract(value,'$.phase') not in ('committed','aborted'),1) else 1 end)
    and not exists(select 1 from settings where key>='oauth:writer:' and key<'oauth:writer;' and case when json_valid(value) then json_extract(value,'$.userId')=? and json_extract(value,'$.userGeneration')=? and coalesce(json_extract(value,'$.phase') not in ('committed','aborted','interrupted'),1) else 1 end)
`,
    args: [
      row.key,
      row.value,
      ...snapshots.flatMap((x) => [x.value, x.key, x.key, x.value]),
      k.refs,
      k.refsEnd,
      k.reference,
      m.reference,
      k.demandRef,
      k.demandRefValue,
      k.proofs,
      k.proofsEnd,
      k.seal,
      k.mp,
      k.header,
      k.header,
      k.members,
      k.membersEnd,
      k.mpEnd,
      r.userId,
      r.generation,
      r.userId,
      r.generation,
    ],
  };
}
/** Unknown control fields may carry a future owner/reference: retain them. */
function assertKnownUserControl(c: Record<string, unknown>, userId: string) {
  if (
    !c ||
    Object.keys(c).some(
      (k) =>
        ![
          "v",
          "generation",
          "phase",
          "legacyAllowed",
          "producer",
          "producerKind",
          "closer",
          "closingPurpose",
          "userCleanup",
        ].includes(k),
    ) ||
    c.v !== 1 ||
    !canonicalId(c.generation) ||
    !["open", "closing", "retired"].includes(c.phase as string) ||
    (c.legacyAllowed !== undefined && typeof c.legacyAllowed !== "boolean") ||
    (c.producer !== undefined && !canonicalId(c.producer)) ||
    (c.producerKind !== undefined &&
      (c.producer === undefined ||
        (c.producerKind !== "writer" && c.producerKind !== "refresh-group"))) ||
    (c.phase === "closing"
      ? !canonicalId(c.closer) ||
        ![
          "replacement",
          "retirement",
          "sdk-recovery",
          "refresh-invalidation",
          "user-retirement",
        ].includes(c.closingPurpose as string)
      : c.closer !== undefined || c.closingPurpose !== undefined) ||
    (c.phase === "retired" &&
      (c.legacyAllowed !== false || c.producer !== undefined))
  )
    throw unavailable();
  if (Object.hasOwn(c, "userCleanup")) {
    const old = c.userCleanup as UserCleanupCheckpoint | undefined;
    if (!old || typeof old.authority !== "string" || !old.authority)
      throw unavailable();
    // Structure only; reopen separately requires the CURRENT authority.
    parseUserCleanupCheckpoint(old, userId, old.authority);
  }
}
function closedUserRetirementControl(
  r: UserGrantRetirementRoot,
  value: string | null,
) {
  if (value === null) throw unavailable();
  const c = JSON.parse(value);
  assertKnownUserControl(c, r.userId);
  if (
    c.v !== 1 ||
    c.phase !== "closing" ||
    c.generation !== r.generation ||
    c.closingPurpose !== "user-retirement" ||
    c.closer !== r.owner ||
    c.producer !== undefined ||
    c.producerKind !== undefined
  )
    throw unavailable();
  return c;
}
async function completeUserSnapshot(
  r: UserGrantRetirementRoot,
  m: UserTerminalMetadata,
) {
  if (
    !r.cleanup ||
    m.header === null ||
    m.seal === null ||
    m.reference !== userRetireManifestRef(r.owner).value ||
    m.foreignRefs ||
    m.foreignProofs ||
    m.unknownManifest
  )
    throw unavailable();
  const h = parseUserRetireHeader(m.header, r);
  if (
    h.phase !== "complete" ||
    h.completed !== h.count ||
    h.count !== r.cleanup.count ||
    h.pages !== r.cleanup.pages ||
    h.digest !== r.cleanup.digest ||
    h.effects !== r.cleanup.effects ||
    h.member !== null ||
    h.attempt !== null ||
    h.cursor !== null ||
    (await digestText(m.header)) !== r.cleanup.headerProof ||
    m.seal !== userRetireSeal(h).value
  )
    throw unavailable();
}
function positiveUserMember(r: UserGrantRetirementRoot, row: ReceiptRow) {
  const x = JSON.parse(row.value) as UserRetireMember;
  if (
    Object.keys(x).sort().join(",") !==
      "authority,clientId,generation,grantId,owner,userId,v" ||
    x.v !== 1 ||
    x.owner !== r.owner ||
    x.userId !== r.userId ||
    x.generation !== r.generation ||
    x.authority !== r.authority ||
    !canonicalId(x.grantId) ||
    row.key !== userRetireMemberPrefix(r.owner) + x.grantId ||
    typeof x.clientId !== "string" ||
    !x.clientId
  )
    throw unavailable();
  return x;
}
function positiveUserEffect(r: UserGrantRetirementRoot, row: ReceiptRow) {
  const x = JSON.parse(row.value) as UserRetireEffect,
    o = x.outcome;
  if (
    Object.keys(x).sort().join(",") !==
      "attempt,authority,cursor,cutoffDigest,family,generation,grantId,index,kind,nextCursor,outcome,owner,phase,tokenIds,userId,v" ||
    x.v !== 1 ||
    x.family !== "user-retirement" ||
    x.owner !== r.owner ||
    x.userId !== r.userId ||
    x.generation !== r.generation ||
    x.authority !== r.authority ||
    x.cutoffDigest !== r.cutoffDigest ||
    x.phase !== "definite" ||
    !canonicalId(x.grantId) ||
    !canonicalId(x.attempt) ||
    !["replacement-token-page", "replacement-grant-delete"].includes(x.kind) ||
    !Number.isSafeInteger(x.index) ||
    x.index < 0 ||
    row.key !== effectKey(r.owner, x.kind, x.grantId, x.index) ||
    !Array.isArray(x.tokenIds) ||
    x.tokenIds.length > 2 ||
    !x.tokenIds.every(canonicalId) ||
    new Set(x.tokenIds).size !== x.tokenIds.length ||
    (x.cursor !== null && typeof x.cursor !== "string") ||
    (x.nextCursor !== null && typeof x.nextCursor !== "string") ||
    (x.kind === "replacement-grant-delete" &&
      (x.tokenIds.length !== 0 ||
        x.cursor !== null ||
        x.nextCursor !== null)) ||
    !o ||
    Object.keys(o).sort().join(",") !==
      "authoritative,effectId,method,owner,v" ||
    o.v !== 1 ||
    o.owner !== r.owner ||
    o.effectId !== row.key ||
    o.method !== "settled" ||
    !(
      o.authoritative === "applied" ||
      (x.kind === "replacement-token-page" &&
        x.tokenIds.length === 0 &&
        o.authoritative === "not-required")
    )
  )
    throw unavailable();
  return x;
}
async function advanceUserTerminalVerification(
  r: UserGrantRetirementRoot,
  m: UserTerminalMetadata,
) {
  if (!r.cleanup) throw unavailable();
  const old = r.verification;
  if (!old)
    return {
      v: 1 as const,
      phase: "effects" as const,
      after: null,
      effects: 0,
      members: 0,
      proof: await digestText(
        JSON.stringify([
          "oa.user-verified.v1",
          r,
          m.header,
          m.seal,
          m.reference,
        ]),
      ),
    };
  if (old.phase === "effects") {
    if (m.effect !== null) {
      const child = JSON.parse(m.effect) as ReceiptRow,
        x = positiveUserEffect(r, child);
      if (
        old.effects >= r.cleanup.effects ||
        m.effectMember === null ||
        child.key <= (old.after ?? "")
      )
        throw unavailable();
      positiveUserMember(r, {
        key: userRetireMemberPrefix(r.owner) + x.grantId,
        value: m.effectMember,
      });
      return {
        ...old,
        after: child.key,
        effects: old.effects + 1,
        proof: await digestText(
          JSON.stringify([old.proof, child.key, child.value, m.effectMember]),
        ),
      };
    }
    if (old.effects !== r.cleanup.effects) throw unavailable();
    return { ...old, phase: "members" as const, after: null };
  }
  if (old.phase === "members") {
    if (m.member !== null) {
      const child = JSON.parse(m.member) as ReceiptRow,
        x = positiveUserMember(r, child);
      if (
        old.members >= r.cleanup.count ||
        m.memberGrant === null ||
        m.memberToken === null ||
        m.extraGrant ||
        child.key <= (old.after ?? "")
      )
        throw unavailable();
      const grant = JSON.parse(m.memberGrant) as ReceiptRow,
        token = JSON.parse(m.memberToken) as ReceiptRow,
        g = positiveUserEffect(r, grant),
        t = positiveUserEffect(r, token);
      if (
        g.kind !== "replacement-grant-delete" ||
        t.kind !== "replacement-token-page" ||
        t.index !== 0 ||
        t.cursor !== null ||
        g.grantId !== x.grantId ||
        t.grantId !== x.grantId
      )
        throw unavailable();
      return {
        ...old,
        after: child.key,
        members: old.members + 1,
        proof: await digestText(
          JSON.stringify([
            old.proof,
            child.key,
            child.value,
            grant.value,
            token.value,
          ]),
        ),
      };
    }
    if (old.members !== r.cleanup.count) throw unavailable();
    return { ...old, phase: "complete" as const, after: null };
  }
  return old;
}
/** Retained original producer, never a new invocation's tracker or KV absence. */
async function userTerminalProducer(
  env: OAuthEnv,
  r: UserGrantRetirementRoot,
  m: UserTerminalMetadata,
) {
  const incoming = r.incomingProducer;
  if (incoming === null) {
    if (
      m.producer !== null ||
      m.producerRef !== null ||
      r.producerProof?.family !== "none"
    )
      throw unavailable();
    return { sql: "1", args: [] as unknown[] };
  }
  const reference = userRetirementReference(r);
  if (
    !reference ||
    m.producer === null ||
    m.producerRef !== reference.value ||
    !r.producerProof ||
    !("phase" in r.producerProof) ||
    (await digestText(m.producer)) !== r.producerProof.proof
  )
    throw unavailable();
  const key = producerRootKey(incoming.family, incoming.owner);
  const group =
    incoming.family === "refresh-group"
      ? positiveRefreshProducer(m.producer, r.authority)
      : null;
  if (
    group &&
    (group.id !== incoming.owner ||
      incoming.family !== "refresh-group" ||
      group.seal?.id !== incoming.sealId)
  )
    throw unavailable();
  const p = group
    ? {
        v: 1,
        owner: group.id,
        userId: group.userId,
        userGeneration: group.userGeneration,
        authority: group.authority,
        phase: group.phase,
        clientId: group.clientId,
        clientGeneration: group.clientGeneration,
      }
    : incoming.family === "writer"
      ? parseTerminalSDKRecord({ key, value: m.producer }, r.authority)
      : (JSON.parse(m.producer) as RecordValue);
  if (
    p.v !== 1 ||
    p.owner !== incoming.owner ||
    p.userId !== r.userId ||
    p.userGeneration !== r.generation ||
    p.authority !== r.authority ||
    p.phase !== r.producerProof.phase ||
    typeof p.clientId !== "string" ||
    !p.clientId ||
    !canonicalId(p.clientGeneration)
  )
    throw unavailable();
  const clientKey = controlKey("client", p.clientId);
  const clientControl = await env.DB.prepare(
    "select value from settings where key=?",
  )
    .bind(clientKey)
    .first<string>("value");
  if (clientControl === null) throw unavailable();
  const cc = JSON.parse(clientControl);
  if (
    cc.v !== 1 ||
    !canonicalId(cc.generation) ||
    !["open", "closing", "retired"].includes(cc.phase) ||
    cc.producer === incoming.owner ||
    cc.closer === incoming.owner
  )
    throw unavailable();
  let proofSQL = "1",
    proofArgs: unknown[] = [];
  if (incoming.family === "receipt") {
    const receipt = p as RecordValue;
    if (
      !["committed", "aborted"].includes(receipt.phase) ||
      !canonicalId(receipt.auditId)
    )
      throw unavailable();
    const stable = proofReferences(receipt, m.producer)[0];
    proofSQL = `(?='aborted' or exists(select 1 from counters c where c.key=? and c.n=1 and (exists(select 1 from audit_events a where a.id=? and a.actor_kind='user' and a.actor_id=? and a.action='agent.grant' and a.target_type='agent_grant' and a.target_id=? and json_extract(a.detail,'$.clientId')=? and json_extract(a.detail,'$.clientName')=?) or exists(select 1 from settings where key=? and value=?))))`;
    proofArgs = [
      receipt.phase,
      `client:${receipt.clientId}`,
      receipt.auditId,
      receipt.userId,
      receipt.grantId ?? null,
      receipt.clientId,
      receipt.clientName ?? null,
      stable.key,
      stable.value,
    ];
  }
  return {
    sql: `exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?) and ${proofSQL}`,
    args: [
      key,
      m.producer,
      reference.key,
      reference.value,
      clientKey,
      clientControl,
      ...proofArgs,
    ],
  };
}

/** Positive terminal proof and exact two-family handoff are separate fixed frames. */
export async function advanceUserGrantTerminal(env: Env) {
  return runUserRetirementTerminalFrame(env, "terminal");
}
/** Only finite recorded children; never KV/token replay or prefix purge. */
export async function collectTerminalUserGrantRetirement(env: Env) {
  return runUserRetirementTerminalFrame(env, "gc");
}
async function runUserRetirementTerminalFrame(
  env: Env,
  stage: "terminal" | "gc",
) {
  assertRawAuthorizationBindings(env);
  if (!maintenanceCensus()) throw unavailable();
  // GC: cold authority9 + fair cursor10 + fixed metadata3 + fresh authority3
  // + max3 batch members + cursor/error1 =29, hold30. Terminal additionally
  // reads the exact canonical encoded client control (retry3): source32/hold33.
  // No SQL outside the full selected stage reservation.
  return maintenanceUnit(
    env,
    stage === "terminal" ? 33 : 30,
    async (reserved) => {
      const before = maintenanceCensus(),
        e = oauthEnv(reserved),
        authority = (await oauthStoreAuthority(e)).authority;
      const cursor = `oauth:receipt-maintenance:user-${stage}-cursor`;
      await e.DB.prepare(INIT_CONTROL).bind(cursor, "").run();
      const after = await e.DB.prepare("select value from settings where key=?")
        .bind(cursor)
        .first<string>("value");
      if (
        after === null ||
        (after && !after.startsWith("oauth:user-retirement:"))
      )
        throw unavailable();
      const select = (from: string) =>
        e.DB.prepare(
          `select key,value from settings where key>? and key>='oauth:user-retirement:' and key<'oauth:user-retirement;' and case when json_valid(value) then ${stage === "terminal" ? "(json_extract(value,'$.phase')='cleanup-complete' or (json_extract(value,'$.phase')='terminal' and coalesce(json_extract(value,'$.parentHandoff.state'),'')<>'released'))" : "json_extract(value,'$.phase')='terminal' and json_extract(value,'$.parentHandoff.state')='released'"} else 1 end order by key limit 1`,
        )
          .bind(from)
          .first<ReceiptRow>();
      const row = (await select(after)) ?? (after ? await select("") : null);
      const report: {
        outcome: string;
        complete: false;
        checkpointed: boolean;
        operationFailed: boolean;
        owner?: string;
        error?: unknown;
        errors?: unknown[];
        census?: MaintenanceCensus;
      } = {
        outcome: "empty",
        complete: false,
        checkpointed: true,
        operationFailed: false,
      };
      if (row)
        terminalFrame: try {
          const encoded = JSON.parse(row.value);
          const historical =
            stage === "gc" &&
            typeof encoded?.authority === "string" &&
            encoded.authority !== authority;
          if (
            historical &&
            !oauthCleanupCopySuccessor(encoded.authority, authority)
          )
            throw unavailable();
          const r = await parseUserGrantRetirement(
              row,
              historical ? encoded.authority : authority,
            ),
            m = await readUserTerminalMetadata(e, r);
          report.owner = r.owner;
          report.outcome = "retained";
          if (m.root !== row.value) break terminalFrame;
          const guard = userTerminalGuard(row, r, m);
          let writes: D1PreparedStatement[] = [];
          if (stage === "terminal") {
            closedUserRetirementControl(r, m.control);
            await completeUserSnapshot(r, m);
            const producer = await userTerminalProducer(e, r, m);
            if (
              r.phase === "cleanup-complete" &&
              r.parentHandoff.state === "pending"
            ) {
              if (r.verification?.phase !== "complete") {
                const verification = await advanceUserTerminalVerification(
                  r,
                  m,
                );
                writes = [
                  e.DB.prepare(
                    `update settings set value=? where key=? and value=? and ${guard.sql} and ${producer.sql}`,
                  ).bind(
                    JSON.stringify({ ...r, verification }),
                    row.key,
                    row.value,
                    ...guard.args,
                    ...producer.args,
                  ),
                ];
                report.outcome = "terminal-verifying";
              } else {
                const next: UserGrantRetirementRoot = {
                  ...r,
                  phase: "terminal",
                  terminal: {
                    v: 1,
                    proof: await digestText(
                      JSON.stringify([
                        "oa.user-terminal.v1",
                        row.value,
                        m.header,
                        m.seal,
                        m.reference,
                        r.verification.proof,
                      ]),
                    ),
                  },
                };
                writes = [
                  e.DB.prepare(
                    `update settings set value=? where key=? and value=? and ${guard.sql} and ${producer.sql}`,
                  ).bind(
                    JSON.stringify(next),
                    row.key,
                    row.value,
                    ...guard.args,
                    ...producer.args,
                  ),
                ];
                report.outcome = "terminal-checkpointed";
              }
            } else if (
              r.phase === "terminal" &&
              r.terminal &&
              r.parentHandoff.state === "pending"
            ) {
              const next = JSON.stringify({
                ...r,
                parentHandoff: { state: "released", proof: r.terminal.proof },
              });
              const checkpoint = userCleanupCheckpoint(r),
                control = JSON.stringify({
                  v: 1,
                  generation: r.generation,
                  phase: "retired",
                  legacyAllowed: false,
                  userCleanup: checkpoint,
                });
              writes = [
                e.DB.prepare(
                  `update settings set value=? where key=? and value=? and ${guard.sql} and ${producer.sql}`,
                ).bind(
                  next,
                  row.key,
                  row.value,
                  ...guard.args,
                  ...producer.args,
                ),
                e.DB.prepare(
                  "update settings set value=? where key=? and value=? and changes()=1 and exists(select 1 from settings where key=? and value=?)",
                ).bind(
                  control,
                  controlKey("user", r.userId),
                  m.control,
                  row.key,
                  next,
                ),
              ];
              const ref = userRetirementReference(r);
              if (ref)
                writes.push(
                  e.DB.prepare(
                    "delete from settings where key=? and value=? and changes()=1 and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)",
                  ).bind(
                    ref.key,
                    ref.value,
                    row.key,
                    next,
                    controlKey("user", r.userId),
                    control,
                  ),
                );
              report.outcome = "handoff-released";
            }
          } else {
            const gc = await userTerminalCollection(e, row, r, m, guard);
            writes = gc.writes;
            report.outcome = gc.outcome;
          }
          if (writes.length) {
            if ((await oauthStoreAuthority(e)).authority !== authority)
              throw unavailable();
            const out = await e.DB.batch(writes);
            if (out.every((v) => v.meta.changes === 0))
              report.outcome = "retained";
            else if (out.some((v) => v.meta.changes !== 1)) throw unavailable();
          }
        } catch (error) {
          report.outcome = "pending-error";
          report.operationFailed = true;
          report.error = error;
          report.errors = [error];
        }
      if (row)
        try {
          const out = await e.DB.prepare(
            "update settings set value=? where key=? and value=?",
          )
            .bind(row.key, cursor, after)
            .run();
          report.checkpointed = out.meta.changes === 1;
        } catch (error) {
          throw Object.assign(
            new AggregateError(
              [...(report.errors ?? []), error],
              "user_terminal_and_cursor_failed",
            ),
            { progress: { ...report, checkpointed: false } },
          );
        }
      const now = maintenanceCensus();
      if (before && now) {
        report.census = { ...now };
        for (const key of Object.keys(now) as (keyof MaintenanceCensus)[])
          report.census[key] -= before[key];
      }
      return report;
    },
  );
}

async function userTerminalCollection(
  e: OAuthEnv,
  row: ReceiptRow,
  r: UserGrantRetirementRoot,
  m: UserTerminalMetadata,
  guard: ReturnType<typeof userTerminalGuard>,
) {
  const none = { writes: [] as D1PreparedStatement[], outcome: "retained" };
  if (
    r.phase !== "terminal" ||
    !r.terminal ||
    !r.cleanup ||
    r.parentHandoff.state !== "released" ||
    r.parentHandoff.proof !== r.terminal.proof ||
    m.control === null ||
    m.demandRef !== null ||
    m.foreignRefs ||
    m.foreignProofs ||
    m.unknownManifest ||
    m.producerRef !== null
  )
    return none;
  const control = JSON.parse(m.control),
    cp = userCleanupCheckpoint(r);
  assertKnownUserControl(control, r.userId);
  if (
    control.v !== 1 ||
    !canonicalId(control.generation) ||
    !["open", "closing", "retired"].includes(control.phase) ||
    control.legacyAllowed !== false ||
    control.producer === r.owner ||
    control.closer === r.owner ||
    (r.incomingProducer &&
      (control.producer === r.incomingProducer.owner ||
        control.closer === r.incomingProducer.owner))
  )
    return none;
  let retainedLineage: UserCleanupCheckpoint | undefined;
  if (control.userCleanup?.authority !== r.authority && m.lineage !== null) {
    const prior = readCleanupLineage(m.lineage, r.userId, r.authority);
    if (
      prior.generation !== r.generation ||
      prior.epoch < r.cutoff.epoch ||
      (prior.owner === r.owner && JSON.stringify(prior) !== JSON.stringify(cp))
    )
      return none;
    retainedLineage = prior;
  }
  if (control.generation === r.generation) {
    // A later cutoff may own this still-closed generation. Its control keeps
    // a self-contained positive checkpoint, not a live reference to our root.
    // Keep the foreign closer byte-identical and require positive lineage.
    const successor =
      retainedLineage ??
      parseUserCleanupCheckpoint(control.userCleanup, r.userId, r.authority);
    if (
      !(
        control.phase === "retired" ||
        (control.phase === "closing" &&
          control.closingPurpose === "user-retirement" &&
          control.closer !== r.owner)
      ) ||
      control.producer !== undefined ||
      control.producerKind !== undefined ||
      successor.generation !== r.generation ||
      successor.epoch < r.cutoff.epoch ||
      (successor.owner === r.owner &&
        JSON.stringify(successor) !== JSON.stringify(cp))
    )
      return none;
  } else if (
    JSON.stringify(control.userCleanup) !== JSON.stringify(cp) &&
    !r.reopened &&
    !retainedLineage
  )
    return none;
  const k = userTerminalKeys(r),
    c = r.collection;
  const h = m.header === null ? null : parseUserRetireHeader(m.header, r);
  if (
    m.reference !== null &&
    m.reference !== userRetireManifestRef(r.owner).value
  )
    throw unavailable();
  if (c) {
    if (
      (c.effectsRemaining > 0 && m.effect === null) ||
      (c.remaining > 0 && m.member === null) ||
      (c.effectsRemaining === 0 && m.effect !== null) ||
      (c.remaining === 0 && m.member !== null)
    )
      throw unavailable();
    if (
      c.manifestRemoved
        ? m.header !== null || m.reference !== null
        : !h ||
          m.reference !== userRetireManifestRef(r.owner).value ||
          (await digestText(m.header as string)) !== r.cleanup.headerProof ||
          h.phase !== "complete" ||
          h.count !== r.cleanup.count ||
          h.digest !== r.cleanup.digest ||
          h.pages !== r.cleanup.pages ||
          h.effects !== r.cleanup.effects
    )
      throw unavailable();
    if (
      c.sealRemoved ? m.seal !== null : !h || m.seal !== userRetireSeal(h).value
    )
      throw unavailable();
  }
  const outgoing = userRetirementReference(r),
    extraSQL = outgoing
      ? " and not exists(select 1 from settings where key=?)"
      : "",
    extraArgs = outgoing ? [outgoing.key] : [];
  const update = (value: string) =>
    e.DB.prepare(
      "update settings set value=? where key=? and value=? and changes()=1",
    ).bind(value, row.key, row.value);
  let writes: D1PreparedStatement[] = [],
    outcome = "retained";
  if (!c) {
    if (r.verification?.phase !== "complete") throw unavailable();
    await completeUserSnapshot(r, m);
    const collection: NonNullable<UserGrantRetirementRoot["collection"]> = {
      v: 1,
      remaining: r.cleanup.count,
      effectsRemaining: r.cleanup.effects,
      proof: r.terminal.proof,
      sealRemoved: false,
      manifestRemoved: false,
    };
    writes = [
      e.DB.prepare(
        `update settings set value=? where key=? and value=? and ${guard.sql}${extraSQL}`,
      ).bind(
        JSON.stringify({ ...r, collection }),
        row.key,
        row.value,
        ...guard.args,
        ...extraArgs,
      ),
    ];
    outcome = "collection-checkpointed";
  } else if (m.effect !== null) {
    if (c.effectsRemaining < 1) throw unavailable();
    const child = JSON.parse(m.effect) as ReceiptRow,
      x = positiveUserEffect(r, child);
    if (
      x.family !== "user-retirement" ||
      x.owner !== r.owner ||
      x.userId !== r.userId ||
      x.generation !== r.generation ||
      x.authority !== r.authority ||
      x.cutoffDigest !== r.cutoffDigest ||
      x.phase !== "definite" ||
      !canonicalId(x.grantId) ||
      !canonicalId(x.attempt) ||
      !x.outcome ||
      x.outcome.effectId !== child.key ||
      child.key !== effectKey(r.owner, x.kind, x.grantId, x.index)
    )
      throw unavailable();
    const collection = {
      ...c,
      effectsRemaining: c.effectsRemaining - 1,
      proof: await digestText(
        JSON.stringify([c.proof, child.key, await digestText(child.value)]),
      ),
    };
    writes = [
      e.DB.prepare(
        `delete from settings where key=? and value=? and ${guard.sql}${extraSQL}`,
      ).bind(child.key, child.value, ...guard.args, ...extraArgs),
      update(JSON.stringify({ ...r, collection })),
    ];
    outcome = "effect-collected";
  } else if (c.effectsRemaining === 0 && m.member !== null) {
    if (c.remaining < 1) throw unavailable();
    const child = JSON.parse(m.member) as ReceiptRow,
      x = positiveUserMember(r, child);
    if (
      x.v !== 1 ||
      x.owner !== r.owner ||
      x.userId !== r.userId ||
      x.generation !== r.generation ||
      x.authority !== r.authority ||
      !canonicalId(x.grantId) ||
      child.key !== k.members + x.grantId ||
      typeof x.clientId !== "string" ||
      !x.clientId
    )
      throw unavailable();
    writes = [
      e.DB.prepare(
        `delete from settings where key=? and value=? and ${guard.sql}${extraSQL}`,
      ).bind(child.key, child.value, ...guard.args, ...extraArgs),
      update(
        JSON.stringify({
          ...r,
          collection: {
            ...c,
            remaining: c.remaining - 1,
            proof: await digestText(
              JSON.stringify([
                c.proof,
                child.key,
                await digestText(child.value),
              ]),
            ),
          },
        }),
      ),
    ];
    outcome = "member-collected";
  } else if (
    c.remaining === 0 &&
    c.effectsRemaining === 0 &&
    m.member === null &&
    m.effect === null
  ) {
    if (!c.sealRemoved) {
      writes = [
        e.DB.prepare(
          `delete from settings where key=? and value=? and ${guard.sql}${extraSQL}`,
        ).bind(k.seal, m.seal, ...guard.args, ...extraArgs),
        update(
          JSON.stringify({ ...r, collection: { ...c, sealRemoved: true } }),
        ),
      ];
      outcome = "seal-collected";
    } else if (!c.manifestRemoved) {
      writes = [
        e.DB.prepare(
          `delete from settings where key=? and value=? and ${guard.sql}${extraSQL}`,
        ).bind(k.header, m.header, ...guard.args, ...extraArgs),
        e.DB.prepare(
          "delete from settings where key=? and value=? and changes()=1",
        ).bind(k.reference, m.reference),
        update(
          JSON.stringify({ ...r, collection: { ...c, manifestRemoved: true } }),
        ),
      ];
      outcome = "manifest-collected";
    } else {
      writes = [
        e.DB.prepare(
          `delete from settings where key=? and value=? and ${guard.sql}${extraSQL}`,
        ).bind(row.key, row.value, ...guard.args, ...extraArgs),
      ];
      outcome = "root-collected";
    }
  } else throw unavailable();
  return { writes, outcome };
}

/**
 * Fresh canonical policy opens a NEW generation from a positive retired control
 * checkpoint, including after its old root was collected. Absence is not proof.
 */
export async function reopenCompletedUserGrantRetirement(
  env: Env,
  input: { userId: string },
) {
  assertRawAuthorizationBindings(env);
  if (
    !input ||
    Object.keys(input).join(",") !== "userId" ||
    !canonicalId(input.userId) ||
    !maintenanceCensus()
  )
    throw unavailable();
  const userId = input.userId;
  // authority9 + control3 + optional root3 + policy stamp3 + canonical user3 +
  // fresh authority3 + batch2 + positive readback3 =29; no new provider I/O.
  return maintenanceUnit(env, 30, async (reserved) => {
    const before = maintenanceCensus(),
      e = oauthEnv(reserved),
      authority = (await oauthStoreAuthority(e)).authority;
    const report: {
      outcome: string;
      complete: false;
      operationFailed: boolean;
      error?: unknown;
      errors?: unknown[];
      generation?: string;
      census?: MaintenanceCensus;
    } = { outcome: "pending", complete: false, operationFailed: false };
    try {
      const key = controlKey("user", userId),
        old = await e.DB.prepare("select value from settings where key=?")
          .bind(key)
          .first<string>("value");
      if (old === null) throw unavailable();
      const control = JSON.parse(old);
      assertKnownUserControl(control, userId);
      const cp = parseUserCleanupCheckpoint(
        control.userCleanup,
        userId,
        authority,
      );
      if (
        control.v !== 1 ||
        !canonicalId(control.generation) ||
        control.legacyAllowed !== false
      )
        throw unavailable();
      if (control.phase === "open" && control.generation !== cp.generation) {
        report.outcome = "already-reopened";
        report.generation = control.generation;
      } else {
        if (
          control.phase !== "retired" ||
          control.generation !== cp.generation ||
          control.producer !== undefined ||
          control.producerKind !== undefined ||
          control.closer !== undefined ||
          control.closingPurpose !== undefined
        )
          throw unavailable();
        const rootKey = userRetirementKey(cp.owner),
          rootValue = await e.DB.prepare(
            "select value from settings where key=?",
          )
            .bind(rootKey)
            .first<string>("value");
        const root =
          rootValue === null
            ? null
            : await parseUserGrantRetirement(
                { key: rootKey, value: rootValue },
                authority,
              );
        if (
          root &&
          (root.phase !== "terminal" ||
            root.parentHandoff.state !== "released" ||
            JSON.stringify(userCleanupCheckpoint(root)) !== JSON.stringify(cp))
        )
          throw unavailable();
        const policyArgs = [userId, configuredOwnerEmail(e)],
          stamp = await e.DB.prepare(`select ${PRODUCER_POLICY} as stamp`)
            .bind(...policyArgs)
            .first<string>("stamp"),
          current = await getUserWithEpoch(e, userId);
        if (
          !stamp ||
          !current ||
          !canConnect(current.user) ||
          current.sessionEpoch <= cp.epoch
        )
          report.outcome = "not-eligible";
        else {
          const generation = newId(),
            next = JSON.stringify({
              v: 1,
              generation,
              phase: "open",
              legacyAllowed: false,
              userCleanup: cp,
            });
          const rootNext = root
            ? JSON.stringify({
                ...root,
                reopened: { v: 1, generation, epoch: current.sessionEpoch },
              })
            : null;
          if ((await oauthStoreAuthority(e)).authority !== authority)
            throw unavailable();
          const writes = [
            e.DB.prepare(`update settings set value=?1 where key=?2 and value=?3 and (${PRODUCER_POLICY.replaceAll("?1", "?4").replaceAll("?2", "?5")})=?6
            and ((?7 is null and not exists(select 1 from settings where key=?8)) or exists(select 1 from settings where key=?8 and value=?7))
            and ${NO_CUTOFF_DEMAND("?4")}
            and exists(select 1 from users where id=?4 and erased_at is null and guest_lapsed=0)`).bind(
              next,
              key,
              old,
              ...policyArgs,
              stamp,
              rootValue,
              rootKey,
            ),
          ];
          if (rootNext)
            writes.push(
              e.DB.prepare(
                "update settings set value=? where key=? and value=? and changes()=1 and exists(select 1 from settings where key=? and value=?)",
              ).bind(rootNext, rootKey, rootValue, key, next),
            );
          const out = await e.DB.batch(writes);
          if (out.every((v) => v.meta.changes === 0))
            report.outcome = "pending";
          else {
            if (out.some((v) => v.meta.changes !== 1)) throw unavailable();
            const observed = await e.DB.prepare(
              "select value from settings where key=?",
            )
              .bind(key)
              .first<string>("value");
            if (observed !== next) throw unavailable();
            report.outcome = "reopened";
            report.generation = generation;
          }
        }
      }
    } catch (error) {
      report.outcome = "unknown";
      report.operationFailed = true;
      report.error = error;
      report.errors = [error];
    }
    const now = maintenanceCensus();
    if (before && now) {
      report.census = { ...now };
      for (const key of Object.keys(now) as (keyof MaintenanceCensus)[])
        report.census[key] -= before[key];
    }
    return report;
  });
}

/**
 * Closed atomic companion to the canonical owner's existing batch.
 * Fully bound write only: no supplied SQL/guards/callback/DB allocator/actor flag.
 * This snapshot authorizes later cleanup, NEVER the actor's status/role write.
 * The original owner retains actor authorization and write-result validation.
 */
export function postCutoffGrantDemandStatement(
  env: Env,
  input: { userId: string; purpose: PostCutoffGrantCleanupPurpose },
  recycled?: { email: string; subject: string },
): D1PreparedStatement {
  if (
    !input ||
    Object.keys(input).sort().join(",") !== "purpose,userId" ||
    !canonicalId(input.userId)
  )
    throw unavailable();
  if (
    recycled &&
    (input.purpose !== "status" ||
      Object.keys(recycled).sort().join(",") !== "email,subject" ||
      typeof recycled.email !== "string" ||
      !recycled.email ||
      typeof recycled.subject !== "string" ||
      !recycled.subject)
  )
    throw unavailable();
  const policy = grantCleanupCutoffCaptureSQL(input.purpose);
  return env.DB.prepare(`with captured as (
    select json_object('v',1,'purpose',?2,'cutoff',json_object('id',u.id,'epoch',u.session_epoch,'status',u.status,'changed',u.status_changed_at,'role',u.role,'erased',u.erased_at,'guestLapsed',u.guest_lapsed)) payload
    from users u where u.id=?1 and ${policy}
      and (?4 is null or (u.email=?4 and exists(select 1 from identities i
        where i.provider='google' and i.user_id=u.id and i.subject=?5)))
  ) insert into settings(key,value)
    select 'oauth:cutoff-demand:'||hex(cast(?1 as blob))||':'||hex(cast(payload as blob)),payload from captured
    union all select 'oauth:gateway-cutoff:'||hex(cast(?1 as blob))||':'||hex(cast(payload as blob)),cast(cast(?3 as integer) as text) from captured
    union all select 'gateway_revoked:'||?1,cast(cast(?3 as integer) as text) from captured where 1
    on conflict(key) do update set value=cast(max(cast(settings.value as integer),cast(excluded.value as integer)) as text)
      where excluded.key='gateway_revoked:'||?1`).bind(
    input.userId,
    input.purpose,
    Date.now(),
    recycled?.email ?? null,
    recycled?.subject ?? null,
  );
}

/** Exact existing outbox consumer: a restored tuple is never old-cutoff authority. */
export async function advanceOwnedOutboxGrantDemand(
  env: Env,
  input: { entry: string; userId: string },
): Promise<boolean> {
  if (
    !input ||
    Object.keys(input).sort().join(",") !== "entry,userId" ||
    !canonicalId(input.entry) ||
    !canonicalId(input.userId)
  )
    throw unavailable();
  const snapshot = await env.DB.prepare(
    `select (select value from settings where key='oauth:outbox-demand:'||o.id) value,
      count(a.id) sources,min(a.id) auditId,max(json_extract(a.detail,'$.grantCleanup')) source
      from revoke_outbox o left join audit_events a on a.action='user.status' and a.target_type='user' and a.target_id=o.target_id and json_extract(a.detail,'$.grantCleanup.entry')=o.id
      where o.id=?1 and o.target_id=?2 and o.kind='user' and o.reason='guest_lapse' group by o.id`,
  )
    .bind(input.entry, input.userId)
    .first<{
      value: string | null;
      sources: number;
      auditId: string | null;
      source: string | null;
    }>();
  if (!snapshot) return false;
  const captured =
    snapshot.value ?? (snapshot.sources === 1 ? snapshot.source : null);
  if (captured === null) return false; // missing/ambiguous legacy proof is unresolved

  const ref = JSON.parse(captured);
  if (
    !ref ||
    Object.keys(ref).sort().join(",") !== "entry,key,target,v,value" ||
    ref.v !== 1 ||
    ref.entry !== input.entry ||
    ref.target !== input.userId ||
    typeof ref.key !== "string" ||
    typeof ref.value !== "string"
  )
    throw unavailable();
  const d = parseUserDemand(ref.key, ref.value);
  if (d.purpose !== "outbox" || d.cutoff.id !== input.userId)
    throw unavailable();
  if (snapshot.value === null) {
    // One metadata-only durable adoption frame. The actual owner-batch audit
    // is the authority, not the restored/current tuple or an empty KV read.
    await env.DB.prepare(`insert into settings(key,value)
      select ?1,?2 where exists(select 1 from revoke_outbox where id=?5 and target_id=?6 and kind='user' and reason='guest_lapse') and exists(select 1 from audit_events where id=?7 and action='user.status' and target_type='user' and target_id=?6 and json_extract(detail,'$.grantCleanup')=?4)
      union all select ?3,?4 where exists(select 1 from revoke_outbox where id=?5 and target_id=?6 and kind='user' and reason='guest_lapse') and exists(select 1 from audit_events where id=?7 and action='user.status' and target_type='user' and target_id=?6 and json_extract(detail,'$.grantCleanup')=?4)
      on conflict(key) do nothing`)
      .bind(
        ref.key,
        ref.value,
        "oauth:outbox-demand:" + input.entry,
        captured,
        input.entry,
        input.userId,
        snapshot.auditId,
      )
      .run();
    return false; // the new demand's positive completion belongs to later frames
  }
  return readCompletedUserGrantDemand(env, { demandKey: ref.key });
}

const demandPrefix = (userId: string) =>
  `oauth:cutoff-demand:${hexUTF8(userId)}:`;
function hexUTF8(value: string) {
  return [...new TextEncoder().encode(value)]
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}
function userDemandValue(
  cutoff: UserGrantCutoff,
  purpose: UserGrantRetirementPurpose,
) {
  return JSON.stringify({ v: 1, purpose, cutoff });
}
function userDemandKey(
  cutoff: UserGrantCutoff,
  purpose: UserGrantRetirementPurpose,
) {
  return demandPrefix(cutoff.id) + hexUTF8(userDemandValue(cutoff, purpose));
}
function validDemandKey(key: unknown): key is string {
  // Exact canonical payload is checked after the PK read, not trusted from input.
  return (
    typeof key === "string" &&
    key.length <= 8192 &&
    /^oauth:cutoff-demand:[A-F0-9]+:[A-F0-9]+$/.test(key)
  );
}
const gatewayDemandCutoffKey = (key: string) =>
  key.replace("oauth:cutoff-demand:", "oauth:gateway-cutoff:");
const legacyDemandCompletionKey = (key: string) =>
  key.replace("oauth:cutoff-demand:", "oauth:cutoff-complete:");
const demandCompletionKey = (key: string, authority: string) =>
  `${legacyDemandCompletionKey(key)}:a:${hexUTF8(authority)}`;
function userDemandReference(r: UserGrantRetirementRoot) {
  return r.demand
    ? {
        key: `oauth:user-retire-ref:${r.owner}:demand`,
        value: JSON.stringify({
          v: 1,
          kind: "cutoff-demand",
          owner: r.owner,
          demand: r.demand.key,
          value: r.demand.value,
          generation: r.generation,
          authority: r.authority,
        }),
      }
    : null;
}
async function readCommittedUserDemand(
  e: OAuthEnv,
  key: string,
  authority: string,
) {
  const row =
    await e.DB.prepare(`select (select value from settings where key=?) demand,
    (select value from settings where key=?) receipt,
    (select value from settings where key=?) legacyReceipt,
    (select value from settings where key=?) gatewayCutoff`)
      .bind(
        key,
        demandCompletionKey(key, authority),
        legacyDemandCompletionKey(key),
        gatewayDemandCutoffKey(key),
      )
      .first<{
        demand: string | null;
        receipt: string | null;
        legacyReceipt: string | null;
        gatewayCutoff: string | null;
      }>();
  if (!row) throw unavailable();
  const capturedGatewayAt =
    row.gatewayCutoff !== null &&
    /^(0|[1-9][0-9]*)$/.test(row.gatewayCutoff) &&
    Number.isSafeInteger(Number(row.gatewayCutoff)) &&
    Number(row.gatewayCutoff) <= 8_640_000_000_000_000
      ? Number(row.gatewayCutoff)
      : null;
  let receiptValue = row.receipt,
    receiptKey = demandCompletionKey(key, authority);
  if (receiptValue === null && row.legacyReceipt !== null) {
    const old = JSON.parse(row.legacyReceipt);
    if (typeof old?.checkpoint?.authority !== "string") throw unavailable();
    // Old unqualified records are retained; only same-authority positive
    // receipts can be used as legacy completion. Never overwrite for a copy.
    if (old.checkpoint.authority === authority) {
      receiptValue = row.legacyReceipt;
      receiptKey = legacyDemandCompletionKey(key);
    }
  }
  if (receiptValue !== null) {
    const receipt = JSON.parse(receiptValue);
    if (
      Object.keys(receipt).sort().join(",") !== "checkpoint,demand,kind,v" ||
      receipt.v !== 1 ||
      receipt.kind !== "user-cutoff-complete" ||
      typeof receipt.demand !== "string"
    )
      throw unavailable();
    const d = parseUserDemand(key, receipt.demand);
    const cp = parseUserCleanupCheckpoint(
      receipt.checkpoint,
      d.cutoff.id,
      authority,
    );
    if (
      cp.purpose !== d.purpose ||
      cp.cutoffDigest !== (await digestText(JSON.stringify(d.cutoff))) ||
      cp.epoch !== d.cutoff.epoch ||
      (row.demand !== null && row.demand !== receipt.demand)
    )
      throw unavailable();
    if (row.demand !== null) {
      // A real repeated owner batch may recapture the same tuple. Do not
      // decide completion from partial SQL JSON shape: decode the positive
      // receipt/current authority first, then consume only this exact retry.
      if ((await oauthStoreAuthority(e)).authority !== authority)
        throw unavailable();
      await e.DB.prepare(
        "delete from settings where key=? and value=? and exists(select 1 from settings where key=? and value=?)",
      )
        .bind(key, row.demand, receiptKey, receiptValue)
        .run();
      const proof =
        await e.DB.prepare(`select (select value from settings where key=?) demand,
        (select value from settings where key=?) receipt`)
          .bind(key, receiptKey)
          .first<{ demand: string | null; receipt: string | null }>();
      if (!proof || proof.demand !== null || proof.receipt !== receiptValue)
        throw unavailable();
    }
    return {
      ...d,
      gatewayCutoffAt: capturedGatewayAt,
      gatewayWitnessMissing: row.gatewayCutoff === null,
      complete: true,
    };
  }
  if (row.demand === null) throw unavailable(); // absence is never completion
  return {
    ...parseUserDemand(key, row.demand),
    gatewayCutoffAt: capturedGatewayAt,
    gatewayWitnessMissing: row.gatewayCutoff === null,
    complete: false,
  };
}
function parseUserDemand(key: string, value: string) {
  const d = JSON.parse(value) as {
    v: number;
    purpose: UserGrantRetirementPurpose;
    cutoff: UserGrantCutoff;
  };
  if (
    !d ||
    Object.keys(d).sort().join(",") !== "cutoff,purpose,v" ||
    d.v !== 1 ||
    !validUserGrantCutoff(d.cutoff, d.purpose) ||
    value !== userDemandValue(d.cutoff, d.purpose) ||
    key !== userDemandKey(d.cutoff, d.purpose)
  )
    throw unavailable();
  return { key, value, cutoff: d.cutoff, purpose: d.purpose };
}

/** One fixed adoption/completion step. It never runs the global effect loop. */
export function advanceOwnedUserGrantDemand(
  env: Env,
  input: { demandKey: string },
) {
  return admitUserGrantRetirement(env, input);
}

/** A fixed consumer's positive receipt check, not actor authority or empty-page proof. */
export async function readCompletedUserGrantDemand(
  env: Env,
  input: { demandKey: string },
): Promise<boolean> {
  if (
    !input ||
    Object.keys(input).join(",") !== "demandKey" ||
    !validDemandKey(input.demandKey)
  )
    throw unavailable();
  assertRawAuthorizationBindings(env);
  const out = await maintenanceUnit(env, 23, async (reserved) => {
    const e = oauthEnv(reserved),
      authority = (await oauthStoreAuthority(e)).authority;
    return (await readCommittedUserDemand(e, input.demandKey, authority))
      .complete;
  });
  return out.admitted && out.value;
}
async function finishOwnedUserDemand(
  e: OAuthEnv,
  r: UserGrantRetirementRoot,
  row: ReceiptRow,
  controlValue: string,
) {
  const d = r.demand,
    ref = userDemandReference(r);
  if (
    !d ||
    !ref ||
    r.phase !== "terminal" ||
    r.parentHandoff.state !== "released" ||
    r.parentHandoff.proof !== r.terminal?.proof
  )
    return false;
  const c = JSON.parse(controlValue);
  assertKnownUserControl(c, r.userId);
  const cp = userCleanupCheckpoint(r);
  if (
    c.generation !== r.generation ||
    c.phase !== "retired" ||
    c.legacyAllowed !== false ||
    c.producer !== undefined ||
    JSON.stringify(c.userCleanup) !== JSON.stringify(cp)
  )
    return false;
  const receipt = JSON.stringify({
    v: 1,
    kind: "user-cutoff-complete",
    demand: d.value,
    checkpoint: cp,
  });
  const receiptKey = demandCompletionKey(d.key, r.authority);
  if ((await oauthStoreAuthority(e)).authority !== r.authority)
    throw unavailable();
  // The positive checkpoint was established with both producer families' exact
  // terminal handoff. This transaction keeps that proof after producer/root GC.
  const out = await e.DB.batch([
    e.DB.prepare(`insert into settings(key,value) select ?,? where
      exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)
      and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)
      on conflict(key) do nothing`).bind(
      receiptKey,
      receipt,
      row.key,
      row.value,
      controlKey("user", r.userId),
      controlValue,
      d.key,
      d.value,
      ref.key,
      ref.value,
    ),
    e.DB.prepare(
      "delete from settings where key=? and value=? and changes()=1 and exists(select 1 from settings where key=? and value=?)",
    ).bind(d.key, d.value, receiptKey, receipt),
    e.DB.prepare(
      "delete from settings where key=? and value=? and changes()=1 and exists(select 1 from settings where key=? and value=?)",
    ).bind(ref.key, ref.value, receiptKey, receipt),
  ]);
  if (
    !out.every((x) => x.meta.changes === 1) &&
    !out.every((x) => x.meta.changes === 0)
  )
    throw unavailable();
  const proof = await readCommittedUserDemand(e, d.key, r.authority);
  return proof.complete;
}

const pendingUserCutoffs = new WeakSet<Error>();
function userCutoffPending() {
  const error = new ApiError(
    "storage_unavailable",
    "That could not be saved right now. Try again.",
  );
  pendingUserCutoffs.add(error);
  return error;
}
/** Local typed pending only; RPC uses explicit result DTOs, never error properties. */
export function isPendingPostCutoffGrantDemand(error: unknown): boolean {
  return error instanceof Error && pendingUserCutoffs.has(error);
}

/**
 * Original caller's definitive-cleanup boundary, never actor authorization.
 * The companion has already captured the actual owner batch's cutoff. One
 * exact positive receipt is required; no provider loop or hidden child budget.
 */
export async function requireCompletedPostCutoffGrantDemand(
  env: Env,
  input: { userId: string; purpose: PostCutoffGrantCleanupPurpose },
): Promise<void> {
  if (
    !input ||
    Object.keys(input).sort().join(",") !== "purpose,userId" ||
    !canonicalId(input.userId)
  )
    throw unavailable();
  // Full cold9 + current tuple3 + demand/receipt3 + recaptured receipt's
  // fresh authority3/write1/readback3 =22; reserve the entire suffix first.
  const result = await maintenanceUnit(env, 23, async (reserved) => {
    const e = oauthEnv(reserved),
      authority = (await oauthStoreAuthority(e)).authority;
    const cutoff = await e.DB.prepare(USER_GRANT_CUTOFF)
      .bind(input.userId)
      .first<UserGrantCutoff>();
    if (!cutoff || !validUserGrantCutoff(cutoff, input.purpose))
      throw unavailable();
    const state = await readCommittedUserDemand(
      e,
      userDemandKey(cutoff, input.purpose),
      authority,
    );
    if (!state.complete) throw userCutoffPending();
  });
  if (!result.admitted) throw userCutoffPending();
}

/**
 * Identity's distinct active-user reset authority. The fixed capture reads the
 * current administrator, target and exact provider link together. It does not
 * mutate that link or lend its actor authority to a post-cutoff status caller.
 * The original identity owner rechecks this proof in its five-member batch.
 */
export async function requireCompletedIdentityResetGrants(
  env: Env,
  input: { userId: string; actorId: string; provider: string },
) {
  if (
    !input ||
    Object.keys(input).sort().join(",") !== "actorId,provider,userId" ||
    !canonicalId(input.userId) ||
    !canonicalId(input.actorId) ||
    !["google", "microsoft", "github", "apple", "access"].includes(
      input.provider,
    )
  )
    throw unavailable();
  // Cold9 + capture1 + demand3 + exact receipt3 + fresh3/consume1/read3 <=23.
  // A missing receipt returns pending; no provider loop or detached budget.
  const result = await maintenanceUnit(env, 23, async (reserved) => {
    const e = oauthEnv(reserved),
      authority = (await oauthStoreAuthority(e)).authority;
    const capturedRows = await e.DB.prepare(`with captured as (
      select json_object('v',1,'purpose','identity-reset','cutoff',json_object(
        'id',u.id,'epoch',u.session_epoch,'status',u.status,'changed',u.status_changed_at,
        'role',u.role,'erased',u.erased_at,'guestLapsed',u.guest_lapsed,
        'reset',json_object('actorId',a.id,'provider',i.provider,'subject',i.subject,'created',i.created_at))) payload
      from users u join identities i on i.user_id=u.id and i.provider=?3
      join users a on a.id=?2 and a.role in ('owner','admin') and a.status='active'
        and a.erased_at is null and a.guest_lapsed=0
      where u.id=?1 and u.role<>'owner' and (u.role<>'admin' or a.role='owner')
    ) insert into settings(key,value)
      select 'oauth:cutoff-demand:'||hex(cast(?1 as blob))||':'||hex(cast(payload as blob)),payload from captured
      union all select 'oauth:gateway-cutoff:'||hex(cast(?1 as blob))||':'||hex(cast(payload as blob)),cast(cast(?4 as integer) as text) from captured
      union all select 'gateway_revoked:'||?1,cast(cast(?4 as integer) as text) from captured where 1
      on conflict(key) do update set value=case when excluded.key='gateway_revoked:'||?1
        then cast(max(cast(settings.value as integer),cast(excluded.value as integer)) as text) else excluded.value end
        where excluded.key='gateway_revoked:'||?1 or
          (excluded.key like 'oauth:cutoff-demand:%' and settings.value=excluded.value)
      returning key,value`)
      .bind(input.userId, input.actorId, input.provider, Date.now())
      .all<{ key: string; value: string }>();
    const captured = capturedRows.results.find((r) =>
      r.key.startsWith(demandPrefix(input.userId)),
    );
    if (!captured) throw unavailable();
    const demand = parseUserDemand(captured.key, captured.value);
    if (!demand.cutoff.reset) throw unavailable();
    const state = await readCommittedUserDemand(e, demand.key, authority);
    if (!state.complete) throw userCutoffPending();
    const key = demandCompletionKey(demand.key, authority);
    const value = await e.DB.prepare("select value from settings where key=?")
      .bind(key)
      .first<string>("value");
    if (value === null) throw unavailable();
    return Object.freeze({
      key,
      value,
      epoch: demand.cutoff.epoch,
      subject: demand.cutoff.reset.subject,
      created: demand.cutoff.reset.created,
    });
  });
  if (!result.admitted) throw userCutoffPending();
  return result.value;
}

/** Exact legacy terminal proof, including the self-contained CP after root GC. */
async function finishLegacyUserDemand(
  e: OAuthEnv,
  demand: {
    key: string;
    value: string;
    cutoff: UserGrantCutoff;
    purpose: UserGrantRetirementPurpose;
  },
  cp: UserCleanupCheckpoint,
  ckey: string,
  controlValue: string,
  row: { key: string; value: string | null },
) {
  if (row.value !== null) {
    const r = await parseUserGrantRetirement(
      { key: row.key, value: row.value },
      cp.authority,
    );
    // Current demand roots use their acquired reference's normal handoff.
    if (r.demand) return false;
    if (
      r.phase !== "terminal" ||
      r.parentHandoff.state !== "released" ||
      r.parentHandoff.proof !== r.terminal?.proof ||
      JSON.stringify(userCleanupCheckpoint(r)) !== JSON.stringify(cp)
    )
      return false;
  }
  if (
    cp.purpose !== demand.purpose ||
    cp.userId !== demand.cutoff.id ||
    cp.epoch !== demand.cutoff.epoch ||
    cp.cutoffDigest !== (await digestText(JSON.stringify(demand.cutoff)))
  )
    throw unavailable();
  if ((await oauthStoreAuthority(e)).authority !== cp.authority)
    throw unavailable();
  const receipt = JSON.stringify({
    v: 1,
    kind: "user-cutoff-complete",
    demand: demand.value,
    checkpoint: cp,
  });
  const rkey = demandCompletionKey(demand.key, cp.authority);
  const out = await e.DB.batch([
    e.DB.prepare(`insert into settings(key,value) select ?,? where exists(select 1 from settings where key=? and value=?)
      and exists(select 1 from settings where key=? and value=?)
      and ((? is null and not exists(select 1 from settings where key=?)) or exists(select 1 from settings where key=? and value=?))
      and not exists(select 1 from settings where key=?) on conflict(key) do nothing`).bind(
      rkey,
      receipt,
      demand.key,
      demand.value,
      ckey,
      controlValue,
      row.value,
      row.key,
      row.key,
      row.value,
      `oauth:user-retire-ref:${cp.owner}:demand`,
    ),
    e.DB.prepare(
      "delete from settings where key=? and value=? and changes()=1 and exists(select 1 from settings where key=? and value=?)",
    ).bind(demand.key, demand.value, rkey, receipt),
  ]);
  if (
    !out.every((x) => x.meta.changes === 1) &&
    !out.every((x) => x.meta.changes === 0)
  )
    throw unavailable();
  return (await readCommittedUserDemand(e, demand.key, cp.authority)).complete;
}

const cleanupLineageKey = (
  cp: Pick<UserCleanupCheckpoint, "userId" | "generation" | "authority">,
) =>
  `oauth:user-cleanup-lineage:${cp.userId}:${cp.generation}:${hexUTF8(cp.authority)}`;
const cleanupLineageValue = (cp: UserCleanupCheckpoint) =>
  JSON.stringify({ v: 1, kind: "copied-user-cleanup", checkpoint: cp });
function readCleanupLineage(value: string, userId: string, authority: string) {
  const x = JSON.parse(value);
  if (
    !x ||
    Object.keys(x).sort().join(",") !== "checkpoint,kind,v" ||
    x.v !== 1 ||
    x.kind !== "copied-user-cleanup"
  )
    throw unavailable();
  const cp = parseUserCleanupCheckpoint(x.checkpoint, userId, authority);
  if (value !== cleanupLineageValue(cp)) throw unavailable();
  return cp;
}
/** One historical-proof frame. It never certifies current-authority cleanup. */
async function prepareCopiedUserLineage(
  e: OAuthEnv,
  cp: UserCleanupCheckpoint,
  currentAuthority: string,
  ckey: string,
  controlValue: string,
) {
  if (!oauthCleanupCopySuccessor(cp.authority, currentAuthority)) return false;
  const rootKey = userRetirementKey(cp.owner),
    lkey = cleanupLineageKey(cp),
    lvalue = cleanupLineageValue(cp),
    refKey = `oauth:user-retire-ref:${cp.owner}:demand`;
  const metadata =
    await e.DB.prepare(`select (select value from settings where key=?) root,
    (select value from settings where key=?) lineage,(select value from settings where key=?) reference`)
      .bind(rootKey, lkey, refKey)
      .first<{
        root: string | null;
        lineage: string | null;
        reference: string | null;
      }>();
  if (!metadata) throw unavailable();
  if (metadata.lineage !== null && metadata.lineage !== lvalue)
    throw unavailable();
  let root: UserGrantRetirementRoot | null = null;
  if (metadata.root !== null) {
    root = await parseUserGrantRetirement(
      { key: rootKey, value: metadata.root },
      cp.authority,
    );
    if (
      root.phase !== "terminal" ||
      root.parentHandoff.state !== "released" ||
      root.parentHandoff.proof !== root.terminal?.proof ||
      JSON.stringify(userCleanupCheckpoint(root)) !== JSON.stringify(cp)
    )
      return false;
  }
  const reference = root ? userDemandReference(root) : null;
  if (metadata.reference !== null && metadata.reference !== reference?.value)
    throw unavailable();
  if (metadata.lineage === lvalue && metadata.root === null) return true;
  if ((await oauthStoreAuthority(e)).authority !== currentAuthority)
    throw unavailable();
  const guard = `exists(select 1 from settings where key=? and value=?) and ((? is null and not exists(select 1 from settings where key=?)) or exists(select 1 from settings where key=? and value=?))`;
  const args = [
    ckey,
    controlValue,
    metadata.root,
    rootKey,
    rootKey,
    metadata.root,
  ];
  const oldReceipt = root?.demand
    ? {
        key: demandCompletionKey(root.demand.key, cp.authority),
        value: JSON.stringify({
          v: 1,
          kind: "user-cutoff-complete",
          demand: root.demand.value,
          checkpoint: cp,
        }),
      }
    : null;
  const writes = [
    e.DB.prepare(
      `insert into settings(key,value) select ?,? where ${guard} on conflict(key) do nothing`,
    ).bind(lkey, lvalue, ...args),
  ];
  if (oldReceipt && reference) {
    writes.push(
      e.DB.prepare(
        `insert into settings(key,value) select ?,? where ${guard} and exists(select 1 from settings where key=? and value=?) on conflict(key) do nothing`,
      ).bind(oldReceipt.key, oldReceipt.value, ...args, lkey, lvalue),
    );
    writes.push(
      e.DB.prepare(
        `delete from settings where key=? and value=? and ${guard} and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)`,
      ).bind(
        reference.key,
        reference.value,
        ...args,
        lkey,
        lvalue,
        oldReceipt.key,
        oldReceipt.value,
      ),
    );
  }
  await e.DB.batch(writes);
  const proof =
    await e.DB.prepare(`select (select value from settings where key=?) lineage,
    (select value from settings where key=?) reference,(select value from settings where key=?) receipt`)
      .bind(lkey, refKey, oldReceipt?.key ?? null)
      .first<{
        lineage: string | null;
        reference: string | null;
        receipt: string | null;
      }>();
  if (
    proof?.lineage !== lvalue ||
    proof.reference !== null ||
    (oldReceipt && proof.receipt !== oldReceipt.value)
  )
    throw unavailable();
  // Keep the primary demand. Old terminal GC is a separate bounded frame;
  // only then may a NEW current-authority cleanup root adopt the same cutoff.
  return false;
}

/** Private readonly prep records a refusal in memory only. The ordinary
 * finisher may persist a closed original no-start receipt AFTER full drain;
 * it has no member, control claim, replay/mutation permit or scalar fallback. */
function refuseAuthenticatedRefresh(
  request: SDKRequest,
  target: SDKWriterTarget,
) {
  if (target.kind !== "refresh" || request.refusedRefresh) throw unavailable();
  request.refusedRefresh = { target, owner: "w_" + newId() };
  request.failed = true;
  request.error ??= unavailable();
}
async function persistAuthenticatedRefreshRefusal(request: SDKRequest) {
  const refusal = request.refusedRefresh;
  if (!refusal) return;
  const { target, owner } = refusal;
  const a = await oauthStoreAuthority(request.env);
  const userKey = controlKey("user", target.userId as string),
    clientKey = controlKey("client", target.clientId as string);
  const rows = await request.env.DB.prepare(
    "select key,value from settings where key in (?,?)",
  )
    .bind(userKey, clientKey)
    .all<ReceiptRow>();
  const user = rows.results.find((r) => r.key === userKey),
    client = rows.results.find((r) => r.key === clientKey);
  // Missing controls are not invented in order to create a refusal witness.
  if (!user || !client) return;
  const ug = JSON.parse(user.value).generation,
    cg = JSON.parse(client.value).generation;
  if (!canonicalId(ug) || !canonicalId(cg)) throw unavailable();
  const record: SDKWriterRecord = {
    v: 1,
    owner,
    kind: "refresh",
    userId: target.userId,
    clientId: target.clientId as string,
    grantId: target.grantId,
    authority: a.authority,
    userGeneration: ug,
    clientGeneration: cg,
    digest: await digestText(JSON.stringify(target)),
    phase: "aborted",
    count: 0,
    lifetimeSettled: true,
    noStart: { v: 1, kind: "authenticated-refresh-refusal" },
  };
  await request.env.DB.prepare(
    "insert into settings(key,value) select ?,? where exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)",
  )
    .bind(
      sdkWriterKey(owner),
      JSON.stringify(record),
      userKey,
      user.value,
      clientKey,
      client.value,
    )
    .run();
  request.refusedRefresh = undefined;
}

const ROTATION_FIELDS = new Set([
  "refreshTokenId",
  "refreshTokenWrappedKey",
  "previousRefreshTokenId",
  "previousRefreshTokenWrappedKey",
]);
function refreshPolicyText(input: unknown): string {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw unavailable();
  const normalize = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(normalize)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([k, value]) => [k, normalize(value)]),
          )
        : v;
  return JSON.stringify(
    normalize(
      Object.fromEntries(
        Object.entries(input).filter(([key]) => !ROTATION_FIELDS.has(key)),
      ),
    ),
  );
}

/** Original SDK token unwrap/decrypt precedes this. No mutation, client renewal,
 * control initialization or producing admission occurs before the callback. */
async function prepareOriginalRefresh(request: SDKRequest, input: unknown) {
  if (!input || typeof input !== "object" || request.closed || request.failed)
    throw unavailable();
  const value = input as Record<string, unknown>;
  if (
    Object.keys(value).sort().join(",") !==
    "grantPolicyDigest,identity,initialCurrentId,issuance"
  )
    throw unavailable();
  const target = sdkTarget(value.identity),
    issuance = value.issuance as Record<string, unknown> | undefined;
  if (
    target.kind !== "refresh" ||
    !canonicalId(value.initialCurrentId) ||
    typeof value.grantPolicyDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.grantPolicyDigest) ||
    !issuance ||
    Object.keys(issuance).sort().join(",") !==
      "issuedAt,propsUserId,sessionEpoch" ||
    issuance.propsUserId !== target.userId ||
    (issuance.issuedAt !== undefined &&
      !Number.isSafeInteger(issuance.issuedAt))
  )
    throw unavailable();
  const user = await getUserWithEpoch(request.env, target.userId as string);
  if (
    !user ||
    !canConnect(user.user) ||
    (issuance.sessionEpoch !== undefined &&
      issuance.sessionEpoch !== user.sessionEpoch) ||
    !(await checkAuthorizationAccess(request.env, {
      userId: target.userId as string,
      grantId: target.grantId as string,
      issuedAt: issuance.issuedAt as number | undefined,
    }))
  ) {
    refuseAuthenticatedRefresh(request, target);
    return undefined;
  }
  const grant = await request.env.OAUTH_KV.get(
    "grant:" + target.userId + ":" + target.grantId,
    "json",
  );
  if (
    !grant ||
    (await digestText(refreshPolicyText(grant))) !== value.grantPolicyDigest
  ) {
    refuseAuthenticatedRefresh(request, target);
    return undefined;
  }
  const cap = Object.freeze({});
  request.refreshPreparations.set(cap, {
    target,
    parentId: target.authProofId as string,
    initialCurrentId: value.initialCurrentId,
    grantPolicyDigest: value.grantPolicyDigest,
    epoch: user.sessionEpoch,
    used: false,
  });
  return cap;
}

/** Single-use original preparation; callback and crypto never enter an HTTP DTO.
 * All actual generations, role/epoch and policy are read again after callback. */
async function enterOriginalRefresh(
  request: SDKRequest,
  cap: object,
  input: unknown,
) {
  const prep = request.refreshPreparations.get(cap);
  if (!prep || prep.used || request.closed || request.failed)
    throw unavailable();
  prep.used = true;
  const value = input as Record<string, unknown> | null;
  if (
    !value ||
    Object.keys(value).sort().join(",") !==
      "clientDigest,grantPolicyDigest,successorId" ||
    !canonicalId(value.successorId) ||
    typeof value.grantPolicyDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(value.grantPolicyDigest) ||
    value.clientDigest !== prep.target.clientDigest
  )
    throw unavailable();
  let release = () => {};
  const before = request.admissions;
  request.admissions = new Promise<void>((resolve) => {
    release = resolve;
  });
  await before;
  try {
    if (request.closed || request.failed) return undefined;
    const target = prep.target;
    await prepareCurrentUserAuthorizationGeneration(
      request.raw,
      target.userId as string,
    );
    const user = await getUserWithEpoch(request.env, target.userId as string);
    if (!user || user.sessionEpoch !== prep.epoch || !canConnect(user.user))
      return undefined;
    const grant = await request.env.OAUTH_KV.get(
      "grant:" + target.userId + ":" + target.grantId,
      "json",
    );
    if (
      !grant ||
      (await digestText(refreshPolicyText(grant))) !== prep.grantPolicyDigest
    )
      return undefined;
    const userControl = controlKey("user", target.userId as string),
      clientControl = controlKey("client", target.clientId as string);
    await request.env.DB.batch([
      request.env.DB.prepare(INIT_CONTROL).bind(
        userControl,
        JSON.stringify({ v: 1, generation: newId(), phase: "open" }),
      ),
      request.env.DB.prepare(INIT_CONTROL).bind(
        clientControl,
        JSON.stringify({ v: 1, generation: newId(), phase: "open" }),
      ),
    ]);
    const controls = await request.env.DB.prepare(
      "select (select json_extract(value,'$.generation') from settings where key=?1) as userGeneration," +
        "(select json_extract(value,'$.generation') from settings where key=?2) as clientGeneration,(" +
        PRODUCER_POLICY.replaceAll("?1", "?3").replaceAll("?2", "?4") +
        ") as policyStamp",
    )
      .bind(
        userControl,
        clientControl,
        target.userId,
        configuredOwnerEmail(request.env),
      )
      .first<{
        userGeneration: string;
        clientGeneration: string;
        policyStamp: string;
      }>();
    if (
      !controls ||
      !canonicalId(controls.userGeneration) ||
      !canonicalId(controls.clientGeneration) ||
      !controls.policyStamp
    )
      return undefined;
    const owner = "w_" + newId(),
      authority = (await oauthStoreAuthority(request.env)).authority;
    const scope = {
      userId: target.userId as string,
      clientId: target.clientId as string,
      grantId: target.grantId as string,
      userGeneration: controls.userGeneration,
      clientGeneration: controls.clientGeneration,
      authority,
      policyStamp: controls.policyStamp,
      clientDigest: target.clientDigest as string,
      grantPolicyDigest: prep.grantPolicyDigest,
    };
    await releaseIncompatibleRefreshControls(request.env, scope);
    let admitted: Awaited<ReturnType<typeof admitOriginalRefresh>>;
    try {
      admitted = await admitOriginalRefresh(
        request.env,
        request,
        request.env.OAUTH_KV,
        scope,
        {
          owner,
          digest: await digestText(JSON.stringify([target, value])),
          parentId: prep.parentId,
          successorId: value.successorId,
          preparedInitialCurrentId: prep.initialCurrentId,
        },
      );
    } catch (error) {
      request.deferred = true;
      // Nothing entered the canonical producing body. Unknown allocation
      // records stay retained; do not stamp an invented abort or retry AR.
      return undefined;
    }
    const writer: SDKWriter = {
      record: admitted.root,
      value: admitted.value,
      key: sdkWriterKey(owner),
      tail: Promise.resolve(),
      effects: new Set(),
      failed: false,
      issuanceVerified: true,
      policyStamp: controls.policyStamp,
      originalRefresh: admitted.cap,
    };
    request.writers.push(writer);
    request.primaryPending = false;
    request.settlePrimary();
    let done = () => {};
    const settled = new Promise<void>((resolve) => {
      done = resolve;
    });
    request.calls.add(settled);
    let ended = false;
    const finish = () => {
      if (ended) throw unavailable();
      ended = true;
      request.calls.delete(settled);
      done();
    };
    return {
      completed: async () => finish(),
      failed: async (error: unknown) => {
        writerFailure(request, writer, error);
        finish();
      },
    };
  } finally {
    release();
  }
}

/** CPU-only existing parent parsing. No SQL, provider re-entry, scope supplied
 * by HTTP, or new tracker may lend a group another parent's closing authority. */
async function parseRefreshClosingParent(
  row: ReceiptRow,
  purpose: string,
  g: RefreshGroup,
  control: string,
) {
  if (purpose === "retirement") {
    const p = parseClientRetirement(row, g.authority);
    if (
      control !== g.clientControl ||
      p.phase !== "closing" ||
      p.clientId !== g.clientId ||
      p.generation !== g.clientGeneration ||
      p.incomingProducer?.family !== "refresh-group" ||
      p.incomingProducer.owner !== g.id ||
      p.incomingProducer.sealId !== g.id
    )
      throw unavailable();
  } else if (purpose === "user-retirement") {
    const p = await parseUserGrantRetirement(row, g.authority);
    if (
      control !== g.userControl ||
      p.phase !== "closing" ||
      p.userId !== g.userId ||
      p.generation !== g.userGeneration ||
      p.incomingProducer?.family !== "refresh-group" ||
      p.incomingProducer.owner !== g.id ||
      p.incomingProducer.sealId !== g.id
    )
      throw unavailable();
  } else if (purpose === "refresh-invalidation") {
    const p = parseRefreshInvalidation(row.key, row.value, g);
    if (control !== g.userControl || !p.controlOwned) throw unavailable();
  } else if (purpose === "replacement") {
    const p = JSON.parse(row.value) as RecordValue;
    const { resumeTag, ...initial } = p;
    if (
      (resumeTag !== undefined && !canonicalId(resumeTag)) ||
      !neverEnteredUserReceipt(initial) ||
      p.queued !== true ||
      p.producer !== undefined ||
      p.authority !== g.authority ||
      row.key !== "oauth:receipt:" + p.owner ||
      p.userId !== g.userId ||
      p.clientId !== g.clientId ||
      p.userGeneration !== g.userGeneration ||
      p.clientGeneration !== g.clientGeneration ||
      ![g.userControl, g.clientControl].includes(control)
    )
      throw unavailable();
  } else throw unavailable();
}

/** At most one compatible group. No body/callback retry and no borrowing
 * another user's/client's parent authority; unrelated groups remain queued. */
async function closeQueuedRefreshGroup(r: Receipt) {
  const observed = await r.env.DB.prepare(
    "select u.value as userValue,c.value as clientValue,g.value as groupValue" +
      " from settings u join settings c on c.key=?2 join settings g on g.key='oauth:refresh-group:'||json_extract(u.value,'$.producer')" +
      " where u.key=?1 and json_extract(u.value,'$.producerKind')='refresh-group'" +
      " and json_extract(c.value,'$.producerKind')='refresh-group' and json_extract(c.value,'$.producer')=json_extract(u.value,'$.producer')",
  )
    .bind(r.userKey, r.clientKey)
    .first<{ userValue: string; clientValue: string; groupValue: string }>();
  if (!observed) return;
  const g = parseRefreshGroup(observed.groupValue);
  if (
    g.userId !== r.record.userId ||
    g.clientId !== r.record.clientId ||
    g.userGeneration !== r.record.userGeneration ||
    g.clientGeneration !== r.record.clientGeneration ||
    g.authority !== r.record.authority
  )
    return;
  const choices = [
    { key: r.userKey, value: observed.userValue },
    { key: r.clientKey, value: observed.clientValue },
  ];
  const target = choices.find((t) => {
    const c = JSON.parse(t.value);
    return (
      c.phase === "open" &&
      c.producer === g.id &&
      c.producerKind === "refresh-group"
    );
  });
  if (!target) return;
  const closed = JSON.stringify({
    ...JSON.parse(target.value),
    phase: "closing",
    closer: r.record.owner,
    closingPurpose: "replacement",
  });
  const authority = await oauthStoreAuthority(r.env);
  if (authority.authority !== g.authority) throw unavailable();
  const frame = await refreshClosingFrame(
    r.env.DB,
    g,
    observed.groupValue,
    authority,
    parseRefreshClosingParent,
    { key: target.key, value: closed, parent: { key: r.key, value: r.value } },
  );
  if (!frame) throw unavailable();
  const groupRef =
      "oauth:refresh-group-ref:" + g.id + ":replacement:" + r.record.owner,
    groupRefValue = JSON.stringify({
      v: 1,
      kind: "replacement",
      owner: g.id,
      receipt: r.record.owner,
      sealId: g.id,
    }),
    receiptRef =
      "oauth:receipt-ref:" + r.record.owner + ":refresh-close:" + g.id,
    receiptRefValue = JSON.stringify({
      v: 1,
      kind: "refresh-close",
      owner: r.record.owner,
      group: g.id,
      sealId: g.id,
    });
  const oldGuard =
    "exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)" +
    " and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)";
  const oldArgs = [
    r.key,
    r.value,
    "oauth:refresh-group:" + g.id,
    observed.groupValue,
    r.userKey,
    observed.userValue,
    r.clientKey,
    observed.clientValue,
  ];
  const sqlGuard =
    g.phase === "open" ? refreshCloseParentGuard : refreshExistingSealGuard;
  await r.env.DB.batch([
    r.env.DB.prepare(
      "insert into settings(key,value) select ?,? where " + oldGuard,
    ).bind(groupRef, groupRefValue, ...oldArgs),
    r.env.DB.prepare(
      "insert into settings(key,value) select ?,? where changes()=1 and exists(select 1 from settings where key=? and value=?)",
    ).bind(receiptRef, receiptRefValue, groupRef, groupRefValue),
    r.env.DB.prepare(
      "update settings set value=? where key=? and value=? and changes()=1" +
        " and exists(select 1 from settings where key=? and value=?)",
    ).bind(closed, target.key, target.value, receiptRef, receiptRefValue),
    r.env.DB.prepare(
      "select json(case when (" +
        sqlGuard +
        ") and exists(select 1 from settings where key=?2 and value=?3)" +
        " and exists(select 1 from settings where key=?4 and value=?5) then 'true' else '!' end)",
    ).bind(
      JSON.stringify(frame),
      groupRef,
      groupRefValue,
      receiptRef,
      receiptRefValue,
    ),
  ]);
}

/** Same original47 resource graph: one combined read and four batch members.
 * No provider body, authority allocator, recovery tracker or nested reservation.
 */
async function releaseQueuedRefreshClose(
  env: { DB: D1Database },
  groupValue: string,
  ref: ReceiptRow,
) {
  const g = parseRefreshGroup(groupValue),
    r = JSON.parse(ref.value);
  if (
    g.phase !== "drained" ||
    !g.seal ||
    Object.keys(r).sort().join(",") !== "kind,owner,receipt,sealId,v" ||
    r.v !== 1 ||
    r.kind !== "replacement" ||
    r.owner !== g.id ||
    r.sealId !== g.seal.id ||
    !canonicalId(r.receipt) ||
    ref.key !== "oauth:refresh-group-ref:" + g.id + ":replacement:" + r.receipt
  )
    throw unavailable();
  const key = "oauth:receipt:" + r.receipt,
    receiptRef = "oauth:receipt-ref:" + r.receipt + ":refresh-close:" + g.id;
  const receiptRefValue = JSON.stringify({
    v: 1,
    kind: "refresh-close",
    owner: r.receipt,
    group: g.id,
    sealId: g.id,
  });
  const seen = await env.DB.prepare(
    "select (select value from settings where key=?1) as receipt," +
      "(select value from settings where key=?2) as reference,(select value from settings where key=?3) as userControl," +
      "(select value from settings where key=?4) as clientControl",
  )
    .bind(key, receiptRef, g.userControl, g.clientControl)
    .first<{
      receipt: string | null;
      reference: string | null;
      userControl: string | null;
      clientControl: string | null;
    }>();
  if (
    !seen?.receipt ||
    seen.reference !== receiptRefValue ||
    !seen.userControl ||
    !seen.clientControl
  )
    throw unavailable();
  const parent = JSON.parse(seen.receipt) as RecordValue,
    { resumeTag, ...original } = parent;
  if (
    (resumeTag !== undefined && !canonicalId(resumeTag)) ||
    !["admitted", "aborted"].includes(parent.phase) ||
    !neverEnteredUserReceipt({ ...original, phase: "admitted" }) ||
    parent.producer !== undefined ||
    parent.queued !== true ||
    parent.owner !== r.receipt ||
    parent.authority !== g.authority ||
    parent.userId !== g.userId ||
    parent.clientId !== g.clientId ||
    parent.userGeneration !== g.userGeneration ||
    parent.clientGeneration !== g.clientGeneration
  )
    throw unavailable();
  const controls = [
    {
      key: g.userControl,
      value: seen.userControl,
      generation: g.userGeneration,
    },
    {
      key: g.clientControl,
      value: seen.clientControl,
      generation: g.clientGeneration,
    },
  ].map((row) => {
    const old = JSON.parse(row.value),
      next = { ...old };
    if (old.closer === parent.owner) {
      if (
        old.v !== 1 ||
        old.phase !== "closing" ||
        old.closingPurpose !== "replacement" ||
        old.generation !== row.generation ||
        old.producer !== undefined
      )
        throw unavailable();
      next.phase = "open";
      delete next.closer;
      delete next.closingPurpose;
    }
    if (old.producer === g.id) throw unavailable();
    return { ...row, next: JSON.stringify(next) };
  });
  const guard =
    "exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)" +
    " and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)" +
    " and exists(select 1 from settings where key=? and value=?)";
  const args = [
    key,
    seen.receipt,
    "oauth:refresh-group:" + g.id,
    groupValue,
    ref.key,
    ref.value,
    receiptRef,
    receiptRefValue,
    "oauth:refresh-seal:" + g.id,
    JSON.stringify(g.seal),
  ];
  const out = await env.DB.batch([
    env.DB.prepare(
      "update settings set value=case key when ?1 then ?2 else ?3 end" +
        " where ((key=?1 and value=?4) or (key=?5 and value=?6)) and " +
        guard,
    ).bind(
      controls[0]?.key,
      controls[0]?.next,
      controls[1]?.next,
      controls[0]?.value,
      controls[1]?.key,
      controls[1]?.value,
      ...args,
    ),
    env.DB.prepare(
      "delete from settings where key=? and value=? and " +
        guard +
        " and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)",
    ).bind(
      ref.key,
      ref.value,
      ...args,
      controls[0]?.key,
      controls[0]?.next,
      controls[1]?.key,
      controls[1]?.next,
    ),
    env.DB.prepare(
      "delete from settings where key=? and value=? and changes()=1 and not exists(select 1 from settings where key=?)",
    ).bind(receiptRef, receiptRefValue, ref.key),
    env.DB.prepare(
      "select json(case when not exists(select 1 from settings where key in (?,?))" +
        " and exists(select 1 from settings where key=? and value=?) then 'true' else '!' end)",
    ).bind(ref.key, receiptRef, "oauth:refresh-group:" + g.id, groupValue),
  ]);
  return out[2]?.meta.changes === 1;
}
