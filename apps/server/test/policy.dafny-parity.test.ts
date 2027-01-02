import type {
  AccessLevel,
  CapReason,
  DataWriters,
  Role,
  SpaceRole,
  Visibility,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import {
  dafnyCan,
  dafnyCanSuggestAsCommenter,
  dafnyDecide,
  dafnyLiftsPlanCap,
  dafnyPlanRefuses,
} from "../src/auth/dafny-policy/adapter.js";
import {
  type CanCtx,
  can,
  canSuggestAsCommenter,
  type DecisionInput,
  decide,
  liftsPlanCap,
  type PolicyAction,
  planRefuses,
} from "../src/auth/policy.js";

const ALL_ACTIONS: readonly PolicyAction[] = [
  "view",
  "versions",
  "version.file",
  "thumbnail.read",
  "content.mint",
  "data.read",
  "events",
  "subscribe",
  "data.write",
  "storage",
  "thumbnail.write",
  "version.text",
  "presenter.notes",
  "publish",
  "restore",
  "upload",
  "share",
  "unshare",
  "visibility",
  "delete",
  "undelete",
  "data.reset",
  "move",
  "transfer",
  "copy",
  "anonId",
  "data.seed",
  "comments.read",
  "comments.write",
  "comments.moderate",
];

const ALL_LEVELS: readonly (AccessLevel | null)[] = [
  null,
  "viewer",
  "editor",
  "manager",
  "owner",
];
const ALL_CAPS: readonly (CapReason | null)[] = [
  null,
  "guest",
  "restricted",
  "plan",
];
const ALL_PLANS: readonly CanCtx["plan"][] = [
  null,
  "solo",
  "readOnly",
  "viewOnly",
];
const ALL_SPACE_ROLES: readonly (SpaceRole | null)[] = [
  null,
  "viewer",
  "editor",
  "manager",
];
const ALL_SHARE_ROLES: readonly DecisionInput["shareRole"][] = [
  null,
  "viewer",
  "commenter",
  "editor",
];
const ALL_TRI_SHARES: readonly (DecisionInput["shareRole"] | undefined)[] = [
  undefined,
  null,
  "viewer",
  "commenter",
  "editor",
];
const ALL_TRI_BOOLS: readonly (boolean | undefined)[] = [
  undefined,
  false,
  true,
];
const ALL_DATA_WRITERS: readonly DataWriters[] = ["editors", "viewers"];

describe("Dafny compiled ESM vs TS policy.ts exhaustive parity (303,127 cases)", () => {
  it("decide() full Cartesian product (61,440 cases)", () => {
    const callers: DecisionInput["caller"][] = [
      null,
      ...(["owner", "admin", "member", "guest"] as Role[]).map((orgRole) => ({
        id: "me",
        orgRole,
      })),
    ];
    const visibilities: readonly Visibility[] = ["private", "team", "public"];
    let count = 0;
    let diffs = 0;
    for (const caller of callers) {
      for (const cap of ALL_CAPS) {
        for (const spaceKind of ["personal", "shared"] as const) {
          for (const spaceId of ["me", "other"]) {
            for (const visibility of visibilities) {
              for (const deleted of [false, true]) {
                for (const allowDeleted of [false, true]) {
                  for (const allMembersRole of ALL_SPACE_ROLES) {
                    for (const spaceRole of ALL_SPACE_ROLES) {
                      for (const shareRole of ALL_SHARE_ROLES) {
                        count++;
                        const input: DecisionInput = {
                          caller,
                          cap,
                          artifact: { spaceId, spaceKind, visibility, deleted },
                          space: { publicLinks: true, allMembersRole },
                          spaceRole,
                          shareRole,
                          allowDeleted,
                        };
                        if (decide(input) !== dafnyDecide(input)) {
                          diffs++;
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(count).toBe(61_440);
    expect(diffs).toBe(0);
  });

  it("decide() malformed inputs (7 cases)", () => {
    const base: DecisionInput = {
      caller: { id: "me", orgRole: "member" },
      cap: null,
      artifact: {
        spaceId: "me",
        spaceKind: "shared",
        visibility: "team",
        deleted: false,
      },
      space: { publicLinks: true, allMembersRole: null },
      spaceRole: null,
      shareRole: null,
      allowDeleted: false,
    };
    const bad = <T>(v: unknown) => v as T;
    const cases: DecisionInput[] = [
      { ...base, caller: { id: "", orgRole: "owner" } },
      { ...base, caller: { id: "me", orgRole: bad<Role>("superuser") } },
      {
        ...base,
        artifact: { ...base.artifact, spaceId: "s", spaceKind: bad("weird") },
        spaceRole: "manager",
      },
      {
        ...base,
        artifact: {
          ...base.artifact,
          visibility: "private",
          deleted: bad(undefined),
        },
        spaceRole: "manager",
      },
      {
        ...base,
        cap: bad(""),
        artifact: { ...base.artifact, visibility: "private" },
        spaceRole: "editor",
      },
      {
        ...base,
        artifact: { ...base.artifact, visibility: "private" },
        spaceRole: bad("admin"),
      },
      {
        ...base,
        artifact: { ...base.artifact, visibility: "private" },
        shareRole: bad("owner"),
      },
    ];
    expect(cases.length).toBe(7);
    for (const input of cases) {
      expect(dafnyDecide(input)).toBe(decide(input));
    }
  });

  it("can() core action/lock matrix (153,600 cases)", () => {
    let count = 0;
    let diffs = 0;
    for (const level of ALL_LEVELS) {
      for (const action of ALL_ACTIONS) {
        for (const cap of ALL_CAPS) {
          for (const personal of [false, true]) {
            for (const anonymous of [false, true]) {
              for (const dataWriters of ALL_DATA_WRITERS) {
                for (const plan of ALL_PLANS) {
                  for (const suspended of [false, true]) {
                    for (const sealed of [false, true]) {
                      for (const inheritedRead of [false, true]) {
                        count++;
                        const ctx: CanCtx = {
                          cap,
                          personal,
                          anonymous,
                          dataWriters,
                          plan,
                          suspended,
                          sealed,
                          inheritedRead,
                        };
                        if (
                          can(level, action, ctx) !==
                          dafnyCan(level, action, ctx)
                        ) {
                          diffs++;
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(count).toBe(153_600);
    expect(diffs).toBe(0);
  });

  it("can() comments/data/thumbnail tri-state matrix (86,400 cases)", () => {
    const triActions: readonly PolicyAction[] = [
      "data.write",
      "comments.read",
      "comments.write",
      "comments.moderate",
      "thumbnail.write",
      "anonId",
    ];
    let count = 0;
    let diffs = 0;
    for (const level of ALL_LEVELS) {
      for (const action of triActions) {
        for (const cap of ALL_CAPS) {
          for (const anonymous of [false, true]) {
            for (const dataWriters of ALL_DATA_WRITERS) {
              for (const shareRole of ALL_TRI_SHARES) {
                for (const commenterPath of ALL_TRI_BOOLS) {
                  for (const inheritedCommentAccess of ALL_TRI_BOOLS) {
                    for (const firstThumbnail of [false, true]) {
                      for (const inheritedRead of [false, true]) {
                        count++;
                        const ctx: CanCtx = {
                          cap,
                          personal: true,
                          anonymous,
                          dataWriters,
                          shareRole,
                          commenterPath,
                          inheritedCommentAccess,
                          firstThumbnail,
                          inheritedRead,
                        };
                        if (
                          can(level, action, ctx) !==
                          dafnyCan(level, action, ctx)
                        ) {
                          diffs++;
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(count).toBe(86_400);
    expect(diffs).toBe(0);
  });

  it("planRefuses(), liftsPlanCap(), canSuggestAsCommenter() (1,680 cases)", () => {
    let planCount = 0;
    let liftsCount = 0;
    let suggestCount = 0;
    let diffs = 0;

    for (const action of ALL_ACTIONS) {
      for (const plan of ALL_PLANS) {
        for (const personal of [false, true]) {
          for (const anonymous of [false, true]) {
            for (const suspended of [false, true]) {
              planCount++;
              const ctx: CanCtx = {
                cap: null,
                personal,
                anonymous,
                plan,
                suspended,
              };
              if (planRefuses(action, ctx) !== dafnyPlanRefuses(action, ctx)) {
                diffs++;
              }
            }
          }
        }
      }
    }

    for (const cap of ALL_CAPS) {
      for (const suspended of [false, true]) {
        for (const action of ALL_ACTIONS) {
          liftsCount++;
          if (
            liftsPlanCap(cap, suspended, action) !==
            dafnyLiftsPlanCap(cap, suspended, action)
          ) {
            diffs++;
          }
        }
      }
    }

    const dummyUser = { role: "member" as Role };
    for (const cap of ALL_CAPS) {
      for (const plan of ALL_PLANS) {
        for (const shareRole of ALL_TRI_SHARES) {
          for (const commenterPath of ALL_TRI_BOOLS) {
            for (const canCommentWrite of [false, true]) {
              suggestCount++;
              const ctx = { cap, plan, shareRole, commenterPath };
              if (
                canSuggestAsCommenter(dummyUser, ctx, canCommentWrite) !==
                dafnyCanSuggestAsCommenter(dummyUser, ctx, canCommentWrite)
              ) {
                diffs++;
              }
            }
          }
        }
      }
    }

    expect(planCount).toBe(960);
    expect(liftsCount).toBe(240);
    expect(suggestCount).toBe(480);
    expect(planCount + liftsCount + suggestCount).toBe(1_680);
    expect(diffs).toBe(0);
  });
});
