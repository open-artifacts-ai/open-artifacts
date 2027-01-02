include "Policy.dfy"

module PolicyLaws {
  import P = Policy

  // Independent law predicates: never import helper predicates from Policy
  // so mutating Policy cannot silently weaken a law precondition.

  ghost predicate LawIsCapped(cap: P.OptCap) {
    cap.CapGuest? || cap.CapRestricted? || cap.CapPlan?
  }

  ghost predicate LawIsElevated(level: P.OptLevel) {
    level.LevelEditor? || level.LevelManager? || level.LevelOwner?
  }

  ghost predicate LawIsPrivilegedAction(action: P.PolicyAction) {
    match action
    case ActPublish | ActRestore | ActUpload | ActVersionText
       | ActDelete | ActUndelete | ActTransfer | ActMove
       | ActShare | ActUnshare | ActVisibility
       | ActDataReset | ActDataSeed | ActStorage | ActCopy
       | ActThumbnailWrite | ActCommentsModerate => true
    case _ => false
  }

  ghost predicate LawIsPlanCappedMutatingAction(action: P.PolicyAction) {
    LawIsPrivilegedAction(action) || action.ActDataWrite? || action.ActCommentsWrite?
  }

  ghost predicate LawViewOnlyRefused(action: P.PolicyAction) {
    match action
    case ActPublish | ActRestore | ActUpload | ActCopy
       | ActDataWrite | ActDataReset | ActDataSeed => true
    case _ => false
  }

  ghost predicate LawIsActivePlanLock(plan: P.OptPlan) {
    plan.PlanSolo? || plan.PlanReadOnly? || plan.PlanViewOnly?
  }

  ghost predicate LawSharedPlanMutatingAction(action: P.PolicyAction) {
    match action
    case ActPublish | ActRestore | ActUpload | ActVersionText
       | ActDelete | ActUndelete | ActDataReset | ActMove
       | ActTransfer | ActDataWrite | ActDataSeed
       | ActStorage | ActThumbnailWrite
       | ActCommentsWrite | ActCommentsModerate => true
    case _ => false
  }

  ghost predicate LawViewerBlockedAction(action: P.PolicyAction) {
    match action
    case ActVersionText | ActPublish | ActRestore | ActUpload
       | ActShare | ActUnshare | ActVisibility
       | ActDelete | ActUndelete | ActDataReset | ActMove
       | ActTransfer | ActDataSeed
       | ActCommentsModerate | ActPresenterNotes => true
    case _ => false
  }

  ghost predicate LawSealedRefused(action: P.PolicyAction) {
    match action
    case ActShare | ActUnshare | ActVisibility
       | ActMove | ActTransfer | ActCopy => true
    case _ => false
  }

  ghost predicate LawReadAction(action: P.PolicyAction) {
    match action
    case ActView | ActVersions | ActVersionFile | ActThumbnailRead
       | ActContentMint | ActDataRead | ActEvents | ActSubscribe => true
    case _ => false
  }

  // Law 1: capped_never_elevated
  lemma CappedNeverElevated(i: P.DecisionInput)
    requires LawIsCapped(i.cap)
    ensures !LawIsElevated(P.Decide(i))
  {}

  // Law 2: capped_never_privileged_action
  lemma CappedNeverPrivilegedAction(level: P.OptLevel, action: P.PolicyAction, ctx: P.CanCtx)
    requires LawIsCapped(ctx.cap)
    requires LawIsPrivilegedAction(action)
    ensures !P.Can(level, action, ctx)
  {}

  // Law 3: plan_capped_never_mutates
  lemma PlanCappedNeverMutates(level: P.OptLevel, action: P.PolicyAction, ctx: P.CanCtx)
    requires ctx.cap.CapPlan?
    requires LawIsPlanCappedMutatingAction(action)
    ensures !P.Can(level, action, ctx)
  {}

  // Law 4: plan_lock_viewonly_blocks_writes
  lemma PlanLockViewOnlyBlocksWrites(level: P.OptLevel, action: P.PolicyAction, ctx: P.CanCtx)
    requires ctx.plan.PlanViewOnly?
    requires LawViewOnlyRefused(action)
    ensures !P.Can(level, action, ctx)
  {}

  // Law 5: plan_lock_shared_never_mutates
  lemma PlanLockSharedNeverMutates(level: P.OptLevel, action: P.PolicyAction, ctx: P.CanCtx)
    requires LawIsActivePlanLock(ctx.plan)
    requires !ctx.personal
    requires LawSharedPlanMutatingAction(action)
    ensures !P.Can(level, action, ctx)
  {}

  // Law 6: private_denies_unshared_non_owner
  lemma PrivateDeniesUnsharedNonOwner(i: P.DecisionInput)
    requires i.visibility.VisPrivate?
    requires !i.isOwnSpace
    requires i.allMembersRole.SpaceRoleNone?
    requires i.spaceRole.SpaceRoleNone?
    requires i.shareRole.ShareRoleNone?
    ensures P.Decide(i).LevelNone?
  {}

  // Law 7: viewer_never_edits_or_moderates
  lemma ViewerNeverEditsOrModerates(action: P.PolicyAction, ctx: P.CanCtx)
    requires LawViewerBlockedAction(action)
    ensures !P.Can(P.LevelViewer, action, ctx)
  {}

  // Law 8: sealed_never_exfiltrated
  lemma SealedNeverExfiltrated(level: P.OptLevel, action: P.PolicyAction, ctx: P.CanCtx)
    requires ctx.sealed
    requires LawSealedRefused(action)
    ensures !P.Can(level, action, ctx)
  {}

  // Law 9: deleted_denies_capped_and_guests
  lemma DeletedDeniesCappedAndGuests(i: P.DecisionInput)
    requires i.deleted
    requires i.caller.NoCaller? || i.caller == P.SomeCaller(P.OrgGuest) || LawIsCapped(i.cap)
    ensures P.Decide(i).LevelNone?
  {}

  // Law 10: inherited_read_never_writes
  lemma InheritedReadNeverWrites(level: P.OptLevel, action: P.PolicyAction, ctx: P.CanCtx)
    requires ctx.inheritedRead
    requires !LawReadAction(action)
    ensures !P.Can(level, action, ctx)
  {}
}
