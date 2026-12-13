import Testing
import Foundation
@testable import OpenArtifactsCore

/// Demo data whose writes can fail, and whose inbox can be replaced, for the
/// #4496 review fixes.
actor FlakySource: StudioDataSource {
  let demo = DemoDataSource.withMemoAsk(now: Date(timeIntervalSince1970: 1_800_000_000))
  var failWrites = false
  var inboxOverride: InboxResponse?
  var lastQuery: String?
  var failInbox = false

  func setFailInbox(_ v: Bool) { failInbox = v }

  func setFailWrites(_ v: Bool) { failWrites = v }
  func setInbox(_ v: InboxResponse?) { inboxOverride = v }

  func inbox() async throws -> InboxResponse {
    if failInbox { throw APIError.networkError("offline") }
    if let inboxOverride { return inboxOverride }
    return try await demo.inbox()
  }
  func snoozeInboxItem(id: String) async throws {
    if failWrites { throw APIError.serverError(500) }
    try await demo.snoozeInboxItem(id: id)
  }
  func markInboxDone(ids: [String]) async throws {
    if failWrites { throw APIError.serverError(500) }
    try await demo.markInboxDone(ids: ids)
  }
  func recentArtifacts(query: String?, format: String?, cursor: String? = nil, sort: ArtifactSort = .updated) async throws -> ArtifactListPage {
    lastQuery = query
    return try await demo.recentArtifacts(query: query, format: format, sort: sort)
  }
  func topFolders() async throws -> FolderListPage { try await demo.topFolders() }
  func folderChildren(id: String, cursor: String? = nil, sort: ArtifactSort = .updated) async throws -> FolderChildren {
    try await demo.folderChildren(id: id, sort: sort)
  }
  func artifact(id: String) async throws -> ArtifactSummary { try await demo.artifact(id: id) }
  func readerSource(artifactId: String) async throws -> ReaderSource { try await demo.readerSource(artifactId: artifactId) }
  func comments(artifactId: String) async throws -> CommentList {
    let list = try await demo.comments(artifactId: artifactId)
    guard artifactId == "a-q4-memo" else { return list }
    // Make the memo ask one the viewer only weighs in on.
    return CommentList(threads: list.threads.map { t in
      CommentThread(id: t.id, status: t.status, createdAt: t.createdAt, comments: t.comments.map { c in
        guard let a = c.ask else { return c }
        return Comment(id: c.id, body: c.body, author: c.author, createdAt: c.createdAt, ask: CommentAsk(
          question: a.question, options: a.options, recommended: a.recommended, role: "weigh",
          answer: a.answer, withdrawn: a.withdrawn
        ))
      })
    }, open: list.open)
  }
  func answerAsk(artifactId: String, threadId: String, commentId: String, optionId: String) async throws {
    if failWrites { throw APIError.forbidden }
    try await demo.answerAsk(artifactId: artifactId, threadId: threadId, commentId: commentId, optionId: optionId)
  }
  func reply(artifactId: String, threadId: String, body: String) async throws {}
  func addNote(artifactId: String, body: String) async throws {}
}

@Suite("#4496 review fixes")
@MainActor
struct ReviewFixTests {
  @Test("badge does not double-count an answer after refresh drops the ask")
  func badgeAfterRefresh() async throws {
    let source = FlakySource()
    let m = InboxModel(source: source)
    await m.load()
    m.pick(itemId: "ask:c-dor-ask", optionId: "ready")
    #expect(await m.sendAnswer(itemId: "ask:c-dor-ask"))
    #expect(m.badgeCount == 2)

    // The server now leaves the answered ask out and counts 2.
    let before = try await source.demo.inbox()
    await source.setInbox(InboxResponse(
      needsYou: before.needsYou.filter { $0.id != "ask:c-dor-ask" }, later: [], updates: before.updates,
      cursor: nil, counts: InboxCounts(needsYou: 2, unreadUpdates: 2)
    ))
    await m.load()
    #expect(m.badgeCount == 2)
    #expect(m.answered.isEmpty)
  }

  @Test("badge still counts an answer the server has not caught up with")
  func badgeBeforeServerCatchesUp() async {
    let m = InboxModel(source: FlakySource())
    await m.load()
    m.pick(itemId: "ask:c-dor-ask", optionId: "ready")
    await m.sendAnswer(itemId: "ask:c-dor-ask")
    await m.load()
    #expect(m.badgeCount == 2)
  }

  @Test("only the decider answers inline")
  func decideGate() async {
    let m = InboxModel(source: FlakySource())
    await m.load()
    #expect(m.canAnswerInline(itemId: "ask:c-dor-ask"))
    #expect(!m.canAnswerInline(itemId: "ask:c-memo-ask"))
    m.pick(itemId: "ask:c-memo-ask", optionId: "lock")
    #expect(await m.sendAnswer(itemId: "ask:c-memo-ask") == false)
    #expect(m.answered["ask:c-memo-ask"] == nil)
  }

  @Test("a failed answer shows a banner and keeps the list")
  func failedAnswer() async {
    let source = FlakySource()
    let m = InboxModel(source: source)
    await m.load()
    await source.setFailWrites(true)
    m.pick(itemId: "ask:c-dor-ask", optionId: "ready")
    #expect(await m.sendAnswer(itemId: "ask:c-dor-ask") == false)
    #expect(m.state == .loaded)
    #expect(m.actionError?.hasPrefix("Your answer wasn't sent.") == true)
    #expect(m.needsYou.count == 3)
  }

  @Test("Done persists on refresh and cold launch even if the server returns read history")
  func doneAfterRelaunch() async throws {
    let source = FlakySource()
    let model = InboxModel(source: source)
    await model.load()
    let original = try await source.inbox()
    let reply = try #require(model.updates.first)
    let decision = try #require(model.decisions.first)
    await model.markDone(reply)
    await model.markDone(decision)
    let history = original.updates.map { item -> InboxItem in
      guard item.id == reply.id || item.id == decision.id else { return item }
      return InboxItem(id: item.id, level: item.level, kind: item.kind, artifact: item.artifact,
                       actor: item.actor, text: item.text, href: item.href, createdAt: item.createdAt,
                       readAt: "2026-12-13T01:00:00Z")
    }
    await source.setInbox(InboxResponse(needsYou: original.needsYou, later: [], updates: history,
                                        cursor: nil, counts: InboxCounts(needsYou: 3, unreadUpdates: 1)))
    for inbox in [model, InboxModel(source: source)] {
      await inbox.load()
      #expect(inbox.updates.map(\.kind) == ["share"])
      #expect(inbox.decisions.isEmpty)
      #expect(inbox.badgeCount == 3)
    }
  }

  @Test("failed snooze and done put the item back where it was")
  func rollback() async {
    let source = FlakySource()
    let m = InboxModel(source: source)
    await m.load()
    await source.setFailWrites(true)
    let order = m.needsYou.map(\.id)
    await m.snooze(m.needsYou[1])
    #expect(m.needsYou.map(\.id) == order)
    #expect(m.needsYouCount == 3)
    #expect(m.actionError?.hasPrefix("Couldn't snooze that.") == true)
    m.actionError = nil
    await m.markDone(m.updates[0])
    #expect(m.updates.count == 2)
    #expect(m.actionError?.hasPrefix("Couldn't mark that done.") == true)
  }

  @Test("a failed refresh with items on screen is a banner, not a blank page")
  func refreshFails() async {
    let source = FlakySource()
    let m = InboxModel(source: source)
    await source.setFailInbox(true)
    await m.load()
    #expect(m.state == .failed("Can't reach your workspace. Check your connection."))
    await source.setFailInbox(false)
    await m.load()
    await source.setFailInbox(true)
    await m.load()
    #expect(m.state == .loaded)
    #expect(m.needsYou.count == 3)
    #expect(m.actionError == "Couldn't refresh. Can't reach your workspace. Check your connection.")
  }

  @Test("pull to refresh keeps the active search")
  func libraryKeepsQuery() async {
    let source = FlakySource()
    let m = LibraryModel(source: source)
    m.query = "  roi "
    await m.load()
    #expect(await source.lastQuery == "roi")
    #expect(m.recent.map(\.title) == ["ROI Calculator"])
    m.query = ""
    await m.load()
    #expect(await source.lastQuery == nil)
  }
}
