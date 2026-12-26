import Foundation
import Testing
@testable import OpenArtifactsCore

@Suite("M3 cached reading and queued sends")
@MainActor
struct ReaderWorkspaceTests {
  let fx = ActionFixture()

  private var ask: OpenArtifactsCore.Comment {
    Comment(id: "question", body: "Which figure?", author: Author(kind: .agent, name: "Design"),
            createdAt: "2026-12-15T10:11:12Z",
            ask: CommentAsk(question: "Which figure?", options: [AskOption(id: "one", label: "One"),
                                                                  AskOption(id: "two", label: "Two")], role: "decide"))
  }

  private func check(_ comment: OpenArtifactsCore.Comment? = nil, current: Int = 4, accepted: Bool = false,
                     status: String = "open") throws {
    fx.response(fx.me)
    var page = fx.page
    page["currentVersion"] = current
    fx.response(page)
    let rows = comment.map { [CommentThread(id: "thread", status: status, createdAt: "A", comments: [$0])] } ?? []
    let wire = try JSONEncoder().encode(CommentList(threads: rows, open: rows.count))
    fx.response(try JSONSerialization.jsonObject(with: wire), receipt: accepted)
  }

  private func queuedPick(_ workspace: ReaderWorkspace) async throws -> PendingAction {
    fx.drop()
    let posted = try await workspace.submit(page: "memo", version: 4, current: 4, thread: "thread",
                                            payload: .pick(ask, "two"))
    if posted != nil { Issue.record("An offline choice is not an approval") }
    return try #require(workspace.pending("memo").first)
  }

  private func checkEncryptedFiles() throws {
    let contents = try #require(FileManager.default.enumerator(at: fx.directory, includingPropertiesForKeys: nil))
    for case let file as URL in contents where !file.hasDirectoryPath {
      let bytes = try Data(contentsOf: file)
      for value in ["Confidential forecast", "Q4 Board Memo", "test@example.com", "__Host-oa_session"] {
        #expect(bytes.range(of: Data(value.utf8)) == nil)
      }
    }
  }

  @Test func coldStartAndExactVersionIsolation() async throws {
    defer { fx.clean() }
    let client = try await fx.client()
    let workspace = try await fx.workspace(client)
    let model = ReaderModel(artifactId: "memo", title: "", version: 4, source: client)
    model.attach(workspace)
    fx.response(fx.page)
    fx.response(["url": "https://content.example.com/view", "version": 4])
    await model.display(nil)
    await model.remember(document: "wrong layer", displayed: 2)
    #expect(workspace.recent.isEmpty)
    await model.remember(document: "<p>Confidential forecast</p>", displayed: 4)
    let copy = try #require(workspace.copy(of: "memo", version: 4))
    #expect(copy.page.can == nil)
    #expect(copy.page.pageAgent == nil)
    try checkEncryptedFiles()

    fx.drop()
    let cold = try await ReaderWorkspace.connect(client, storage: fx.storage)
    #expect(cold.offline)
    #expect(cold.recent.map(\.title) == ["Q4 Board Memo"])
    #expect(cold.copy(of: "memo", version: 4) == copy)
    #expect(cold.copy(of: "memo", version: 3) == nil)
    let reopened = ReaderModel(artifactId: "memo", title: "", version: 4, source: client)
    reopened.attach(cold)
    fx.drop()
    await reopened.load()
    #expect(reopened.saved == copy && reopened.offline && reopened.source == nil)
    fx.drop()
    await reopened.display(3)
    #expect(reopened.offline && reopened.version == 3 && reopened.saved == nil)
    fx.response(fx.me)
    fx.response([:], status: 403)
    await reopened.display(4)
    #expect(!reopened.offline && reopened.saved == nil && reopened.sourceError != nil)
    #expect(cold.recent.isEmpty)
    fx.response([:], status: 401)
    await #expect(throws: APIError.unauthorized) { try await ReaderWorkspace.connect(client, storage: fx.storage) }
    fx.drop()
    await #expect(throws: URLError.self) { try await ReaderWorkspace.connect(client, storage: fx.storage) }
  }

  @Test func switchKeepsDisplayedVersionAndRetriesExactTarget() async throws {
    defer { fx.clean() }
    let client = try await fx.client()
    let workspace = try await fx.workspace(client)
    let model = ReaderModel(artifactId: "memo", title: "", version: 0, source: client)
    model.attach(workspace)
    fx.response(fx.page)
    fx.response(["url": "https://content.example.com/view", "version": 4])
    await model.display(nil)
    let prior = try #require(model.source)
    model.draft = "Keep this draft"
    fx.response(fx.page)
    fx.response([:], status: 503)
    await model.display(3)
    #expect(model.source == prior && model.version == 4)
    #expect(model.versionError == "Couldn’t load v3. Still showing v4.")
    #expect(model.draft == "Keep this draft")
    fx.response(fx.page)
    fx.response(["url": "https://content.example.com/view", "version": 3])
    await model.retryVersion()
    #expect(model.version == 3 && model.earlier && model.versionError == nil)
    #expect(fx.requests.last?.url?.query == "v=3")
    fx.response([:], status: 500)
    await model.display(nil)
    #expect(model.version == 3 && model.versionError == "Couldn’t load the latest version.")
    fx.response([:], status: 404)
    await model.retryVersion()
    #expect(model.accessLost && model.title.isEmpty && model.source == nil && model.saved == nil)
    #expect(model.actions?.details == nil)
  }

  @Test func refusedReconnectHidesSavedLayerAndPendingWork() async throws {
    defer { fx.clean() }
    let client = try await fx.client()
    let workspace = try await fx.workspace(client)
    let model = ReaderModel(artifactId: "memo", title: "", version: 0, source: client)
    model.attach(workspace)
    fx.response(fx.page)
    fx.response(["url": "https://content.example.com/view", "version": 4])
    await model.display(nil)
    await model.remember(document: "Private page", displayed: 4)
    _ = try await queuedPick(workspace)
    fx.drop()
    await model.load()
    #expect(model.saved != nil && model.offline)
    fx.response([:], status: 401)
    await workspace.reconnect()
    #expect(model.accessLost && model.saved == nil)
    #expect(workspace.queue.isEmpty && workspace.saved.isEmpty && !workspace.features.readerActions)
    #expect(fx.requests.filter { $0.httpMethod == "POST" }.count == 1)
    fx.drop()
    await #expect(throws: URLError.self) { try await ReaderWorkspace.connect(client, storage: fx.storage) }
  }

  @Test func flagOffDuringReconnectForgetsCachedLayer() async throws {
    defer { fx.clean() }
    let client = try await fx.client()
    let workspace = try await fx.workspace(client)
    _ = try await queuedPick(workspace)
    let page = try JSONDecoder().decode(ArtifactSummary.self, from: APIClient.json(fx.page))
    await workspace.save(page: page, version: 4, document: "Private layer")
    workspace.disconnected()
    fx.response(APIClientTests().meJSON)
    await workspace.reconnect()
    #expect(!workspace.offline && !workspace.features.readerActions)
    #expect(workspace.recent.isEmpty && workspace.pending("memo").isEmpty)
    #expect(fx.requests.filter { $0.httpMethod == "POST" }.count == 1)
    fx.drop()
    await #expect(throws: URLError.self) { try await ReaderWorkspace.connect(client, storage: fx.storage) }
  }

  @Test func boundedCacheDoesNotEvictDrafts() async throws {
    defer { fx.clean() }
    let client = try await fx.client()
    let workspace = try await fx.workspace(client)
    let pending = try await queuedPick(workspace)
    let page = try JSONDecoder().decode(ArtifactSummary.self, from: APIClient.json(fx.page))
    for n in 1...4 {
      await workspace.save(page: page, version: n, document: String(repeating: "x", count: n))
    }
    await workspace.save(page: page, version: 1, document: String(repeating: "x", count: ReaderStorage.maxDocumentBytes + 1))
    #expect(workspace.copy(of: "memo", version: 1)?.document == "x")
    #expect(workspace.recent.map(\.currentVersion) == [4])
    await workspace.forget("memo")
    #expect(workspace.saved.isEmpty)
    let next = try await fx.workspace(client)
    #expect(next.queue == [pending])
    #expect(await next.discard(pending))
    #expect(try await fx.workspace(client).queue.isEmpty)
  }

  @Test func sessionReplacementAndFlagRevocationDoNotReplay() async throws {
    defer { fx.clean() }
    let client = try await fx.client()
    let workspace = try await fx.workspace(client)
    _ = try await queuedPick(workspace)
    var other = fx.me
    other["user"] = ["id": "u-other", "name": "Other", "email": "other@example.com", "role": "member"]
    fx.response(other)
    let switched = try await ReaderWorkspace.connect(client, storage: fx.storage)
    #expect(switched.queue.isEmpty && switched.saved.isEmpty)
    fx.response(other)
    await workspace.reconnect()
    #expect(fx.requests.filter { $0.httpMethod == "POST" }.count == 1)
    fx.response(APIClientTests().meJSON)
    let off = try await ReaderWorkspace.connect(client, storage: fx.storage)
    #expect(off.saved.isEmpty && off.queue.isEmpty && !off.features.readerActions)
    fx.drop()
    await #expect(throws: URLError.self) { try await ReaderWorkspace.connect(client, storage: fx.storage) }
    try await fx.credentials.delete(for: fx.address.origin)
    await #expect(throws: APIError.unauthorized) { try await ReaderWorkspace.connect(client, storage: fx.storage) }
  }

  @Test func mentionDraftPersistsAndRetriesSameIDOnce() async throws {
    defer { fx.clean() }
    let client = try await fx.client()
    let workspace = try await fx.workspace(client)
    var draft = CommentDraft("Please check @De")
    draft.insert(MentionTarget(name: "Design", key: "role:design"))
    fx.drop(.networkConnectionLost)
    _ = try await workspace.submit(page: "memo", version: 4, current: 4, thread: nil, payload: .comment(draft, nil))
    let pending = try #require(workspace.queue.first)
    let next = try await fx.workspace(client)
    #expect(next.queue == [pending])
    #expect(next.queue.first?.payload == .comment(draft, nil))
    try check(current: 5)
    fx.response(["id": "confirmed"])
    await next.reconnect()
    await next.reconnect()
    #expect(next.queue.isEmpty)
    let posts = fx.requests.filter { $0.httpMethod == "POST" }
    #expect(posts.count == 2)
    #expect(posts.first?.httpBody == posts.last?.httpBody)
    #expect(posts.allSatisfy { $0.value(forHTTPHeaderField: "X-OA-Mobile-Request") == pending.id.uuidString })
    #expect(fx.body()["mentions"] as? [[String: String]] == [["key": "role:design"]])
    #expect(fx.body()["anchor"] as? [String: String] == ["kind": "note"])
  }

  @Test func staleQuoteAndMissingThreadRequireExplicitEdits() async throws {
    defer { fx.clean() }
    let client = try await fx.client()
    let workspace = try await fx.workspace(client)
    let quote = ReaderQuote(exact: "Revenue", prefix: "", suffix: " grew.", version: 4)!
    let payload = PendingAction.Payload.comment(CommentDraft("Recheck this."), quote)
    fx.drop()
    _ = try await workspace.submit(page: "memo", version: 4, current: 4, thread: nil, payload: payload)
    try check(current: 5)
    await workspace.reconnect()
    #expect(workspace.queue.first?.state == .staleQuote)
    #expect(workspace.queue.first?.payload == payload)
    fx.drop()
    _ = try await workspace.submit(page: "memo", version: 4, current: 4, thread: "thread", payload: payload)
    try check(current: 5)
    await workspace.reconnect()
    #expect(workspace.queue.last?.state == .missingThread)
    #expect(fx.requests.filter { $0.httpMethod == "POST" }.count == 2)
  }

  @Test func receiptSurvivesClosedOrRemovedDecision() async throws {
    defer { fx.clean() }
    let client = try await fx.client()
    let workspace = try await fx.workspace(client)
    let item = try await queuedPick(workspace)
    try check(accepted: true)
    await workspace.reconnect()
    #expect(workspace.queue.isEmpty)
    #expect(fx.requests.last?.value(forHTTPHeaderField: "X-OA-Mobile-Request") == item.id.uuidString)
    let target = try #require(fx.requests.last?.url)
    #expect(URLComponents(url: target, resolvingAgainstBaseURL: false)?.queryItems?
      .contains(URLQueryItem(name: "mobileThread", value: "thread")) == true)
    #expect(fx.requests.filter { $0.httpMethod == "POST" }.count == 1)
  }

  @Test func changedDecisionIsNeverSent() async throws {
    defer { fx.clean() }
    let client = try await fx.client()
    let workspace = try await fx.workspace(client)
    let item = try await queuedPick(workspace)
    let changed = Comment(id: ask.id, body: ask.body, author: ask.author, createdAt: ask.createdAt,
                          ask: CommentAsk(question: "Replace figures?", options: ask.ask!.options, role: "decide"))
    try check(changed)
    await workspace.reconnect()
    let conflict = try #require(workspace.queue.first)
    #expect(conflict.state == .conflict("This ask changed. Your choice was not sent."))
    #expect(conflict.payload == item.payload)
    fx.response(fx.me)
    await workspace.reconnect(retry: conflict)
    #expect(fx.requests.filter { $0.httpMethod == "POST" }.count == 1)
  }

  @Test func cancellationAndRevalidatedChoice() async throws {
    defer { fx.clean() }
    let client = try await fx.client()
    let workspace = try await fx.workspace(client)
    let canceled = try await queuedPick(workspace)
    #expect(await workspace.discard(canceled))
    await workspace.reconnect()
    let live = try await queuedPick(workspace)
    try check(ask)
    fx.response(["confirmed": true])
    await workspace.reconnect()
    #expect(workspace.queue.isEmpty)
    #expect(fx.requests.last?.value(forHTTPHeaderField: "X-OA-Mobile-Request") == live.id.uuidString)
    #expect(fx.body()["optionId"] as? String == "two")
    #expect(fx.requests.filter { $0.httpMethod == "POST" }.count == 3)
  }

  @Test func sensitiveAndReservedAsksCannotBeQueuedOffline() throws {
    let decoder = JSONDecoder()
    func decodeComment(_ askJSON: String) throws -> OpenArtifactsCore.Comment {
      let ask = try decoder.decode(CommentAsk.self, from: Data(askJSON.utf8))
      return Comment(id: "q-sens", body: "", author: Author(kind: .agent, name: "Design"),
                     createdAt: "2026-12-21T09:00:00Z", ask: ask)
    }

    #expect(ask.canQueue)

    let connector = try decodeComment("""
      {"question":"Send email?","role":"decide","connectorApproval":{"tool":"gmail"},"options":[{"id":"yes","label":"Approve"}]}
      """)
    #expect(!connector.canQueue)

    let memory = try decodeComment("""
      {"question":"Remember preference?","role":"decide","memoryProposal":{"fact":"dark"},"options":[{"id":"yes","label":"Approve"}]}
      """)
    #expect(!memory.canQueue)

    let signing = try decodeComment("""
      {"question":"Send signing invites?","role":"decide","options":[{"id":"send_signing_invites_1","label":"Send"}]}
      """)
    #expect(!signing.canQueue)

    let folderMove = try decodeComment("""
      {"question":"Move folder?","role":"decide","options":[{"id":"confirm_folder_move_1","label":"Move"}]}
      """)
    #expect(!folderMove.canQueue)

    let memoryAlwaysOn = try decodeComment("""
      {"question":"Enable memory?","role":"decide","options":[{"id":"confirm_memory_always_on_1","label":"Enable"}]}
      """)
    #expect(!memoryAlwaysOn.canQueue)
  }
}
