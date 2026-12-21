import {
  type AccessLevel,
  ARTIFACT_ACTIONS,
  type ArtifactAction,
  artifactCan,
  type CapReason,
  type Member,
  type Role,
} from "@oa/shared";
import { describe, expect, it } from "vitest";
import {
  type CanCtx,
  can,
  canSuggestAsCommenter,
  capOf,
  type DecisionInput,
  decide,
  editorsOnlyRefusal,
  namedEvents,
  type OrgAction,
  orgCan,
  type PolicyAction,
} from "../src/auth/policy.js";

// P3 plan, "Decision table": literal copies of its three tables.

const ME = "u_me";
const base: DecisionInput = {
  caller: { id: ME, orgRole: "member" },
  cap: null,
  artifact: {
    spaceId: "s_eng",
    spaceKind: "shared",
    visibility: "private",
    deleted: false,
  },
  space: { publicLinks: true, allMembersRole: null },
  spaceRole: null,
  shareRole: null,
  allowDeleted: false,
};
const personal = (
  spaceId: string,
  extra: Partial<DecisionInput["artifact"]> = {},
) => ({
  ...base.artifact,
  spaceId,
  spaceKind: "personal" as const,
  ...extra,
});
const with_ = (p: Partial<DecisionInput>): DecisionInput => ({ ...base, ...p });

describe("decide: decision table rows", () => {
  const rows: [string, DecisionInput, AccessLevel | null][] = [
    [
      "2 deleted own personal, allowDeleted",
      with_({ artifact: personal(ME, { deleted: true }), allowDeleted: true }),
      "owner",
    ],
    [
      "3 deleted shared, manager, allowDeleted",
      with_({
        artifact: { ...base.artifact, deleted: true },
        spaceRole: "manager",
        allowDeleted: true,
      }),
      "manager",
    ],
    [
      "4 deleted shared, org admin without a manager role, allowDeleted",
      with_({
        caller: { id: ME, orgRole: "admin" },
        artifact: { ...base.artifact, deleted: true },
        spaceRole: "viewer",
        allowDeleted: true,
      }),
      null,
    ],
    [
      "3 deleted shared, org admin self-added as manager, allowDeleted",
      with_({
        caller: { id: ME, orgRole: "admin" },
        artifact: { ...base.artifact, deleted: true },
        spaceRole: "manager",
        allowDeleted: true,
      }),
      "manager",
    ],
    [
      "4 deleted own personal without allowDeleted",
      with_({ artifact: personal(ME, { deleted: true }) }),
      null,
    ],
    [
      "4 deleted shared, editor, allowDeleted",
      with_({
        artifact: { ...base.artifact, deleted: true },
        spaceRole: "editor",
        allowDeleted: true,
      }),
      null,
    ],
    ["5 own personal", with_({ artifact: personal(ME) }), "owner"],
    ["6 shared manager", with_({ spaceRole: "manager" }), "manager"],
    ["7 shared editor role", with_({ spaceRole: "editor" }), "editor"],
    [
      "7 editor share beats viewer role",
      with_({ spaceRole: "viewer", shareRole: "editor" }),
      "editor",
    ],
    ["8 shared viewer role", with_({ spaceRole: "viewer" }), "viewer"],
    [
      "8 viewer share on someone's personal",
      with_({ artifact: personal("u_other"), shareRole: "viewer" }),
      "viewer",
    ],
    [
      "9 team visibility, member",
      with_({ artifact: { ...base.artifact, visibility: "team" } }),
      "viewer",
    ],
    [
      "9 team visibility, guest → none",
      with_({
        caller: { id: ME, orgRole: "guest" },
        artifact: { ...base.artifact, visibility: "team" },
      }),
      null,
    ],
    [
      "10 public personal, anonymous",
      with_({
        caller: null,
        artifact: personal("u_other", { visibility: "public" }),
      }),
      "viewer",
    ],
    [
      "10 public shared with public links",
      with_({
        caller: null,
        artifact: { ...base.artifact, visibility: "public" },
      }),
      "viewer",
    ],
    [
      // Public links off only refuses new public links (decided): an
      // artifact that is already public keeps its link.
      "10 public shared, public links off, anonymous → viewer",
      with_({
        caller: null,
        artifact: { ...base.artifact, visibility: "public" },
        space: { publicLinks: false, allMembersRole: null },
      }),
      "viewer",
    ],
    [
      "10 public shared, public links off, capped member → viewer",
      with_({
        cap: "restricted",
        artifact: { ...base.artifact, visibility: "public" },
        space: { publicLinks: false, allMembersRole: null },
      }),
      "viewer",
    ],
    [
      "11 org admin, no space role, shared private",
      with_({ caller: { id: ME, orgRole: "admin" } }),
      null,
    ],
    [
      "11 org owner on someone's personal private",
      with_({
        caller: { id: ME, orgRole: "owner" },
        artifact: personal("u_other"),
      }),
      null,
    ],
    [
      "allMembersRole applies to members",
      with_({ space: { publicLinks: true, allMembersRole: "editor" } }),
      "editor",
    ],
    [
      "allMembersRole never applies to guests",
      with_({
        caller: { id: ME, orgRole: "guest" },
        space: { publicLinks: true, allMembersRole: "editor" },
      }),
      null,
    ],
    [
      "allMembersRole never applies to restricted",
      with_({
        cap: "restricted",
        space: { publicLinks: true, allMembersRole: "editor" },
      }),
      null,
    ],
    [
      "space roles never apply to personal artifacts",
      with_({ artifact: personal("u_other"), spaceRole: "manager" }),
      null,
    ],
    [
      "anonymous ignores shares",
      with_({ caller: null, shareRole: "editor" }),
      null,
    ],
  ];
  it.each(rows)("%s", (_name, input, expected) => {
    expect(decide(input)).toBe(expected);
  });

  it("restricted member with allMembersRole editor and an editor share is viewer", () => {
    expect(
      decide(
        with_({
          cap: "restricted",
          shareRole: "editor",
          space: { publicLinks: true, allMembersRole: "editor" },
        }),
      ),
    ).toBe("viewer");
  });
  it("guest mapped manager is capped at viewer when capped, editor when uncapped (never manager)", () => {
    expect(
      decide(
        with_({
          caller: { id: ME, orgRole: "guest" },
          cap: "guest",
          spaceRole: "manager",
        }),
      ),
    ).toBe("viewer");
    expect(
      decide(
        with_({
          caller: { id: ME, orgRole: "guest" },
          cap: null,
          spaceRole: "manager",
        }),
      ),
    ).toBe("editor");
    expect(
      decide(
        with_({
          caller: { id: ME, orgRole: "guest" },
          cap: null,
          spaceRole: "manager",
          artifact: { ...base.artifact, deleted: true },
          allowDeleted: true,
        }),
      ),
    ).toBeNull();
    expect(
      decide(
        with_({
          caller: { id: ME, orgRole: "guest" },
          cap: null,
          artifact: personal(ME),
        }),
      ),
    ).toBe("viewer");
    expect(
      decide(
        with_({
          caller: { id: ME, orgRole: "guest" },
          cap: null,
          artifact: personal(ME, { deleted: true }),
          allowDeleted: true,
        }),
      ),
    ).toBeNull();
  });
  it("restricted owner of a personal artifact is capped at viewer", () => {
    expect(decide(with_({ cap: "restricted", artifact: personal(ME) }))).toBe(
      "viewer",
    );
  });
  it("restricted member: no team artifact outside their spaces", () => {
    const team = { ...base.artifact, visibility: "team" as const };
    expect(decide(with_({ cap: "restricted", artifact: team }))).toBeNull();
    expect(
      decide(
        with_({
          cap: "restricted",
          artifact: personal("u_other", { visibility: "team" }),
        }),
      ),
    ).toBeNull();
  });
  it("restricted member: viewer through their own space role or a share", () => {
    const team = { ...base.artifact, visibility: "team" as const };
    expect(
      decide(with_({ cap: "restricted", artifact: team, spaceRole: "editor" })),
    ).toBe("viewer");
    expect(
      decide(with_({ cap: "restricted", artifact: team, shareRole: "editor" })),
    ).toBe("viewer");
  });
  it("team keeps today's meaning in shared spaces: every uncapped member", () => {
    expect(
      decide(
        with_({
          caller: { id: ME, orgRole: "member" },
          artifact: { ...base.artifact, visibility: "team" },
        }),
      ),
    ).toBe("viewer");
  });
  it("cap never grants access", () => {
    expect(decide(with_({ cap: "guest" }))).toBeNull();
  });
});

describe("can", () => {
  // The default dataWriters; "editors" and undefined are covered below.
  const ctx: CanCtx = { cap: null, personal: false, dataWriters: "viewers" };
  it("data.write with dataWriters undefined fails closed for everyone", () => {
    const none: CanCtx = { cap: null, personal: false };
    expect(can("viewer", "data.write", none)).toBe(false);
    expect(can("viewer", "data.write", { ...none, anonymous: true })).toBe(
      false,
    );
    expect(can("viewer", "anonId", { ...none, anonymous: true })).toBe(false);
    for (const l of ["editor", "manager", "owner"] as const)
      expect(can(l, "data.write", none), l).toBe(true);
  });
  const LEVELS: AccessLevel[] = ["viewer", "editor", "manager", "owner"];
  // [action, viewer, editor, manager, owner]
  const table: [PolicyAction, boolean, boolean, boolean, boolean][] = [
    ["view", true, true, true, true],
    ["versions", true, true, true, true],
    ["version.file", true, true, true, true],
    ["thumbnail.read", true, true, true, true],
    ["content.mint", true, true, true, true],
    ["data.read", true, true, true, true],
    ["events", true, true, true, true],
    ["subscribe", true, true, true, true],
    ["data.write", true, true, true, true],
    ["storage", true, true, true, true],
    ["thumbnail.write", false, true, true, true],
    ["version.text", false, true, true, true],
    ["publish", false, true, true, true],
    ["restore", false, true, true, true],
    ["upload", false, true, true, true],
    ["share", false, false, true, true],
    ["unshare", false, false, true, true],
    ["visibility", false, false, true, true],
    ["delete", false, false, true, true],
    ["undelete", false, false, true, true],
    ["data.reset", false, false, true, true],
    ["move", false, false, true, true],
    ["transfer", false, false, false, false], // shared artifact: nobody
  ];
  it.each(table)("%s", (action, ...expected) => {
    expect(LEVELS.map((l) => can(l, action, ctx))).toEqual(expected);
  });
  it("visibility (widening): editor no, manager yes, owner yes", () => {
    expect(can("editor", "visibility", ctx)).toBe(false);
    expect(can("manager", "visibility", ctx)).toBe(true);
    expect(can("owner", "visibility", { ...ctx, personal: true })).toBe(true);
  });
  it("transfer: personal owner only, never a manager", () => {
    expect(can("owner", "transfer", { ...ctx, personal: true })).toBe(true);
    expect(can("manager", "transfer", { ...ctx, personal: true })).toBe(false);
  });
  it("data.seed: the uncapped, logged-in owner only", () => {
    expect(can("owner", "data.seed", ctx)).toBe(true);
    expect(can("manager", "data.seed", ctx)).toBe(false);
    expect(can("editor", "data.seed", ctx)).toBe(false);
    expect(can("owner", "data.seed", { ...ctx, cap: "restricted" })).toBe(
      false,
    );
    expect(can("owner", "data.seed", { ...ctx, anonymous: true })).toBe(false);
  });
  it("orgCan allowlists TEAM_ROLES for tokens, MCP and publishing", () => {
    const odd: Member = {
      id: "u",
      email: "u@x.com",
      name: null,
      role: "superuser" as Role,
      lastSeenAt: null,
    };
    expect(orgCan(odd, "tokens.create")).toBe(false);
    expect(orgCan(odd, "mcp.connect")).toBe(false);
    expect(orgCan(odd, "space.publish", { spaceRole: "editor" })).toBe(false);
  });
  it("no level, no action", () => {
    expect(can(null, "view", ctx)).toBe(false);
  });
  it("cap removes data.write and storage; ordinary viewers keep them", () => {
    expect(can("viewer", "data.write", { ...ctx, cap: "restricted" })).toBe(
      false,
    );
    expect(can("viewer", "storage", { ...ctx, cap: "guest" })).toBe(false);
    expect(can("viewer", "data.write", ctx)).toBe(true);
  });
  it("viewer first thumbnail only via share or team, never when capped", () => {
    expect(
      can("viewer", "thumbnail.write", { ...ctx, firstThumbnail: true }),
    ).toBe(true);
    expect(
      can("viewer", "thumbnail.write", {
        ...ctx,
        firstThumbnail: true,
        cap: "guest",
      }),
    ).toBe(false);
  });
  it("anonymous: data writes only with dataWriters viewers; never storage", () => {
    const anon = { ...ctx, anonymous: true, dataWriters: undefined };
    // Fail closed: an anonymous write needs the row's explicit "viewers".
    expect(can("viewer", "data.write", anon)).toBe(false);
    const viewers = { ...anon, dataWriters: "viewers" as const };
    expect(can("viewer", "data.write", viewers)).toBe(true);
    expect(can("viewer", "storage", viewers)).toBe(false);
    expect(can("viewer", "anonId", viewers)).toBe(true);
    expect(can("viewer", "anonId", { ...ctx, dataWriters: "viewers" })).toBe(
      false,
    );
  });

  // #681: level x dataWriters x visibility, for data.write and anonId. An
  // anonymous caller reaches a level only on a public artifact (decide()).
  describe("dataWriters (#681)", () => {
    type Who = "anonymous" | "capped" | AccessLevel;
    const WHO: readonly Who[] = [
      "anonymous",
      "capped",
      "viewer",
      "editor",
      "manager",
      "owner",
    ];
    const VIS = ["private", "team", "public"] as const;
    for (const who of WHO)
      for (const dataWriters of ["viewers", "editors"] as const)
        for (const vis of VIS) {
          const level: AccessLevel | null =
            who === "anonymous"
              ? vis === "public"
                ? "viewer"
                : null
              : who === "capped"
                ? "viewer"
                : who;
          const c: CanCtx = {
            cap: who === "capped" ? "restricted" : null,
            personal: true,
            anonymous: who === "anonymous",
            dataWriters,
          };
          const editorUp =
            who === "editor" || who === "manager" || who === "owner";
          const write =
            level !== null &&
            who !== "capped" &&
            (dataWriters === "viewers" || editorUp);
          const anonId =
            who === "anonymous" && level !== null && dataWriters === "viewers";
          it(`${who} ${dataWriters} ${vis}: data.write ${write}, anonId ${anonId}`, () => {
            expect(can(level, "data.write", c)).toBe(write);
            expect(can(level, "anonId", c)).toBe(anonId);
            // A refusal caused by "editors" alone is data_editors_only.
            expect(editorsOnlyRefusal(level, c)).toBe(
              !write &&
                dataWriters === "editors" &&
                level !== null &&
                who !== "capped",
            );
          });
        }
    it("a capped caller's refusal is never data_editors_only", () => {
      expect(
        editorsOnlyRefusal("viewer", {
          cap: "guest",
          personal: true,
          dataWriters: "editors",
        }),
      ).toBe(false);
    });
  });

  const SEVEN: Record<ArtifactAction, PolicyAction> = {
    edit: "publish",
    share: "share",
    setVisibility: "visibility",
    delete: "delete",
    transfer: "transfer",
    move: "move",
    dataWrite: "data.write",
  };
  it("agrees with the contract's artifactCan on its seven actions", () => {
    const caps: (CapReason | null)[] = [null, "guest", "restricted"];
    // Undefined dataWriters: "editors" on both sides (fail closed).
    for (const level of LEVELS)
      for (const personal of [true, false])
        for (const cap of caps)
          for (const dataWriters of [
            "viewers",
            "editors",
            undefined,
          ] as const) {
            const mine = Object.fromEntries(
              ARTIFACT_ACTIONS.map((a) => [
                a,
                can(level, SEVEN[a], { cap, personal, dataWriters }),
              ]),
            );
            expect(
              mine,
              `${level} personal=${personal} cap=${cap} dataWriters=${dataWriters}`,
            ).toEqual(artifactCan(level, { personal, cap, dataWriters }));
          }
  });
});

describe("capOf", () => {
  const m = (role: Role, restrictedManual = false, restrictedSync = false) => ({
    role,
    restrictedManual,
    restrictedSync,
  });
  it.each([
    [m("guest"), true, "guest"],
    [m("guest"), false, null],
    [m("member", true), false, "restricted"],
    [m("member", false, true), true, "restricted"],
    [m("admin"), true, null],
  ] as const)("%o guestsReadOnly=%s → %s", (who, guestsReadOnly, expected) => {
    expect(capOf(who, { guestsReadOnly })).toBe(expected);
  });
});

describe("orgCan", () => {
  const member = (role: Role): Member => ({
    id: "u",
    email: "u@x.com",
    name: null,
    role,
    lastSeenAt: null,
  });
  // [action, owner, admin, member, guest]
  const adminOnly: OrgAction[] = [
    "space.create",
    "space.delete",
    "space.mappings",
    "org.mappings",
    "space.allMembers",
    "space.adminSelfAdd",
    "restricted.groups",
    "restricted.member",
    "transfer.departed",
    "audit.read",
    "members.manage",
    "settings.manage",
    "usage.read",
  ];
  it.each(adminOnly)("%s: org owner and admin only", (action) => {
    expect(
      (["owner", "admin", "member", "guest"] as Role[]).map((r) =>
        orgCan(member(r), action),
      ),
    ).toEqual([true, true, false, false]);
  });
  it.each([
    "space.members",
    "space.rename",
    "space.publicLinks",
    "space.mappings.manage",
  ] as OrgAction[])("%s: admins or the space manager", (action) => {
    expect(orgCan(member("member"), action, { spaceRole: "manager" })).toBe(
      true,
    );
    // A cap drops it, manager or not.
    expect(
      orgCan(member("member"), action, {
        spaceRole: "manager",
        cap: "restricted",
      }),
    ).toBe(false);
    expect(orgCan(member("member"), action, { spaceRole: "editor" })).toBe(
      false,
    );
    expect(orgCan(member("admin"), action)).toBe(true);
  });
  it("space.publish: editor or manager, never guests or capped", () => {
    expect(
      orgCan(member("member"), "space.publish", { spaceRole: "editor" }),
    ).toBe(true);
    expect(
      orgCan(member("member"), "space.publish", { spaceRole: "viewer" }),
    ).toBe(false);
    expect(
      orgCan(member("guest"), "space.publish", { spaceRole: "editor" }),
    ).toBe(false);
    expect(
      orgCan(member("member"), "space.publish", {
        spaceRole: "manager",
        cap: "restricted",
      }),
    ).toBe(false);
  });
  it("artifact.create refuses guests and capped members", () => {
    expect(
      orgCan(member("member"), "artifact.create", { cap: "restricted" }),
    ).toBe(false);
    expect(orgCan(member("guest"), "artifact.create")).toBe(false);
    expect(
      orgCan(member("guest"), "space.members", { spaceRole: "manager" }),
    ).toBe(false);
    expect(orgCan(member("member"), "artifact.create")).toBe(true);
  });
  it("canSuggestAsCommenter allows uncapped guest commenters (self-hosted) and refuses capped guests (hosted)", () => {
    expect(
      canSuggestAsCommenter(
        member("guest"),
        { cap: null, shareRole: "commenter" },
        true,
      ),
    ).toBe(true);
    expect(
      canSuggestAsCommenter(
        member("guest"),
        { cap: "guest", shareRole: "commenter" },
        true,
      ),
    ).toBe(false);
    expect(
      canSuggestAsCommenter(
        member("guest"),
        { cap: null, shareRole: "viewer" },
        false,
      ),
    ).toBe(false);
  });
  it.each([
    "directory.manage",
    "members.manageAdmins",
    "broker.check",
    "signin.problems",
  ] as OrgAction[])("%s: the org owner only", (action) => {
    expect(
      (["owner", "admin", "member", "guest"] as Role[]).map((r) =>
        orgCan(member(r), action),
      ),
    ).toEqual([true, false, false, false]);
  });
  it("tokens and MCP: non-guest, uncapped", () => {
    expect(orgCan(member("member"), "tokens.create")).toBe(true);
    expect(orgCan(member("guest"), "mcp.connect")).toBe(false);
    expect(orgCan(member("member"), "mcp.connect", { cap: "restricted" })).toBe(
      false,
    );
  });
});

describe("namedEvents", () => {
  it("team members, more-than-public access; never anonymous", () => {
    expect(namedEvents({ role: "member" }, "viewer", "public")).toBe(true);
    expect(namedEvents({ role: "guest" }, "viewer", "public")).toBe(false);
    expect(namedEvents({ role: "guest" }, "editor", "public")).toBe(true);
    expect(namedEvents({ role: "guest" }, "viewer", "private")).toBe(true);
    expect(namedEvents(null, "viewer", "public")).toBe(false);
  });
});

// #1499: comments combine per capability (How access resolves, rule 2 and 6).
describe("comments.write reads the merged grant", () => {
  const ctx = (o: Partial<CanCtx>): CanCtx => ({
    cap: null,
    personal: true,
    ...o,
  });

  it("an uncapped viewer-level caller comments only with a non-Viewer word or inherited access", () => {
    const v = (o: Partial<CanCtx>) => can("viewer", "comments.write", ctx(o));
    expect(v({ shareRole: "viewer", inheritedCommentAccess: false })).toBe(
      false,
    );
    expect(v({ shareRole: "commenter", inheritedCommentAccess: false })).toBe(
      true,
    );
    expect(v({ shareRole: "editor", inheritedCommentAccess: false })).toBe(
      true,
    );
    expect(v({ shareRole: "viewer", inheritedCommentAccess: true })).toBe(true);
    expect(v({ shareRole: null, inheritedCommentAccess: true })).toBe(true);
    expect(v({ shareRole: null, inheritedCommentAccess: false })).toBe(true);
    // Above viewer level never needs a word.
    expect(can("editor", "comments.write", ctx({}))).toBe(true);
  });

  it("fails closed when an input was never read (the GET agents fail-open)", () => {
    const v = (o: Partial<CanCtx>) => can("viewer", "comments.write", ctx(o));
    expect(v({})).toBe(false);
    expect(v({ shareRole: "viewer" })).toBe(false);
    expect(v({ inheritedCommentAccess: true })).toBe(false);
    expect(v({ shareRole: "commenter" })).toBe(false);
  });

  it("a capped guest comments and writes live data through any Commenter path, not the highest word", () => {
    const g = (o: Partial<CanCtx>) =>
      can("viewer", "comments.write", ctx({ cap: "guest", ...o }));
    expect(g({ shareRole: "editor", commenterPath: true })).toBe(true);
    expect(g({ shareRole: "editor", commenterPath: false })).toBe(false);
    expect(g({ shareRole: "commenter" })).toBe(true);
    expect(g({ shareRole: "viewer" })).toBe(false);
    const w = (o: Partial<CanCtx>) =>
      can(
        "viewer",
        "data.write",
        ctx({ cap: "guest", dataWriters: "viewers", ...o }),
      );
    expect(w({ shareRole: "editor", commenterPath: true })).toBe(true);
    expect(w({ shareRole: "editor", commenterPath: false })).toBe(false);
    // A restricted member never, through any path.
    for (const o of [
      { shareRole: "commenter" as const },
      { commenterPath: true },
    ])
      expect(
        can("viewer", "comments.write", ctx({ cap: "restricted", ...o })),
      ).toBe(false);
  });
});

describe("sealed folders (#1218): pages never leave or widen", () => {
  const sealed = (o: Partial<CanCtx> = {}) => ({
    cap: null,
    personal: true,
    sealed: true,
    ...o,
  });
  it("refuses share, unshare, visibility, move, copy and transfer for the owner", () => {
    for (const a of [
      "share",
      "unshare",
      "visibility",
      "move",
      "copy",
      "transfer",
    ] as const) {
      expect(can("owner", a, { cap: null, personal: true })).toBe(true);
      expect(can("owner", a, sealed())).toBe(false);
    }
  });
  it("keeps reading, editing, trash and undelete", () => {
    for (const a of [
      "view",
      "publish",
      "restore",
      "delete",
      "undelete",
      "data.reset",
    ] as const)
      expect(can("owner", a, sealed())).toBe(true);
  });
});
