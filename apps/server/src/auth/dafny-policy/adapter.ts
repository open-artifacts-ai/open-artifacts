import type {
  AccessLevel,
  CapReason,
  DataWriters,
  Member,
  SpaceRole,
} from "@oa/shared";
import type { CanCtx, DecisionInput, PolicyAction } from "../policy.js";
import Policy, {
  type DafnyDataWriters,
  type DafnyOptCaller,
  type DafnyOptCap,
  type DafnyOptLevel,
  type DafnyOptPlan,
  type DafnyOptShareRole,
  type DafnyOptSpaceRole,
  type DafnyPolicyAction,
  type DafnySpaceKind,
  type DafnyTriBool,
  type DafnyTriShareRole,
  type DafnyVisibility,
} from "./policy.mjs";

const FN = Policy.__default;

// Pre-allocated ADT singletons (zero per-call allocations for finite enums).
const CALLER_NONE: DafnyOptCaller = Policy.OptCaller.create_NoCaller();
const CALLER_OWNER: DafnyOptCaller = Policy.OptCaller.create_SomeCaller(
  Policy.OrgRole.create_OrgOwner(),
);
const CALLER_ADMIN: DafnyOptCaller = Policy.OptCaller.create_SomeCaller(
  Policy.OrgRole.create_OrgAdmin(),
);
const CALLER_MEMBER: DafnyOptCaller = Policy.OptCaller.create_SomeCaller(
  Policy.OrgRole.create_OrgMember(),
);
const CALLER_GUEST: DafnyOptCaller = Policy.OptCaller.create_SomeCaller(
  Policy.OrgRole.create_OrgGuest(),
);

const CAP_NONE: DafnyOptCap = Policy.OptCap.create_CapNone();
const CAP_GUEST: DafnyOptCap = Policy.OptCap.create_CapGuest();
const CAP_RESTRICTED: DafnyOptCap = Policy.OptCap.create_CapRestricted();
const CAP_PLAN: DafnyOptCap = Policy.OptCap.create_CapPlan();

const SPACE_PERSONAL: DafnySpaceKind = Policy.SpaceKind.create_SpacePersonal();
const SPACE_SHARED: DafnySpaceKind = Policy.SpaceKind.create_SpaceShared();

const VIS_PRIVATE: DafnyVisibility = Policy.Visibility.create_VisPrivate();
const VIS_TEAM: DafnyVisibility = Policy.Visibility.create_VisTeam();
const VIS_PUBLIC: DafnyVisibility = Policy.Visibility.create_VisPublic();

const SR_NONE: DafnyOptSpaceRole = Policy.OptSpaceRole.create_SpaceRoleNone();
const SR_VIEWER: DafnyOptSpaceRole =
  Policy.OptSpaceRole.create_SpaceRoleViewer();
const SR_EDITOR: DafnyOptSpaceRole =
  Policy.OptSpaceRole.create_SpaceRoleEditor();
const SR_MANAGER: DafnyOptSpaceRole =
  Policy.OptSpaceRole.create_SpaceRoleManager();

const SH_NONE: DafnyOptShareRole = Policy.OptShareRole.create_ShareRoleNone();
const SH_VIEWER: DafnyOptShareRole =
  Policy.OptShareRole.create_ShareRoleViewer();
const SH_COMMENTER: DafnyOptShareRole =
  Policy.OptShareRole.create_ShareRoleCommenter();
const SH_EDITOR: DafnyOptShareRole =
  Policy.OptShareRole.create_ShareRoleEditor();

const LEVEL_NONE: DafnyOptLevel = Policy.OptLevel.create_LevelNone();
const LEVEL_VIEWER: DafnyOptLevel = Policy.OptLevel.create_LevelViewer();
const LEVEL_EDITOR: DafnyOptLevel = Policy.OptLevel.create_LevelEditor();
const LEVEL_MANAGER: DafnyOptLevel = Policy.OptLevel.create_LevelManager();
const LEVEL_OWNER: DafnyOptLevel = Policy.OptLevel.create_LevelOwner();

const WRITERS_EDITORS: DafnyDataWriters =
  Policy.DataWriters.create_WritersEditors();
const WRITERS_VIEWERS: DafnyDataWriters =
  Policy.DataWriters.create_WritersViewers();

const TRI_SH_UNDEF: DafnyTriShareRole =
  Policy.TriShareRole.create_TriShareUndefined();
const TRI_SH_NULL: DafnyTriShareRole =
  Policy.TriShareRole.create_TriShareNull();
const TRI_SH_VIEWER: DafnyTriShareRole =
  Policy.TriShareRole.create_TriShareViewer();
const TRI_SH_COMMENTER: DafnyTriShareRole =
  Policy.TriShareRole.create_TriShareCommenter();
const TRI_SH_EDITOR: DafnyTriShareRole =
  Policy.TriShareRole.create_TriShareEditor();

const TRI_B_UNDEF: DafnyTriBool = Policy.TriBool.create_TriBoolUndefined();
const TRI_B_FALSE: DafnyTriBool = Policy.TriBool.create_TriBoolFalse();
const TRI_B_TRUE: DafnyTriBool = Policy.TriBool.create_TriBoolTrue();

const PLAN_NONE: DafnyOptPlan = Policy.OptPlan.create_PlanNone();
const PLAN_SOLO: DafnyOptPlan = Policy.OptPlan.create_PlanSolo();
const PLAN_READ_ONLY: DafnyOptPlan = Policy.OptPlan.create_PlanReadOnly();
const PLAN_VIEW_ONLY: DafnyOptPlan = Policy.OptPlan.create_PlanViewOnly();

const ACTION_MAP: Record<PolicyAction, DafnyPolicyAction> = {
  view: Policy.PolicyAction.create_ActView(),
  versions: Policy.PolicyAction.create_ActVersions(),
  "version.file": Policy.PolicyAction.create_ActVersionFile(),
  "thumbnail.read": Policy.PolicyAction.create_ActThumbnailRead(),
  "content.mint": Policy.PolicyAction.create_ActContentMint(),
  "data.read": Policy.PolicyAction.create_ActDataRead(),
  events: Policy.PolicyAction.create_ActEvents(),
  subscribe: Policy.PolicyAction.create_ActSubscribe(),
  "data.write": Policy.PolicyAction.create_ActDataWrite(),
  storage: Policy.PolicyAction.create_ActStorage(),
  "thumbnail.write": Policy.PolicyAction.create_ActThumbnailWrite(),
  "version.text": Policy.PolicyAction.create_ActVersionText(),
  "presenter.notes": Policy.PolicyAction.create_ActPresenterNotes(),
  publish: Policy.PolicyAction.create_ActPublish(),
  restore: Policy.PolicyAction.create_ActRestore(),
  upload: Policy.PolicyAction.create_ActUpload(),
  share: Policy.PolicyAction.create_ActShare(),
  unshare: Policy.PolicyAction.create_ActUnshare(),
  visibility: Policy.PolicyAction.create_ActVisibility(),
  delete: Policy.PolicyAction.create_ActDelete(),
  undelete: Policy.PolicyAction.create_ActUndelete(),
  "data.reset": Policy.PolicyAction.create_ActDataReset(),
  move: Policy.PolicyAction.create_ActMove(),
  transfer: Policy.PolicyAction.create_ActTransfer(),
  copy: Policy.PolicyAction.create_ActCopy(),
  anonId: Policy.PolicyAction.create_ActAnonId(),
  "data.seed": Policy.PolicyAction.create_ActDataSeed(),
  "comments.read": Policy.PolicyAction.create_ActCommentsRead(),
  "comments.write": Policy.PolicyAction.create_ActCommentsWrite(),
  "comments.moderate": Policy.PolicyAction.create_ActCommentsModerate(),
};

const LEVEL_DECODE: readonly (AccessLevel | null)[] = [
  null,
  "viewer",
  "editor",
  "manager",
  "owner",
];

function encodeCaller(caller: DecisionInput["caller"]): DafnyOptCaller {
  if (!caller || typeof caller.id !== "string" || !caller.id) {
    return CALLER_NONE;
  }
  switch (caller.orgRole) {
    case "owner":
      return CALLER_OWNER;
    case "admin":
      return CALLER_ADMIN;
    case "member":
      return CALLER_MEMBER;
    default:
      return CALLER_GUEST;
  }
}

function encodeCap(cap: CapReason | null): DafnyOptCap {
  if (cap == null) return CAP_NONE;
  if (cap === "guest") return CAP_GUEST;
  if (cap === "restricted") return CAP_RESTRICTED;
  return CAP_PLAN;
}

function encodeSpaceRole(role: SpaceRole | null): DafnyOptSpaceRole {
  if (role === "viewer") return SR_VIEWER;
  if (role === "editor") return SR_EDITOR;
  if (role === "manager") return SR_MANAGER;
  return SR_NONE;
}

function encodeShareRole(role: DecisionInput["shareRole"]): DafnyOptShareRole {
  if (role === "viewer") return SH_VIEWER;
  if (role === "commenter") return SH_COMMENTER;
  if (role === "editor") return SH_EDITOR;
  return SH_NONE;
}

function encodeLevel(level: AccessLevel | null): DafnyOptLevel {
  if (level === "viewer") return LEVEL_VIEWER;
  if (level === "editor") return LEVEL_EDITOR;
  if (level === "manager") return LEVEL_MANAGER;
  if (level === "owner") return LEVEL_OWNER;
  return LEVEL_NONE;
}

function encodeDataWriters(dw: DataWriters | undefined): DafnyDataWriters {
  return dw === "viewers" ? WRITERS_VIEWERS : WRITERS_EDITORS;
}

function encodeTriShare(
  role: DecisionInput["shareRole"] | undefined,
): DafnyTriShareRole {
  if (role === undefined) return TRI_SH_UNDEF;
  if (role === "viewer") return TRI_SH_VIEWER;
  if (role === "commenter") return TRI_SH_COMMENTER;
  if (role === "editor") return TRI_SH_EDITOR;
  return TRI_SH_NULL;
}

function encodeTriBool(v: boolean | undefined): DafnyTriBool {
  if (v === undefined) return TRI_B_UNDEF;
  return v ? TRI_B_TRUE : TRI_B_FALSE;
}

function encodePlan(plan: CanCtx["plan"]): DafnyOptPlan {
  if (plan === "solo") return PLAN_SOLO;
  if (plan === "readOnly") return PLAN_READ_ONLY;
  if (plan === "viewOnly") return PLAN_VIEW_ONLY;
  return PLAN_NONE;
}

function encodeCanCtx(ctx: CanCtx) {
  return Policy.CanCtx.create_CanCtx(
    encodeCap(ctx.cap),
    ctx.personal === true,
    ctx.anonymous === true,
    encodeDataWriters(ctx.dataWriters),
    encodeTriShare(ctx.shareRole),
    encodeTriBool(ctx.commenterPath),
    encodeTriBool(ctx.inheritedCommentAccess),
    ctx.sealed === true,
    ctx.firstThumbnail === true,
    ctx.inheritedRead === true,
    encodePlan(ctx.plan),
    ctx.suspended === true,
  );
}

export function dafnyDecide(i: DecisionInput): AccessLevel | null {
  const caller =
    i.caller !== null && typeof i.caller.id === "string" && i.caller.id !== ""
      ? i.caller
      : null;
  const input = Policy.DecisionInput.create_DecisionInput(
    encodeCaller(i.caller),
    encodeCap(i.cap),
    i.artifact.spaceKind === "shared" ? SPACE_SHARED : SPACE_PERSONAL,
    caller !== null && i.artifact.spaceId === caller.id,
    i.artifact.visibility === "team"
      ? VIS_TEAM
      : i.artifact.visibility === "public"
        ? VIS_PUBLIC
        : VIS_PRIVATE,
    i.artifact.deleted !== false,
    i.allowDeleted === true,
    encodeSpaceRole(i.space.allMembersRole),
    encodeSpaceRole(i.spaceRole),
    encodeShareRole(i.shareRole),
  );
  return LEVEL_DECODE[FN.Decide(input).$tag] ?? null;
}

export function dafnyCan(
  level: AccessLevel | null,
  action: PolicyAction,
  ctx: CanCtx,
): boolean {
  const act = ACTION_MAP[action];
  if (!act) return false;
  return FN.Can(encodeLevel(level), act, encodeCanCtx(ctx));
}

export function dafnyPlanRefuses(action: PolicyAction, ctx: CanCtx): boolean {
  const act = ACTION_MAP[action];
  if (!act) return false;
  return FN.PlanRefuses(act, encodeCanCtx(ctx));
}

export function dafnyLiftsPlanCap(
  cap: CapReason | null,
  suspended: boolean,
  action: PolicyAction,
): boolean {
  const act = ACTION_MAP[action];
  if (!act) return false;
  return FN.LiftsPlanCap(encodeCap(cap), suspended === true, act);
}

export function dafnyCanSuggestAsCommenter(
  _user: Pick<Member, "role">,
  ctx: Pick<CanCtx, "cap" | "plan" | "shareRole" | "commenterPath">,
  canCommentWrite: boolean,
): boolean {
  return FN.CanSuggestAsCommenter(
    encodeCap(ctx.cap),
    encodePlan(ctx.plan),
    encodeTriShare(ctx.shareRole),
    encodeTriBool(ctx.commenterPath),
    canCommentWrite === true,
  );
}
