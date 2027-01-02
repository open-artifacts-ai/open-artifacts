export interface DafnyOrgRole {
  readonly $tag: number;
  readonly is_OrgOwner: boolean;
  readonly is_OrgAdmin: boolean;
  readonly is_OrgMember: boolean;
  readonly is_OrgGuest: boolean;
}

export interface DafnyOptCaller {
  readonly $tag: number;
  readonly is_NoCaller: boolean;
  readonly is_SomeCaller: boolean;
  readonly dtor_role: DafnyOrgRole;
}

export interface DafnyOptCap {
  readonly $tag: number;
  readonly is_CapNone: boolean;
  readonly is_CapGuest: boolean;
  readonly is_CapRestricted: boolean;
  readonly is_CapPlan: boolean;
}

export interface DafnySpaceKind {
  readonly $tag: number;
  readonly is_SpacePersonal: boolean;
  readonly is_SpaceShared: boolean;
}

export interface DafnyVisibility {
  readonly $tag: number;
  readonly is_VisPrivate: boolean;
  readonly is_VisTeam: boolean;
  readonly is_VisPublic: boolean;
}

export interface DafnyOptSpaceRole {
  readonly $tag: number;
  readonly is_SpaceRoleNone: boolean;
  readonly is_SpaceRoleViewer: boolean;
  readonly is_SpaceRoleEditor: boolean;
  readonly is_SpaceRoleManager: boolean;
}

export interface DafnyOptShareRole {
  readonly $tag: number;
  readonly is_ShareRoleNone: boolean;
  readonly is_ShareRoleViewer: boolean;
  readonly is_ShareRoleCommenter: boolean;
  readonly is_ShareRoleEditor: boolean;
}

export interface DafnyOptLevel {
  readonly $tag: number;
  readonly is_LevelNone: boolean;
  readonly is_LevelViewer: boolean;
  readonly is_LevelEditor: boolean;
  readonly is_LevelManager: boolean;
  readonly is_LevelOwner: boolean;
}

export interface DafnyPolicyAction {
  readonly $tag: number;
}

export interface DafnyDataWriters {
  readonly $tag: number;
  readonly is_WritersEditors: boolean;
  readonly is_WritersViewers: boolean;
}

export interface DafnyTriShareRole {
  readonly $tag: number;
  readonly is_TriShareUndefined: boolean;
  readonly is_TriShareNull: boolean;
  readonly is_TriShareViewer: boolean;
  readonly is_TriShareCommenter: boolean;
  readonly is_TriShareEditor: boolean;
}

export interface DafnyTriBool {
  readonly $tag: number;
  readonly is_TriBoolUndefined: boolean;
  readonly is_TriBoolFalse: boolean;
  readonly is_TriBoolTrue: boolean;
}

export interface DafnyOptPlan {
  readonly $tag: number;
  readonly is_PlanNone: boolean;
  readonly is_PlanSolo: boolean;
  readonly is_PlanReadOnly: boolean;
  readonly is_PlanViewOnly: boolean;
}

export interface DafnyDecisionInput {
  readonly $tag: number;
}

export interface DafnyCanCtx {
  readonly $tag: number;
}

export interface DafnyPolicyModule {
  readonly __default: {
    Decide(i: DafnyDecisionInput): DafnyOptLevel;
    Can(
      level: DafnyOptLevel,
      action: DafnyPolicyAction,
      ctx: DafnyCanCtx,
    ): boolean;
    PlanRefuses(action: DafnyPolicyAction, ctx: DafnyCanCtx): boolean;
    LiftsPlanCap(
      cap: DafnyOptCap,
      suspended: boolean,
      action: DafnyPolicyAction,
    ): boolean;
    CanSuggestAsCommenter(
      cap: DafnyOptCap,
      plan: DafnyOptPlan,
      shareRole: DafnyTriShareRole,
      commenterPath: DafnyTriBool,
      canCommentWrite: boolean,
    ): boolean;
  };
  readonly OrgRole: {
    create_OrgOwner(): DafnyOrgRole;
    create_OrgAdmin(): DafnyOrgRole;
    create_OrgMember(): DafnyOrgRole;
    create_OrgGuest(): DafnyOrgRole;
  };
  readonly OptCaller: {
    create_NoCaller(): DafnyOptCaller;
    create_SomeCaller(role: DafnyOrgRole): DafnyOptCaller;
  };
  readonly OptCap: {
    create_CapNone(): DafnyOptCap;
    create_CapGuest(): DafnyOptCap;
    create_CapRestricted(): DafnyOptCap;
    create_CapPlan(): DafnyOptCap;
  };
  readonly SpaceKind: {
    create_SpacePersonal(): DafnySpaceKind;
    create_SpaceShared(): DafnySpaceKind;
  };
  readonly Visibility: {
    create_VisPrivate(): DafnyVisibility;
    create_VisTeam(): DafnyVisibility;
    create_VisPublic(): DafnyVisibility;
  };
  readonly OptSpaceRole: {
    create_SpaceRoleNone(): DafnyOptSpaceRole;
    create_SpaceRoleViewer(): DafnyOptSpaceRole;
    create_SpaceRoleEditor(): DafnyOptSpaceRole;
    create_SpaceRoleManager(): DafnyOptSpaceRole;
  };
  readonly OptShareRole: {
    create_ShareRoleNone(): DafnyOptShareRole;
    create_ShareRoleViewer(): DafnyOptShareRole;
    create_ShareRoleCommenter(): DafnyOptShareRole;
    create_ShareRoleEditor(): DafnyOptShareRole;
  };
  readonly OptLevel: {
    create_LevelNone(): DafnyOptLevel;
    create_LevelViewer(): DafnyOptLevel;
    create_LevelEditor(): DafnyOptLevel;
    create_LevelManager(): DafnyOptLevel;
    create_LevelOwner(): DafnyOptLevel;
  };
  readonly PolicyAction: {
    create_ActView(): DafnyPolicyAction;
    create_ActVersions(): DafnyPolicyAction;
    create_ActVersionFile(): DafnyPolicyAction;
    create_ActThumbnailRead(): DafnyPolicyAction;
    create_ActContentMint(): DafnyPolicyAction;
    create_ActDataRead(): DafnyPolicyAction;
    create_ActEvents(): DafnyPolicyAction;
    create_ActSubscribe(): DafnyPolicyAction;
    create_ActDataWrite(): DafnyPolicyAction;
    create_ActStorage(): DafnyPolicyAction;
    create_ActThumbnailWrite(): DafnyPolicyAction;
    create_ActVersionText(): DafnyPolicyAction;
    create_ActPresenterNotes(): DafnyPolicyAction;
    create_ActPublish(): DafnyPolicyAction;
    create_ActRestore(): DafnyPolicyAction;
    create_ActUpload(): DafnyPolicyAction;
    create_ActShare(): DafnyPolicyAction;
    create_ActUnshare(): DafnyPolicyAction;
    create_ActVisibility(): DafnyPolicyAction;
    create_ActDelete(): DafnyPolicyAction;
    create_ActUndelete(): DafnyPolicyAction;
    create_ActDataReset(): DafnyPolicyAction;
    create_ActMove(): DafnyPolicyAction;
    create_ActTransfer(): DafnyPolicyAction;
    create_ActCopy(): DafnyPolicyAction;
    create_ActAnonId(): DafnyPolicyAction;
    create_ActDataSeed(): DafnyPolicyAction;
    create_ActCommentsRead(): DafnyPolicyAction;
    create_ActCommentsWrite(): DafnyPolicyAction;
    create_ActCommentsModerate(): DafnyPolicyAction;
  };
  readonly DataWriters: {
    create_WritersEditors(): DafnyDataWriters;
    create_WritersViewers(): DafnyDataWriters;
  };
  readonly TriShareRole: {
    create_TriShareUndefined(): DafnyTriShareRole;
    create_TriShareNull(): DafnyTriShareRole;
    create_TriShareViewer(): DafnyTriShareRole;
    create_TriShareCommenter(): DafnyTriShareRole;
    create_TriShareEditor(): DafnyTriShareRole;
  };
  readonly TriBool: {
    create_TriBoolUndefined(): DafnyTriBool;
    create_TriBoolFalse(): DafnyTriBool;
    create_TriBoolTrue(): DafnyTriBool;
  };
  readonly OptPlan: {
    create_PlanNone(): DafnyOptPlan;
    create_PlanSolo(): DafnyOptPlan;
    create_PlanReadOnly(): DafnyOptPlan;
    create_PlanViewOnly(): DafnyOptPlan;
  };
  readonly DecisionInput: {
    create_DecisionInput(
      caller: DafnyOptCaller,
      cap: DafnyOptCap,
      spaceKind: DafnySpaceKind,
      isOwnSpace: boolean,
      visibility: DafnyVisibility,
      deleted: boolean,
      allowDeleted: boolean,
      allMembersRole: DafnyOptSpaceRole,
      spaceRole: DafnyOptSpaceRole,
      shareRole: DafnyOptShareRole,
    ): DafnyDecisionInput;
  };
  readonly CanCtx: {
    create_CanCtx(
      cap: DafnyOptCap,
      personal: boolean,
      anonymous: boolean,
      dataWriters: DafnyDataWriters,
      shareRole: DafnyTriShareRole,
      commenterPath: DafnyTriBool,
      inheritedCommentAccess: DafnyTriBool,
      sealed: boolean,
      firstThumbnail: boolean,
      inheritedRead: boolean,
      plan: DafnyOptPlan,
      suspended: boolean,
    ): DafnyCanCtx;
  };
}

export declare const Policy: DafnyPolicyModule;
export default Policy;
