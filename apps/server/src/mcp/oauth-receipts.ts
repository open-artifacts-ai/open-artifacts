import type {
  ApprovedConsent,
  CompleteAuthorizationOptions,
  OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { type Member, newId } from "@oa/shared";
import { canConnect } from "../auth/agents.js";
import { withRetries } from "../db/retry.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { audit, auditText, userActor } from "../services/audit.js";
import {
  type MaintenanceReservation,
  maintenanceUnit,
  reserveMaintenanceUnit,
} from "../services/maintenance-budget.js";
import { getUserWithEpoch } from "../services/users.js";
import { oauthApi } from "./oauth-api.js";
import {
  assertRawAuthorizationBindings,
  drainOAuthEffects,
  type OAuthEnv,
  oauthEnv,
  oauthStoreAuthority,
} from "./oauth-store.js";

// Fixed consent handoff only. Not connected to the HTTP route or a closer
// until the complete provider-writer/fence inventory has been integrated.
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
  grantId?: string;
  clientName?: string;
  lastDefinitivePhase?: Exclude<Phase, "unknown">;
  operation?: AuthorizationOperation;
};
type AuthorizationOperation = {
  v: 1;
  kind: "authorization";
  grantId: string;
  revokeGrantIds: string[];
  stage: "prepared" | "provider-returned";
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
const INIT_CONTROL =
  "insert into settings(key,value) values (?,?) on conflict(key) do nothing";
const ADMIT = `insert into settings(key,value)
 select ?1,json_object('v',1,'owner',?2,'phase','admitted',
   'userId',?3,'clientId',?4,'userGeneration',json_extract(u.value,'$.generation'),
   'clientGeneration',json_extract(c.value,'$.generation'),
   'authority',?5,'auditId',?6)
 from settings u join settings c on c.key=?8
 where u.key=?7 and json_valid(u.value) and json_valid(c.value)
   and json_extract(u.value,'$.v')=1 and json_extract(c.value,'$.v')=1
   and json_type(u.value,'$.generation')='text'
   and json_type(c.value,'$.generation')='text'
   and json_extract(u.value,'$.phase')='open'
   and json_extract(c.value,'$.phase')='open'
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
  // One D1 batch: close cannot interleave between target checks and permit
  // insertion. No provider effect is started if admission has no result.
  const result = await e.DB.batch([
    e.DB.prepare(INIT_CONTROL).bind(userKey, initial()),
    e.DB.prepare(INIT_CONTROL).bind(clientKey, initial()),
    e.DB.prepare(ADMIT).bind(
      key,
      owner,
      user.id,
      clientId,
      authority,
      newId(),
      userKey,
      clientKey,
    ),
    e.DB.prepare(
      `insert into settings(key,value) select ?,? where exists
       (select 1 from settings where key=? and json_extract(value,'$.owner')=?)`,
    ).bind(
      handoffReference(owner).key,
      handoffReference(owner).value,
      key,
      owner,
    ),
  ]);
  const value = (result[2]?.results[0] as { value?: string } | undefined)
    ?.value;
  if (!value) throw unavailable();
  const cap = Object.freeze({ [receiptBrand]: true as const });
  receipts.set(cap, {
    env: e,
    api: oauthApi(e),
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
  });
  return cap;
}

async function sameAuthority(r: Receipt) {
  if ((await oauthStoreAuthority(r.env)).authority !== r.record.authority)
    throw unavailable();
}

async function transition(r: Receipt, record: RecordValue) {
  const value = JSON.stringify(record);
  r.possibleValues.add(value);
  const result = await r.env.DB.prepare(
    `update settings set value=? where key=? and value=?${record.phase === "writing" ? ` and ${OWNED}` : ""}`,
  )
    .bind(
      value,
      r.key,
      r.value,
      ...(record.phase === "writing" ? ownedArgs(r) : []),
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
  Object.defineProperty(r.env.OAUTH_KV, "oauthAuthorizationEffect", {
    value: (input: unknown) => authorizationEffect(r, input),
  });
  Object.defineProperty(r.env.OAUTH_KV, "oauthAuthorizationIntent", {
    value: async (input: unknown) => {
      if (!input || typeof input !== "object" || Array.isArray(input))
        throw unavailable();
      const v = input as Record<string, unknown>;
      if (
        Object.keys(v).sort().join(",") !==
          "clientId,grantId,revokeGrantIds,stage,userId" ||
        v.userId !== r.record.userId ||
        v.clientId !== r.record.clientId ||
        !canonicalId(v.grantId) ||
        !Array.isArray(v.revokeGrantIds) ||
        !v.revokeGrantIds.every(canonicalId) ||
        new Set(v.revokeGrantIds).size !== v.revokeGrantIds.length ||
        v.revokeGrantIds.includes(v.grantId) ||
        (v.stage !== "prepared" && v.stage !== "provider-returned") ||
        !r.busy ||
        r.uncertain ||
        r.record.phase !== "writing"
      )
        throw unavailable();
      if (r.effect) throw unavailable();
      const operation: AuthorizationOperation = {
        v: 1,
        kind: "authorization",
        grantId: v.grantId,
        revokeGrantIds: [...v.revokeGrantIds],
        stage: v.stage,
      };
      const old = r.record.operation;
      if (
        v.stage === "prepared"
          ? old !== undefined
          : old?.stage !== "prepared" ||
            old.grantId !== operation.grantId ||
            JSON.stringify(old.revokeGrantIds) !==
              JSON.stringify(operation.revokeGrantIds)
      )
        throw unavailable();
      await sameAuthority(r);
      await transition(r, { ...r.record, operation });
    },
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
    operation?.stage !== "prepared" ||
    !r.route ||
    (v.kind === "new-grant-put"
      ? v.grantId !== operation.grantId ||
        v.index !== 0 ||
        v.tokenIds.length !== 0 ||
        v.cursor !== null ||
        v.nextCursor !== null
      : !operation.revokeGrantIds.includes(v.grantId)) ||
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
  const data = (e: AuthorizationEffect) =>
    JSON.stringify({
      v: 1,
      owner: r.record.owner,
      userGeneration: r.record.userGeneration,
      clientGeneration: r.record.clientGeneration,
      authority: r.record.authority,
      effect: e,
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
    return;
  }
  if (effect.phase === "scan" || effect.phase === "pending") {
    if (r.effect) throw unavailable();
    // The private DB router covers the intent, canonical store branches,
    // checkpoint and unknown suffix, not merely the callback's own SQL.
    const reservation = reserveMaintenanceUnit(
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
  await sameAuthority(r);
  const result = await r.env.DB.prepare(
    `update settings set value=? where key=? and value=? and ${OWNED}`,
  )
    .bind(data(effect), key, r.effect.value, ...ownedArgs(r))
    .run();
  if (result.meta.changes !== 1) throw unavailable();
  r.route.DB = undefined;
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
     and json_extract(value,'$.phase')='admitted' order by key limit 1`,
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

async function cancelReceiptRow(env: Env, row: ReceiptRow) {
  const record = JSON.parse(row.value) as RecordValue;
  if (
    !canonicalId(record.owner) ||
    row.key !== `oauth:receipt:${record.owner}` ||
    record.phase !== "admitted" ||
    record.operation !== undefined ||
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
    record.phase !== "provider" ||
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
    record.operation?.v !== 1 ||
    record.operation.kind !== "authorization" ||
    record.operation.stage !== "provider-returned" ||
    record.operation.grantId !== record.grantId ||
    !Array.isArray(record.operation.revokeGrantIds) ||
    !record.operation.revokeGrantIds.every(canonicalId)
  )
    throw unavailable();
  const e = oauthEnv(env);
  const cap = Object.freeze({ [receiptBrand]: true as const });
  receipts.set(cap, {
    env: e,
    api: oauthApi(e),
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
): Promise<false | "receipt" | "effect"> {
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
       (select 1 from audit_events a join counters c on c.key=? and c.n=1
        where a.id=? and a.actor_kind='user' and a.actor_id=?
          and a.action='agent.grant' and a.target_type='agent_grant'
          and a.target_id=? and json_extract(a.detail,'$.clientId')=?
          and json_extract(a.detail,'$.clientName')=?))`;
  const proofArgs = [
    r.phase,
    `client:${r.clientId}`,
    r.auditId,
    r.userId,
    r.grantId ?? null,
    r.clientId,
    r.clientName ?? null,
  ];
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
        : !r.operation?.revokeGrantIds.includes(effect.grantId)) ||
      child.key !==
        effectKey(r.owner, effect.kind, effect.grantId, effect.index) ||
      (r.phase !== "aborted" && effect.phase !== "definite")
    )
      return false;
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
        and not exists(select 1 from settings where key>=? and key<? and not (key>=? and key<?))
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
        ...proofArgs,
      ),
      env.DB.prepare(
        "delete from settings where key=? and value=? and changes()=1",
      ).bind(refKey, refValue),
    ]);
    return result[0]?.meta.changes === 1 ? "effect" : false;
  }
  const result = await env.DB.prepare(
    `delete from settings where key=? and value=?
     and not exists(select 1 from settings where key>=? and key<?) and ${proof}`,
  )
    .bind(row.key, row.value, prefix, end, ...proofArgs)
    .run();
  return result.meta.changes === 1 ? "receipt" : false;
}

type ReceiptMaintenanceOutcome =
  | "empty"
  | "cancelled"
  | "committed"
  | "collected"
  | "effect-collected"
  | "retained"
  | "deferred";
export interface ReceiptMaintenanceReport {
  outcome: ReceiptMaintenanceOutcome;
  complete: boolean;
  checkpointed: boolean;
  reason?: "malformed" | "pending" | "referenced" | "operation_failed";
}
const RECEIPT_CURSOR = "oauth:receipt-maintenance:cursor";

/**
 * One fair, closed maintenance unit. Cursor state confers no authority over
 * a receipt: every mutation still compares that exact receipt value. Scan
 * hints may be reset, but no unresolved receipt or control is deleted.
 */
export async function maintainAuthorizationReceipts(
  env: Env,
): Promise<ReceiptMaintenanceReport> {
  // Cold envelope: cursor init/read/reset 5 + forward/wrap selection 6 +
  // recovery body 16 + positive finish/ref release 4 + checkpoint 1 = 32.
  // This is reserved in full before any processing/checkpoint side effect.
  const unit = await maintenanceUnit(env, 32, async (e) => {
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
      } catch {
        record = undefined;
        reason = "malformed";
      }
      outcome = "retained";
      if (record) {
        try {
          if (record.phase === "admitted") {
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
                collected === "effect" ? "effect-collected" : "collected";
            else reason = "referenced";
          } else reason = "pending";
        } catch {
          // Preserve malformed/authority-failed work and move the scan hint
          // forward. A retained result is never successful completion/ACK.
          reason = "operation_failed";
        }
      }
    }
    const next = JSON.stringify({ v: 1, after: row?.key ?? "" });
    const checkpoint = await e.DB.prepare(
      "update settings set value=? where key=? and value=?",
    )
      .bind(next, RECEIPT_CURSOR, cursor)
      .run();
    const checkpointed = checkpoint.meta.changes === 1;
    return {
      outcome,
      complete: checkpointed && outcome === "empty",
      checkpointed,
      ...(reason ? { reason } : {}),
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
     join audit_events a on a.id=? and a.actor_kind='user'
       and a.actor_id=? and a.action='agent.grant'
       and a.target_type='agent_grant' and a.target_id=?
       and json_extract(a.detail,'$.clientId')=?
       and json_extract(a.detail,'$.clientName')=?
     where r.key=? and r.value=?`,
  )
    .bind(
      `client:${r.record.clientId}`,
      r.record.auditId,
      r.record.userId,
      r.record.grantId,
      r.record.clientId,
      r.record.clientName,
      r.key,
      value,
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
    await transition(r, { ...r.record, phase: "writing" });
    if (!(await r.api.lookupClient(r.record.clientId))) throw unavailable();
    bindAuthorizationIntent(r);
    const result = await r.api.completeAuthorization({
      ...options,
      metadata: { ...options.metadata, oaReceiptOwner: r.record.owner },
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
      if (r.route) r.route.DB = undefined;
      r.effect.reservation?.release();
      r.effect = undefined;
    }
    r.busy = false;
  }
}

/** Fixed n1 + original audit + exact receipt transition, one D1 batch. */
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
         and exists(select 1 from audit_events where id=?)`,
      ).bind(
        value,
        r.key,
        r.value,
        ...args,
        `client:${r.record.clientId}`,
        r.record.auditId,
      ),
    ]);
    if (result[2]?.meta.changes !== 1) throw unavailable();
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
