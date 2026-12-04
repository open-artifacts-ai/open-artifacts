import { env } from "cloudflare:workers";
import type { AccessLevel, CapReason, Member, ShareRole } from "@oa/shared";
import { type SQL, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  type ArtifactRow,
  accessOf,
  actionCtx,
  type Caller,
  inheritedCommentAccess,
  sharingCaller,
  withPlan,
} from "../src/auth/authz.js";
import {
  type CapsInput,
  type CapsRowSql,
  type CapsStatic,
  CTX_FIELD_SOURCE,
  capsActionSql,
  capsAllows,
  capsStaticOf,
  SQL_ACTIONS,
  type SqlAction,
} from "../src/auth/caps.js";
import {
  type CanCtx,
  can,
  type DecisionInput,
  dataWritersOf,
  type PolicyAction,
} from "../src/auth/policy.js";
import type { EffectivePlan } from "../src/billing/plan.js";
import { getDb } from "../src/db/client.js";

// #1499, "One function, two forms", and the contract's "One authorization,
// with a SQL form for the commit". A widening write's preview answers with
// can(); its commit rechecks the same answer in SQL (capsActionSql). The
// reference here is the real request path, step for step as authorize() runs
// it after the row is loaded: sharingCaller(who, action) normalizes the
// caller, accessOf() decides the level from the row, actionCtx() builds the
// ctx, can() answers. It runs over every combination of DecisionInput and
// CanCtx field, every PolicyAction, caps, plan locks and suspension, and the
// SQL form must agree on every one.

// --- the domains. Each table is a `satisfies` over the type's keys, so a new
// DecisionInput or CanCtx field fails typecheck until it is placed here. ---

const BOOLS = [false, true] as const;
const CAPS: readonly (CapReason | null)[] = [
  null,
  "guest",
  "restricted",
  "plan",
];
const ROLES = ["viewer", "editor", "manager"] as const;
const WORDS: readonly (ShareRole | null)[] = [
  null,
  "viewer",
  "commenter",
  "editor",
];
const VISIBILITIES = ["private", "team", "public"] as const;

type Who = { name: string; caller: Caller };
const USERS = [
  { id: "u-own", role: "member" },
  { id: "u-mem", role: "member" },
  { id: "u-adm", role: "admin" },
  { id: "u-gst", role: "guest" },
] as const;
const PLANS: readonly [CanCtx["plan"], boolean][] = [
  [null, false],
  ["solo", false],
  ["solo", true],
  ["readOnly", false],
  ["readOnly", true],
  ["viewOnly", false],
  ["viewOnly", true],
];

const memberOf = (u: (typeof USERS)[number]): Member =>
  ({
    id: u.id,
    role: u.role,
    email: `${u.id}@x.com`,
  }) as unknown as Member;

const planOf = (mode: NonNullable<CanCtx["plan"]>, suspended: boolean) =>
  ({
    tier: "solo",
    status: suspended ? "suspended" : "active",
    lock: { mode, tier: "solo", reason: "x" },
  }) as unknown as EffectivePlan;

/** Every caller: anonymous, then each user under each cap and plan lock state. */
const whos = (): Who[] => {
  const out: Who[] = [
    { name: "anonymous", caller: { kind: "anonymous" } as Caller },
  ];
  for (const u of USERS)
    for (const cap of CAPS)
      for (const [mode, suspended] of PLANS) {
        const m = mode
          ? withPlan(memberOf(u), planOf(mode, suspended))
          : memberOf(u);
        out.push({
          name: `${u.id} cap ${cap} plan ${mode}${suspended ? " suspended" : ""}`,
          caller: { kind: "user", user: m, cap },
        });
      }
  return out;
};

const DECISION = {
  caller: USERS,
  cap: CAPS,
  artifact: {
    spaceKind: ["personal", "shared"],
    visibility: VISIBILITIES,
    deleted: BOOLS,
  },
  space: { publicLinks: BOOLS, allMembersRole: [null, ...ROLES] },
  spaceRole: [null, ...ROLES],
  shareRole: WORDS,
  allowDeleted: BOOLS,
} satisfies { [K in keyof DecisionInput]: unknown };

/** How the test reaches each CanCtx field: enumerated, or derived by the request path. */
const CTX = {
  cap: DECISION.cap,
  personal: "derived (artifact.spaceKind)",
  anonymous: "derived (the caller)",
  // The stored pair behind dataWritersOf: only 'viewers' with the toggle on is 'viewers'.
  dataWriters: [
    ["editors", 0],
    ["editors", 1],
    ["viewers", 0],
    ["viewers", 1],
  ],
  shareRole: DECISION.shareRole,
  commenterPath: BOOLS,
  inheritedCommentAccess: "derived (visibility, caller, space rank)",
  sealed: BOOLS,
  firstThumbnail: BOOLS,
  plan: PLANS.map(([p]) => p),
  suspended: BOOLS,
} satisfies { [K in keyof CanCtx]-?: unknown };

/** Every action, and whether it has a SQL form (the table fails typecheck on a new one). */
const ACTIONS = {
  view: true,
  versions: false,
  "version.file": false,
  "thumbnail.read": false,
  "content.mint": false,
  "data.read": false,
  events: false,
  subscribe: false,
  "data.write": true,
  storage: false,
  "thumbnail.write": false,
  "version.text": false,
  publish: true,
  restore: false,
  upload: false,
  share: true,
  unshare: true,
  visibility: true,
  delete: false,
  undelete: false,
  "data.reset": false,
  move: false,
  transfer: false,
  copy: false,
  anonId: false,
  "data.seed": false,
  "comments.read": false,
  "comments.write": true,
  "comments.moderate": false,
} as const satisfies Record<PolicyAction, boolean>;
const ALL_ACTIONS = Object.keys(ACTIONS) as PolicyAction[];

// --- the rows: one per distinct page-and-grant situation a caller can meet ---

type Row = Parameters<typeof accessOf>[1][number];
type Situation = {
  row: Row;
  allowDeleted: boolean;
  visibility: string;
  spaceRank: number;
  key: string;
};

const RANK: Record<string, number> = { viewer: 1, editor: 2, manager: 3 };
const rankOf = (r: string | null) => (r ? (RANK[r] ?? 0) : 0);

/**
 * Every DecisionInput row for `c`: the artifact, space, space role, share
 * word and allowDeleted, plus the CanCtx row inputs. Distinct situations only
 * (the effective space rank folds the two space-role inputs, as roleRankSql
 * does), so the product stays small.
 */
function situations(c: Caller): Situation[] {
  const user = c.kind === "user" ? c.user : null;
  const seen = new Map<string, Situation>();
  for (const spaceKind of DECISION.artifact.spaceKind)
    for (const visibility of DECISION.artifact.visibility)
      for (const deleted of DECISION.artifact.deleted)
        for (const allMembersRole of DECISION.space.allMembersRole)
          for (const spaceRole of DECISION.spaceRole)
            for (const shareRole of DECISION.shareRole)
              for (const [dw, anonWrites] of CTX.dataWriters)
                for (const commenterPath of CTX.commenterPath)
                  for (const sealed of CTX.sealed)
                    for (const allowDeleted of DECISION.allowDeleted)
                      for (const ownsSpace of user && spaceKind === "personal"
                        ? BOOLS
                        : [false]) {
                        // allowDeleted only reads a trashed row.
                        if (allowDeleted && !deleted) continue;
                        // The caller's effective rank: their rows and the
                        // all-members role for uncapped team members.
                        const team = user && user.role !== "guest";
                        const allMembers =
                          team &&
                          !(
                            c.kind === "user" &&
                            (c.cap === "guest" || c.cap === "restricted")
                          )
                            ? rankOf(allMembersRole)
                            : 0;
                        const spaceRank =
                          spaceKind === "shared"
                            ? Math.max(rankOf(spaceRole), allMembers)
                            : 0;
                        const row = {
                          a: {
                            spaceId: ownsSpace && user ? user.id : "space-x",
                            visibility,
                            deletedAt: deleted ? 1 : null,
                            dataWriters: dw,
                            allowAnonymousWrites: anonWrites,
                            folderId: null,
                          } as unknown as ArtifactRow,
                          shareRole,
                          commenterPath: commenterPath ? 1 : 0,
                          sealed: sealed ? 1 : 0,
                          kind: spaceKind,
                          publicLinks: 1,
                          spaceRank,
                        } as unknown as Row;
                        const key = JSON.stringify([
                          spaceKind,
                          visibility,
                          deleted,
                          spaceRank,
                          shareRole,
                          dataWritersOf(row.a as ArtifactRow),
                          commenterPath,
                          sealed,
                          allowDeleted,
                          ownsSpace,
                        ]);
                        if (!seen.has(key))
                          seen.set(key, {
                            row,
                            allowDeleted,
                            visibility,
                            spaceRank,
                            key,
                          });
                      }
  return [...seen.values()];
}

/** The real request path for one action: what authorize() does once the row is loaded. */
function authorizeAnswer(
  who: Caller,
  action: PolicyAction,
  s: Situation,
  firstThumbnail: boolean,
): { allowed: boolean; level: AccessLevel | null } {
  const c = sharingCaller(who, action);
  const r = accessOf(c, [s.row] as never, { allowDeleted: s.allowDeleted });
  if (!r) return { allowed: false, level: null };
  return {
    allowed: can(r.level, action, actionCtx(c, r, { firstThumbnail })),
    level: r.level,
  };
}

const lit = (v: string | null) => (v === null ? "null" : `'${v}'`);
const num = (b: boolean) => (b ? "1" : "0");

type Tuple = {
  level: AccessLevel | null;
  sharingLevel: AccessLevel | null;
  shareRole: ShareRole | null;
  commenterPath: boolean;
  inheritedCommentAccess: boolean;
  dataWriters: "viewers" | "editors";
  personal: boolean;
  sealed: boolean;
};

/** The row inputs the SQL form reads, taken from the same situation. */
function tupleOf(who: Caller, s: Situation): Tuple {
  const r = accessOf(who, [s.row] as never, { allowDeleted: s.allowDeleted });
  const l = accessOf(sharingCaller(who, "unshare"), [s.row] as never, {
    allowDeleted: s.allowDeleted,
  });
  const a = s.row.a as ArtifactRow;
  return {
    level: r?.level ?? null,
    sharingLevel: l?.level ?? null,
    shareRole: (s.row.shareRole as ShareRole | null) ?? null,
    commenterPath: s.row.commenterPath === 1,
    inheritedCommentAccess: inheritedCommentAccess(
      who,
      s.visibility,
      s.spaceRank,
    ),
    dataWriters: dataWritersOf(a),
    personal: s.row.kind !== "shared",
    sealed: !!s.row.sealed,
  };
}

const col = (n: string): SQL => sql.raw(`t.${n}`);
const COLS: CapsRowSql = {
  level: col("level"),
  sharingLevel: col("sl"),
  shareRole: col("share"),
  commenterPath: col("cp"),
  inheritedCommentAccess: col("ic"),
  dataWriters: col("dw"),
  personal: col("personal"),
  sealed: col("sealed"),
};

/** The SQL form over `tuples` for one request: action name to the 0/1 per tuple index. */
async function sqlAnswers(
  s: CapsStatic,
  tuples: Tuple[],
): Promise<Record<SqlAction, number[]>> {
  const values = sql.raw(
    tuples
      .map(
        (t, i) =>
          `(${i}, ${lit(t.level)}, ${lit(t.sharingLevel)}, ${lit(t.shareRole)}, ${num(t.commenterPath)}, ${num(t.inheritedCommentAccess)}, '${t.dataWriters}', ${num(t.personal)}, ${num(t.sealed)})`,
      )
      .join(", "),
  );
  const cols = SQL_ACTIONS.map(
    (a, i) => sql`${capsActionSql(a, s, COLS)} as ${sql.raw(`a${i}`)}`,
  );
  const out = await getDb(env).all<Record<string, unknown>>(
    sql`with t(n, level, sl, share, cp, ic, dw, personal, sealed) as (values ${values})
      select t.n as n, ${sql.join(cols, sql`, `)} from t order by t.n`,
  );
  const res = {} as Record<SqlAction, number[]>;
  SQL_ACTIONS.forEach((a, i) => {
    res[a] = out.map((o) => Number(o[`a${i}`]));
  });
  return res;
}

describe("the parity tables", () => {
  it("place every CanCtx field and every action", () => {
    expect(Object.keys(CTX).sort()).toEqual(
      Object.keys(CTX_FIELD_SOURCE).sort(),
    );
    expect(ALL_ACTIONS.filter((a) => ACTIONS[a]).sort()).toEqual(
      [...SQL_ACTIONS].sort(),
    );
  });
});

describe("capsActionSql equals the request path (sharingCaller, accessOf, can)", () => {
  // Situations depend on the caller's role and cap only (not on the plan
  // lock), so each user and cap enumerates them once for all plan states.
  const cache = new Map<string, Situation[]>();
  for (const w of whos()) {
    it(`${w.name}`, async () => {
      const user = w.caller.kind === "user" ? w.caller.user : null;
      const ck = user
        ? `${user.id}|${w.caller.kind === "user" ? w.caller.cap : ""}`
        : "anon";
      let sits = cache.get(ck);
      if (!sits) {
        sits = situations(w.caller);
        cache.set(ck, sits);
      }
      const s = capsStaticOf(w.caller);
      // The static inputs the SQL form reads are the ones the request fixes.
      expect(s.cap).toBe(
        w.caller.kind === "user" ? (w.caller.cap ?? null) : null,
      );
      expect(s.anonymous).toBe(w.caller.kind !== "user");
      // Distinct SQL row inputs for these situations.
      const tuples: Tuple[] = [];
      const index = new Map<string, number>();
      const at = sits.map((x) => {
        const t = tupleOf(w.caller, x);
        const k = JSON.stringify(t);
        let i = index.get(k);
        if (i === undefined) {
          i = tuples.length;
          tuples.push(t);
          index.set(k, i);
        }
        return i;
      });
      const got = await sqlAnswers(s, tuples);
      const bad: unknown[] = [];
      sits.forEach((x, n) => {
        for (const action of ALL_ACTIONS)
          for (const ft of CTX.firstThumbnail) {
            const want = authorizeAnswer(w.caller, action, x, ft);
            if (ACTIONS[action]) {
              const g = got[action as SqlAction][at[n] as number] === 1;
              if (g !== want.allowed && bad.length < 3)
                bad.push({
                  action,
                  key: x.key,
                  tuple: tuples[at[n] as number],
                  want,
                  got: g,
                });
            }
            // The TS form agrees with the request path too.
            const t = tuples[at[n] as number] as Tuple;
            const input: CapsInput = { ...t, ...s };
            if (
              ACTIONS[action] &&
              capsAllows(input, action) !== want.allowed &&
              bad.length < 3
            )
              bad.push({ ts: true, action, key: x.key, want });
          }
      });
      expect(bad).toEqual([]);
    });
  }
});

describe("sharing under a plan cap and a suspension (named cases)", () => {
  const manager = (cap: CapReason | null, suspended: boolean): Caller => ({
    kind: "user",
    user: withPlan(memberOf(USERS[1]), planOf("readOnly", suspended)),
    cap,
  });
  // A Manager of a shared space, on a page in it.
  const sit: Situation = {
    row: {
      a: {
        spaceId: "space-x",
        visibility: "private",
        deletedAt: null,
        dataWriters: "editors",
        allowAnonymousWrites: 0,
        folderId: null,
      } as unknown as ArtifactRow,
      shareRole: null,
      commenterPath: 0,
      sealed: 0,
      kind: "shared",
      publicLinks: 1,
      spaceRank: 3,
    } as unknown as Row,
    allowDeleted: false,
    visibility: "private",
    spaceRank: 3,
    key: "manager",
  };
  const cases: [string, boolean, Record<string, boolean>][] = [
    // Sharing is free on every plan: a plan-capped Manager keeps all three.
    [
      "plan-capped Manager",
      false,
      { share: true, unshare: true, visibility: true, publish: false },
    ],
    // A suspension is not a payment state: only the removal passes.
    [
      "plan-capped Manager, suspended",
      true,
      { share: false, unshare: true, visibility: false, publish: false },
    ],
  ];
  for (const [name, suspended, want] of cases)
    it(`${name}`, async () => {
      const who = manager("plan", suspended);
      const s = capsStaticOf(who);
      const got = await sqlAnswers(s, [tupleOf(who, sit)]);
      for (const [action, allowed] of Object.entries(want)) {
        expect({
          action,
          request: authorizeAnswer(who, action as PolicyAction, sit, false)
            .allowed,
        }).toEqual({ action, request: allowed });
        expect({ action, sql: got[action as SqlAction][0] === 1 }).toEqual({
          action,
          sql: allowed,
        });
      }
    });

  it("a guest or restricted cap still refuses sharing", async () => {
    for (const cap of ["guest", "restricted"] as const) {
      const who = manager(cap, false);
      const got = await sqlAnswers(capsStaticOf(who), [tupleOf(who, sit)]);
      for (const a of ["share", "unshare", "visibility"] as const) {
        expect(authorizeAnswer(who, a, sit, false).allowed).toBe(false);
        expect(got[a][0]).toBe(0);
      }
    }
  });
});
