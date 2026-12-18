import { newId } from "@oa/shared";
import { configuredOwnerEmail } from "../billing/contact.js";
import type { Env } from "../env.js";
import { maintenanceCensus } from "../services/maintenance-budget.js";
import { parseRefreshPin } from "./oauth-refresh-fences.js";
import { releaseRefreshInvalidation } from "./oauth-refresh-invalidation.js";
import {
  refreshAdmissionStatements,
  refreshFinishConfirmation,
  refreshFinishStatements,
  refreshFirstSealStatements,
  refreshRecoveredFinishStatements,
} from "./oauth-refresh-sql.js";
import {
  parseRefreshFinish,
  parseRefreshGroup,
  parseRefreshMember,
  parseRefreshScope,
  parseRefreshWriter,
  quiescentCurrentSQL,
  REFRESH_CHECKED_GENESIS,
  type RefreshGroup,
  type RefreshMember,
  type RefreshScope,
  type RefreshWriter,
  refreshGroupKey,
  refreshMemberKey,
  refreshScopeOf,
} from "./oauth-refresh-state.js";
import { oauthStoreAuthority, TOMBSTONE_KV_DAYS } from "./oauth-store.js";

type Row = { key: string; value: string };
type Authority = Awaited<ReturnType<typeof oauthStoreAuthority>>;
const fail = () => new Error("oauth_refresh_ownership_unavailable");
const text = JSON.stringify;
const canonical = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(v);
const hash = async (v: unknown) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text(v))),
    ),
  )
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");
const hex = (s: string) =>
  Array.from(new TextEncoder().encode(s))
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
export const refreshPinKey = (user: string, grant: string) =>
  `oauth:refresh-pin:${hex(user)}:${grant}`;
const groupRef = (owner: string, group: string) =>
  `oauth:writer-ref:${owner}:refresh:${group}`;
const pinRefPrefix = (g: Pick<RefreshScope, "userId" | "grantId">) =>
  `oauth:refresh-pin-ref:${hex(g.userId)}:${g.grantId}:`;

declare const originalBrand: unique symbol;
export type OriginalRefresh = { readonly [originalBrand]: true };
type Original = {
  request: object;
  store: object;
  scope: RefreshScope;
  root: RefreshWriter;
  value: string;
  member: RefreshMember;
  memberValue: string;
  state: "admitted" | "finishing" | "finished";
};
const originals = new WeakMap<OriginalRefresh, Original>();
const original = (cap: OriginalRefresh, request: object, store: object) => {
  const r = originals.get(cap);
  if (
    !r ||
    r.request !== request ||
    r.store !== store ||
    r.state !== "admitted"
  )
    throw fail();
  return r;
};
const row = (db: D1Database, key: string) =>
  db
    .prepare("select key,value from settings where key=?")
    .bind(key)
    .first<Row>();
const exec = async (
  db: D1Database,
  statements: readonly string[],
  frame: object,
) => {
  const value = text(frame);
  return db.batch(statements.map((sql) => db.prepare(sql).bind(value)));
};

/** Called only after the canonical original SDK verified token/props/callback.
 * The complete frame is built here, not accepted from HTTP or a recovery DTO.
 * Maintenance cannot allocate or mint through this original-live entry.
 */
export async function admitOriginalRefresh(
  env: Env,
  request: object,
  store: object,
  scopeInput: RefreshScope,
  input: {
    owner: string;
    digest: string;
    parentId: string;
    successorId: string;
    preparedInitialCurrentId: string;
  },
) {
  if (maintenanceCensus()) throw fail();
  const scope = parseRefreshScope(scopeInput);
  if (
    ![
      input.owner,
      input.parentId,
      input.successorId,
      input.preparedInitialCurrentId,
    ].every(canonical) ||
    !/^[a-f0-9]{64}$/.test(input.digest)
  )
    throw fail();
  const a = await oauthStoreAuthority(env);
  if (a.authority !== scope.authority) throw fail();
  const candidate = newId();
  const userControl = `oauth:control:user:${encodeURIComponent(scope.userId)}`;
  const clientControl = `oauth:control:client:${encodeURIComponent(scope.clientId)}`;
  const g: RefreshGroup = {
    ...scope,
    v: 1,
    family: "refresh-group",
    id: candidate,
    userControl,
    clientControl,
    predecessor: null,
    summary: {
      allocated: 0,
      live: 0,
      finished: 0,
      finishHead: null,
      checked: 0,
      checkedHash: REFRESH_CHECKED_GENESIS,
    },
    gcThrough: 0,
    gc: { phase: "members", after: "", removed: 0 },
    phase: "open",
    seal: null,
    drained: null,
    successor: null,
  };
  const base = {
    v: 1 as const,
    owner: input.owner,
    kind: "refresh" as const,
    clientId: scope.clientId,
    userId: scope.userId,
    grantId: scope.grantId,
    authority: scope.authority,
    userGeneration: scope.userGeneration,
    clientGeneration: scope.clientGeneration,
    digest: input.digest,
    phase: "writing" as const,
    count: 0,
    refresh: {
      group: candidate,
      ordinal: 0,
      parentId: input.parentId,
      successorId: input.successorId,
      clientDigest: scope.clientDigest,
      grantPolicyDigest: scope.grantPolicyDigest,
      finish: null,
    },
  };
  const ownRoot = `oauth:writer:${input.owner}`;
  const ownRequestRef = `oauth:writer-ref:${input.owner}:request`;
  const memberBase = {
    v: 1,
    family: "refresh-member",
    group: null,
    ordinal: 0,
    owner: input.owner,
    scope,
    admissionDigest: input.digest,
    parentId: input.parentId,
    successorId: input.successorId,
    root: ownRoot,
    requestRef: ownRequestRef,
    groupRef: null,
    finish: null,
    phase: "joined",
    proof: null,
  };
  const frame = {
    ...scope,
    userControl,
    clientControl,
    owner: input.owner,
    ownerEmail: configuredOwnerEmail(env),
    authorityRows: a.markerRows,
    candidateId: candidate,
    candidateGroupBase: text(g),
    pinRefPrefix: pinRefPrefix(scope),
    pinKey: refreshPinKey(scope.userId, scope.grantId),
    pinValue: text({
      v: 1,
      family: "refresh-pin",
      userId: scope.userId,
      grantId: scope.grantId,
      revoked: false,
    }),
    ownRoot,
    ownRequestRef,
    routeKey: `oauth:refresh-route:${input.owner}`,
    writerBase: text(base),
    memberBase: text(memberBase),
    groupRefBase: text({
      v: 1,
      family: "refresh-member-ref",
      group: null,
      owner: input.owner,
    }),
    requestRefValue: text({ v: 1, owner: input.owner, kind: "request" }),
    admissionDigest: input.digest,
    parentId: input.parentId,
    successorId: input.successorId,
    preparedInitialCurrentId: input.preparedInitialCurrentId,
    grantKey: `grant:${scope.userId}:${scope.grantId}`,
    rotationKey: `rotation:grant:${scope.userId}:${scope.grantId}`,
    nowS: Math.floor(Date.now() / 1000),
  };
  let error: unknown;
  try {
    await exec(env.DB, refreshAdmissionStatements(), frame);
  } catch (e) {
    error = e;
  }
  // Exactly the original owner; an ambiguous write NEVER retries allocation.
  const observed =
    await env.DB.prepare(`select r.value as root,m.value as member,q.value as requestRef,p.value as groupRef
    from settings r join settings m on m.key='oauth:refresh-member:'||json_extract(r.value,'$.refresh.group')||':'||printf('%016d',json_extract(r.value,'$.refresh.ordinal'))
    join settings q on q.key=?2 join settings p on p.key='oauth:writer-ref:'||?3||':refresh:'||json_extract(r.value,'$.refresh.group')
    where r.key=?1`)
      .bind(ownRoot, ownRequestRef, input.owner)
      .first<{
        root: string;
        member: string;
        requestRef: string;
        groupRef: string;
      }>();
  if (!observed) throw error ?? fail();
  const root = parseRefreshWriter(observed.root),
    member = parseRefreshMember(observed.member);
  if (
    root.owner !== input.owner ||
    root.digest !== input.digest ||
    root.phase !== "writing" ||
    member.owner !== root.owner ||
    member.group !== root.refresh.group ||
    member.ordinal !== root.refresh.ordinal ||
    member.admissionDigest !== input.digest ||
    text(member.scope) !== text(scope) ||
    observed.requestRef !== frame.requestRefValue ||
    observed.groupRef !==
      text({
        v: 1,
        family: "refresh-member-ref",
        group: member.group,
        owner: root.owner,
        ordinal: member.ordinal,
      })
  )
    throw fail();
  const cap = Object.freeze({}) as OriginalRefresh;
  originals.set(cap, {
    request,
    store,
    scope,
    root,
    value: observed.root,
    member,
    memberValue: observed.member,
    state: "admitted",
  });
  return { cap, root, value: observed.root };
}

function finishFrame(
  scope: RefreshScope,
  root: RefreshWriter,
  value: string,
  member: RefreshMember,
  memberValue: string,
  a: Authority,
  next: RefreshWriter,
  terminalValue = text(next),
) {
  return {
    ...scope,
    groupId: member.group,
    groupKey: refreshGroupKey(member.group),
    owner: root.owner,
    userControl: `oauth:control:user:${encodeURIComponent(scope.userId)}`,
    clientControl: `oauth:control:client:${encodeURIComponent(scope.clientId)}`,
    ownRoot: member.root,
    ownMember: refreshMemberKey(member.group, member.ordinal),
    ownGroupRef: member.groupRef,
    ownRequestRef: member.requestRef,
    requestRefValue: text({ v: 1, owner: root.owner, kind: "request" }),
    oldRoot: value,
    oldMember: memberValue,
    terminalRootBase: terminalValue,
    authorityRows: a.markerRows,
    groupRefBase: text({
      v: 1,
      family: "refresh-member-ref",
      group: member.group,
      owner: root.owner,
    }),
    admissionDigest: member.admissionDigest,
  };
}

/** Only the actual original request calls this after its full existing drain. */
export async function finishOriginalRefresh(
  env: Env,
  cap: OriginalRefresh,
  request: object,
  store: object,
  value: string,
  nextValue: string,
) {
  const r = original(cap, request, store);
  r.state = "finishing";
  const root = parseRefreshWriter(value),
    next = parseRefreshWriter(nextValue);
  if (
    root.owner !== r.root.owner ||
    root.refresh.group !== r.member.group ||
    next.owner !== root.owner ||
    next.count !== root.count ||
    next.lifetimeSettled !== true ||
    next.refresh.finish !== null
  )
    throw fail();
  if (next.phase === "unknown") {
    const out = await env.DB.prepare(
      "update settings set value=? where key=? and value=? and exists(select 1 from settings where key=? and value=?)",
    )
      .bind(
        nextValue,
        r.member.root,
        value,
        r.member.groupRef,
        text({
          v: 1,
          family: "refresh-member-ref",
          group: r.member.group,
          owner: root.owner,
          ordinal: r.member.ordinal,
        }),
      )
      .run();
    if (out.meta.changes !== 1) throw fail();
    r.state = "finished";
    return { complete: false, value: nextValue };
  }
  const a = await oauthStoreAuthority(env);
  if (a.authority !== r.scope.authority) throw fail();
  const frame = finishFrame(
    r.scope,
    root,
    value,
    r.member,
    r.memberValue,
    a,
    next,
    nextValue,
  );
  let failure: unknown;
  try {
    await exec(env.DB, refreshFinishStatements(), frame);
  } catch (e) {
    failure = e;
  }
  const terminal = await env.DB.prepare(
    "select value from settings where key=?2 and (" +
      refreshFinishConfirmation +
      ")",
  )
    .bind(text(frame), r.member.root)
    .first<string>("value");
  if (!terminal) throw failure ?? fail();
  const end = parseRefreshWriter(terminal);
  if (
    end.owner !== root.owner ||
    end.digest !== root.digest ||
    end.count !== root.count ||
    !end.refresh.finish
  )
    throw failure ?? fail();
  r.state = "finished";
  return { complete: true, value: terminal };
}

const guard = (g: RefreshGroup, value: string) => ({
  sql: "exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)",
  args: [
    refreshGroupKey(g.id),
    value,
    "oauth:refresh-seal:" + g.id,
    text(g.seal),
  ] as unknown[],
});
const effectKey = (owner: string, index: number) =>
  `oauth:writer-effect:${owner}:${index.toString().padStart(16, "0")}`;
export const positiveRefreshEffect = (
  effect: Record<string, unknown>,
  root: RefreshWriter,
  key: string,
  index: number,
) => {
  const out = effect.outcome as Record<string, unknown> | undefined;
  const target = effect.target as Record<string, unknown> | undefined;
  return (
    effect.v === 1 &&
    effect.owner === root.owner &&
    effect.index === index &&
    effect.authority === root.authority &&
    effect.userGeneration === root.userGeneration &&
    effect.clientGeneration === root.clientGeneration &&
    target?.userId === root.userId &&
    target?.grantId === root.grantId &&
    ["grant-put", "token-put"].includes(target.kind as string) &&
    effect.phase === "definite" &&
    out?.v === 1 &&
    out.owner === root.owner &&
    out.effectId === key &&
    ((out.method === "settled" &&
      ["applied", "not-required"].includes(out.authoritative as string)) ||
      (out.method === "not-started" && out.authoritative === "not-required") ||
      (out.method === "unknown" &&
        out.authoritative === "unknown" &&
        out.physical === "settled"))
  );
};

async function sealQuiescent(
  db: D1Database,
  g: RefreshGroup,
  value: string,
  a: Authority,
) {
  if (g.phase !== "open" || g.summary.live !== 0) return false;
  const next: RefreshGroup = {
    ...g,
    phase: "sealed",
    seal: {
      id: g.id,
      through: g.summary.allocated,
      reason: "quiescent",
      initialSummary: { ...g.summary },
    },
  };
  await exec(db, refreshFirstSealStatements(), {
    ...g,
    groupId: g.id,
    groupKey: refreshGroupKey(g.id),
    oldGroup: value,
    newGroup: text(next),
    sealReason: "quiescent",
    sealKey: `oauth:refresh-seal:${g.id}`,
    sealValue: text(next.seal),
    authorityRows: a.markerRows,
  });
  return true;
}

/** C orphan handoff to an ordinary exclusive producer. Only a complete
 * closed quiescent certificate may release either marker; every root/member/
 * FinishLink/PinRef stays in the original bounded inventory for P/D/G. This
 * is not age-based release and cannot detach a live/unknown original. */
export async function releaseQuiescentRefreshControls(
  env: Env,
  input: {
    userId?: string;
    clientId: string;
    compatibleRefreshScope?: RefreshScope;
  },
) {
  const keys = [
    `oauth:control:client:${encodeURIComponent(input.clientId)}`,
    ...(input.userId
      ? [`oauth:control:user:${encodeURIComponent(input.userId)}`]
      : []),
  ];
  const found = await env.DB.prepare(
    "select distinct g.key,g.value from settings c join settings g on g.key='oauth:refresh-group:'||json_extract(c.value,'$.producer') where c.key in (select value from json_each(?)) and json_extract(c.value,'$.producerKind')='refresh-group'",
  )
    .bind(text(keys))
    .all<Row>();
  for (const observed of found.results) {
    const g = parseRefreshGroup(observed.value);
    if (
      observed.key !== refreshGroupKey(g.id) ||
      (g.clientId !== input.clientId && g.userId !== input.userId)
    )
      throw fail();
    if (
      g.summary.live !== 0 ||
      (input.compatibleRefreshScope &&
        text(refreshScopeOf(g)) === text(input.compatibleRefreshScope))
    )
      continue;
    const a = await oauthStoreAuthority(env);
    if (
      input.compatibleRefreshScope &&
      a.authority !== input.compatibleRefreshScope.authority
    )
      throw fail();
    let value = observed.value;
    if (g.phase === "open") {
      let failure: unknown;
      try {
        await sealQuiescent(env.DB, g, value, a);
      } catch (error) {
        if (!input.compatibleRefreshScope) throw error;
        failure = error;
      }
      const sealed = await env.DB.prepare(
        "select (select value from settings where key=?1) as value,(select value from settings where key=?2) as seal",
      )
        .bind(observed.key, `oauth:refresh-seal:${g.id}`)
        .first<{ value: string | null; seal: string | null }>();
      if (!sealed?.value) throw failure ?? fail();
      if (failure) {
        // Only the incompatible-scope adapter can reconcile this fixed S reply.
        // Another original must have installed THIS exact immutable seal;
        // arbitrary storage errors or a different closer remain failures.
        const expected = text({
          id: g.id,
          through: g.summary.allocated,
          reason: "quiescent",
          initialSummary: { ...g.summary },
        });
        const actual = parseRefreshGroup(sealed.value);
        if (
          sealed.seal !== expected ||
          text(actual.seal) !== expected ||
          !["sealed", "drained"].includes(actual.phase) ||
          text(refreshScopeOf(actual)) !== text(refreshScopeOf(g))
        )
          throw failure;
      }
      value = sealed.value;
    }
    // One materialized eligibility snapshot for BOTH marker rows. It cannot
    // release one row then reinterpret a partial handoff as authority for two.
    const current = parseRefreshGroup(value);
    const frame = { ...current, groupId: current.id, groupKey: observed.key };
    await env.DB.prepare(`with eligible as materialized(select g.key from settings g
      where g.key=json_extract(?1,'$.groupKey') and g.value=?2 and ${quiescentCurrentSQL()})
      update settings set value=json_remove(value,'$.producer','$.producerKind')
      where key in (json_extract(?1,'$.userControl'),json_extract(?1,'$.clientControl'))
      and json_extract(value,'$.producer')=json_extract(?1,'$.id') and json_extract(value,'$.producerKind')='refresh-group'
      and exists(select 1 from eligible)`)
      .bind(text(frame), value)
      .run();
  }
}

/** A compatible original goes directly to AR. A positively completed old
 * scope can instead hand off its markers, including a supported callback's
 * new nonrotation policy. Live or unknown old scopes are never detached.
 */
export async function releaseIncompatibleRefreshControls(
  env: Env,
  scope: RefreshScope,
) {
  const keys = [
    `oauth:control:user:${encodeURIComponent(scope.userId)}`,
    `oauth:control:client:${encodeURIComponent(scope.clientId)}`,
  ];
  const old = await env.DB.prepare(
    "select 1 from settings c join settings g on g.key='oauth:refresh-group:'||json_extract(c.value,'$.producer')" +
      " where c.key in (select value from json_each(?1)) and json_extract(c.value,'$.producerKind')='refresh-group'" +
      " and not (json_extract(g.value,'$.userId')=json_extract(?2,'$.userId')" +
      " and json_extract(g.value,'$.clientId')=json_extract(?2,'$.clientId')" +
      " and json_extract(g.value,'$.grantId')=json_extract(?2,'$.grantId')" +
      " and json_extract(g.value,'$.userGeneration')=json_extract(?2,'$.userGeneration')" +
      " and json_extract(g.value,'$.clientGeneration')=json_extract(?2,'$.clientGeneration')" +
      " and json_extract(g.value,'$.authority')=json_extract(?2,'$.authority')" +
      " and json_extract(g.value,'$.policyStamp')=json_extract(?2,'$.policyStamp')" +
      " and json_extract(g.value,'$.clientDigest')=json_extract(?2,'$.clientDigest')" +
      " and json_extract(g.value,'$.grantPolicyDigest')=json_extract(?2,'$.grantPolicyDigest')) limit 1",
  )
    .bind(text(keys), text(scope))
    .first();
  if (old)
    await releaseQuiescentRefreshControls(env, {
      userId: scope.userId,
      clientId: scope.clientId,
      compatibleRefreshScope: scope,
    });
}

export async function refreshClosingFrame(
  db: D1Database,
  g: RefreshGroup,
  value: string,
  a: Authority,
  parseParent: RefreshParentParser,
  prospective?: { key: string; value: string; parent: Row },
) {
  const controls = (
    await db
      .prepare(`select key,value,case json_extract(value,'$.closingPurpose')
      when 'retirement' then 'oauth:retirement:' when 'user-retirement' then 'oauth:user-retirement:'
      when 'replacement' then 'oauth:receipt:' when 'refresh-invalidation' then 'oauth:refresh-invalidation:' end ||json_extract(value,'$.closer') as parentKey,
    (select p.value from settings p where p.key=case json_extract(settings.value,'$.closingPurpose')
      when 'retirement' then 'oauth:retirement:' when 'user-retirement' then 'oauth:user-retirement:'
      when 'replacement' then 'oauth:receipt:' when 'refresh-invalidation' then 'oauth:refresh-invalidation:' end ||json_extract(settings.value,'$.closer')) as parentValue
    from settings where key in (?,?)`)
      .bind(g.userControl, g.clientControl)
      .all<Row & { parentKey: string | null; parentValue: string | null }>()
  ).results;
  if (prospective) {
    const own = controls.find((c) => c.key === prospective.key);
    if (!own) throw fail();
    own.value = prospective.value;
    own.parentKey = prospective.parent.key;
    own.parentValue = prospective.parent.value;
  }
  for (const observed of controls) {
    const c = JSON.parse(observed.value);
    if (c.phase === "closing") {
      if (!observed.parentKey || !observed.parentValue) throw fail();
      await parseParent(
        { key: observed.parentKey, value: observed.parentValue },
        c.closingPurpose,
        g,
        observed.key,
      );
    }
  }
  const closed = controls.find((c) => {
    const v = JSON.parse(c.value);
    return (
      (!prospective || c.key === prospective.key) &&
      v.phase === "closing" &&
      v.producer === g.id &&
      v.producerKind === "refresh-group"
    );
  });
  if (!closed) return undefined;
  const c = JSON.parse(closed.value);
  if (
    !canonical(c.closer) ||
    ![
      "retirement",
      "user-retirement",
      "replacement",
      "refresh-invalidation",
    ].includes(c.closingPurpose)
  )
    throw fail();
  const family = (purpose: string) =>
    (
      ({
        retirement: "client-retirement",
        "user-retirement": "user-retirement",
        replacement: "receipt-replacement",
        "refresh-invalidation": "ordinary-invalidation",
      }) as Record<string, string>
    )[purpose];
  if (!closed.parentValue || !closed.parentKey) throw fail();
  const seal = g.seal ?? {
    id: g.id,
    through: g.summary.allocated,
    reason:
      c.closingPurpose === "refresh-invalidation"
        ? "invalidation"
        : "exclusive-contender",
    initialSummary: { ...g.summary },
  };
  const next = g.phase === "open" ? { ...g, phase: "sealed", seal } : g;
  const frame: Record<string, unknown> = {
    ...g,
    groupId: g.id,
    groupKey: refreshGroupKey(g.id),
    oldGroup: value,
    newGroup: text(next),
    sealReason: seal.reason,
    sealKey: `oauth:refresh-seal:${g.id}`,
    sealValue: text(seal),
    authorityRows: a.markerRows,
    parentFamily: family(c.closingPurpose),
    parentPurpose: c.closingPurpose,
    parentOwner: c.closer,
    parentKey: closed.parentKey,
    parentValue: closed.parentValue,
    parentControl: closed.key,
    parentGeneration: c.generation,
  };
  for (const kind of ["user", "client"] as const) {
    const observed = controls.find(
      (r) => r.key === (kind === "user" ? g.userControl : g.clientControl),
    );
    if (!observed) throw fail();
    const v = JSON.parse(observed.value);
    Object.assign(frame, {
      [kind + "ControlValue"]: observed.value,
      [kind + "CloseOwner"]: v.closer,
      [kind + "ClosePurpose"]: v.closingPurpose,
      [kind + "CloseFamily"]: family(v.closingPurpose),
      [kind + "CloseKey"]: observed.parentKey,
      [kind + "CloseValue"]: observed.parentValue,
    });
  }
  return frame;
}

async function sealClosing(
  db: D1Database,
  g: RefreshGroup,
  value: string,
  a: Authority,
  parseParent: RefreshParentParser,
) {
  const frame = await refreshClosingFrame(db, g, value, a, parseParent);
  if (!frame) return false;
  await exec(db, refreshFirstSealStatements(), frame);
  return true;
}

/** Changes only the drained GROUP's producer fields, never a parent's closer. */
async function detachDrained(db: D1Database, g: RefreshGroup, value: string) {
  const out = await db
    .prepare(`update settings set value=json_remove(value,'$.producer','$.producerKind')
    where ((key=? and json_extract(value,'$.generation')=?) or (key=? and json_extract(value,'$.generation')=?))
    and json_extract(value,'$.producer')=? and json_extract(value,'$.producerKind')='refresh-group'
    and exists(select 1 from settings where key=? and value=? and json_extract(value,'$.phase')='drained') and exists(select 1 from settings where key=? and value=?)`)
    .bind(
      g.userControl,
      g.userGeneration,
      g.clientControl,
      g.clientGeneration,
      g.id,
      refreshGroupKey(g.id),
      value,
      "oauth:refresh-seal:" + g.id,
      text(g.seal),
    )
    .run();
  return (out.meta.changes ?? 0) > 0;
}

async function collectGroup(
  db: D1Database,
  g: RefreshGroup,
  value: string,
  releaseReceipt: RefreshReceiptCloser,
) {
  const current = await db
    .prepare(
      "select 1 from settings where key in (?,?) and json_extract(value,'$.producer')=? limit 1",
    )
    .bind(g.userControl, g.clientControl, g.id)
    .first();
  if (current) return "pending-control-detach";
  const external = await db
    .prepare(
      "select key,value from settings where key>=? and key<? order by key limit 1",
    )
    .bind(
      `oauth:refresh-group-ref:${g.id}:`,
      `oauth:refresh-group-ref:${g.id};`,
    )
    .first<Row>();
  if (external) {
    const ref = JSON.parse(external.value);
    if (ref.kind === "invalidation")
      return (await releaseRefreshInvalidation({ DB: db }, value, external))
        ? "invalidation-released"
        : "pending-invalidation";
    if (ref.kind === "replacement")
      return (await releaseReceipt({ DB: db }, value, external))
        ? "replacement-close-released"
        : "pending-replacement-close";
    return "retained-parent";
  }
  if (g.gcThrough < g.summary.checked) {
    const memberKey = refreshMemberKey(g.id, g.gcThrough + 1),
      mrow = await row(db, memberKey);
    if (!mrow) throw fail();
    const m = parseRefreshMember(mrow.value);
    if (
      m.group !== g.id ||
      m.ordinal !== g.gcThrough + 1 ||
      text(m.scope) !== text(refreshScopeOf(g))
    )
      throw fail();
    if (m.phase === "checked") {
      const finish = parseRefreshFinish(
        m.proof.finish.key,
        m.proof.finish.value,
      );
      if (
        finish.member !== memberKey ||
        finish.terminal.value !== m.proof.terminal.value ||
        finish.terminal.key !== m.proof.terminal.key ||
        text(m.finish) !==
          text(parseRefreshWriter(finish.terminal.value).refresh.finish)
      )
        throw fail();
      const next = { ...m, phase: "collecting" };
      const out = await db.batch([
        db
          .prepare(
            "update settings set value=? where key=? and value=? and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and json_remove(value,'$.gc')=?)",
          )
          .bind(
            text(next),
            memberKey,
            mrow.value,
            refreshGroupKey(g.id),
            value,
            m.root,
            m.proof.terminal.value,
          ),
        db
          .prepare(
            "delete from settings where key=? and value=? and changes()=1",
          )
          .bind(
            m.groupRef,
            text({
              v: 1,
              family: "refresh-member-ref",
              group: g.id,
              owner: m.owner,
              ordinal: m.ordinal,
            }),
          ),
      ]);
      return out[0]?.meta.changes === 1
        ? "member-gc-released"
        : "pending-member-proof";
    }
    if (m.phase === "collected") {
      const next = { ...g, gcThrough: m.ordinal };
      const out = await db
        .prepare(
          "update settings set value=? where key=? and value=? and exists(select 1 from settings where key=? and value=?) and not exists(select 1 from settings where key=?)",
        )
        .bind(
          text(next),
          refreshGroupKey(g.id),
          value,
          memberKey,
          mrow.value,
          m.root,
        )
        .run();
      return out.meta.changes === 1
        ? "member-gc-checkpointed"
        : "pending-root-gc";
    }
    return "pending-root-gc";
  }
  // First remove one retained member/link only after ALL root-GC certificates.
  const prefix =
    g.gc.phase === "members"
      ? `oauth:refresh-member:${g.id}:`
      : `oauth:refresh-finish:${g.id}:`;
  const end = prefix.slice(0, -1) + ";";
  const child = await db
    .prepare(
      "select key,value from settings where key>=? and key<? order by key limit 1",
    )
    .bind(prefix, end)
    .first<Row>();
  if (child) {
    if (g.gc.phase === "members") {
      const m = parseRefreshMember(child.value);
      if (
        m.group !== g.id ||
        m.phase !== "collected" ||
        m.ordinal !== g.gc.removed + 1 ||
        m.proof.sealId !== g.seal?.id ||
        child.key !== refreshMemberKey(g.id, m.ordinal) ||
        m.ordinal > g.gcThrough
      )
        throw fail();
    } else {
      const link = parseRefreshFinish(child.key, child.value);
      if (
        link.group !== g.id ||
        link.sequence !== g.gc.removed + 1 ||
        link.sequence > g.summary.finished
      )
        throw fail();
    }
    const next = {
      ...g,
      gc: { ...g.gc, after: child.key, removed: g.gc.removed + 1 },
    };
    const out = await db.batch([
      db
        .prepare(
          "delete from settings where key=? and value=? and exists(select 1 from settings where key=? and value=?)",
        )
        .bind(child.key, child.value, refreshGroupKey(g.id), value),
      db
        .prepare(
          "update settings set value=? where key=? and value=? and changes()=1",
        )
        .bind(text(next), refreshGroupKey(g.id), value),
      db
        .prepare(
          "select json(case when exists(select 1 from settings where key=? and value=?) and not exists(select 1 from settings where key=?) then 'true' else '!' end)",
        )
        .bind(refreshGroupKey(g.id), text(next), child.key),
    ]);
    return out[0]?.meta.changes === 1
      ? "group-child-collected"
      : "pending-group-child";
  }
  if (g.gc.phase === "members") {
    if (g.gc.removed !== g.summary.allocated) throw fail();
    await db
      .prepare("update settings set value=? where key=? and value=?")
      .bind(
        text({ ...g, gc: { phase: "finish-links", after: "", removed: 0 } }),
        refreshGroupKey(g.id),
        value,
      )
      .run();
    return "group-links";
  }
  if (g.gc.removed !== g.summary.finished || g.gcThrough !== g.seal?.through)
    throw fail();
  const cutover = await db
    .prepare(
      "select key,value from settings where key>=? and key<? order by key limit 1",
    )
    .bind(`oauth:refresh-cutover:${g.id}:`, `oauth:refresh-cutover:${g.id};`)
    .first<Row>();
  if (cutover) return "retained-cutover";
  const eligibility =
    "exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)" +
    " and exists(select 1 from settings where key=? and value=?)" +
    " and exists(select 1 from settings where key=? and json_valid(value) and json_extract(value,'$.v')=1" +
    " and json_extract(value,'$.family')='refresh-pin' and json_type(value,'$.revoked') in ('true','false')" +
    " and (select count(*) from json_each(settings.value))=5 and json_extract(value,'$.userId')=? and json_extract(value,'$.grantId')=?)" +
    " and not exists(select 1 from settings where key>=? and key<?)" +
    " and not exists(select 1 from settings where key>=? and key<?)" +
    " and not exists(select 1 from settings where key>=? and key<?)" +
    " and not exists(select 1 from settings where key>=? and key<?)" +
    " and not exists(select 1 from settings where key in (?,?) and json_extract(value,'$.producer')=?)";
  const eligibilityArgs = [
    refreshGroupKey(g.id),
    value,
    "oauth:refresh-seal:" + g.id,
    text(g.seal),
    pinRefPrefix(g) + g.id,
    text({
      v: 1,
      family: "refresh-pin-ref",
      group: g.id,
      userId: g.userId,
      grantId: g.grantId,
    }),
    refreshPinKey(g.userId, g.grantId),
    g.userId,
    g.grantId,
    "oauth:refresh-group-ref:" + g.id + ":",
    "oauth:refresh-group-ref:" + g.id + ";",
    "oauth:refresh-member:" + g.id + ":",
    "oauth:refresh-member:" + g.id + ";",
    "oauth:refresh-finish:" + g.id + ":",
    "oauth:refresh-finish:" + g.id + ";",
    "oauth:refresh-cutover:" + g.id + ":",
    "oauth:refresh-cutover:" + g.id + ";",
    g.userControl,
    g.clientControl,
    g.id,
  ];
  const out = await db.batch([
    db
      .prepare(
        "select json(case when " + eligibility + " then 'true' else '!' end)",
      )
      .bind(...eligibilityArgs),
    db
      .prepare(
        "delete from settings where key=? and exists(select 1 from settings where key=? and value=?)",
      )
      .bind(pinRefPrefix(g) + g.id, refreshGroupKey(g.id), value),
    db
      .prepare(
        "update settings set value=case when json_type(value,'$.revoked')='true' then json_set(value,'$.releaseAfter',?4) else value end where key=?1 and not exists(select 1 from settings where key>=?2 and key<?3)",
      )
      .bind(
        refreshPinKey(g.userId, g.grantId),
        pinRefPrefix(g),
        pinRefPrefix(g).slice(0, -1) + ";",
        Math.floor(Date.now() / 1000) + TOMBSTONE_KV_DAYS * 86400,
      ),
    db
      .prepare(
        "delete from settings where key=? and json_type(value,'$.revoked')='false' and not exists(select 1 from settings where key>=? and key<?)",
      )
      .bind(
        refreshPinKey(g.userId, g.grantId),
        pinRefPrefix(g),
        pinRefPrefix(g).slice(0, -1) + ";",
      ),
    db
      .prepare("delete from settings where key=? and value=?")
      .bind(`oauth:refresh-seal:${g.id}`, text(g.seal)),
    db
      .prepare(
        "delete from settings where key=? and exists(select 1 from settings where key=? and value=?)",
      )
      .bind(
        `oauth:refresh-cutover-proof:${g.id}`,
        refreshGroupKey(g.id),
        value,
      ),
    db
      .prepare(
        "delete from settings where key=? and value=? and not exists(select 1 from settings where key>=? and key<?)",
      )
      .bind(
        refreshGroupKey(g.id),
        value,
        `oauth:refresh-group-ref:${g.id}:`,
        `oauth:refresh-group-ref:${g.id};`,
      ),
    db
      .prepare(
        "select json(case when not exists(select 1 from settings where key in (?,?)) then 'true' else '!' end)",
      )
      .bind(refreshGroupKey(g.id), pinRefPrefix(g) + g.id),
  ]);
  return out[6]?.meta.changes === 1
    ? "group-root-collected"
    : "pending-group-gc";
}

async function consumePredecessor(db: D1Database, g: RefreshGroup) {
  if (!g.predecessor) return false;
  const proofKey = `oauth:refresh-cutover-proof:${g.id}`;
  const observed = await db
    .prepare(
      "select (select value from settings where key=?) as cutover,(select value from settings where key=?) as proof",
    )
    .bind(g.predecessor.cutover, proofKey)
    .first<{ cutover: string | null; proof: string | null }>();
  if (!observed) throw fail();
  if (observed.proof) {
    const p = JSON.parse(observed.proof);
    if (
      p.v !== 1 ||
      p.family !== "refresh-cutover-proof" ||
      p.group !== g.id ||
      p.key !== g.predecessor.cutover ||
      p.predecessor !== g.predecessor.group
    )
      throw fail();
    if (observed.cutover !== null && p.value !== observed.cutover) throw fail();
    if (observed.cutover !== null) {
      await db
        .prepare(
          "delete from settings where key=? and value=? and exists(select 1 from settings where key=? and value=?)",
        )
        .bind(g.predecessor.cutover, observed.cutover, proofKey, observed.proof)
        .run();
      return true;
    }
    return false;
  }
  if (!observed.cutover) throw fail();
  const c = JSON.parse(observed.cutover);
  if (
    c.v !== 1 ||
    c.family !== "refresh-cutover" ||
    c.before !== g.predecessor.group ||
    c.after !== g.id ||
    c.userGeneration !== g.userGeneration ||
    c.clientGeneration !== g.clientGeneration ||
    !canonical(c.sealId) ||
    !Number.isSafeInteger(c.summary?.allocated) ||
    c.summary.allocated < 0 ||
    c.summary.live !== 0 ||
    c.summary.finished !== c.summary.allocated ||
    c.finishHead !== c.summary.finishHead
  )
    throw fail();
  const proof = text({
    v: 1,
    family: "refresh-cutover-proof",
    group: g.id,
    predecessor: g.predecessor.group,
    key: g.predecessor.cutover,
    value: observed.cutover,
  });
  await db.batch([
    db
      .prepare(
        "insert into settings(key,value) select ?,? where exists(select 1 from settings where key=? and value=?) on conflict(key) do nothing",
      )
      .bind(proofKey, proof, g.predecessor.cutover, observed.cutover),
    db
      .prepare(
        "delete from settings where key=? and value=? and exists(select 1 from settings where key=? and value=?)",
      )
      .bind(g.predecessor.cutover, observed.cutover, proofKey, proof),
    db
      .prepare(
        "select json(case when exists(select 1 from settings where key=? and value=?) then 'true' else '!' end)",
      )
      .bind(proofKey, proof),
  ]);
  return true;
}

async function verifyMember(db: D1Database, g: RefreshGroup, value: string) {
  if (!g.seal || g.summary.checked >= g.seal.through) return "member-complete";
  const key = refreshMemberKey(g.id, g.summary.checked + 1);
  const mrow = await row(db, key);
  if (!mrow) throw fail();
  const m = parseRefreshMember(mrow.value);
  const rootRow = await row(db, m.root);
  if (!rootRow || !m.finish) return "pending-original";
  const root = parseRefreshWriter(rootRow.value),
    link = await row(db, m.finish.key);
  if (
    text(m.scope) !== text(refreshScopeOf(g)) ||
    root.digest !== m.admissionDigest ||
    root.refresh.parentId !== m.parentId ||
    root.refresh.successorId !== m.successorId ||
    root.refresh.clientDigest !== g.clientDigest ||
    root.refresh.grantPolicyDigest !== g.grantPolicyDigest
  )
    throw fail();
  if (link) {
    const proof = parseRefreshFinish(link.key, link.value);
    if (
      proof.owner !== m.owner ||
      proof.member !== key ||
      proof.ordinal !== m.ordinal ||
      proof.group !== g.id
    )
      throw fail();
  }
  if (
    !link ||
    text(root.refresh.finish) !== text(m.finish) ||
    JSON.parse(link.value).terminal?.value !== rootRow.value ||
    root.owner !== m.owner ||
    root.refresh.ordinal !== m.ordinal ||
    root.refresh.group !== g.id ||
    root.lifetimeSettled !== true ||
    !["committed", "aborted", "interrupted"].includes(root.phase)
  )
    return "pending-original";
  const index = m.phase === "verifying" ? m.progress.nextEffect : 0;
  const priorHash =
    m.phase === "verifying" ? m.progress.effectsHash : REFRESH_CHECKED_GENESIS;
  if (index < root.count) {
    const effect = await row(db, effectKey(root.owner, index));
    if (
      !effect ||
      !positiveRefreshEffect(JSON.parse(effect.value), root, effect.key, index)
    )
      return "pending-positive-effect";
    const next = {
      ...m,
      phase: "verifying",
      proof: null,
      progress: {
        nextEffect: index + 1,
        effectsHash: await hash([priorHash, effect.value]),
        terminal: rootRow,
        finish: link,
      },
    };
    const owned = guard(g, value);
    await db
      .prepare(
        `update settings set value=? where key=? and value=? and ${owned.sql} and exists(select 1 from settings where key=? and value=?)`,
      )
      .bind(
        text(next),
        key,
        mrow.value,
        ...owned.args,
        effect.key,
        effect.value,
      )
      .run();
    return "effect-proven";
  }
  const checkedHash = await hash([
    g.summary.checkedHash,
    key,
    rootRow.value,
    link.value,
    priorHash,
  ]);
  const next = {
    ...m,
    phase: "checked",
    proof: {
      terminal: rootRow,
      effects: root.count,
      effectsHash: priorHash,
      finish: link,
      previousCheckedHash: g.summary.checkedHash,
      checkedHash,
    },
    progress: undefined,
  };
  const updated = {
    ...g,
    summary: { ...g.summary, checked: m.ordinal, checkedHash },
  };
  const out = await db.batch([
    db
      .prepare(
        "update settings set value=? where key=? and value=? and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?) and exists(select 1 from settings where key=? and value=?)",
      )
      .bind(
        text(next),
        key,
        mrow.value,
        refreshGroupKey(g.id),
        value,
        m.root,
        rootRow.value,
        "oauth:refresh-seal:" + g.id,
        text(g.seal),
      ),
    db
      .prepare(
        "update settings set value=? where key=? and value=? and changes()=1",
      )
      .bind(text(updated), refreshGroupKey(g.id), value),
  ]);
  if (out[0]?.meta.changes !== 1 || out[1]?.meta.changes !== 1)
    return "pending-cas";
  return "member-proven";
}

/** Called INSIDE the existing original47 driver on its reserved DB and authority.
 * It neither initializes a cursor nor reserves another maintenance frame.
 * undefined delegates only historical non-group writer rows to that same driver.
 */
export type RefreshReceiptCloser = (
  env: { DB: D1Database },
  groupValue: string,
  ref: Row,
) => Promise<boolean>;
export type RefreshParentParser = (
  row: Row,
  purpose: string,
  group: RefreshGroup,
  control: string,
) => Promise<void>;
export async function advanceSelectedRefresh(
  env: Env,
  selected: Row,
  a: Authority,
  parseParent: RefreshParentParser,
  releaseReceipt: RefreshReceiptCloser,
): Promise<string | undefined> {
  if (!maintenanceCensus()) throw fail();
  const report: { outcome: string } = { outcome: "pending" };
  if (selected.key.startsWith("oauth:refresh-pin:")) {
    const p = parseRefreshPin(selected.value, selected.key);
    if (
      !p.revoked ||
      p.releaseAfter === undefined ||
      p.releaseAfter > Math.floor(Date.now() / 1000)
    )
      return "retained-physical-fence";
    const prefix =
      "oauth:refresh-pin-ref:" + hex(p.userId) + ":" + p.grantId + ":";
    const out = await env.DB.prepare(
      "delete from settings where key=? and value=? and not exists(select 1 from settings where key>=? and key<?)",
    )
      .bind(selected.key, selected.value, prefix, prefix.slice(0, -1) + ";")
      .run();
    return out.meta.changes === 1
      ? "negative-fence-retired"
      : "retained-physical-fence";
  }
  if (selected.key.startsWith("oauth:refresh-group:")) {
    const g = parseRefreshGroup(selected.value);
    if (
      g.authority !== a.authority &&
      !(
        g.phase !== "open" &&
        g.seal?.reason === "quiescent" &&
        g.summary.live === 0 &&
        g.summary.finished === g.summary.allocated
      )
    )
      return "pending-store-authority";
    // A prior-authority quiescent orphan contains only original settled
    // lifetimes. P still checks each old-authority effect; no current store
    // capability, provider call, or unknown-owner release is inferred here.
    if (await consumePredecessor(env.DB, g))
      report.outcome = "cutover-proof-retained";
    else if (g.phase === "open")
      report.outcome =
        (await sealClosing(env.DB, g, selected.value, a, parseParent)) ||
        (await sealQuiescent(env.DB, g, selected.value, a))
          ? "sealed"
          : "pending-original";
    else if (g.phase === "sealed") {
      if (g.summary.checked < g.seal!.through)
        report.outcome = await verifyMember(env.DB, g, selected.value);
      else {
        const next = {
          ...g,
          phase: "drained",
          drained: {
            sealId: g.seal!.id,
            through: g.seal!.through,
            checkedHash: g.summary.checkedHash,
          },
        };
        const result = await env.DB.prepare(
          "update settings set value=? where key=? and value=? and exists(select 1 from settings where key=? and value=?)",
        )
          .bind(
            text(next),
            selected.key,
            selected.value,
            "oauth:refresh-seal:" + g.id,
            text(g.seal),
          )
          .run();
        report.outcome =
          result.meta.changes === 1 ? "group-drained" : "pending-cas";
      }
    } else
      report.outcome = (await detachDrained(env.DB, g, selected.value))
        ? "group-producer-detached"
        : await collectGroup(env.DB, g, selected.value, releaseReceipt);
  } else if (selected.key.startsWith("oauth:writer:")) {
    const root = JSON.parse(selected.value);
    if (!["writing", "unknown"].includes(root.phase))
      report.outcome = "writer-inventory";
    else if (root.refresh)
      report.outcome = await recoverRefreshOriginal(env, selected, a);
    else report.outcome = "legacy-writer";
  } else report.outcome = "member-inventory";

  return report.outcome === "legacy-writer" ? undefined : report.outcome;
}

async function recoverRefreshOriginal(env: Env, rowValue: Row, a: Authority) {
  const r = parseRefreshWriter(rowValue.value);
  if (
    r.authority !== a.authority ||
    !r.lifetimeSettled ||
    !["writing", "unknown"].includes(r.phase)
  )
    return "pending-original";
  const memberRow = await row(
    env.DB,
    refreshMemberKey(r.refresh.group, r.refresh.ordinal),
  );
  if (!memberRow) throw fail();
  const m = parseRefreshMember(memberRow.value);
  const checked = r.recovery?.checked ?? 0;
  if (checked < r.count) {
    const effect = await row(env.DB, effectKey(r.owner, checked));
    if (
      !effect ||
      !positiveRefreshEffect(JSON.parse(effect.value), r, effect.key, checked)
    )
      return "pending-positive-effect";
    const next = {
      ...r,
      recovery: {
        v: 1,
        count: r.count,
        checked: checked + 1,
        hash: await hash([
          r.recovery?.hash ?? REFRESH_CHECKED_GENESIS,
          effect.value,
        ]),
      },
    };
    await env.DB.prepare(
      "update settings set value=? where key=? and value=? and exists(select 1 from settings where key=? and value=?)",
    )
      .bind(text(next), rowValue.key, rowValue.value, effect.key, effect.value)
      .run();
    return "original-effect-proven";
  }
  if (r.count === 0) return "pending-positive-effect";
  const next: RefreshWriter = {
    ...r,
    phase: "interrupted",
    recovery: { ...r.recovery!, complete: true },
  };
  const frame = finishFrame(
    m.scope,
    r,
    rowValue.value,
    m,
    memberRow.value,
    a,
    next,
    // R6 compares the exact old JSON with json_set(phase,recovery.complete).
    // Preserve its physical key order even when this was a one-effect owner
    // whose first checkpoint appended recovery after refresh.
    text({
      ...JSON.parse(rowValue.value),
      phase: "interrupted",
      recovery: { ...JSON.parse(rowValue.value).recovery, complete: true },
    }),
  );
  await exec(env.DB, refreshRecoveredFinishStatements(), frame);
  return "original-recovered";
}

/** R6 deliberately preserves the request reference until its positive exact
 * association can be consumed by the original35 collector. This also converges
 * after an applied R6 whose reply was lost; no latest-head or absence inference.
 */
export async function releaseRecoveredRefreshRequest(
  env: { DB: D1Database },
  rootRow: Row,
  reference: Row,
  a: Authority,
) {
  const r = parseRefreshWriter(rootRow.value);
  const key = `oauth:writer-ref:${r.owner}:request`;
  if (
    r.phase !== "interrupted" ||
    !r.lifetimeSettled ||
    !r.recovery?.complete ||
    r.recovery.checked !== r.count ||
    r.count < 1
  )
    return false;
  const memberRow = await row(
    env.DB,
    refreshMemberKey(r.refresh.group, r.refresh.ordinal),
  );
  if (!memberRow) return false;
  const m = parseRefreshMember(memberRow.value);
  if (m.requestRef !== key) return false;
  const requestValue = text({ v: 1, owner: r.owner, kind: "request" });
  const groupValue = text({
    v: 1,
    family: "refresh-member-ref",
    group: m.group,
    owner: r.owner,
    ordinal: m.ordinal,
  });
  // The prefix's first ref may be the retained group ref (refresh sorts
  // before request). It must itself be this exact original's association.
  if (
    !(
      (reference.key === key && reference.value === requestValue) ||
      (reference.key === m.groupRef && reference.value === groupValue)
    )
  )
    return false;
  const frame = finishFrame(
    m.scope,
    r,
    rootRow.value,
    m,
    memberRow.value,
    a,
    r,
    rootRow.value,
  );
  const result = await env.DB.prepare(
    "delete from settings where key=json_extract(?1,'$.ownRequestRef') and value=json_extract(?1,'$.requestRefValue') and exists(select 1 from settings where key=json_extract(?1,'$.ownRoot') and value=json_extract(?1,'$.oldRoot')) and " +
      refreshFinishConfirmation,
  )
    .bind(text(frame))
    .run();
  return result.meta.changes === 1;
}

/** Existing writer-GC frame: positive member receipt and physical root deletion
 * commit together. Missing roots are never retrospectively "collected".
 */
export async function refreshCollectionEvidence(
  env: { DB: D1Database },
  rootRow: Row,
) {
  const root = parseRefreshWriter(rootRow.value);
  const memberKey = refreshMemberKey(root.refresh.group, root.refresh.ordinal);
  const observed = await env.DB.prepare(
    "select (select value from settings where key=?1) as member,(select value from settings where key=?2) as groupValue,(select value from settings where key=?3) as seal",
  )
    .bind(
      memberKey,
      refreshGroupKey(root.refresh.group),
      "oauth:refresh-seal:" + root.refresh.group,
    )
    .first<{
      member: string | null;
      groupValue: string | null;
      seal: string | null;
    }>();
  if (!observed?.member || !observed.groupValue) throw fail();
  const member = parseRefreshMember(observed.member),
    g = parseRefreshGroup(observed.groupValue);
  if (
    g.phase !== "drained" ||
    !g.seal ||
    observed.seal !== text(g.seal) ||
    member.phase !== "collecting" ||
    member.owner !== root.owner ||
    member.scope.authority !== root.authority ||
    member.group !== g.id ||
    text(member.finish) !== text(root.refresh.finish) ||
    member.proof.checkedHash === undefined ||
    member.proof.terminal.key !== rootRow.key ||
    member.proof.terminal.value !==
      text((({ gc, ...rest }) => rest)(JSON.parse(rootRow.value)))
  )
    throw fail();
  return {
    memberKey,
    member,
    memberValue: observed.member,
    group: g,
    groupValue: observed.groupValue,
  };
}

export async function collectRefreshWriter(
  env: Env,
  rootRow: Row,
  descriptor: { refresh?: RefreshWriter["refresh"] },
  guards: string,
  args: unknown[],
  effectPrefix: string,
  effectEnd: string,
  evidence: Awaited<ReturnType<typeof refreshCollectionEvidence>>,
) {
  const root = parseRefreshWriter(rootRow.value);
  if (
    !descriptor.refresh ||
    text(descriptor.refresh) !== text(root.refresh) ||
    evidence.member.root !== rootRow.key
  )
    throw fail();
  const { memberKey, member, memberValue, group: g, groupValue } = evidence;
  if (
    !g.seal ||
    member.phase !== "collecting" ||
    args[0] !== memberKey ||
    args[1] !== memberValue ||
    args[2] !== refreshGroupKey(g.id) ||
    args[3] !== groupValue
  )
    throw fail();
  const observed = { member: memberValue, groupValue };
  const collected = {
    ...member,
    phase: "collected",
    proof: {
      checkedHash: member.proof.checkedHash,
      sealId: g.seal.id,
      terminal: member.proof.terminal,
      finish: member.proof.finish,
    },
  };
  const value = text(collected);
  // The second member consumes the NEW exact member value from member1;
  // every other original guard/binding remains unchanged.
  const finalArgs = [memberKey, value, ...args.slice(2)];
  const out = await env.DB.batch([
    env.DB.prepare(`update settings set value=? where key=? and value=? and ${guards}
      and exists(select 1 from settings where key=? and value=?)
      and not exists(select 1 from settings where key>=? and key<?)`).bind(
      value,
      memberKey,
      observed.member,
      ...args,
      refreshGroupKey(g.id),
      observed.groupValue,
      effectPrefix,
      effectEnd,
    ),
    env.DB.prepare(`delete from settings where key=? and value=? and changes()=1 and ${guards}
      and exists(select 1 from settings where key=? and value=?)`).bind(
      rootRow.key,
      rootRow.value,
      ...finalArgs,
      memberKey,
      value,
    ),
    env.DB.prepare(
      "select json(case when exists(select 1 from settings where key=? and value=?) and not exists(select 1 from settings where key=?) then 'true' else '!' end)",
    ).bind(memberKey, value, rootRow.key),
  ]);
  return out[1]?.meta.changes === 1 ? "root-collected" : "pending-root-gc";
}
