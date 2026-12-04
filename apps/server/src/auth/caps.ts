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
  sealedSql,
  sharingCaller,
} from "./authz.js";
import { commenterPathSql, mergedShareRoleSql } from "./grants.js";
import {
  type CanCtx,
  can,
  liftsPlanCap,
  type PolicyAction,
  planRefuses,
  SEALED_REFUSED,
} from "./policy.js";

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

/**
 * The actions with a SQL form, one per rule family of `can()`. Sharing's
 * three actions (share, unshare, visibility) are here because their level is
 * normalized per action (`sharingCaller`), the part a copy of `can()` alone
 * would miss.
 */
export const SQL_ACTIONS = [
  "view",
  "comments.write",
  "data.write",
  "publish",
  "share",
  "unshare",
  "visibility",
] as const satisfies readonly PolicyAction[];
export type SqlAction = (typeof SQL_ACTIONS)[number];

/** Everything `can()` reads for the vector, in one value (the TS form's input). */
export type CapsInput = {
  level: AccessLevel | null;
  /**
   * The level the caller holds for a sharing action: `level` with the plan
   * cap lifted (`liftsPlanCap`). Equal to `level` for any other caller.
   */
  sharingLevel: AccessLevel | null;
  /** The merged grant word, or null. */
  shareRole: ShareRole | null;
  commenterPath: boolean;
  inheritedCommentAccess: boolean;
  /** The page's effective dataWriters (`dataWritersOf`). */
  dataWriters: DataWriters;
  personal: boolean;
  /** The page sits in a sealed folder. */
  sealed: boolean;
  anonymous: boolean;
  cap: CapReason | null;
  plan: CanCtx["plan"];
  suspended: boolean;
};

/**
 * Where each `CanCtx` field comes from in the capability vector. A new field
 * of `CanCtx` fails typecheck here until it is placed, and the parity test
 * enumerates every field listed.
 * - request: fixed before any row (`CapsStatic`).
 * - row: a SQL column per row (`CapsRowSql`).
 * - unused: no action of the SQL form reads it (the parity test varies it
 *   anyway, so a rule that starts to read it fails there).
 */
export const CTX_FIELD_SOURCE = {
  cap: "request",
  anonymous: "request",
  plan: "request",
  suspended: "request",
  personal: "row",
  dataWriters: "row",
  shareRole: "row",
  commenterPath: "row",
  inheritedCommentAccess: "row",
  sealed: "row",
  firstThumbnail: "unused",
} as const satisfies Record<keyof CanCtx, "request" | "row" | "unused">;

/**
 * The TS form for one action: what `authorize()` does after loading the row.
 * Sharing actions read the level with the plan cap lifted (`sharingCaller`),
 * so the ctx carries no cap for them either.
 */
export function capsAllows(i: CapsInput, action: PolicyAction): boolean {
  const lifted = liftsPlanCap(i.cap, i.suspended, action);
  const ctx: CanCtx = {
    cap: lifted ? null : i.cap,
    personal: i.personal,
    anonymous: i.anonymous,
    dataWriters: i.dataWriters,
    shareRole: i.shareRole,
    commenterPath: i.commenterPath,
    inheritedCommentAccess: i.inheritedCommentAccess,
    sealed: i.sealed,
    plan: i.plan,
    suspended: i.suspended,
  };
  return can(lifted ? i.sharingLevel : i.level, action, ctx);
}

/** The TS form: `can()` over each action of the vector. */
export function capsVector(i: CapsInput): CapsVector {
  const ok = (a: PolicyAction) => capsAllows(i, a);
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
  /** `level` with the plan cap lifted, for the sharing actions (`levelSql` of `sharingCaller`). */
  sharingLevel: SQL;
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
  /** 1 when the page's folder is sealed. */
  sealed: SQL;
};

/** The vector as SQL expressions (0 or 1; `level` the level word or null). */
export type CapsVectorSql = Record<keyof CapsVector, SQL>;

/** A static boolean as a SQL literal. */
const lit = (b: boolean): SQL => sql.raw(b ? "1" : "0");

/**
 * The SQL form of `can()` for one action, "One function, two forms": the
 * commit's in-batch recheck, as `levelSql` is `decide()` in SQL. It follows
 * `authorize()` action by action: the level and cap come from the normalized
 * caller (`liftsPlanCap`, so a plan-capped Manager keeps share, unshare and
 * visibility, a suspension aside), then the plan lock, the sealed folder and
 * the rule itself. Everything the request fixes (cap, anonymous, plan,
 * suspension) is read in TS, so the statement only branches on the row. The
 * plan lock's refusal comes from `planRefuses` itself, evaluated for a
 * personal and for a shared page, and the sealed set from `SEALED_REFUSED`, so
 * a rule added there reaches this form with no second copy. Every other rule
 * is transcribed from `can()` and held to it by the parity test
 * (`test/caps.parity.test.ts`).
 */
export function capsActionSql(
  action: SqlAction,
  s: CapsStatic,
  r: CapsRowSql,
): SQL {
  const lifted = liftsPlanCap(s.cap, s.suspended, action);
  const cap = lifted ? null : s.cap;
  const level = lifted ? r.sharingLevel : r.level;
  const capped = cap != null;
  const guest = cap === "guest";
  const ctx = (personal: boolean): CanCtx => ({
    cap,
    personal,
    anonymous: s.anonymous,
    plan: s.plan,
    suspended: s.suspended,
  });
  /** Not refused by the plan lock, for this row's space. */
  const planOk = (): SQL => {
    const personal = !planRefuses(action, ctx(true));
    const shared = !planRefuses(action, ctx(false));
    if (personal === shared) return lit(personal);
    return sql`(case when ${r.personal} = 1 then ${lit(personal)} else ${lit(shared)} end)`;
  };
  const sealedOk = SEALED_REFUSED.has(action)
    ? sql`${r.sealed} = 0`
    : lit(true);
  const notViewer = sql`${level} <> 'viewer'`;
  const full = capped ? lit(false) : sql`${level} in ('manager', 'owner')`;
  const rule = (): SQL => {
    switch (action) {
      case "view":
        return lit(true);
      case "comments.write":
        if (capped) return guest ? sql`${r.commenterPath} = 1` : lit(false);
        return sql`(${notViewer} or coalesce(${r.shareRole}, '') <> 'viewer' or ${r.inheritedCommentAccess} = 1)`;
      case "data.write":
        if (capped)
          return guest && !s.anonymous
            ? sql`(${r.commenterPath} = 1 and ${r.dataWriters} = 'viewers')`
            : lit(false);
        return sql`(case when ${r.dataWriters} <> 'viewers' then ${s.anonymous ? lit(false) : notViewer} else 1 end)`;
      case "publish":
        return capped ? lit(false) : notViewer;
      case "share":
      case "unshare":
      case "visibility":
        return full;
    }
  };
  return sql`(case when ${level} is not null and ${planOk()} and ${sealedOk} and ${rule()} then 1 else 0 end)`;
}

/**
 * The vector over `capsActionSql`. `level` is the caller's own level (what a
 * read shows); each action reads its own normalized level.
 */
export function capsVectorSql(s: CapsStatic, r: CapsRowSql): CapsVectorSql {
  const a = (action: SqlAction) => capsActionSql(action, s, r);
  return {
    level: r.level,
    read: a(CAPS_ACTIONS.read),
    comment: a(CAPS_ACTIONS.comment),
    liveWrite: a(CAPS_ACTIONS.liveWrite),
    edit: a(CAPS_ACTIONS.edit),
    manage: a(CAPS_ACTIONS.manage),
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
  const level = levelSql(c, { allowDeleted: opts.allowDeleted });
  return {
    level,
    // Sharing is free on every plan: a plan-capped caller's level for share,
    // unshare and visibility is read uncapped, as authorize() does. Only the
    // plan cap differs, so a caller without one reuses the same expression.
    sharingLevel:
      sharingCaller(c, "unshare") === c
        ? level
        : levelSql(sharingCaller(c, "unshare"), {
            allowDeleted: opts.allowDeleted,
          }),
    shareRole: mergedShareRoleSql(email),
    commenterPath: commenterPathSql(email),
    inheritedCommentAccess: inheritedCommentAccessSql(c),
    dataWriters: sql`(case when ${artifacts.dataWriters} = 'viewers' and ${artifacts.allowAnonymousWrites} = 1 then 'viewers' else 'editors' end)`,
    personal: sql`(case when ${spaces.kind} = 'shared' then 0 else 1 end)`,
    sealed: sealedSql(),
  };
}

/** The vector per row, inline (small queries; see capsInputsSql for the derived-table form). */
export function capsSql(c: Caller, opts: CapsRowOpts = {}): CapsVectorSql {
  return capsVectorSql(capsStaticOf(c, opts), capsInputsSql(c, opts));
}
