import type {
  AccessLevel,
  CapReason,
  DataWriters,
  ShareRole,
} from "@oa/shared";
import { type SQL, sql } from "drizzle-orm";
import { artifacts, spaces } from "../db/schema.js";
import {
  type Caller,
  callerEmail,
  capOfCaller,
  inheritedCommentAccessSql,
  isSuspended,
  levelSql,
  planOfMember,
} from "./authz.js";
import { commenterPathSql, mergedShareRoleSql } from "./grants.js";
import { type CanCtx, can, type PolicyAction, planRefuses } from "./policy.js";

/**
 * The capability vector a widening write's preview reports and its commit
 * rechecks (share-row contract, "Previews and confirmation"): the level plus
 * each action the preview names. It comes from `decide()` then `can()`, with
 * the page's effective `dataWriters`, anonymous and plan inputs, exactly as a
 * request on that page would see them.
 *
 * - `read`: `view`.
 * - `comment`: `comments.write`.
 * - `liveWrite`: `data.write` (a live-data write).
 * - `edit`: `publish` (new versions, restore, upload).
 * - `manage`: `share`, the sharing authority (owner or Manager, uncapped; free
 *   on every plan, a suspension aside).
 */
export type CapsVector = {
  level: AccessLevel | null;
  read: boolean;
  comment: boolean;
  liveWrite: boolean;
  edit: boolean;
  manage: boolean;
};

/** The action behind each boolean of the vector. */
export const CAPS_ACTIONS = {
  read: "view",
  comment: "comments.write",
  liveWrite: "data.write",
  edit: "publish",
  manage: "share",
} as const satisfies Record<string, PolicyAction>;

/** Everything `can()` reads for the vector, in one value (the TS form's input). */
export type CapsInput = {
  level: AccessLevel | null;
  /** The merged grant word, or null. */
  shareRole: ShareRole | null;
  commenterPath: boolean;
  inheritedCommentAccess: boolean;
  /** The page's effective dataWriters (`dataWritersOf`). */
  dataWriters: DataWriters;
  personal: boolean;
  anonymous: boolean;
  cap: CapReason | null;
  plan: CanCtx["plan"];
  suspended: boolean;
};

/** The TS form: `can()` over each action of the vector. */
export function capsVector(i: CapsInput): CapsVector {
  const ctx: CanCtx = {
    cap: i.cap,
    personal: i.personal,
    anonymous: i.anonymous,
    dataWriters: i.dataWriters,
    shareRole: i.shareRole,
    commenterPath: i.commenterPath,
    inheritedCommentAccess: i.inheritedCommentAccess,
    plan: i.plan,
    suspended: i.suspended,
  };
  const ok = (a: PolicyAction) => can(i.level, a, ctx);
  return {
    level: i.level,
    read: ok(CAPS_ACTIONS.read),
    comment: ok(CAPS_ACTIONS.comment),
    liveWrite: ok(CAPS_ACTIONS.liveWrite),
    edit: ok(CAPS_ACTIONS.edit),
    manage: ok(CAPS_ACTIONS.manage),
  };
}

/** What a request fixes before any row: who is asking and the instance's plan. */
export type CapsStatic = Pick<
  CapsInput,
  "anonymous" | "cap" | "plan" | "suspended"
>;

/** The row-dependent inputs, each a SQL expression (a column, a bound value). */
export type CapsRowSql = {
  /** 'viewer' | 'editor' | 'manager' | 'owner' | null. */
  level: SQL;
  /** The merged grant word or null. */
  shareRole: SQL;
  /** 1 or 0. */
  commenterPath: SQL;
  /** 1 or 0. */
  inheritedCommentAccess: SQL;
  /** 'viewers' | 'editors'. */
  dataWriters: SQL;
  /** 1 when the page is in a personal space. */
  personal: SQL;
};

/** The vector as SQL expressions (0 or 1; `level` the level word or null). */
export type CapsVectorSql = Record<keyof CapsVector, SQL>;

/** A static boolean as a SQL literal. */
const lit = (b: boolean): SQL => sql.raw(b ? "1" : "0");

/**
 * The SQL form of `can()` over the vector, "One function, two forms": the
 * commit's in-batch recheck, as `levelSql` is `decide()` in SQL. Everything
 * the request fixes (cap, anonymous, plan, suspension) is read in TS, so the
 * statement only branches on the row. The plan lock's refusal comes from
 * `planRefuses` itself, evaluated for a personal and for a shared page, so a
 * rule added there reaches this form with no second copy. Every other rule
 * is transcribed from `can()` and held to it by the parity test
 * (`test/node` and `capsSql.parity.test.ts`): a rule added to `can()` without
 * its twin fails CI.
 */
export function capsVectorSql(s: CapsStatic, r: CapsRowSql): CapsVectorSql {
  const capped = s.cap != null;
  const guest = s.cap === "guest";
  const ctx = (personal: boolean): CanCtx => ({
    cap: s.cap,
    personal,
    anonymous: s.anonymous,
    plan: s.plan,
    suspended: s.suspended,
  });
  /** Not refused by the plan lock, for this row's space. */
  const planOk = (action: PolicyAction): SQL => {
    const personal = !planRefuses(action, ctx(true));
    const shared = !planRefuses(action, ctx(false));
    if (personal === shared) return lit(personal);
    return sql`(case when ${r.personal} = 1 then ${lit(personal)} else ${lit(shared)} end)`;
  };
  const has = sql`${r.level} is not null`;
  const notViewer = sql`${r.level} <> 'viewer'`;
  const full = capped ? lit(false) : sql`${r.level} in ('manager', 'owner')`;
  const comment = capped
    ? guest
      ? sql`${r.commenterPath} = 1`
      : lit(false)
    : sql`(${notViewer} or coalesce(${r.shareRole}, '') <> 'viewer' or ${r.inheritedCommentAccess} = 1)`;
  const liveWrite = capped
    ? guest && !s.anonymous
      ? sql`(${r.commenterPath} = 1 and ${r.dataWriters} = 'viewers')`
      : lit(false)
    : sql`(case when ${r.dataWriters} <> 'viewers' then ${s.anonymous ? lit(false) : notViewer} else 1 end)`;
  const edit = capped ? lit(false) : notViewer;
  const yes = (cond: SQL, action: PolicyAction): SQL =>
    sql`(case when ${has} and ${planOk(action)} and ${cond} then 1 else 0 end)`;
  return {
    level: r.level,
    read: yes(lit(true), CAPS_ACTIONS.read),
    comment: yes(comment, CAPS_ACTIONS.comment),
    liveWrite: yes(liveWrite, CAPS_ACTIONS.liveWrite),
    edit: yes(edit, CAPS_ACTIONS.edit),
    manage: yes(full, CAPS_ACTIONS.manage),
  };
}

type CapsRowOpts = {
  allowDeleted?: boolean;
  /** The instance's plan, for an anonymous caller (a signed-in caller carries it). */
  plan?: CanCtx["plan"];
  suspended?: boolean;
};

/** What the request fixes for `c`: cap, anonymous, plan lock and suspension. */
export function capsStaticOf(c: Caller, opts: CapsRowOpts = {}): CapsStatic {
  const p = c.kind === "user" ? planOfMember(c.user) : null;
  return {
    anonymous: c.kind !== "user",
    cap: capOfCaller(c),
    plan: p ? (p.lock?.mode ?? null) : (opts.plan ?? null),
    suspended: p ? isSuspended(p) : (opts.suspended ?? false),
  };
}

/**
 * The row inputs for each row of a query over `artifacts`, `spaces` (joined)
 * and `shares` (the caller's own row, joined), as the caller sees the page:
 * `levelSql` and the merged grant, the same inputs `authorize()` reads. Each
 * expression inlines a walk up the folders, so put them in a derived table
 * once (select them as columns, then run `capsVectorSql` over those columns)
 * rather than repeating them in every vector term: D1 allows 100 bound
 * parameters per statement.
 */
export function capsInputsSql(c: Caller, opts: CapsRowOpts = {}): CapsRowSql {
  const user = c.kind === "user" ? c.user : null;
  const email = user ? callerEmail(user) || null : null;
  return {
    level: levelSql(c, { allowDeleted: opts.allowDeleted }),
    shareRole: mergedShareRoleSql(email),
    commenterPath: commenterPathSql(email),
    inheritedCommentAccess: inheritedCommentAccessSql(c),
    dataWriters: sql`(case when ${artifacts.dataWriters} = 'viewers' and ${artifacts.allowAnonymousWrites} = 1 then 'viewers' else 'editors' end)`,
    personal: sql`(case when ${spaces.kind} = 'shared' then 0 else 1 end)`,
  };
}

/** The vector per row, inline (small queries; see capsInputsSql for the derived-table form). */
export function capsSql(c: Caller, opts: CapsRowOpts = {}): CapsVectorSql {
  return capsVectorSql(capsStaticOf(c, opts), capsInputsSql(c, opts));
}
