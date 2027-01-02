module Policy {
  datatype OrgRole = OrgOwner | OrgAdmin | OrgMember | OrgGuest

  datatype OptCaller = NoCaller | SomeCaller(role: OrgRole)

  datatype OptCap = CapNone | CapGuest | CapRestricted | CapPlan

  datatype SpaceKind = SpacePersonal | SpaceShared

  datatype Visibility = VisPrivate | VisTeam | VisPublic

  datatype OptSpaceRole =
    | SpaceRoleNone
    | SpaceRoleViewer
    | SpaceRoleEditor
    | SpaceRoleManager

  datatype OptShareRole =
    | ShareRoleNone
    | ShareRoleViewer
    | ShareRoleCommenter
    | ShareRoleEditor

  datatype OptLevel =
    | LevelNone
    | LevelViewer
    | LevelEditor
    | LevelManager
    | LevelOwner

  datatype PolicyAction =
    | ActView
    | ActVersions
    | ActVersionFile
    | ActThumbnailRead
    | ActContentMint
    | ActDataRead
    | ActEvents
    | ActSubscribe
    | ActDataWrite
    | ActStorage
    | ActThumbnailWrite
    | ActVersionText
    | ActPresenterNotes
    | ActPublish
    | ActRestore
    | ActUpload
    | ActShare
    | ActUnshare
    | ActVisibility
    | ActDelete
    | ActUndelete
    | ActDataReset
    | ActMove
    | ActTransfer
    | ActCopy
    | ActAnonId
    | ActDataSeed
    | ActCommentsRead
    | ActCommentsWrite
    | ActCommentsModerate

  datatype DataWriters = WritersEditors | WritersViewers

  datatype TriShareRole =
    | TriShareUndefined
    | TriShareNull
    | TriShareViewer
    | TriShareCommenter
    | TriShareEditor

  datatype TriBool =
    | TriBoolUndefined
    | TriBoolFalse
    | TriBoolTrue

  datatype OptPlan =
    | PlanNone
    | PlanSolo
    | PlanReadOnly
    | PlanViewOnly

  datatype DecisionInput = DecisionInput(
    caller: OptCaller,
    cap: OptCap,
    spaceKind: SpaceKind,
    isOwnSpace: bool,
    visibility: Visibility,
    deleted: bool,
    allowDeleted: bool,
    allMembersRole: OptSpaceRole,
    spaceRole: OptSpaceRole,
    shareRole: OptShareRole
  )

  datatype CanCtx = CanCtx(
    cap: OptCap,
    personal: bool,
    anonymous: bool,
    dataWriters: DataWriters,
    shareRole: TriShareRole,
    commenterPath: TriBool,
    inheritedCommentAccess: TriBool,
    sealed: bool,
    firstThumbnail: bool,
    inheritedRead: bool,
    plan: OptPlan,
    suspended: bool
  )

  function IsCapped(cap: OptCap): bool {
    !cap.CapNone?
  }

  function CapsReads(cap: OptCap): bool {
    cap.CapGuest? || cap.CapRestricted?
  }

  function IsTeamRole(role: OrgRole): bool {
    role.OrgOwner? || role.OrgAdmin? || role.OrgMember?
  }

  function IsReadAction(action: PolicyAction): bool {
    match action
    case ActView | ActVersions | ActVersionFile | ActThumbnailRead
       | ActContentMint | ActDataRead | ActEvents | ActSubscribe => true
    case _ => false
  }

  function IsEditAction(action: PolicyAction): bool {
    match action
    case ActVersionText | ActPublish | ActRestore | ActUpload => true
    case _ => false
  }

  function IsFullAction(action: PolicyAction): bool {
    match action
    case ActShare | ActUnshare | ActVisibility | ActDelete
       | ActUndelete | ActDataReset | ActMove => true
    case _ => false
  }

  function IsSharingAction(action: PolicyAction): bool {
    action.ActShare? || action.ActUnshare? || action.ActVisibility?
  }

  function IsPlanTeamAction(action: PolicyAction): bool {
    action.ActMove? || action.ActTransfer?
  }

  function IsViewOnlyRefused(action: PolicyAction): bool {
    match action
    case ActPublish | ActRestore | ActUpload | ActCopy
       | ActDataWrite | ActDataReset | ActDataSeed => true
    case _ => false
  }

  function IsSealedRefused(action: PolicyAction): bool {
    match action
    case ActShare | ActUnshare | ActVisibility | ActMove
       | ActTransfer | ActCopy => true
    case _ => false
  }

  function LiftsPlanCap(cap: OptCap, suspended: bool, action: PolicyAction): bool {
    cap.CapPlan? && IsSharingAction(action) && (action.ActUnshare? || !suspended)
  }

  function PlanRefuses(action: PolicyAction, ctx: CanCtx): bool {
    if ctx.plan.PlanNone? || IsReadAction(action) || action.ActPresenterNotes? || action.ActCommentsRead? then
      false
    else if ctx.plan.PlanViewOnly? && IsViewOnlyRefused(action) then
      true
    else if action.ActCopy? then
      false
    else if IsSharingAction(action) && !(ctx.suspended && action.ActVisibility?) then
      false
    else if !ctx.personal then
      true
    else if IsPlanTeamAction(action) then
      true
    else
      ctx.plan.PlanReadOnly? && ctx.anonymous
  }

  function CommenterPathOf(shareRole: TriShareRole, commenterPath: TriBool): bool {
    match commenterPath
    case TriBoolTrue => true
    case TriBoolFalse => false
    case TriBoolUndefined => shareRole.TriShareCommenter?
  }

  function CanSuggestAsCommenter(
    cap: OptCap,
    plan: OptPlan,
    shareRole: TriShareRole,
    commenterPath: TriBool,
    canCommentWrite: bool
  ): bool {
    !IsCapped(cap) && canCommentWrite && !plan.PlanViewOnly? && CommenterPathOf(shareRole, commenterPath)
  }

  function MaxSpaceRole(a: OptSpaceRole, b: OptSpaceRole): OptSpaceRole {
    if a.SpaceRoleManager? || b.SpaceRoleManager? then SpaceRoleManager
    else if a.SpaceRoleEditor? || b.SpaceRoleEditor? then SpaceRoleEditor
    else if a.SpaceRoleViewer? || b.SpaceRoleViewer? then SpaceRoleViewer
    else SpaceRoleNone
  }

  function ShareToSpaceRole(s: OptShareRole): OptSpaceRole {
    match s
    case ShareRoleNone => SpaceRoleNone
    case ShareRoleViewer => SpaceRoleViewer
    case ShareRoleCommenter => SpaceRoleViewer
    case ShareRoleEditor => SpaceRoleEditor
  }

  function Uncapped(i: DecisionInput): OptLevel {
    var capped := IsCapped(i.cap);
    var readCapped := CapsReads(i.cap);
    var hasCaller := i.caller.SomeCaller?;
    var member := match i.caller
      case NoCaller => false
      case SomeCaller(role) => IsTeamRole(role);
    var personal := !i.spaceKind.SpaceShared?;
    var ownPersonal := personal && hasCaller && i.isOwnSpace;
    var allMembers := if member && !readCapped then i.allMembersRole else SpaceRoleNone;
    var spaceRole := if personal || !hasCaller then SpaceRoleNone else MaxSpaceRole(i.spaceRole, allMembers);
    var shareRole := if hasCaller then ShareToSpaceRole(i.shareRole) else SpaceRoleNone;
    if i.deleted then
      if !i.allowDeleted || capped || !member then LevelNone
      else if ownPersonal then LevelOwner
      else if spaceRole.SpaceRoleManager? then LevelManager
      else LevelNone
    else if ownPersonal then
      if member then LevelOwner else LevelViewer
    else if spaceRole.SpaceRoleManager? then
      if member then LevelManager else LevelEditor
    else
      var best := MaxSpaceRole(spaceRole, shareRole);
      if best.SpaceRoleEditor? then LevelEditor
      else if best.SpaceRoleViewer? then LevelViewer
      else if i.visibility.VisTeam? && member && !readCapped then LevelViewer
      else if i.visibility.VisPublic? then LevelViewer
      else LevelNone
  }

  function Decide(i: DecisionInput): OptLevel {
    var level := Uncapped(i);
    if !level.LevelNone? && IsCapped(i.cap) then LevelViewer else level
  }

  function Can(level: OptLevel, action: PolicyAction, ctx: CanCtx): bool {
    if level.LevelNone? then
      false
    else if PlanRefuses(action, ctx) then
      false
    else if ctx.sealed && IsSealedRefused(action) then
      false
    else
      var capped := IsCapped(ctx.cap);
      var full := !capped && (level.LevelManager? || level.LevelOwner?);
      if IsReadAction(action) then
        true
      else if ctx.inheritedRead then
        false
      else
        match action
        case ActAnonId =>
          ctx.anonymous && ctx.dataWriters.WritersViewers?
        case ActDataWrite =>
          if capped then
            ctx.cap.CapGuest? &&
            CommenterPathOf(ctx.shareRole, ctx.commenterPath) &&
            ctx.dataWriters.WritersViewers? &&
            !ctx.anonymous
          else if !ctx.dataWriters.WritersViewers? then
            !ctx.anonymous && !level.LevelViewer?
          else
            true
        case ActCommentsRead =>
          if !level.LevelViewer? then
            true
          else if ctx.shareRole.TriShareUndefined? || ctx.inheritedCommentAccess.TriBoolUndefined? then
            false
          else
            !ctx.shareRole.TriShareViewer? || ctx.inheritedCommentAccess.TriBoolTrue?
        case ActCommentsWrite =>
          if capped then
            ctx.cap.CapGuest? && CommenterPathOf(ctx.shareRole, ctx.commenterPath)
          else if !level.LevelViewer? then
            true
          else if ctx.shareRole.TriShareUndefined? || ctx.inheritedCommentAccess.TriBoolUndefined? then
            false
          else
            !ctx.shareRole.TriShareViewer? || ctx.inheritedCommentAccess.TriBoolTrue?
        case ActCommentsModerate =>
          !capped && !ctx.anonymous && !level.LevelViewer?
        case ActPresenterNotes =>
          !ctx.cap.CapGuest? && !ctx.cap.CapRestricted? && !ctx.anonymous && !level.LevelViewer?
        case ActStorage | ActCopy =>
          !capped && !ctx.anonymous
        case ActThumbnailWrite =>
          if capped || ctx.anonymous then false
          else if level.LevelViewer? then ctx.firstThumbnail
          else true
        case ActTransfer =>
          full && level.LevelOwner? && ctx.personal
        case ActDataSeed =>
          !capped && !ctx.anonymous && level.LevelOwner?
        case _ =>
          if IsEditAction(action) then !capped && !level.LevelViewer?
          else if IsFullAction(action) then full
          else false
  }
}
