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
    XCTAssertEqual(initial.secondaryTriggerLabel, "+2")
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

    // Removing all agents with no humans/mentions shows "No one" and keeps +1 to open checklist.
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
    XCTAssertEqual(allOff.secondaryTriggerLabel, "+1")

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
  }
}

private actor StubNotifyDataSource: StudioDataSource, ReaderCommentSource {
  private let demo = DemoDataSource(scenario: .nativeReader("m1-reader"))
  private var failNextSubmit: Bool
  private var failNextAgentUpdate: Bool
  private(set) var submittedDrafts: [CommentDraft] = []

  init(failNextSubmit: Bool = false, failNextAgentUpdate: Bool = false) {
    self.failNextSubmit = failNextSubmit
    self.failNextAgentUpdate = failNextAgentUpdate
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
  func comments(artifactId: String) async throws -> CommentList { try await demo.comments(artifactId: artifactId) }
  func answerAsk(artifactId: String, threadId: String, commentId: String, optionId: String) async throws {
    try await demo.answerAsk(artifactId: artifactId, threadId: threadId, commentId: commentId, optionId: optionId)
  }
  func reply(artifactId: String, threadId: String, body: String) async throws {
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
    return try await demo.submit(artifactId: artifactId, draft: draft, quote: quote, thread: thread)
  }
  func changeStatus(artifactId: String, thread: String, resolved: Bool) async throws -> CommentThread {
    try await demo.changeStatus(artifactId: artifactId, thread: thread, resolved: resolved)
  }
  func setThreadAgent(artifactId: String, thread: String, agentKey: String, removed: Bool) async throws {
    if failNextAgentUpdate {
      failNextAgentUpdate = false
      throw APIError.forbidden
    }
    try await demo.setThreadAgent(artifactId: artifactId, thread: thread, agentKey: agentKey, removed: removed)
  }
}
