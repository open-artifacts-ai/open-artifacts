import type {
  AccessLevel,
  CapReason,
  DataWriters,
  ShareRole,
} from "@oa/shared";
import { type SQL, sql } from "drizzle-orm";
import {
  type Caller,
  callerEmail,
  capOfCaller,
  isSuspended,
  levelSql,
  planOfMember,
  roleRankSql,
  sharingCaller,
} from "../auth/authz.js";
import {
  evalCan,
  evalLiftsPlanCap,
  evalPlanRefuses,
} from "../auth/dafny-policy/runtime.js";
import {
  type CanCtx,
  capsReads,
  isTeamRole,
  type PolicyAction,
  SEALED_REFUSED,
} from "../auth/policy.js";
import { artifacts, spaces } from "../db/schema.js";
import { commenterPathSql, mergedShareRoleSql } from "./grants.js";
import { sealedSql } from "./sealed.js";

/**
 * `inheritedCommentAccess` per row, over `artifacts` and `spaces` (joined): the
 * SQL form of the function in authz.ts (1 or 0). Held to it by the caps parity test.
 */
export function inheritedCommentAccessSql(c: Caller): SQL<number> {
  const member =
    c.kind === "user" && isTeamRole(c.user.role) && !capsReads(capOfCaller(c));
  const rank =
    c.kind === "user" && c.user.id
      ? sql`(case when ${spaces.kind} = 'shared' then ${roleRankSql(c)} else 0 end)`
      : sql`0`;
  return sql<number>`(case when ${rank} > 0 or ${artifacts.visibility} = 'public'
    ${member ? sql`or ${artifacts.visibility} = 'team'` : sql``} then 1 else 0 end)`;
}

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
 * Every action has a SQL form (no skip list): the table is keyed by
 * `PolicyAction`, so a new action fails typecheck here until its rule is
 * written in `capsActionSql`, and the parity test runs each one.
 */
const SQL_ACTION_TABLE = {
  "presenter.notes": true,
  view: true,
  versions: true,
  "version.file": true,
  "thumbnail.read": true,
  "content.mint": true,
  "data.read": true,
  events: true,
  subscribe: true,
  "data.write": true,
  storage: true,
  "thumbnail.write": true,
  "version.text": true,
  publish: true,
  restore: true,
  upload: true,
  share: true,
  unshare: true,
  visibility: true,
  delete: true,
  undelete: true,
  "data.reset": true,
  move: true,
  transfer: true,
  copy: true,
  anonId: true,
  "data.seed": true,
  "comments.read": true,
  "comments.write": true,
  "comments.moderate": true,
} as const satisfies Record<PolicyAction, true>;
export const SQL_ACTIONS = Object.keys(SQL_ACTION_TABLE) as PolicyAction[];
export type SqlAction = PolicyAction;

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
  /** A viewer's first-thumbnail right: via a grant or team access (`firstThumbnailEligible`). */
  firstThumbnail: boolean;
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
  firstThumbnail: "row",
  // #4363: never set in the vector: the read an attachment inherits from its
  // parent is decided per page (auth/authz.ts loadAccess), and no list or
  // search row is ever reached through it, so the vector reads it as absent.
  inheritedRead: "request",
} as const satisfies Record<keyof CanCtx, "request" | "row">;

/**
 * The TS form for one action: what `authorize()` does after loading the row.
 * Sharing actions read the level with the plan cap lifted (`sharingCaller`),
 * so the ctx carries no cap for them either.
 */
export function capsAllows(i: CapsInput, action: PolicyAction): boolean {
  const lifted = evalLiftsPlanCap(i.cap, i.suspended, action);
  const ctx: CanCtx = {
    cap: lifted ? null : i.cap,
    personal: i.personal,
    anonymous: i.anonymous,
    dataWriters: i.dataWriters,
    shareRole: i.shareRole,
    commenterPath: i.commenterPath,
    inheritedCommentAccess: i.inheritedCommentAccess,
    sealed: i.sealed,
    firstThumbnail: i.firstThumbnail,
    plan: i.plan,
    suspended: i.suspended,
  };
  return evalCan(lifted ? i.sharingLevel : i.level, action, ctx);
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
  /** 1 when a viewer may set the first thumbnail (a grant, or team access on a team page). */
  firstThumbnail: SQL;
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
  const lifted = evalLiftsPlanCap(s.cap, s.suspended, action);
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
    const personal = !evalPlanRefuses(action, ctx(true));
    const shared = !evalPlanRefuses(action, ctx(false));
    if (personal === shared) return lit(personal);
    return sql`(case when ${r.personal} = 1 then ${lit(personal)} else ${lit(shared)} end)`;
  };
  const sealedOk = SEALED_REFUSED.has(action)
    ? sql`${r.sealed} = 0`
    : lit(true);
  const notViewer = sql`${level} <> 'viewer'`;
  const full = capped ? lit(false) : sql`${level} in ('manager', 'owner')`;
  const none = capped || s.anonymous;
  const rule = (): SQL => {
    switch (action) {
      case "view":
      case "versions":
      case "version.file":
      case "thumbnail.read":
      case "content.mint":
      case "data.read":
      case "events":
      case "subscribe":
        return lit(true);
      case "comments.read":
        return sql`(${notViewer} or coalesce(${r.shareRole}, '') <> 'viewer' or ${r.inheritedCommentAccess} = 1)`;
      case "anonId":
        return s.anonymous ? sql`${r.dataWriters} = 'viewers'` : lit(false);
      case "comments.write":
        if (capped) return guest ? sql`${r.commenterPath} = 1` : lit(false);
        return sql`(${notViewer} or coalesce(${r.shareRole}, '') <> 'viewer' or ${r.inheritedCommentAccess} = 1)`;
      case "comments.moderate":
        return none ? lit(false) : notViewer;
      case "data.write":
        if (capped)
          return guest && !s.anonymous
            ? sql`(${r.commenterPath} = 1 and ${r.dataWriters} = 'viewers')`
            : lit(false);
        return sql`(case when ${r.dataWriters} <> 'viewers' then ${s.anonymous ? lit(false) : notViewer} else 1 end)`;
      case "storage":
      case "copy":
        return lit(!none);
      case "thumbnail.write":
        return none
          ? lit(false)
          : sql`(${notViewer} or ${r.firstThumbnail} = 1)`;
      case "presenter.notes":
        return guest || cap === "restricted" || s.anonymous
          ? lit(false)
          : notViewer;
      case "version.text":
      case "publish":
      case "restore":
      case "upload":
        return capped ? lit(false) : notViewer;
      case "transfer":
        return capped
          ? lit(false)
          : sql`(${full} and ${level} = 'owner' and ${r.personal} = 1)`;
      case "data.seed":
        return none ? lit(false) : sql`${level} = 'owner'`;
      case "share":
      case "unshare":
      case "visibility":
      case "delete":
      case "undelete":
      case "data.reset":
      case "move":
        return full;
      default: {
        // A new action fails typecheck here until its rule is written.
        const never: never = action;
        return never;
      }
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
    // firstThumbnailEligible over the merged grant: a share word (the page's
    // own row or a folder row), or team access on a team page.
    firstThumbnail: user
      ? sql`(case when ${mergedShareRoleSql(email)} is not null
          or (${artifacts.visibility} = 'team' and ${isTeamRole(user.role) ? sql`1` : sql`0`} = 1) then 1 else 0 end)`
      : sql`0`,
  };
}

/** The vector per row, inline (small queries; see capsInputsSql for the derived-table form). */
export function capsSql(c: Caller, opts: CapsRowOpts = {}): CapsVectorSql {
  return capsVectorSql(capsStaticOf(c, opts), capsInputsSql(c, opts));
}
