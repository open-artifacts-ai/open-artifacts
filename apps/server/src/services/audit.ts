import {
  AUDIT_CSV_MAX_ROWS,
  AUDIT_RETENTION_MS,
  type AuditAction,
  AuditActionSchema,
  type AuditCategory,
  AuditCategorySchema,
  type AuditCred,
  AuditCredKindSchema,
  type AuditEvent,
  type AuditEventDisplay,
  type AuditExportFormat,
  type AuditPage,
  type AuditReason,
  AuditReasonSchema,
  type AuditTargetKind,
  AuditTargetKindSchema,
  type AuditVia,
  AuditViaSchema,
  auditActionsForCategory,
  formatAuditCsvHeader,
  formatAuditCsvRow,
  isId,
  isReleasedAddress,
  newId,
  stripNameControls,
} from "@oa/shared";
import { sql } from "drizzle-orm";
import { type Cred, currentCred } from "../auth/cred.js";
import { deriveKey } from "../auth/keys.js";
import { notSealedSql, sealedRaw } from "../auth/sealed.js";
import { getDb } from "../db/client.js";
import { auditEvents } from "../db/schema.js";
import { stmt } from "../db/stmt.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logInfo } from "../log.js";
import { oauthEnv } from "../mcp/oauth-store.js";
import { runtimeStub } from "../runtime/do.js";
import { hmacSign, hmacVerify, sha256Hex } from "../util/crypto.js";
import { memberTag, publicName } from "./agent-display.js";

// The audit log (P3 T8). audit() is a statement, never a write: callers put it
// in the same D1 batch as the change it records, so both commit or neither
// does. Rows hold ids and enums only; the actor's email is joined at read
// time, never stored, and no code, token or other address is ever written.
// Rows are never updated; the daily cron deletes those past 400 days
// (AUDIT_RETENTION_MS, sweepAuditEvents below; HOSTED_CONTRACT.md).

/**
 * Who did it: a signed-in user, directory sync, or the system (cron, alarms).
 * `cred` (#803) names the credential explicitly, for a row written where the
 * request's own store can't reach (a Durable Object, reached by RPC). When
 * absent, a user's row takes the request's credential (auth/cred.ts) and a
 * sync or system row records `system`.
 */
export type AuditActor = {
  kind: "user" | "sync" | "system";
  id: string | null;
  cred?: Cred | null;
};

const SYSTEM_CRED: Cred = { kind: "system", id: null };

/** The credential a row records: explicit, else the request's, else none. */
export function credOf(actor: AuditActor): Cred | null {
  if (actor.cred !== undefined) return actor.cred;
  return actor.kind === "user" ? currentCred() : SYSTEM_CRED;
}

/** `actor` with this request's credential fixed on it, to hand to a Durable Object. */
export const withRequestCred = (actor: AuditActor): AuditActor => ({
  ...actor,
  cred: credOf(actor),
});

/** Longest free-text value (a token label, an agent's name) an audit row keeps. */
export const AUDIT_TEXT_MAX = 80;

/**
 * Free text for a row's detail: control, bidi and zero-width characters
 * stripped (the shared name stripper), trimmed, at most AUDIT_TEXT_MAX
 * characters.
 */
export const auditText = (s: string): string =>
  [...stripNameControls(s).trim()].slice(0, AUDIT_TEXT_MAX).join("");

export type AuditExtra = {
  /** A deterministic row id, with `insert or ignore`: a retry of the same fact writes nothing twice. */
  id?: string;
  spaceId?: string | null;
  reason?: AuditReason;
  /** Enums and ids only. `reason` is reserved (stored alongside, read back as AuditEvent.reason). */
  detail?: Record<string, unknown>;
  /**
   * Inserts the row only when this SQL condition holds after the change ran
   * (e.g. the share row exists, or `changes() > 0` right after the change),
   * so a no-op or lost race writes no audit row.
   */
  when?: { sql: string; args: unknown[] };
  /**
   * Detail fields computed in SQL when the row is written (e.g. `changes()`
   * of the statement just before), merged over `detail`: a JSON object
   * expression such as `json_object('moved', changes())`.
   */
  detailSql?: { sql: string; args: unknown[] };
};

const insertSql = (
  detailSql?: string,
  ignore = false,
) => `insert ${ignore ? "or ignore " : ""}into audit_events
  (id, at, actor_kind, actor_id, actor_cred_kind, actor_cred_id, action, target_type, target_id, space_id, detail)
  select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${detailSql ? `json_patch(?, ${detailSql})` : "?"}`;

/** One audit row, as a statement for the caller's own batch. */
export function audit(
  env: Env,
  action: AuditAction,
  target: AuditEvent["target"],
  actor: AuditActor,
  extra: AuditExtra = {},
): D1PreparedStatement {
  // `reason` is stored inside detail; a caller's own key would shadow it.
  if (extra.detail && "reason" in extra.detail)
    throw new Error("audit: pass reason as extra.reason, not in detail");
  const detail = {
    ...extra.detail,
    ...(extra.reason && { reason: extra.reason }),
  };
  const insert = insertSql(extra.detailSql?.sql, extra.id !== undefined);
  const sql = extra.when ? `${insert} where ${extra.when.sql}` : insert;
  const cred = credOf(actor);
  return stmt(env.DB, sql).bind(
    extra.id ?? newId(),
    Date.now(),
    actor.kind,
    actor.id,
    cred?.kind ?? null,
    cred?.id ?? null,
    action,
    target.type,
    target.id,
    extra.spaceId ?? null,
    JSON.stringify(detail),
    ...(extra.detailSql?.args ?? []),
    ...(extra.when?.args ?? []),
  );
}

/** A user acting on their own behalf. */
export const userActor = (id: string): AuditActor => ({ kind: "user", id });

/**
 * auth.signin for P2's admission seam: the provider and, when verified, the
 * tenant domain. Never the address. It records the admission (the user row
 * touched on sign-in) and commits with it; the session cookie is issued after
 * the batch, so a sign-in that never reaches the browser can still have a row.
 * Its credential is null (#803): /auth/* reads any session cookie sent along,
 * which may be another user's, and the new session doesn't exist yet.
 */
export const signInAudit = (
  env: Env,
  userId: string,
  provider: string,
  tenant?: string | null,
  when?: AuditExtra["when"],
): D1PreparedStatement =>
  audit(
    env,
    "auth.signin",
    { type: "user", id: userId },
    { ...userActor(userId), cred: null },
    {
      detail: { provider, ...(tenant ? { tenant } : {}) },
      ...(when ? { when } : {}),
    },
  );

/**
 * signInAudit keyed by the (normalized) email, for an admission that writes
 * the user row in the same batch and so has no id yet (Access's
 * upsertOnLogin): the subselect reads the row the batch just wrote. A drizzle
 * insert (drizzle's raw `run` can't join a D1 batch with parameters), in the
 * table's column order. Credential null, as in signInAudit.
 */
export const signInAuditByEmail = (env: Env, email: string, provider: string) =>
  getDb(env)
    .insert(auditEvents)
    .select(
      sql`select ${newId()}, ${Date.now()}, 'user', u.id, 'auth.signin', 'user', u.id, null, ${JSON.stringify({ provider })}, null, null
        from users u where u.email = ${email}`,
    );

/**
 * What marks an invited row: its invite.create audit row (target = the user's
 * id). Rows from the first owner, a domain auto-join or directory sync have
 * none, so their first sign-in is not an acceptance. Invites sent before
 * invite.create existed have no marker either and record no acceptance.
 */
const INVITED =
  "exists (select 1 from audit_events where action = 'invite.create' and target_id = ?)";

/**
 * invite.accept: the first sign-in of a person an owner or admin invited.
 * Invited rows are created without a last-seen time, so this statement goes
 * BEFORE the batch's last-seen update and writes only while that is still
 * null on an active row. Ids and the role only, never the address; the invite
 * is the user row it created, so its id is the user's.
 */
export const inviteAcceptAudit = (
  env: Env,
  userId: string,
): D1PreparedStatement =>
  audit(
    env,
    "invite.accept",
    { type: "invite", id: userId },
    { ...userActor(userId), cred: null },
    {
      detail: { userId },
      detailSql: {
        sql: "json_object('role', (select role from users where id = ?))",
        args: [userId],
      },
      when: {
        sql: `exists (select 1 from users where id = ? and status = 'active' and last_seen_at is null)
          and ${INVITED}`,
        args: [userId, userId],
      },
    },
  );

/** inviteAcceptAudit as a drizzle insert, for the Access path's drizzle batch. */
export const inviteAcceptAuditDrizzle = (env: Env, userId: string) =>
  getDb(env)
    .insert(auditEvents)
    .select(
      sql`select ${newId()}, ${Date.now()}, 'user', u.id, 'invite.accept', 'invite', u.id, null,
          json_object('userId', u.id, 'role', u.role), null, null
        from users u where u.id = ${userId} and u.status = 'active' and u.last_seen_at is null
          and exists (select 1 from audit_events where action = 'invite.create' and target_id = u.id)`,
    );

/**
 * invite.create, keyed by the (normalized) address, in the batch of the
 * insert that made the row: only while that insert changed a row. Ids and the
 * role only. A drizzle insert, in the table's column order (as signInAuditByEmail).
 */
export const inviteCreateAuditByEmail = (
  env: Env,
  email: string,
  inviterId: string,
  role: string,
) => {
  const cred = currentCred();
  return getDb(env)
    .insert(auditEvents)
    .select(
      sql`select ${newId()}, ${Date.now()}, 'user', ${inviterId}, 'invite.create', 'invite', u.id, null, ${JSON.stringify({ role })}, ${cred?.kind ?? null}, ${cred?.id ?? null}
        from users u where u.email = ${email} and changes() > 0`,
    );
};

/**
 * ask.approve (#2458): a risky ask was decided (its confirm needs a passkey, or
 * the picked option names an action). Ids and enums only, never the question,
 * an option's label, or an address. The decision lives in a Durable Object, so
 * this row can't share its transaction: the caller writes it right after the
 * DO confirms, and a failed write is logged, never fails the pick.
 */
export type AskApproval = {
  artifactId: string;
  threadId: string;
  commentId: string;
  optionId: string;
  action?: string;
  passkey: boolean;
  /** The decision's own time, as the DO stored it: the same decision always carries the same one. */
  decidedAt: string;
  /** Typed by a person in the web app (not an agent or a token). */
  typed: boolean;
  askerAgentId?: string | null;
  askerIsAgent: boolean;
};
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** The decision's own row id: one per (artifact, comment, decision), however often it is retried. */
const decisionRowId = async (a: AskApproval): Promise<string> => {
  const h = await sha256Hex(
    `ask.approve\n${a.artifactId}\n${a.commentId}\n${a.decidedAt}`,
  );
  let id = "";
  for (let i = 0; i < 16; i++)
    id += B58[Number.parseInt(h.slice(i * 2, i * 2 + 2), 16) % 58];
  return id;
};
export const askApproveAudit = async (
  env: Env,
  userId: string,
  a: AskApproval,
): Promise<D1PreparedStatement> =>
  audit(
    env,
    "ask.approve",
    { type: "ask", id: a.commentId },
    withRequestCred(userActor(userId)),
    {
      id: await decisionRowId(a),
      detail: {
        artifactId: a.artifactId,
        threadId: a.threadId,
        commentId: a.commentId,
        optionId: a.optionId,
        ...(a.action ? { action: a.action } : {}),
        passkey: a.passkey,
        typed: a.typed,
        askerIsAgent: a.askerIsAgent,
        ...(a.askerAgentId ? { askerAgentId: a.askerAgentId } : {}),
      },
    },
  );

// ------------------------------------------------------------------- read

type Row = {
  id: string;
  at: number;
  actorKind: string;
  actorId: string | null;
  actorEmail: string | null;
  actorDisplayName: string | null;
  actorRawName: string | null;
  actorInvitedAt: number | null;
  actorLastSeenAt: number | null;
  actorStatus: string | null;
  actorErasedAt: number | null;
  credKind: string | null;
  credId: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  spaceId: string | null;
  detail: string;
};

const ACTOR_KINDS = new Set(["user", "sync", "system"]);
const ACTIONS: ReadonlySet<string> = new Set(AuditActionSchema.options);
const TARGETS = new Set([
  "space",
  "artifact",
  "folder",
  "user",
  "mapping",
  "group",
  "directory",
  "token",
  "agent_grant",
  "bus_machine",
  "invite",
  "settings",
  "audit",
  "ask",
  "site",
]);

const sqlEnumList = (vals: Iterable<string>) =>
  `(${[...vals].map((v) => `'${v}'`).join(", ")})`;

/** Actions whose row names its page in `detail.artifactId`, not as its target. */
const ARTIFACT_DETAIL_ACTIONS = sqlEnumList([
  "ask.approve",
  "ask.withdraw",
  "ask.replace",
  "agent_ask.held",
  "agent_ask.allow",
  "agent_ask.not_now",
  "agent_listens.add",
  "agent_listens.remove",
  "agent_listens.shorten",
]);

/**
 * The audit log shows nothing about Memory (a sealed folder's pages, #1218):
 * no row for any event on a sealed page, so no title, label, count or action
 * about it reaches an audit reader (Leo's pick: the stricter side). The row is
 * hidden by the page it is about: its own target, or the page an ask or
 * listen row names in its detail. Applied in VALID_EVENT_SQL, so pages,
 * counts, exports and the "has any" probe agree. A purged sealed page's rows
 * go with it (purgeSealed), since a page that no longer exists cannot say it
 * was sealed.
 */
const ABOUT_SEALED_SQL = `(e.target_type = 'artifact' and exists (select 1 from artifacts sa where sa.id = e.target_id and ${sealedRaw("sa")}))
  or (e.action in ${ARTIFACT_DETAIL_ACTIONS} and exists (select 1 from artifacts sd where sd.id = json_extract(e.detail, '$.artifactId') and ${sealedRaw("sd")}))`;

/**
 * Only contract rows (matches toEvent() exactly): P2's test-hook rows
 * (actor_kind 'test_hook'), unknown actions/targets, and null target_id rows
 * stay out of pages, counts, and exports alike so counts never diverge from
 * what is written.
 */
const VALID_EVENT_SQL = `e.actor_kind in ${sqlEnumList(ACTOR_KINDS)} and e.action in ${sqlEnumList(ACTIONS)} and e.target_type in ${sqlEnumList(TARGETS)} and e.target_id is not null and not (${ABOUT_SEALED_SQL})`;

/**
 * Deletes every audit row about the page (its own, and the asks and listens
 * that name it): what a sealed page's purge does, so Memory leaves no trace
 * once it is gone. Idempotent; for the purge's own batch.
 */
export const dropAuditOfPage = (
  env: Env,
  artifactId: string,
): D1PreparedStatement =>
  stmt(
    env.DB,
    `delete from audit_events where (target_type = 'artifact' and target_id = ?1)
      or (action in ${ARTIFACT_DETAIL_ACTIONS} and json_extract(detail, '$.artifactId') = ?1)`,
  ).bind(artifactId);

/** Validated server-side audit log filters (#2458). */
export type AuditFilterQuery = {
  actor?: { kind: "sync" } | { kind: "system" } | { kind: "user"; id: string };
  category?: AuditCategory;
  action?: AuditAction;
  via?: AuditVia;
  fromMs?: number;
  toMs?: number;
  target?: { kind: AuditTargetKind; id: string };
};

const badFilter = (path: string) =>
  new ApiError("bad_request", `Invalid ${path}`, { path, reason: "invalid" });

const singleParam = (
  q: Record<string, string[]>,
  key: string,
): string | undefined => {
  const vals = q[key];
  if (!vals || vals.length === 0) return undefined;
  if (vals.length > 1) throw badFilter(key);
  const v = vals[0]?.trim();
  return v ? v : undefined;
};

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_PREFIX = /^\d{4}-\d{2}-\d{2}(?:T.+)?$/;

function parseBoundMs(raw: string, path: "from" | "to"): number {
  if (!ISO_PREFIX.test(raw)) throw badFilter(path);
  const normalized = DATE_ONLY.test(raw)
    ? `${raw}${path === "from" ? "T00:00:00.000Z" : "T23:59:59.999Z"}`
    : raw;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) throw badFilter(path);
  return ms;
}

/** Parse and validate query parameters for GET R.audit and R.auditExport (#2458). */
export function parseAuditQuery(q: Record<string, string[]>): AuditFilterQuery {
  const out: AuditFilterQuery = {};

  const actor = singleParam(q, "actor");
  if (actor !== undefined) {
    if (actor === "sync") out.actor = { kind: "sync" };
    else if (actor === "system") out.actor = { kind: "system" };
    else if (isId(actor)) out.actor = { kind: "user", id: actor };
    else throw badFilter("actor");
  }

  const category = singleParam(q, "category");
  if (category !== undefined) {
    const parsed = AuditCategorySchema.safeParse(category);
    if (!parsed.success) throw badFilter("category");
    out.category = parsed.data;
  }

  const action = singleParam(q, "action");
  if (action !== undefined) {
    const parsed = AuditActionSchema.safeParse(action);
    if (!parsed.success) throw badFilter("action");
    out.action = parsed.data;
  }

  const via = singleParam(q, "via");
  if (via !== undefined) {
    const parsed = AuditViaSchema.safeParse(via);
    if (!parsed.success) throw badFilter("via");
    out.via = parsed.data;
  }

  const from = singleParam(q, "from");
  if (from !== undefined) out.fromMs = parseBoundMs(from, "from");

  const to = singleParam(q, "to");
  if (to !== undefined) out.toMs = parseBoundMs(to, "to");

  if (
    out.fromMs !== undefined &&
    out.toMs !== undefined &&
    out.fromMs > out.toMs
  )
    throw badFilter("from");

  const target = singleParam(q, "target");
  if (target !== undefined) {
    const idx = target.indexOf(":");
    if (idx <= 0) throw badFilter("target");
    const kindRaw = target.slice(0, idx);
    const idRaw = target.slice(idx + 1);
    const kind = AuditTargetKindSchema.safeParse(kindRaw);
    if (!kind.success || !isId(idRaw)) throw badFilter("target");
    out.target = { kind: kind.data, id: idRaw };
  }

  return out;
}

/**
 * Builds the parameterized SQL WHERE fragment and bound args for the active
 * filters plus the server-enforced plan window (`since`), applied last as a
 * floor so a client `?from=` can never reach past its plan window.
 */
function buildFilterWhere(
  query: AuditFilterQuery,
  since: number,
  extra?: { cursor?: { k: Cursor; op: "<" | "<=" } | null; excludeId?: string },
): { sql: string; args: unknown[] } {
  const parts: string[] = [VALID_EVENT_SQL];
  const args: unknown[] = [];

  if (extra?.cursor) {
    parts.push(`(e.at < ? or (e.at = ? and e.id ${extra.cursor.op} ?))`);
    args.push(extra.cursor.k.a, extra.cursor.k.a, extra.cursor.k.i);
  }

  if (extra?.excludeId) {
    parts.push("e.id <> ?");
    args.push(extra.excludeId);
  }

  // Server window is always enforced last as the lower-bound floor.
  const minAt = Math.max(query.fromMs ?? 0, since);
  parts.push("e.at >= ?");
  args.push(minAt);

  if (query.toMs !== undefined) {
    parts.push("e.at <= ?");
    args.push(query.toMs);
  }

  if (query.actor) {
    if (query.actor.kind === "sync" || query.actor.kind === "system") {
      parts.push("e.actor_kind = ?");
      args.push(query.actor.kind);
    } else {
      parts.push("e.actor_kind = 'user' and e.actor_id = ?");
      args.push(query.actor.id);
    }
  }

  if (query.category) {
    const actions = auditActionsForCategory(query.category);
    parts.push(`e.action in (${actions.map(() => "?").join(", ")})`);
    args.push(...actions);
  }

  if (query.action) {
    parts.push("e.action = ?");
    args.push(query.action);
  }

  if (query.via === "hand") {
    parts.push(
      "(e.actor_cred_kind = 'session' or (e.actor_kind = 'user' and e.actor_cred_kind is null))",
    );
  } else if (query.via === "agent") {
    parts.push("e.actor_cred_kind = 'oauth_grant'");
  } else if (query.via === "token") {
    parts.push("e.actor_cred_kind = 'pat'");
  }

  if (query.target) {
    if (query.target.kind === "artifact") {
      parts.push(
        `((e.target_type = 'artifact' and e.target_id = ?) or (e.action in ${ARTIFACT_DETAIL_ACTIONS} and json_extract(e.detail, '$.artifactId') = ?))`,
      );
      args.push(query.target.id, query.target.id);
    } else if (query.target.kind === "space") {
      parts.push(
        "((e.target_type = 'space' and e.target_id = ?) or e.space_id = ? or (e.action = 'artifact.move' and json_extract(e.detail, '$.from') = ?))",
      );
      args.push(query.target.id, query.target.id, query.target.id);
    } else {
      // page-read-ok: oversight the audit reader's target filter: matches a logged share row by id; rows about a sealed page are excluded in VALID_EVENT_SQL
      parts.push(
        "((e.target_type in ('user', 'invite') and e.target_id = ?) or (e.action = 'artifact.transfer' and (json_extract(e.detail, '$.to') = ? or json_extract(e.detail, '$.to.id') = ?)) or (e.action in ('artifact.share', 'artifact.unshare') and json_extract(e.detail, '$.granteeUserId') = ?) or (e.action = 'artifact.share' and exists (select 1 from shares s join users u on u.email = s.email where u.id = ? and s.rowid = json_extract(e.detail, '$.shareRowId') and s.artifact_id = e.target_id and s.share_id is not null and s.share_id = json_extract(e.detail, '$.shareId'))))",
      );
      args.push(
        query.target.id,
        query.target.id,
        query.target.id,
        query.target.id,
        query.target.id,
      );
    }
  }

  return { sql: parts.join(" and "), args };
}

const PAGE_SELECT = `select e.id, e.at, e.actor_kind as actorKind,
    e.actor_id as actorId, u.email as actorEmail,
    u.display_name as actorDisplayName, u.name as actorRawName,
    u.invited_at as actorInvitedAt, u.last_seen_at as actorLastSeenAt,
    u.status as actorStatus, u.erased_at as actorErasedAt,
    e.actor_cred_kind as credKind, e.actor_cred_id as credId, e.action,
    e.target_type as targetType, e.target_id as targetId,
    e.space_id as spaceId, e.detail
  from audit_events e left join users u on u.id = e.actor_id`;

function pageStmt(
  env: Env,
  query: AuditFilterQuery,
  since: number,
  limit: number,
  cursor: { k: Cursor; op: "<" | "<=" } | null,
  excludeId?: string,
): D1PreparedStatement {
  const w = buildFilterWhere(query, since, { cursor, excludeId });
  return stmt(
    env.DB,
    `${PAGE_SELECT} where ${w.sql} order by e.at desc, e.id desc limit ?`,
  ).bind(...w.args, limit);
}

function keysStmt(
  env: Env,
  query: AuditFilterQuery,
  since: number,
  limit: number,
  offset: number,
  after: Cursor | null,
): D1PreparedStatement {
  const w = buildFilterWhere(query, since, {
    cursor: after ? { k: after, op: "<" } : null,
  });
  return stmt(
    env.DB,
    `select e.at as a, e.id as i from audit_events e where ${w.sql} order by e.at desc, e.id desc limit ? offset ?`,
  ).bind(...w.args, limit, offset);
}

function countStmt(
  env: Env,
  query: AuditFilterQuery,
  since: number,
  limit: number,
): D1PreparedStatement {
  const w = buildFilterWhere(query, since);
  return stmt(
    env.DB,
    `select count(*) as n from (select 1 from audit_events e where ${w.sql} limit ?)`,
  ).bind(...w.args, limit);
}

function parseDetail(s: string): {
  reason: AuditReason | null;
  detail: Record<string, unknown> | null;
} {
  let v: unknown;
  try {
    v = JSON.parse(s);
  } catch {
    return { reason: null, detail: null };
  }
  if (!v || typeof v !== "object" || Array.isArray(v))
    return { reason: null, detail: null };
  const { reason, ...rest } = v as Record<string, unknown>;
  const r = AuditReasonSchema.safeParse(reason);
  return {
    reason: r.success ? r.data : null,
    detail: Object.keys(rest).length ? rest : null,
  };
}

/** The row's credential; an unknown kind reads as none. */
function credOfRow(r: Row): AuditCred | null {
  const k = AuditCredKindSchema.safeParse(r.credKind);
  return k.success ? { kind: k.data, id: r.credId } : null;
}

type UserLookup = {
  name: string | null;
  email: string | null;
  removed: boolean;
  erased: boolean;
};

type ShareLookup = {
  artifactId: string;
  shareId: string | null;
  email: string;
  user: UserLookup | null;
};

type RoleLookup = {
  name: string;
  holder: string | null;
};

type EnrichCache = {
  users: Map<string, UserLookup | null>;
  artifacts: Map<string, string | null>;
  spaces: Map<string, string | null>;
  groups: Map<string, string | null>;
  tokens: Map<string, string | null>;
  grantLabels: Map<string, string | null>;
  grantClients: Map<string, string | null>;
  shares: Map<number, ShareLookup | null>;
  askThreads: Map<string, Map<string, string> | null>;
  roles: Map<string, RoleLookup | null>;
};

const makeEnrichCache = (): EnrichCache => ({
  users: new Map(),
  artifacts: new Map(),
  spaces: new Map(),
  groups: new Map(),
  tokens: new Map(),
  grantLabels: new Map(),
  grantClients: new Map(),
  shares: new Map(),
  askThreads: new Map(),
  roles: new Map(),
});

const IN_CHUNK = 80;
const chunked = <T>(arr: T[]): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += IN_CHUNK)
    out.push(arr.slice(i, i + IN_CHUNK));
  return out;
};
const placeholders = (n: number) => Array(n).fill("?").join(", ");
const detailStr = (
  d: Record<string, unknown> | null,
  k: string,
): string | null => {
  const v = d?.[k];
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
};

const emailLocalPart = (email: string): string => {
  const at = email.lastIndexOf("@");
  return at > 0 ? email.slice(0, at) : email;
};

/** Real IdP name only: never blank, never contains "@", never the email's local part. */
const realIdpName = (
  name: string | null,
  email: string | null,
): string | null => {
  const n = (name ?? "").trim();
  if (!n || n.includes("@")) return null;
  if (email && n.toLowerCase() === emailLocalPart(email).toLowerCase())
    return null;
  return publicName({ name: n });
};

/** Never leaks an email or its local part; nameless invites get "Invited member · <tag>". */
const formatUserLookup = (u: {
  id: string;
  email: string | null;
  displayName: string | null;
  name: string | null;
  invitedAt: number | null;
  lastSeenAt: number | null;
  status: string | null;
  erasedAt: number | null;
}): UserLookup => {
  const erased =
    u.erasedAt != null || (u.email !== null && isReleasedAddress(u.email));
  if (erased) return { name: null, email: null, removed: false, erased: true };
  const dn = publicName({ name: u.displayName });
  const real = dn ?? realIdpName(u.name, u.email);
  const name =
    real ??
    (u.invitedAt != null && u.lastSeenAt == null
      ? `Invited member · ${memberTag(u.id)}`
      : null);
  return {
    name,
    email: u.email,
    removed: u.status === "removed",
    erased: false,
  };
};

const granteeLabelFromUser = (u: UserLookup): string | null => {
  if (u.erased) return "an erased person";
  if (u.name) return u.removed ? `${u.name} (removed)` : u.name;
  if (u.email && !isReleasedAddress(u.email)) return u.email;
  return null;
};

/**
 * Resolves display names for targets, credentials, spaces, share grantees,
 * ask option labels, bus roles, and secondary IDs referenced in a page/chunk
 * of audit rows using PK IN-list lookups and per-request caches.
 */
async function enrichEvents(
  env: Env,
  rawRows: Row[],
  cache: EnrichCache = makeEnrichCache(),
): Promise<AuditEvent[]> {
  const parsed: { row: Row; event: AuditEvent }[] = [];
  for (const r of rawRows) {
    const e = toEvent(r);
    if (e) parsed.push({ row: r, event: e });
  }
  if (parsed.length === 0) return [];

  const userIds = new Set<string>();
  const artifactIds = new Set<string>();
  const spaceIds = new Set<string>();
  const groupIds = new Set<string>();
  const tokenIds = new Set<string>();
  const grantIds = new Set<string>();
  const shareRowIds = new Set<number>();
  const grantPairs = new Map<string, { userId: string; grantId: string }>();
  const askThreads = new Map<
    string,
    { artifactId: string; threadId: string }
  >();
  const roleOwners = new Map<string, Set<string>>();

  for (const { event: e } of parsed) {
    const d = e.detail;
    if (
      (e.target.type === "user" || e.target.type === "invite") &&
      !cache.users.has(e.target.id)
    )
      userIds.add(e.target.id);
    if (e.target.type === "artifact" && !cache.artifacts.has(e.target.id))
      artifactIds.add(e.target.id);
    if (e.target.type === "space" && !cache.spaces.has(e.target.id))
      spaceIds.add(e.target.id);
    if (
      (e.target.type === "group" || e.target.type === "mapping") &&
      !cache.groups.has(e.target.id)
    )
      groupIds.add(e.target.id);
    if (e.target.type === "token" && !cache.tokens.has(e.target.id))
      tokenIds.add(e.target.id);
    if (e.target.type === "agent_grant" && !cache.grantLabels.has(e.target.id))
      grantIds.add(e.target.id);

    if (e.spaceId && !cache.spaces.has(e.spaceId)) spaceIds.add(e.spaceId);

    const cred = e.actor.cred;
    if (cred?.kind === "pat" && cred.id && !cache.tokens.has(cred.id))
      tokenIds.add(cred.id);
    if (cred?.kind === "oauth_grant" && cred.id) {
      if (!cache.grantLabels.has(cred.id)) grantIds.add(cred.id);
      if (e.actor.id) {
        const key = `${e.actor.id}:${cred.id}`;
        if (!cache.grantClients.has(key))
          grantPairs.set(key, { userId: e.actor.id, grantId: cred.id });
      }
    }

    const dArt = detailStr(d, "artifactId");
    if (dArt && !cache.artifacts.has(dArt)) artifactIds.add(dArt);
    const dSpace = detailStr(d, "spaceId");
    if (dSpace && !cache.spaces.has(dSpace)) spaceIds.add(dSpace);
    const dGroup = detailStr(d, "groupId");
    if (dGroup && !cache.groups.has(dGroup)) groupIds.add(dGroup);

    if (e.action === "artifact.share" || e.action === "artifact.unshare") {
      const gid = detailStr(d, "granteeUserId");
      if (gid) {
        if (!cache.users.has(gid)) userIds.add(gid);
      } else if (
        typeof d?.shareRowId === "number" &&
        Number.isInteger(d.shareRowId) &&
        detailStr(d, "shareId") !== null &&
        !cache.shares.has(d.shareRowId)
      ) {
        shareRowIds.add(d.shareRowId);
      }
    } else if (e.action === "artifact.move") {
      const to = detailStr(d, "to");
      if (to && !cache.spaces.has(to)) spaceIds.add(to);
    } else if (e.action === "artifact.transfer") {
      if (typeof d?.to === "string" && !cache.users.has(d.to))
        userIds.add(d.to);
      else if (d?.to && typeof d.to === "object") {
        const toObj = d.to as { kind?: unknown; id?: unknown };
        if (typeof toObj.id === "string") {
          if (toObj.kind === "space" && !cache.spaces.has(toObj.id))
            spaceIds.add(toObj.id);
          else if (toObj.kind === "user" && !cache.users.has(toObj.id))
            userIds.add(toObj.id);
        }
      }
    } else if (e.action === "ask.approve") {
      const tid = detailStr(d, "threadId");
      const cid = detailStr(d, "commentId");
      const oid = detailStr(d, "optionId");
      if (dArt && tid && cid && oid) {
        const key = `${dArt}:${tid}`;
        if (!cache.askThreads.has(key))
          askThreads.set(key, { artifactId: dArt, threadId: tid });
      }
    } else if (
      e.action.startsWith("bus.role.") ||
      e.action.startsWith("bus.reach.")
    ) {
      const roleId = detailStr(d, "roleId");
      const ownerId = e.target.type === "user" ? e.target.id : e.actor.id;
      if (roleId && ownerId && !cache.roles.has(`${ownerId}:${roleId}`)) {
        const set = roleOwners.get(ownerId) ?? new Set<string>();
        set.add(roleId);
        roleOwners.set(ownerId, set);
      }
    }
  }

  type BatchTag =
    | { kind: "users"; ids: string[] }
    | { kind: "artifacts"; ids: string[] }
    | { kind: "spaces"; ids: string[] }
    | { kind: "tokens"; ids: string[] }
    | { kind: "grants"; ids: string[] }
    | { kind: "groups"; ids: string[] }
    | { kind: "shares"; ids: number[] }
    | { kind: "busOwners"; ids: string[] };

  const stmts: D1PreparedStatement[] = [];
  const tags: BatchTag[] = [];

  for (const ids of chunked([...userIds])) {
    stmts.push(
      stmt(
        env.DB,
        `select id, email, display_name as displayName, name, invited_at as invitedAt, last_seen_at as lastSeenAt, status, erased_at as erasedAt from users where id in (${placeholders(ids.length)})`,
      ).bind(...ids),
    );
    tags.push({ kind: "users", ids });
  }
  for (const ids of chunked([...artifactIds])) {
    // page-read-ok: oversight admin audit shows titles and ask option labels of private pages by decision #2458
    stmts.push(
      stmt(
        env.DB,
        // A sealed page's title (memory, #1218) is its owner's alone: the audit
        // reader, an admin's, names it like a purged page.
        `select id, title from artifacts where id in (${placeholders(ids.length)}) and ${notSealedSql("artifacts")}`,
      ).bind(...ids),
    );
    tags.push({ kind: "artifacts", ids });
  }
  for (const ids of chunked([...spaceIds])) {
    stmts.push(
      stmt(
        env.DB,
        `select id, name from spaces where id in (${placeholders(ids.length)})`,
      ).bind(...ids),
    );
    tags.push({ kind: "spaces", ids });
  }
  for (const ids of chunked([...tokenIds])) {
    stmts.push(
      stmt(
        env.DB,
        `select id, label from tokens where id in (${placeholders(ids.length)})`,
      ).bind(...ids),
    );
    tags.push({ kind: "tokens", ids });
  }
  for (const ids of chunked([...grantIds])) {
    stmts.push(
      stmt(
        env.DB,
        `select grant_id as id, label from agent_grants where grant_id in (${placeholders(ids.length)})`,
      ).bind(...ids),
    );
    tags.push({ kind: "grants", ids });
  }
  for (const ids of chunked([...groupIds])) {
    stmts.push(
      stmt(
        env.DB,
        `select group_id as id, name from directory_groups where group_id in (${placeholders(ids.length)})`,
      ).bind(...ids),
    );
    tags.push({ kind: "groups", ids });
  }
  for (const ids of chunked([...shareRowIds])) {
    // page-read-ok: oversight the audit reader names the grantee of a logged share row (email and user); no page words, sealed pages are excluded in VALID_EVENT_SQL
    stmts.push(
      stmt(
        env.DB,
        `select s.rowid as id, s.artifact_id as artifactId, s.share_id as shareId, s.email, u.id as userId, u.display_name as displayName, u.name, u.invited_at as invitedAt, u.last_seen_at as lastSeenAt, u.status, u.erased_at as erasedAt from shares s left join users u on u.email = s.email where s.rowid in (${placeholders(ids.length)})`,
      ).bind(...ids),
    );
    tags.push({ kind: "shares", ids });
  }
  if (env.BUS_HUB && roleOwners.size > 0) {
    for (const ids of chunked([...roleOwners.keys()])) {
      stmts.push(
        stmt(
          env.DB,
          `select distinct user_id as id from bus_machines where user_id in (${placeholders(ids.length)}) and last_used_at is not null`,
        ).bind(...ids),
      );
      tags.push({ kind: "busOwners", ids });
    }
  }

  const connectedBusOwners = new Set<string>();
  if (stmts.length > 0) {
    const res = await env.DB.batch(stmts);
    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i];
      if (!tag) continue;
      const rows = (res[i]?.results ?? []) as Record<string, unknown>[];
      if (tag.kind === "users") {
        for (const id of tag.ids) cache.users.set(id, null);
        for (const r of rows) {
          const id = String(r.id);
          cache.users.set(
            id,
            formatUserLookup({
              id,
              email: typeof r.email === "string" ? r.email : null,
              displayName:
                typeof r.displayName === "string" ? r.displayName : null,
              name: typeof r.name === "string" ? r.name : null,
              invitedAt: typeof r.invitedAt === "number" ? r.invitedAt : null,
              lastSeenAt:
                typeof r.lastSeenAt === "number" ? r.lastSeenAt : null,
              status: typeof r.status === "string" ? r.status : null,
              erasedAt: typeof r.erasedAt === "number" ? r.erasedAt : null,
            }),
          );
        }
      } else if (tag.kind === "artifacts") {
        for (const id of tag.ids) cache.artifacts.set(id, null);
        for (const r of rows)
          cache.artifacts.set(String(r.id), String(r.title));
      } else if (tag.kind === "spaces") {
        for (const id of tag.ids) cache.spaces.set(id, null);
        for (const r of rows) cache.spaces.set(String(r.id), String(r.name));
      } else if (tag.kind === "tokens") {
        for (const id of tag.ids) cache.tokens.set(id, null);
        for (const r of rows) cache.tokens.set(String(r.id), String(r.label));
      } else if (tag.kind === "grants") {
        for (const id of tag.ids) cache.grantLabels.set(id, null);
        for (const r of rows)
          cache.grantLabels.set(
            String(r.id),
            typeof r.label === "string" ? r.label : null,
          );
      } else if (tag.kind === "groups") {
        for (const id of tag.ids) cache.groups.set(id, null);
        for (const r of rows) {
          const id = String(r.id);
          const raw =
            typeof r.name === "string" ? stripNameControls(r.name).trim() : "";
          const safe = raw && !raw.includes("@") ? raw : null;
          if (safe) cache.groups.set(id, safe);
        }
      } else if (tag.kind === "shares") {
        for (const id of tag.ids) cache.shares.set(id, null);
        for (const r of rows) {
          const id = Number(r.id);
          const artifactId =
            typeof r.artifactId === "string" ? r.artifactId : "";
          const shareId = typeof r.shareId === "string" ? r.shareId : null;
          const email = typeof r.email === "string" ? r.email : "";
          if (!email || !artifactId) continue;
          const user =
            typeof r.userId === "string"
              ? formatUserLookup({
                  id: r.userId,
                  email,
                  displayName:
                    typeof r.displayName === "string" ? r.displayName : null,
                  name: typeof r.name === "string" ? r.name : null,
                  invitedAt:
                    typeof r.invitedAt === "number" ? r.invitedAt : null,
                  lastSeenAt:
                    typeof r.lastSeenAt === "number" ? r.lastSeenAt : null,
                  status: typeof r.status === "string" ? r.status : null,
                  erasedAt: typeof r.erasedAt === "number" ? r.erasedAt : null,
                })
              : null;
          cache.shares.set(id, { artifactId, shareId, email, user });
        }
      } else if (tag.kind === "busOwners") {
        for (const r of rows) connectedBusOwners.add(String(r.id));
      }
    }
  }

  // Best-effort OAuth grant clientName lookup (cached per request/export).
  if (grantPairs.size > 0) {
    try {
      const kv = oauthEnv(env).OAUTH_KV;
      await Promise.all(
        [...grantPairs.entries()].map(async ([key, { userId, grantId }]) => {
          try {
            const g = await kv.get<{
              metadata?: { clientName?: unknown };
            }>(`grant:${userId}:${grantId}`, "json");
            const cn = g?.metadata?.clientName;
            cache.grantClients.set(
              key,
              typeof cn === "string" && cn.trim()
                ? stripNameControls(cn.trim())
                : null,
            );
          } catch {
            cache.grantClients.set(key, null);
          }
        }),
      );
    } catch {
      for (const key of grantPairs.keys()) cache.grantClients.set(key, null);
    }
  }

  // A sealed page's words (memory, #1218) are its owner's alone, as its title
  // is: its thread is never fetched, so no option label can be emitted.
  if (askThreads.size > 0) {
    const ids = [...new Set([...askThreads.values()].map((t) => t.artifactId))];
    const sealed = new Set<string>();
    for (const chunk of chunked(ids)) {
      const { results } = await stmt(
        env.DB,
        `select a.id from artifacts a where a.id in (${placeholders(chunk.length)}) and not ${notSealedSql("a")}`,
      )
        .bind(...chunk)
        .all<{ id: string }>();
      for (const r of results) sealed.add(r.id);
    }
    for (const [key, { artifactId }] of [...askThreads])
      if (sealed.has(artifactId)) {
        askThreads.delete(key);
        cache.askThreads.set(key, null);
      }
  }
  // Best-effort ask option label lookup from the artifact's DO (never stored in D1).
  if (askThreads.size > 0 && env.ARTIFACT_RUNTIME) {
    await Promise.all(
      [...askThreads.entries()].map(async ([key, { artifactId, threadId }]) => {
        try {
          // page-read-ok: oversight admin audit shows titles and ask option labels of private pages by decision #2458
          const t = await runtimeStub(env, artifactId).commentsGet(threadId);
          const map = new Map<string, string>();
          for (const c of t?.comments ?? []) {
            for (const o of c.ask?.options ?? []) {
              const lbl = stripNameControls(o.label ?? "").trim();
              if (lbl) map.set(`${c.id}:${o.id}`, lbl);
            }
          }
          cache.askThreads.set(key, map);
        } catch {
          cache.askThreads.set(key, null);
        }
      }),
    );
  }

  // Best-effort bus role name & holder lookup from each owner's BusHub DO.
  if (env.BUS_HUB && roleOwners.size > 0) {
    const ns = env.BUS_HUB;
    await Promise.all(
      [...roleOwners.entries()].map(async ([ownerId, rids]) => {
        for (const rid of rids) cache.roles.set(`${ownerId}:${rid}`, null);
        if (!connectedBusOwners.has(ownerId)) return;
        try {
          const hub = ns.get(ns.idFromName(`bus:${ownerId}`)) as unknown as {
            rolesOf?: (
              ids: string[],
            ) => Promise<{ roleId: string; name: string; holder?: string }[]>;
          };
          if (typeof hub.rolesOf === "undefined") return;
          for (const ids of chunked([...rids])) {
            const list = await hub.rolesOf(ids);
            for (const f of list ?? []) {
              const name = stripNameControls(f.name ?? "").trim();
              if (!name) continue;
              const holder =
                typeof f.holder === "string"
                  ? stripNameControls(f.holder).trim() || null
                  : null;
              cache.roles.set(`${ownerId}:${f.roleId}`, { name, holder });
            }
          }
        } catch {
          // Best-effort: fallback wording applies when hub is unreachable.
        }
      }),
    );
  }

  return parsed.map(({ row: r, event: e }) => {
    const display: AuditEventDisplay = {};
    if (e.actor.kind === "user") {
      const actorInfo = formatUserLookup({
        id: r.actorId ?? "",
        email: r.actorEmail,
        displayName: r.actorDisplayName,
        name: r.actorRawName,
        invitedAt: r.actorInvitedAt,
        lastSeenAt: r.actorLastSeenAt,
        status: r.actorStatus,
        erasedAt: r.actorErasedAt,
      });
      display.actorName = actorInfo.name;
      if (actorInfo.removed) display.actorRemoved = true;
      if (actorInfo.erased) display.actorErased = true;
    }

    const cred = e.actor.cred;
    if (cred?.kind === "pat" && cred.id) {
      const lbl = cache.tokens.get(cred.id);
      if (lbl) display.credLabel = lbl;
    } else if (cred?.kind === "oauth_grant" && cred.id) {
      const lbl = cache.grantLabels.get(cred.id);
      if (lbl) display.credLabel = lbl;
      if (e.actor.id) {
        const cn = cache.grantClients.get(`${e.actor.id}:${cred.id}`);
        if (cn) display.credClient = cn;
      }
    }

    if (e.target.type === "artifact") {
      const t = cache.artifacts.get(e.target.id);
      if (t) display.targetName = t;
    } else if (e.target.type === "space") {
      const s = cache.spaces.get(e.target.id);
      if (s) display.targetName = s;
    } else if (e.target.type === "user" || e.target.type === "invite") {
      const u = cache.users.get(e.target.id);
      if (u) {
        display.targetName = u.name;
        if (u.removed) display.targetRemoved = true;
        if (u.erased) display.targetErased = true;
      }
    } else if (e.target.type === "group" || e.target.type === "mapping") {
      const g = cache.groups.get(e.target.id);
      if (g) display.targetName = g;
    } else if (e.target.type === "token") {
      const t = cache.tokens.get(e.target.id);
      if (t) display.targetName = t;
    } else if (e.target.type === "agent_grant") {
      const g = cache.grantLabels.get(e.target.id);
      if (g) display.targetName = g;
    }

    if (e.spaceId) {
      const sn = cache.spaces.get(e.spaceId);
      if (sn) display.spaceName = sn;
    }

    const refs: Record<string, string> = {};
    const d = e.detail;
    const dArt = detailStr(d, "artifactId");
    if (dArt) {
      const title = cache.artifacts.get(dArt);
      if (title) refs.artifact = title;
    }
    const dSpace = detailStr(d, "spaceId");
    if (dSpace) {
      const sn = cache.spaces.get(dSpace);
      if (sn) refs.space = sn;
    }
    const dGroup = detailStr(d, "groupId");
    if (dGroup) {
      const gn = cache.groups.get(dGroup);
      if (gn) refs.group = gn;
    }
    if (e.action === "artifact.share" || e.action === "artifact.unshare") {
      const gid = detailStr(d, "granteeUserId");
      if (gid) {
        const u = cache.users.get(gid);
        const lbl = u ? granteeLabelFromUser(u) : null;
        if (lbl) refs.grantee = lbl;
      } else if (
        typeof d?.shareRowId === "number" &&
        Number.isInteger(d.shareRowId)
      ) {
        const expectedShareId = detailStr(d, "shareId");
        const sh = expectedShareId ? cache.shares.get(d.shareRowId) : null;
        if (
          sh &&
          sh.artifactId === e.target.id &&
          sh.shareId !== null &&
          sh.shareId === expectedShareId
        ) {
          const lbl = sh.user
            ? granteeLabelFromUser(sh.user)
            : !isReleasedAddress(sh.email)
              ? sh.email
              : null;
          if (lbl) refs.grantee = lbl;
        }
      }
    } else if (e.action === "artifact.move") {
      const to = detailStr(d, "to");
      if (to) {
        const sn = cache.spaces.get(to);
        if (sn) refs.to = sn;
      }
    } else if (e.action === "artifact.transfer") {
      if (typeof d?.to === "string") {
        const u = cache.users.get(d.to);
        if (u)
          refs.to = u.erased
            ? "an erased person"
            : u.name
              ? u.removed
                ? `${u.name} (removed)`
                : u.name
              : "another owner";
      } else if (d?.to && typeof d.to === "object") {
        const toObj = d.to as { kind?: unknown; id?: unknown };
        if (typeof toObj.id === "string") {
          if (toObj.kind === "space") {
            const sn = cache.spaces.get(toObj.id);
            if (sn) refs.to = sn;
          } else if (toObj.kind === "user") {
            const u = cache.users.get(toObj.id);
            if (u)
              refs.to = u.erased
                ? "an erased person"
                : u.name
                  ? u.removed
                    ? `${u.name} (removed)`
                    : u.name
                  : "another owner";
          }
        }
      }
    } else if (e.action === "ask.approve") {
      const tid = detailStr(d, "threadId");
      const cid = detailStr(d, "commentId");
      const oid = detailStr(d, "optionId");
      if (dArt && tid && cid && oid) {
        const lbl = cache.askThreads
          .get(`${dArt}:${tid}`)
          ?.get(`${cid}:${oid}`);
        if (lbl) refs.optionLabel = lbl;
      }
    } else if (
      e.action.startsWith("bus.role.") ||
      e.action.startsWith("bus.reach.")
    ) {
      const roleId = detailStr(d, "roleId");
      const ownerId = e.target.type === "user" ? e.target.id : e.actor.id;
      if (roleId && ownerId) {
        const face = cache.roles.get(`${ownerId}:${roleId}`);
        if (face) {
          refs.role = face.name;
          if (face.holder) {
            refs.agent = face.holder;
            if (e.action === "bus.role.moved") refs.toAgent = face.holder;
          }
        }
      }
    }
    if (Object.keys(refs).length > 0) display.refs = refs;

    return Object.keys(display).length > 0 ? { ...e, display } : e;
  });
}

function toEvent(r: Row): AuditEvent | null {
  if (
    !ACTOR_KINDS.has(r.actorKind) ||
    !ACTIONS.has(r.action) ||
    !TARGETS.has(r.targetType) ||
    r.targetId === null
  )
    return null;
  return {
    id: r.id,
    at: new Date(r.at).toISOString(),
    actor: {
      kind: r.actorKind as AuditEvent["actor"]["kind"],
      id: r.actorId,
      email: r.actorKind === "user" ? r.actorEmail : null,
      cred: credOfRow(r),
    },
    action: r.action as AuditAction,
    target: {
      type: r.targetType as AuditEvent["target"]["type"],
      id: r.targetId,
    },
    spaceId: r.spaceId,
    ...parseDetail(r.detail),
  };
}

type Cursor = { a: number; i: string };

/**
 * Where a cursor may be used: which listing, and the request's filters in
 * canonical form (auditFilters). A cursor only verifies for the same scope.
 */
export type CursorScope = { kind: "list" | "export"; filters: string };

/** Query params that narrow the audit listings (#2458). */
export const AUDIT_FILTER_KEYS: readonly string[] = [
  "actor",
  "category",
  "action",
  "via",
  "from",
  "to",
  "target",
];

/**
 * The request's filters in a canonical order: only known filter names (others,
 * such as a cache-buster, are ignored, so they never break page 2). Sorted by
 * name, values in request order, so `?a=1&b=2` and `?b=2&a=1` bind the same
 * cursor.
 */
export function auditFilters(
  q: Record<string, string[]>,
  keys: readonly string[] = AUDIT_FILTER_KEYS,
): string {
  return JSON.stringify(
    Object.keys(q)
      .filter((k) => keys.includes(k))
      .sort()
      .map((k) => [k, q[k] ?? []]),
  );
}

const B64URL = /^[A-Za-z0-9_-]+$/;
const b64url = (s: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(s)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
const unb64url = (s: string) =>
  new TextDecoder().decode(
    Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) =>
      c.charCodeAt(0),
    ),
  );

const installOf = (env: Env) => env.INSTALL_ID?.trim() ?? "";
const cursorKey = (env: Env) => deriveKey(env, "oa:audit-cursor");

/**
 * Opaque: b64url(JSON { p: position, n: installId, k: kind, f: filters })
 * "." HMAC (oa:audit-cursor, from SESSION_SECRET). Bound to this install and
 * to the scope it was issued for.
 */
async function encodeCursor(
  env: Env,
  c: Cursor,
  scope: CursorScope,
): Promise<string> {
  const body = b64url(
    JSON.stringify({
      p: [c.a, c.i],
      n: installOf(env),
      k: scope.kind,
      f: scope.filters,
    }),
  );
  return `${body}.${await hmacSign(await cursorKey(env), body)}`;
}

/**
 * Anything that does not verify (bad MAC, another install or secret, another
 * listing or other filters, a malformed position) is 400. The MAC check is
 * constant-time (hmacVerify) and runs before the payload is parsed.
 */
async function decodeCursor(
  env: Env,
  s: string,
  scope: CursorScope,
): Promise<Cursor> {
  const invalid = () =>
    new ApiError("bad_request", "Invalid cursor", {
      path: "cursor",
      reason: "invalid",
    });
  const [body, sig, extra] = s.split(".");
  if (
    extra !== undefined ||
    !body ||
    !sig ||
    s.length > 2048 ||
    !B64URL.test(body)
  )
    throw invalid();
  if (!(await hmacVerify(await cursorKey(env), body, sig))) throw invalid();
  let v: { p?: unknown; n?: unknown; k?: unknown; f?: unknown };
  try {
    v = JSON.parse(unb64url(body));
  } catch {
    throw invalid();
  }
  const p = v?.p;
  if (
    !v ||
    typeof v !== "object" ||
    v.n !== installOf(env) ||
    v.k !== scope.kind ||
    v.f !== scope.filters ||
    !Array.isArray(p) ||
    p.length !== 2 ||
    !Number.isSafeInteger(p[0]) ||
    typeof p[1] !== "string" ||
    !isId(p[1])
  )
    throw invalid();
  return { a: p[0] as number, i: p[1] };
}

export const AUDIT_PAGE_MAX = 100;

/** One page of the audit log, newest first. Callers check audit.read. */
export async function listAudit(
  env: Env,
  cursor: string | undefined,
  limit: number,
  filters = auditFilters({}),
  since = 0,
  query: AuditFilterQuery = {},
): Promise<AuditPage> {
  const scope: CursorScope = { kind: "list", filters };
  const after = cursor ? await decodeCursor(env, cursor, scope) : null;
  if (after) {
    // Cursor pages skip countStmt so "Show older" never re-scans the window.
    const pageRes = await pageStmt(env, query, since, limit + 1, {
      k: after,
      op: "<",
    }).all<Row>();
    const results = pageRes.results ?? [];
    const more = results.length > limit;
    const rows = more ? results.slice(0, limit) : results;
    const last = rows[rows.length - 1];
    const items = await enrichEvents(env, rows);
    return {
      items,
      nextCursor:
        more && last
          ? await encodeCursor(env, { a: last.at, i: last.id }, scope)
          : null,
    };
  }
  const [pageRes, countRes] = await env.DB.batch([
    pageStmt(env, query, since, limit + 1, null),
    countStmt(env, query, since, AUDIT_CSV_MAX_ROWS + 1),
  ]);
  const results = (pageRes?.results ?? []) as Row[];
  const rawTotal = (countRes?.results[0] as { n?: number } | undefined)?.n ?? 0;
  const more = results.length > limit;
  const rows = more ? results.slice(0, limit) : results;
  const last = rows[rows.length - 1];
  const items = await enrichEvents(env, rows);
  const hasAny =
    results.length > 0
      ? true
      : (await stmt(
          env.DB,
          `select 1 as x from audit_events e where ${VALID_EVENT_SQL} and e.at >= ? limit 1`,
        )
          .bind(since)
          .first<{ x: number }>()) !== null;
  return {
    items,
    nextCursor:
      more && last
        ? await encodeCursor(env, { a: last.at, i: last.id }, scope)
        : null,
    total: Math.min(rawTotal, AUDIT_CSV_MAX_ROWS),
    totalCapped: rawTotal > AUDIT_CSV_MAX_ROWS,
    hasAny,
  };
}

const EXPORT_CHUNK = 500;
/** Pages per NDJSON export request; past it the response names the next cursor. */
export const EXPORT_PAGES = 10;

/** (at, id) order, newest first: true when `r` sorts before or at `k`. */
const atOrBefore = (r: Cursor, k: Cursor) =>
  r.a > k.a || (r.a === k.a && r.i >= k.i);

/**
 * Exports matching audit events newest first.
 * - `ndjson` (default): up to EXPORT_PAGES × EXPORT_CHUNK (5,000) rows per
 *   request, with `nextCursor` continuing it; `audit.export` leads the batch.
 * - `csv`: up to AUDIT_CSV_MAX_ROWS (10,000) rows in a single UTC CSV file
 *   matching the screen word-for-word; refuses >10,000 rows with 400
 *   `too_many_rows` without writing an `audit.export` row, and records
 *   `audit.export` with the exact number of CSV rows written.
 */
export async function exportAudit(
  env: Env,
  cursor: string | undefined,
  filters = auditFilters({}),
  since = 0,
  /** Who exports: recorded as audit.export. */
  by?: AuditActor,
  query: AuditFilterQuery = {},
  format: AuditExportFormat = "ndjson",
): Promise<{ stream: ReadableStream<Uint8Array>; nextCursor: string | null }> {
  const scope: CursorScope = { kind: "export", filters };
  const after = cursor ? await decodeCursor(env, cursor, scope) : null;
  const enc = new TextEncoder();

  if (format === "csv") {
    const batchRes = await env.DB.batch([
      countStmt(env, query, since, AUDIT_CSV_MAX_ROWS + 1),
      keysStmt(env, query, since, 1, 0, after),
      keysStmt(env, query, since, 2, AUDIT_CSV_MAX_ROWS - 1, after),
    ]);
    const rawCount =
      (batchRes[0]?.results[0] as { n?: number } | undefined)?.n ?? 0;
    if (rawCount > AUDIT_CSV_MAX_ROWS) {
      throw new ApiError(
        "bad_request",
        `More than ${AUDIT_CSV_MAX_ROWS.toLocaleString("en-US")} rows match. Pick a shorter date range to export CSV.`,
        { reason: "too_many_rows", max: AUDIT_CSV_MAX_ROWS },
      );
    }
    const recordedBy = by ? withRequestCred(by) : null;
    const top = (batchRes[1]?.results[0] as Cursor | undefined) ?? undefined;
    const end = (batchRes[2]?.results[0] as Cursor | undefined) ?? null;
    const cache = makeEnrichCache();
    let headerSent = false;
    let written = 0;
    let recorded = false;
    const recordCsvExport = async () => {
      if (recorded || !recordedBy) return;
      recorded = true;
      await audit(
        env,
        "audit.export",
        { type: "audit", id: "log" },
        recordedBy,
        {
          detail: {
            continued: after !== null,
            format: "csv",
            filters: JSON.parse(filters),
            rows: written,
          },
        },
      ).run();
    };
    let from: { k: Cursor; op: "<" | "<=" } | null = top
      ? { k: top, op: "<=" }
      : null;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!headerSent) {
          headerSent = true;
          controller.enqueue(enc.encode(formatAuditCsvHeader()));
          if (!from) {
            await recordCsvExport();
            controller.close();
            return;
          }
        }
        if (!from) {
          await recordCsvExport();
          controller.close();
          return;
        }
        const { results } = await pageStmt(
          env,
          query,
          since,
          EXPORT_CHUNK,
          from,
        ).all<Row>();
        let reached = results.length < EXPORT_CHUNK;
        const kept: Row[] = [];
        for (const r of results) {
          const k = { a: r.at, i: r.id };
          if (end && !atOrBefore(k, end)) {
            reached = true;
            break;
          }
          kept.push(r);
          if (end && k.a === end.a && k.i === end.i) reached = true;
        }
        const events = await enrichEvents(env, kept, cache);
        let out = "";
        for (const e of events) out += formatAuditCsvRow(e);
        written += events.length;
        if (out) controller.enqueue(enc.encode(out));
        const last = results[results.length - 1];
        from =
          reached || !last ? null : { k: { a: last.at, i: last.id }, op: "<" };
        if (!from) {
          await recordCsvExport();
          controller.close();
        }
      },
      async cancel() {
        if (written > 0) await recordCsvExport();
      },
    });
    return { stream, nextCursor: null };
  }

  // Default NDJSON export (preserves pagination and existing contract).
  const n = EXPORT_CHUNK * EXPORT_PAGES;
  const filterW = buildFilterWhere(query, since, {
    cursor: after ? { k: after, op: "<" } : null,
  });
  const recorded = by
    ? [
        audit(env, "audit.export", { type: "audit", id: "log" }, by, {
          detail: { continued: after !== null, filters: JSON.parse(filters) },
          detailSql: {
            sql: `json_object('rows', (select count(*) from (select 1 from audit_events e where ${filterW.sql} limit ?)))`,
            args: [...filterW.args, n],
          },
        }),
      ]
    : [];
  const [first, edge] = (
    await env.DB.batch<Cursor>([
      ...recorded,
      keysStmt(env, query, since, 1, 0, after),
      keysStmt(env, query, since, 2, n - 1, after),
    ])
  ).slice(recorded.length);
  const top = first?.results[0];
  const end = edge?.results[0] ?? null;
  const nextCursor =
    end && (edge?.results.length ?? 0) > 1
      ? await encodeCursor(env, end, scope)
      : null;
  let from: { k: Cursor; op: "<" | "<=" } | null = top
    ? { k: top, op: "<=" }
    : null;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!from) {
        controller.close();
        return;
      }
      const { results } = await pageStmt(
        env,
        query,
        since,
        EXPORT_CHUNK,
        from,
      ).all<Row>();
      let out = "";
      let reached = results.length < EXPORT_CHUNK;
      for (const r of results) {
        const k = { a: r.at, i: r.id };
        if (end && !atOrBefore(k, end)) {
          reached = true;
          break;
        }
        const e = toEvent(r);
        if (e) out += `${JSON.stringify(e)}\n`;
        if (end && k.a === end.a && k.i === end.i) reached = true;
      }
      if (out) controller.enqueue(enc.encode(out));
      const last = results[results.length - 1];
      from =
        reached || !last ? null : { k: { a: last.at, i: last.id }, op: "<" };
      if (!from) controller.close();
    },
  });
  return { stream, nextCursor };
}

/** Rows one sweep statement deletes (D1 bills 1 row written, 4 read, per row; test/d1-rows). */
export const AUDIT_SWEEP_BATCH = 1000;
/** Sweep statements per cron run: at most 5000 rows a day. */
export const AUDIT_SWEEP_STATEMENTS = 5;

// Oldest first through audit_events_at_idx (the subquery is an index-only
// range scan; each delete is a primary-key lookup). D1 has no DELETE ... LIMIT.
const SWEEP_SQL = `delete from audit_events where id in
  (select id from audit_events where at < ? order by at limit ?)`;

/**
 * Daily cron: deletes audit rows older than AUDIT_RETENTION_MS (400 days),
 * oldest first, at most `statements` × `batch` rows per run so a large backlog
 * can't exceed the invocation's query or CPU limits; the rest goes the next
 * day. Logs the count only (no row content). Returns the rows deleted.
 */
export async function sweepAuditEvents(
  env: Env,
  now: number,
  batch = AUDIT_SWEEP_BATCH,
  statements = AUDIT_SWEEP_STATEMENTS,
): Promise<number> {
  const cutoff = now - AUDIT_RETENTION_MS;
  let deleted = 0;
  let more = false;
  for (let i = 0; i < statements; i++) {
    const r = await stmt(env.DB, SWEEP_SQL).bind(cutoff, batch).run();
    deleted += r.meta.changes;
    more = r.meta.changes >= batch;
    if (!more) break;
  }
  if (deleted > 0) logInfo("audit_swept", { deleted, more });
  return deleted;
}
