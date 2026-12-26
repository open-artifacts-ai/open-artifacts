import OpenArtifactsCore
import SwiftUI
import XCTest
@testable import OpenArtifacts

@MainActor
final class ComposerNotifyTests: XCTestCase {
  private func decodeTarget(_ json: String) throws -> MentionTarget {
    try JSONDecoder().decode(MentionTarget.self, from: Data(json.utf8))
  }

  private func assistantTarget() throws -> MentionTarget {
    try decodeTarget("""
      {"key":"hosted:assistant","name":"Assistant","hosted":true}
      """)
  }

  private func designTarget() throws -> MentionTarget {
    try decodeTarget("""
      {"key":"role:design","name":"Design","product":"Codex","online":true}
      """)
  }

  private func mayaTarget() throws -> MentionTarget {
    try decodeTarget("""
      {"id":"u-maya","name":"Maya Chen","canRead":true}
      """)
  }

  func testNewThreadShowsPageAgentAndNoOneOnlyWithZeroRecipients() throws {
    let assistant = try assistantTarget()
    let design = try designTarget()
    let maya = try mayaTarget()

    // Absent page agent and no mentions -> omit row.
    let emptyState = ComposerNotifyState.resolve(pageAgent: nil, thread: nil, draft: CommentDraft())
    XCTAssertTrue(emptyState.isEmpty)
    XCTAssertFalse(emptyState.showsNoOne)

    // Default hosted @Assistant checked.
    var draft = CommentDraft("Check retention")
    let checked = ComposerNotifyState.resolve(pageAgent: assistant, thread: nil, draft: draft)
    XCTAssertFalse(checked.isEmpty)
    XCTAssertEqual(checked.primaryToggle?.displayHandle, "@Assistant")
    XCTAssertEqual(checked.primaryToggle?.isNotified, true)
    XCTAssertFalse(checked.showsNoOne)
    XCTAssertFalse(checked.showsChecklistTrigger)

    // Unticked @Assistant with zero other recipients -> "No one".
    draft.notifyPageAgent = false
    let unticked = ComposerNotifyState.resolve(pageAgent: assistant, thread: nil, draft: draft)
    XCTAssertEqual(unticked.primaryToggle?.displayHandle, "@Assistant")
    XCTAssertEqual(unticked.primaryToggle?.isNotified, false)
    XCTAssertTrue(unticked.showsNoOne)

    // Unticked @Assistant + @Maya Chen (person) -> NEVER "No one"; agent stays toggleable, person shown.
    draft.update("Check retention @ma")
    draft.insert(maya)
    let untickedWithPerson = ComposerNotifyState.resolve(pageAgent: assistant, thread: nil, draft: draft)
    XCTAssertEqual(untickedWithPerson.primaryToggle?.displayHandle, "@Assistant")
    XCTAssertEqual(untickedWithPerson.primaryToggle?.isNotified, false)
    XCTAssertFalse(untickedWithPerson.showsNoOne)
    XCTAssertTrue(untickedWithPerson.showsChecklistTrigger)
    XCTAssertEqual(untickedWithPerson.secondaryTriggerLabel, "@Maya Chen")
    XCTAssertEqual(untickedWithPerson.secondaryRecipients.first?.subtitle, "Mentioned")

    // Explicit agent @Design omits implicit page agent and stays labeled "Mentioned".
    draft.update("Check retention @de")
    draft.insert(design)
    let explicitAgent = ComposerNotifyState.resolve(pageAgent: assistant, thread: nil, draft: draft)
    XCTAssertNil(explicitAgent.primaryToggle)
    XCTAssertEqual(explicitAgent.primaryStatic?.displayHandle, "@Design")
    XCTAssertEqual(explicitAgent.primaryStatic?.subtitle, "Mentioned")
    XCTAssertFalse(explicitAgent.showsNoOne)

    // Removing @Design restores preserved opt-out state ("No one").
    draft.update("Check retention")
    let restoredOptOut = ComposerNotifyState.resolve(pageAgent: assistant, thread: nil, draft: draft)
    XCTAssertEqual(restoredOptOut.primaryToggle?.displayHandle, "@Assistant")
    XCTAssertEqual(restoredOptOut.primaryToggle?.isNotified, false)
    XCTAssertTrue(restoredOptOut.showsNoOne)
  }

  func testReplyResolvesThreadParticipantsAndNeverShowsNoOneWithRemainingRecipient() throws {
    let assistant = ThreadAgent(key: MentionTarget.hostedAssistantKey, name: "Assistant", hosted: true, canRemove: true)
    let product = ThreadAgent(key: "role:product", name: "Product", product: "Claude Code", canRemove: true)
    let maya = Author(kind: .user, id: "u-maya", name: "Maya Chen", me: false)
    let me = Author(kind: .user, id: "u-leo", name: "Leo", me: true)

    let multiThread = CommentThread(
      id: "t1",
      createdAt: "2026-12-22T10:00:00Z",
      comments: [
        Comment(id: "c1", body: "Need a look", author: maya, createdAt: "2026-12-22T10:00:00Z"),
        Comment(id: "c2", body: "On it", author: me, createdAt: "2026-12-22T10:01:00Z"),
      ],
      agents: [assistant, product]
    )

    // Multiple recipients: @Assistant directly toggleable, remaining count +2 (@Product, Maya Chen).
    let initial = ComposerNotifyState.resolve(pageAgent: nil, thread: multiThread, draft: CommentDraft())
    XCTAssertEqual(initial.primaryToggle?.displayHandle, "@Assistant")
    XCTAssertEqual(initial.primaryToggle?.isNotified, true)
    XCTAssertEqual(initial.secondaryRecipients.count, 2)
    XCTAssertEqual(initial.activeSecondaryRecipients.count, 2)
    XCTAssertEqual(initial.secondaryTriggerLabel, "+2")
    XCTAssertEqual(
      initial.secondaryTriggerAccessibilityLabel,
      "2 more recipients, @Product, Maya Chen. Show all recipients"
    )
    XCTAssertFalse(initial.showsNoOne)

    // Removing @Assistant while @Product stays notified never shows "No one".
    let agentOnlyThread = CommentThread(
      id: "t2",
      createdAt: "2026-12-22T10:00:00Z",
      comments: [Comment(id: "c1", body: "Self note", author: me, createdAt: "2026-12-22T10:00:00Z")],
      agents: [
        ThreadAgent(key: MentionTarget.hostedAssistantKey, name: "Assistant", hosted: true, canRemove: true, removed: true),
        product,
      ]
    )
    let oneOff = ComposerNotifyState.resolve(pageAgent: nil, thread: agentOnlyThread, draft: CommentDraft())
    XCTAssertEqual(oneOff.primaryToggle?.isNotified, false)
    XCTAssertFalse(oneOff.showsNoOne)
    XCTAssertEqual(oneOff.secondaryTriggerLabel, "@Product")
    XCTAssertEqual(
      oneOff.secondaryTriggerAccessibilityLabel,
      "1 more recipient, @Product. Show all recipients"
    )

    // Removing all agents with no humans/mentions shows "No one" and "Manage" (never "+1"),
    // omits muted agents from VoiceOver, and keeps muted entries in the checklist.
    let allRemovedThread = CommentThread(
      id: "t3",
      createdAt: "2026-12-22T10:00:00Z",
      comments: [Comment(id: "c1", body: "Self note", author: me, createdAt: "2026-12-22T10:00:00Z")],
      agents: [
        ThreadAgent(key: MentionTarget.hostedAssistantKey, name: "Assistant", hosted: true, canRemove: true, removed: true),
        ThreadAgent(key: "role:product", name: "Product", product: "Claude Code", canRemove: true, removed: true),
      ]
    )
    let allOff = ComposerNotifyState.resolve(pageAgent: nil, thread: allRemovedThread, draft: CommentDraft())
    XCTAssertTrue(allOff.showsNoOne)
    XCTAssertTrue(allOff.showsChecklistTrigger)
    XCTAssertTrue(allOff.activeSecondaryRecipients.isEmpty)
    XCTAssertEqual(allOff.secondaryTriggerLabel, "Manage")
    XCTAssertEqual(allOff.secondaryTriggerAccessibilityLabel, "Manage thread participants")
    XCTAssertEqual(allOff.secondaryRecipients.map(\.displayHandle), ["@Product"])
    XCTAssertEqual(allOff.secondaryRecipients.first?.isNotified, false)

    // Explicitly @-mentioning a removed agent in a reply marks it "Mentioned" and prevents "No one".
    var mentionDraft = CommentDraft("@As")
    mentionDraft.insert(try assistantTarget())
    let rementioned = ComposerNotifyState.resolve(pageAgent: nil, thread: allRemovedThread, draft: mentionDraft)
    XCTAssertFalse(rementioned.showsNoOne)
    XCTAssertTrue(rementioned.recipients.contains { $0.id == MentionTarget.hostedAssistantKey && $0.subtitle == "Mentioned" })

    // View-only agent (canRemove == false) is not toggleable.
    let viewOnlyThread = CommentThread(
      id: "t4",
      createdAt: "2026-12-22T10:00:00Z",
      comments: [],
      agents: [ThreadAgent(key: "agent:other", name: "Other", owner: "Maya", canRemove: false)]
    )
    let viewOnly = ComposerNotifyState.resolve(pageAgent: nil, thread: viewOnlyThread, draft: CommentDraft())
    XCTAssertNil(viewOnly.primaryToggle)
    XCTAssertEqual(viewOnly.primaryStatic?.displayHandle, "@Other")
  }

  func testSecondaryTriggerCountsOnlyActiveRecipientsForAllOffMixedAndReEnable() async throws {
    let assistantOn = ThreadAgent(key: MentionTarget.hostedAssistantKey, name: "Assistant", hosted: true, canRemove: true)
    let assistantOff = ThreadAgent(key: MentionTarget.hostedAssistantKey, name: "Assistant", hosted: true, canRemove: true, removed: true)
    let productMuted = ThreadAgent(key: "role:product", name: "Product", product: "Claude Code", canRemove: true, removed: true)
    let designActive = ThreadAgent(key: "role:design", name: "Design", product: "Codex", canRemove: true)
    let maya = Author(kind: .user, id: "u-maya", name: "Maya Chen", me: false)
    let me = Author(kind: .user, id: "u-leo", name: "Leo", me: true)

    // 1. All-off (primary + secondary muted): "No one" + "Manage", VoiceOver excludes @Product, checklist keeps both.
    let allOffThread = CommentThread(
      id: "t-all-off",
      createdAt: "2026-12-22T10:00:00Z",
      comments: [Comment(id: "c1", body: "Quiet", author: me, createdAt: "2026-12-22T10:00:00Z")],
      agents: [assistantOff, productMuted]
    )
    let allOff = ComposerNotifyState.resolve(pageAgent: nil, thread: allOffThread, draft: CommentDraft())
    XCTAssertTrue(allOff.showsNoOne)
    XCTAssertTrue(allOff.showsChecklistTrigger)
    XCTAssertEqual(allOff.secondaryTriggerLabel, "Manage")
    XCTAssertEqual(allOff.secondaryTriggerAccessibilityLabel, "Manage thread participants")
    XCTAssertFalse(allOff.secondaryTriggerAccessibilityLabel?.contains("@Product") ?? true)
    XCTAssertEqual(allOff.recipients.map(\.id), [MentionTarget.hostedAssistantKey, "role:product"])
    XCTAssertTrue(allOff.recipients.allSatisfy { !$0.isNotified })

    // 2. Mixed: primary active, sole secondary muted -> "Manage" (not "+1"), VoiceOver excludes @Product.
    let primaryOnSecondaryMutedThread = CommentThread(
      id: "t-primary-on-secondary-muted",
      createdAt: "2026-12-22T10:00:00Z",
      comments: [Comment(id: "c1", body: "Check", author: me, createdAt: "2026-12-22T10:00:00Z")],
      agents: [assistantOn, productMuted]
    )
    let primaryOnSecondaryMuted = ComposerNotifyState.resolve(
      pageAgent: nil,
      thread: primaryOnSecondaryMutedThread,
      draft: CommentDraft()
    )
    XCTAssertFalse(primaryOnSecondaryMuted.showsNoOne)
    XCTAssertTrue(primaryOnSecondaryMuted.showsChecklistTrigger)
    XCTAssertEqual(primaryOnSecondaryMuted.secondaryTriggerLabel, "Manage")
    XCTAssertEqual(primaryOnSecondaryMuted.secondaryTriggerAccessibilityLabel, "Manage thread participants")
    XCTAssertEqual(primaryOnSecondaryMuted.secondaryRecipients.count, 1)

    // 3. Mixed: 1 active secondary + 1 muted secondary -> shows active handle, excludes muted agent.
    let mixedSingleActiveThread = CommentThread(
      id: "t-mixed-single",
      createdAt: "2026-12-22T10:00:00Z",
      comments: [Comment(id: "c1", body: "Check", author: maya, createdAt: "2026-12-22T10:00:00Z")],
      agents: [assistantOn, productMuted]
    )
    let mixedSingleActive = ComposerNotifyState.resolve(
      pageAgent: nil,
      thread: mixedSingleActiveThread,
      draft: CommentDraft()
    )
    XCTAssertEqual(mixedSingleActive.secondaryRecipients.count, 2)
    XCTAssertEqual(mixedSingleActive.activeSecondaryRecipients.count, 1)
    XCTAssertEqual(mixedSingleActive.secondaryTriggerLabel, "Maya Chen")
    XCTAssertEqual(
      mixedSingleActive.secondaryTriggerAccessibilityLabel,
      "1 more recipient, Maya Chen. Show all recipients"
    )
    XCTAssertFalse(mixedSingleActive.secondaryTriggerAccessibilityLabel?.contains("@Product") ?? true)

    // 4. Mixed: 2 active secondaries + 1 muted secondary -> "+2" (not "+3"), VoiceOver names only active secondaries.
    let mixedMultiActiveThread = CommentThread(
      id: "t-mixed-multi",
      createdAt: "2026-12-22T10:00:00Z",
      comments: [Comment(id: "c1", body: "Check", author: maya, createdAt: "2026-12-22T10:00:00Z")],
      agents: [assistantOn, productMuted, designActive]
    )
    let mixedMultiActive = ComposerNotifyState.resolve(
      pageAgent: nil,
      thread: mixedMultiActiveThread,
      draft: CommentDraft()
    )
    XCTAssertEqual(mixedMultiActive.secondaryRecipients.count, 3)
    XCTAssertEqual(mixedMultiActive.activeSecondaryRecipients.count, 2)
    XCTAssertEqual(mixedMultiActive.secondaryTriggerLabel, "+2")
    XCTAssertEqual(
      mixedMultiActive.secondaryTriggerAccessibilityLabel,
      "2 more recipients, @Design, Maya Chen. Show all recipients"
    )
    XCTAssertFalse(mixedMultiActive.secondaryTriggerAccessibilityLabel?.contains("@Product") ?? true)

    // 5. End-to-end mute-all then re-enable via ReaderConversation keeps checklist entries reachable and restores labels.
    let stub = StubNotifyDataSource()
    let model = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: stub)
    await model.load()
    let session = ReaderConversation(model)

    await session.toggleThreadAgent(key: MentionTarget.hostedAssistantKey, name: "Assistant", in: "renewal", currentlyNotified: true)
    await session.toggleThreadAgent(key: "role:product", name: "Product", in: "renewal", currentlyNotified: true)
    let mutedState = ComposerNotifyState.resolve(
      pageAgent: model.pageAgent,
      thread: session.thread("renewal"),
      draft: CommentDraft()
    )
    XCTAssertTrue(mutedState.showsNoOne)
    XCTAssertEqual(mutedState.secondaryTriggerLabel, "Manage")
    XCTAssertEqual(mutedState.secondaryTriggerAccessibilityLabel, "Manage thread participants")
    XCTAssertTrue(mutedState.recipients.contains { $0.id == "role:product" && !$0.isNotified })

    await session.toggleThreadAgent(key: "role:product", name: "Product", in: "renewal", currentlyNotified: false)
    let reenabledState = ComposerNotifyState.resolve(
      pageAgent: model.pageAgent,
      thread: session.thread("renewal"),
      draft: CommentDraft()
    )
    XCTAssertFalse(reenabledState.showsNoOne)
    XCTAssertEqual(reenabledState.secondaryTriggerLabel, "@Product")
    XCTAssertEqual(
      reenabledState.secondaryTriggerAccessibilityLabel,
      "1 more recipient, @Product. Show all recipients"
    )
  }

  func testOptOutPreservedThroughEditsDismissalAndFailureThenResetsOnSuccessOrDiscard() async throws {
    let stub = StubNotifyDataSource(failNextSubmit: true)
    let model = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: stub)
    await model.load()
    XCTAssertEqual(model.pageAgent?.key, MentionTarget.hostedAssistantKey)

    let session = ReaderConversation(model)
    session.begin()
    session.draft.notifyPageAgent = false
    session.draft.update("First line")
    session.draft.update("First line edited")
    XCTAssertEqual(session.draft.notifyPageAgent, false)

    // Dismissing preserves text and opt-out state.
    session.dismissSheetPreservingDraft()
    session.begin()
    XCTAssertEqual(session.draft.text, "First line edited")
    XCTAssertEqual(session.draft.notifyPageAgent, false)

    // Failed send preserves text and opt-out state for retry.
    await session.send()
    XCTAssertNotNil(model.actionError)
    XCTAssertEqual(session.draft.text, "First line edited")
    XCTAssertEqual(session.draft.notifyPageAgent, false)

    // Successful retry submits notifyPageAgent == false and resets cleanly.
    await session.send()
    XCTAssertNil(model.actionError)
    let submitted = await stub.submittedDrafts
    XCTAssertEqual(submitted.count, 1)
    XCTAssertEqual(submitted.first?.resolvedNotifyPageAgent, false)
    XCTAssertEqual(session.draft.notifyPageAgent, true)
    XCTAssertTrue(session.draft.text.isEmpty)

    // Discard resets opt-out cleanly.
    session.begin()
    session.draft.notifyPageAgent = false
    session.draft.update("Temporary note")
    session.discardCurrentDraftAndClose()
    session.begin()
    XCTAssertEqual(session.draft.notifyPageAgent, true)
    XCTAssertTrue(session.draft.text.isEmpty)
  }

  func testThreadAgentToggleRefusalAndInlineRetry() async throws {
    let stub = StubNotifyDataSource(failNextAgentUpdate: true)
    let model = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: stub)
    await model.load()
    let session = ReaderConversation(model)

    let renewal = try XCTUnwrap(session.thread("renewal"))
    XCTAssertEqual(renewal.agents?.first(where: { $0.key == MentionTarget.hostedAssistantKey })?.isNotified, true)

    // First toggle fails (403): optimistic change rolls back and failedAgentUpdate is recorded for inline Retry.
    await session.toggleThreadAgent(
      key: MentionTarget.hostedAssistantKey,
      name: "Assistant",
      in: "renewal",
      currentlyNotified: true
    )
    XCTAssertNotNil(model.actionError)
    XCTAssertEqual(session.failedAgentUpdate?.agentKey, MentionTarget.hostedAssistantKey)
    XCTAssertEqual(session.failedAgentUpdate?.removed, true)
    XCTAssertEqual(session.thread("renewal")?.agents?.first(where: { $0.key == MentionTarget.hostedAssistantKey })?.isNotified, true)

    // Retry commits removal and clears failedAgentUpdate.
    await session.retryFailedAgentUpdate()
    XCTAssertNil(session.failedAgentUpdate)
    XCTAssertNil(model.actionError)
    XCTAssertEqual(session.thread("renewal")?.agents?.first(where: { $0.key == MentionTarget.hostedAssistantKey })?.isNotified, false)
  }

  func testNotifyRowMeasuresCleanlyAtStandardAndAccessibilitySizes() async {
    let source = DemoDataSource(scenario: .nativeReader("m1-reader"))
    let model = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: source)
    await model.load()
    let session = ReaderConversation(model)
    session.begin()

    let embedded = ComposerNotifyRow(session: session, style: .embedded)
    let standard = UIHostingController(rootView: embedded).sizeThatFits(in: CGSize(width: 338, height: 120))
    XCTAssertGreaterThanOrEqual(standard.height, 44)

    let largeHost = UIHostingController(rootView: embedded.environment(\.dynamicTypeSize, .accessibility3))
    largeHost.traitOverrides.accessibilityContrast = .high
    let large = largeHost.sizeThatFits(in: CGSize(width: 338, height: 240))
    XCTAssertGreaterThanOrEqual(large.height, standard.height)

    let thread = session.thread("renewal")
    let state = ComposerNotifyState.resolve(pageAgent: model.pageAgent, thread: thread, draft: CommentDraft())
    let sheet = NotifyRecipientsSheet(
      state: state, updatingKey: nil, disabled: false, errorMessage: nil, onToggle: { _ in }, onRetry: {}
    )
    let sheetSize = UIHostingController(rootView: sheet).sizeThatFits(in: CGSize(width: 390, height: 420))
    XCTAssertGreaterThan(sheetSize.height, 0)

    // Unresolved reply row and legacy reply row also measure cleanly at standard and accessibility sizes.
    session.begin(voice: true, thread: "missing-thread")
    let unresolvedRow = ComposerNotifyRow(session: session, style: .standalone)
    let unresolvedStandard = UIHostingController(rootView: unresolvedRow).sizeThatFits(in: CGSize(width: 338, height: 140))
    XCTAssertGreaterThanOrEqual(unresolvedStandard.height, 44)
    let unresolvedLarge = UIHostingController(rootView: unresolvedRow.environment(\.dynamicTypeSize, .accessibility3))
      .sizeThatFits(in: CGSize(width: 338, height: 260))
    XCTAssertGreaterThanOrEqual(unresolvedLarge.height, unresolvedStandard.height)

    let legacyController = LegacyNotifyController(model: model, replyThreadID: "renewal")
    let legacyRow = LegacyNotifyRow(controller: legacyController, style: .standalone)
    let legacySize = UIHostingController(rootView: legacyRow).sizeThatFits(in: CGSize(width: 338, height: 120))
    XCTAssertGreaterThanOrEqual(legacySize.height, 44)
  }

  func testUnresolvedNativeReplyNeverShowsNoOneBlocksSendAndResolvesOnRetry() async throws {
    // 1. Initial loadComments fails while pageAgent (@Assistant) loaded from summary.
    let stub = StubNotifyDataSource(failNextComments: true)
    let model = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: stub)
    await model.load()
    XCTAssertEqual(model.pageAgent?.key, MentionTarget.hostedAssistantKey)
    if case .failed = model.commentsState {} else {
      XCTFail("Expected commentsState to be .failed after initial comments error")
    }

    let session = ReaderConversation(model)
    session.begin(voice: true, thread: "renewal")
    session.draft.notifyPageAgent = false
    session.draft.update("Voice reply before thread loaded")

    // Must never fall back to new-note pageAgent or false "No one".
    XCTAssertTrue(session.hasUnresolvedReplyTarget)
    let failedState = ComposerNotifyState.resolve(
      pageAgent: model.pageAgent,
      thread: session.thread(session.threadID),
      replyThreadID: session.threadID,
      commentsState: model.commentsState,
      draft: session.draft,
      canWriteComments: model.canWriteComments
    )
    XCTAssertTrue(failedState.isUnresolvedReply)
    XCTAssertTrue(failedState.blocksSend)
    XCTAssertFalse(failedState.isEmpty)
    XCTAssertFalse(failedState.showsNoOne)
    XCTAssertNil(failedState.primaryToggle)
    XCTAssertNotNil(failedState.unresolvedErrorMessage)

    // Loading state also blocks posting and never shows "No one".
    let loadingState = ComposerNotifyState.resolve(
      pageAgent: model.pageAgent,
      thread: nil,
      replyThreadID: "renewal",
      commentsState: .loading,
      draft: session.draft,
      canWriteComments: true
    )
    XCTAssertTrue(loadingState.isLoadingRecipients)
    XCTAssertTrue(loadingState.blocksSend)
    XCTAssertFalse(loadingState.showsNoOne)
    XCTAssertFalse(loadingState.isEmpty)

    // Posting is blocked while unresolved; draft stays intact.
    await session.send()
    let submittedBeforeRetry = await stub.submittedDrafts
    XCTAssertTrue(submittedBeforeRetry.isEmpty)
    XCTAssertEqual(session.draft.text, "Voice reply before thread loaded")

    // Retrying recipient load resolves the thread and unlocks posting with actual participants.
    await session.reloadRecipients()
    XCTAssertEqual(model.commentsState, .loaded)
    XCTAssertFalse(session.hasUnresolvedReplyTarget)
    let resolvedState = ComposerNotifyState.resolve(
      pageAgent: model.pageAgent,
      thread: session.thread(session.threadID),
      replyThreadID: session.threadID,
      commentsState: model.commentsState,
      draft: session.draft,
      canWriteComments: model.canWriteComments
    )
    XCTAssertEqual(resolvedState.resolution, .resolved)
    XCTAssertFalse(resolvedState.blocksSend)
    XCTAssertEqual(resolvedState.primaryToggle?.displayHandle, "@Assistant")
    XCTAssertEqual(resolvedState.secondaryTriggerLabel, "@Product")

    await session.send()
    let submittedAfterRetry = await stub.submittedDrafts
    XCTAssertEqual(submittedAfterRetry.count, 1)

    // 2. loadComments succeeds (.loaded) but omits the target thread ID -> still unresolved & blocked.
    session.begin(voice: true, thread: "omitted-thread")
    session.draft.notifyPageAgent = false
    session.draft.update("Reply to omitted thread")
    XCTAssertTrue(session.hasUnresolvedReplyTarget)
    let omittedState = ComposerNotifyState.resolve(
      pageAgent: model.pageAgent,
      thread: session.thread(session.threadID),
      replyThreadID: session.threadID,
      commentsState: model.commentsState,
      draft: session.draft,
      canWriteComments: model.canWriteComments
    )
    XCTAssertTrue(omittedState.isUnresolvedReply)
    XCTAssertTrue(omittedState.blocksSend)
    XCTAssertFalse(omittedState.showsNoOne)
    XCTAssertNil(omittedState.primaryToggle)
    XCTAssertNotNil(omittedState.unresolvedErrorMessage)

    await session.send()
    let submittedAfterOmitted = await stub.submittedDrafts
    XCTAssertEqual(submittedAfterOmitted.count, 1)
  }

  func testLegacyVoiceReplyExposesThreadControlsWaitsForMuteConfirmationAndBlocksUnresolved() async throws {
    // 1. Legacy voice reply exposes actual thread participants and waits for mute confirmation before posting.
    let stub = StubNotifyDataSource(pauseNextAgentUpdate: true)
    let model = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: stub)
    await model.load()

    let controller = LegacyNotifyController(model: model, replyThreadID: "renewal")
    XCTAssertFalse(controller.hasUnresolvedReplyTarget)
    XCTAssertFalse(controller.blocksSend)
    XCTAssertEqual(controller.state.resolution, .resolved)
    XCTAssertEqual(controller.state.primaryToggle?.displayHandle, "@Assistant")
    XCTAssertEqual(controller.state.primaryToggle?.isNotified, true)
    XCTAssertEqual(controller.state.secondaryTriggerLabel, "@Product")
    XCTAssertFalse(controller.state.showsNoOne)

    let primary = try XCTUnwrap(controller.state.primaryToggle)
    let muteTask = Task {
      await controller.toggle(primary)
    }
    await stub.waitForAgentUpdateStart()

    // While DELETE .../agents/hosted:assistant is in flight, send must be strictly blocked.
    XCTAssertTrue(controller.isUpdatingRecipients)
    XCTAssertTrue(controller.blocksSend)
    let sentDuringMute = await controller.send(text: "Voice reply while muting")
    XCTAssertFalse(sentDuringMute)
    let repliesDuringMute = await stub.legacyReplies
    XCTAssertTrue(repliesDuringMute.isEmpty)

    // Once server confirms mute, opt-out sticks and reply posts safely.
    await stub.releaseAgentUpdate()
    await muteTask.value
    XCTAssertFalse(controller.isUpdatingRecipients)
    XCTAssertFalse(controller.blocksSend)
    XCTAssertEqual(controller.state.primaryToggle?.isNotified, false)
    XCTAssertFalse(controller.state.showsNoOne)
    XCTAssertEqual(controller.state.secondaryTriggerLabel, "@Product")

    let sentAfterMute = await controller.send(text: "Voice reply after mute")
    XCTAssertTrue(sentAfterMute)
    let repliesAfterMute = await stub.legacyReplies
    XCTAssertEqual(repliesAfterMute, [RecordedReply(threadId: "renewal", body: "Voice reply after mute")])

    // 2. Refused thread-agent mute in legacy voice reply rolls back and supports inline retry.
    let failingStub = StubNotifyDataSource(failNextAgentUpdate: true)
    let failingModel = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: failingStub)
    await failingModel.load()
    let failingController = LegacyNotifyController(model: failingModel, replyThreadID: "renewal")
    let assistantToggle = try XCTUnwrap(failingController.state.primaryToggle)
    await failingController.toggle(assistantToggle)
    XCTAssertNotNil(failingModel.actionError)
    XCTAssertEqual(failingController.failedAgentUpdate?.agentKey, MentionTarget.hostedAssistantKey)
    XCTAssertEqual(failingController.state.primaryToggle?.isNotified, true)

    await failingController.retryFailedAgentUpdate()
    XCTAssertNil(failingController.failedAgentUpdate)
    XCTAssertNil(failingModel.actionError)
    XCTAssertEqual(failingController.state.primaryToggle?.isNotified, false)

    // 3. Unresolved legacy voice reply never shows pageAgent / "No one", blocks send, and resolves on retry.
    let unresolvedStub = StubNotifyDataSource(failNextComments: true)
    let unresolvedModel = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: unresolvedStub)
    await unresolvedModel.load()
    unresolvedModel.notifyPageAgent = false
    let unresolvedController = LegacyNotifyController(model: unresolvedModel, replyThreadID: "renewal")
    XCTAssertTrue(unresolvedController.hasUnresolvedReplyTarget)
    XCTAssertTrue(unresolvedController.blocksSend)
    XCTAssertTrue(unresolvedController.state.isUnresolvedReply)
    XCTAssertFalse(unresolvedController.state.showsNoOne)
    XCTAssertNil(unresolvedController.state.primaryToggle)
    XCTAssertNotNil(unresolvedController.state.unresolvedErrorMessage)

    let blockedSend = await unresolvedController.send(text: "Blocked unresolved reply")
    XCTAssertFalse(blockedSend)
    let unresolvedReplies = await unresolvedStub.legacyReplies
    XCTAssertTrue(unresolvedReplies.isEmpty)

    await unresolvedController.reloadRecipients()
    XCTAssertFalse(unresolvedController.hasUnresolvedReplyTarget)
    XCTAssertFalse(unresolvedController.blocksSend)
    XCTAssertEqual(unresolvedController.state.primaryToggle?.displayHandle, "@Assistant")
  }

  func testLegacyNotifyControllerSendDraftPreservesSelectedDuplicateNameIdentity() async throws {
    let stub = StubNotifyDataSource()
    let model = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: stub)
    await model.load()

    let alexOne = try decodeTarget("""
      {"id":"u-alex-1","name":"Alex"}
      """)
    let alexTwo = try decodeTarget("""
      {"id":"u-alex-2","name":"Alex"}
      """)
    let design = try decodeTarget("""
      {"key":"role:design","name":"Design"}
      """)

    // Same display name "Alex": picking alexTwo must preserve u-alex-2, not alexOne, through text edits.
    var draft = CommentDraft()
    draft.insert(alexTwo)
    draft.insert(design)
    draft.update(draft.text + "review Q4 retention")
    XCTAssertEqual(draft.recipients.map(\.id), ["person:u-alex-2", "role:design"])
    XCTAssertNotEqual(alexOne.id, alexTwo.id)

    let commentController = LegacyNotifyController(model: model, replyThreadID: nil)
    commentController.draft = draft
    XCTAssertTrue(commentController.state.recipients.contains(where: { $0.id == "person:u-alex-2" }))
    XCTAssertTrue(commentController.state.recipients.contains(where: { $0.id == "role:design" }))
    let sentComment = await commentController.send(draft: draft)
    XCTAssertTrue(sentComment)

    let replyController = LegacyNotifyController(model: model, replyThreadID: "renewal")
    replyController.draft = draft
    let sentReply = await replyController.send(draft: draft)
    XCTAssertTrue(sentReply)

    let submissions = await stub.submittedEntries
    XCTAssertEqual(submissions.count, 2)
    XCTAssertNil(submissions[0].thread)
    XCTAssertEqual(submissions[1].thread, "renewal")
    for submission in submissions {
      let people = submission.draft.recipients.filter { $0.key == nil }.compactMap(\.userID)
      let agents = submission.draft.recipients.compactMap(\.key)
      XCTAssertEqual(people, ["u-alex-2"])
      XCTAssertEqual(agents, ["role:design"])
    }
  }
}

private struct RecordedReply: Equatable, Sendable {
  let threadId: String
  let body: String
}

private struct RecordedSubmission: Equatable, Sendable {
  let thread: String?
  let draft: CommentDraft
}

private actor StubNotifyDataSource: StudioDataSource, ReaderCommentSource {
  private let demo = DemoDataSource(scenario: .nativeReader("m1-reader"))
  private var failNextComments: Bool
  private var failNextSubmit: Bool
  private var failNextAgentUpdate: Bool
  private var pauseNextAgentUpdate: Bool
  private var agentUpdateStarted: CheckedContinuation<Void, Never>?
  private var agentUpdateDidStart = false
  private var agentUpdateGate: CheckedContinuation<Void, Never>?
  private var agentUpdateReleased = false
  private(set) var submittedDrafts: [CommentDraft] = []
  private(set) var submittedEntries: [RecordedSubmission] = []
  private(set) var legacyReplies: [RecordedReply] = []

  init(
    failNextComments: Bool = false,
    failNextSubmit: Bool = false,
    failNextAgentUpdate: Bool = false,
    pauseNextAgentUpdate: Bool = false
  ) {
    self.failNextComments = failNextComments
    self.failNextSubmit = failNextSubmit
    self.failNextAgentUpdate = failNextAgentUpdate
    self.pauseNextAgentUpdate = pauseNextAgentUpdate
  }

  func waitForAgentUpdateStart() async {
    if agentUpdateDidStart { return }
    await withCheckedContinuation { continuation in
      agentUpdateStarted = continuation
    }
  }

  func releaseAgentUpdate() {
    agentUpdateReleased = true
    agentUpdateGate?.resume()
    agentUpdateGate = nil
  }

  func inbox() async throws -> InboxResponse { try await demo.inbox() }
  func snoozeInboxItem(id: String) async throws { try await demo.snoozeInboxItem(id: id) }
  func markInboxDone(ids: [String]) async throws { try await demo.markInboxDone(ids: ids) }
  func recentArtifacts(query: String?, format: String?, cursor: String?, sort: ArtifactSort) async throws -> ArtifactListPage {
    try await demo.recentArtifacts(query: query, format: format, cursor: cursor, sort: sort)
  }
  func topFolders() async throws -> FolderListPage { try await demo.topFolders() }
  func folderChildren(id: String, cursor: String?, sort: ArtifactSort) async throws -> FolderChildren {
    try await demo.folderChildren(id: id, cursor: cursor, sort: sort)
  }
  func artifact(id: String) async throws -> ArtifactSummary { try await demo.artifact(id: id) }
  func readerSource(artifactId: String) async throws -> ReaderSource { try await demo.readerSource(artifactId: artifactId) }
  func comments(artifactId: String) async throws -> CommentList {
    if failNextComments {
      failNextComments = false
      throw APIError.networkError("Offline")
    }
    return try await demo.comments(artifactId: artifactId)
  }
  func answerAsk(artifactId: String, threadId: String, commentId: String, optionId: String) async throws {
    try await demo.answerAsk(artifactId: artifactId, threadId: threadId, commentId: commentId, optionId: optionId)
  }
  func reply(artifactId: String, threadId: String, body: String) async throws {
    legacyReplies.append(RecordedReply(threadId: threadId, body: body))
    try await demo.reply(artifactId: artifactId, threadId: threadId, body: body)
  }
  func addNote(artifactId: String, body: String) async throws {
    try await demo.addNote(artifactId: artifactId, body: body)
  }

  func nativeCommentsEnabled() async -> Bool { true }
  func directory(artifactId: String, query: String, thread: String?) async throws -> [MentionTarget] {
    try await demo.directory(artifactId: artifactId, query: query, thread: thread)
  }
  func submit(artifactId: String, draft: CommentDraft, quote: ReaderQuote?, thread: String?) async throws -> PostedComment {
    if failNextSubmit {
      failNextSubmit = false
      throw APIError.networkError("Offline")
    }
    submittedDrafts.append(draft)
    submittedEntries.append(RecordedSubmission(thread: thread, draft: draft))
    return try await demo.submit(artifactId: artifactId, draft: draft, quote: quote, thread: thread)
  }
  func changeStatus(artifactId: String, thread: String, resolved: Bool) async throws -> CommentThread {
    try await demo.changeStatus(artifactId: artifactId, thread: thread, resolved: resolved)
  }
  func setThreadAgent(artifactId: String, thread: String, agentKey: String, removed: Bool) async throws {
    if pauseNextAgentUpdate {
      pauseNextAgentUpdate = false
      agentUpdateDidStart = true
      agentUpdateStarted?.resume()
      agentUpdateStarted = nil
      if !agentUpdateReleased {
        await withCheckedContinuation { continuation in
          agentUpdateGate = continuation
        }
      }
      agentUpdateReleased = false
      agentUpdateDidStart = false
    }
    if failNextAgentUpdate {
      failNextAgentUpdate = false
      throw APIError.forbidden
    }
    try await demo.setThreadAgent(artifactId: artifactId, thread: thread, agentKey: agentKey, removed: removed)
  }
}
