import Foundation
import Testing
@testable import OpenArtifactsCore

@Suite("Native reader")
struct ReaderCommentTests {
  let api = StudioAPITests()
  let quote = ReaderQuote(exact: "Net retention", prefix: "📈 ", suffix: " reached", version: 4)!

  @Test func quoteBounds() {
    for invalid in ["", "  \n", "a\0b", String(repeating: "🌊", count: 501)] {
      #expect(ReaderQuote(exact: invalid, prefix: "", suffix: "", version: 1) == nil)
    }
    #expect(ReaderQuote(exact: "A", prefix: "", suffix: "", version: 0) == nil)
    #expect(ReaderQuote(exact: "A", prefix: String(repeating: "a", count: 65), suffix: "", version: 1) == nil)
    #expect(ThreadAnchor(quote).quote == quote)
  }

  @Test func editedRecipients() {
    var draft = CommentDraft("👋 mail@example.com")
    #expect(draft.query == nil)
    draft.update(draft.text + " @de")
    #expect(draft.query == "de")
    draft.insert(MentionTarget(name: "Design", key: "role:design"))
    draft.insert(MentionTarget(name: "Design", userID: "u2"))
    draft.update("Hello " + draft.text)
    #expect(draft.recipients.map(\.id) == ["role:design", "person:u2"])
    draft.replace(draft.tokens[0].range, with: "@Design")
    #expect(draft.recipients.map(\.id) == ["person:u2"])
    draft.update(draft.text + "please review")
    #expect((draft.text as NSString).substring(with: draft.tokens[0].range) == "@Design")
    draft.update("No mentions now")
    #expect(draft.recipients.isEmpty)
  }

  @Test func eligibleOnly() async throws {
    let t = MockHTTPTransport()
    let path = "/api/v1/artifacts/a"
    let roster: [[String: Any]] = [
      ["key":"role:design", "name":"Design", "machine":"studio", "product":"Codex",
       "animal":["id":"rabbit","color":2], "online":true],
      ["key":"hidden", "name":"Blocked", "askState":"off", "online":false],
      ["key":"agent:b", "name":"Beta", "online":false]
    ]
    let members: [[String: Any]] = [
      ["name":"Maya","id":"u","canRead":true], ["name":"Guest","id":"g","canRead":false],
      ["name":"Pending","id":"p","invited":true], ["name":"Missing"]
    ]
    t.respond(to: path + "/agents", with: .init(json: roster))
    t.respond(to: path + "/mention-candidates", with: .init(json: ["items":members]))
    let client = try await api.client(t)
    let list = try await client.directory(artifactId: "a", query: "", thread: "thread1")
    #expect(list.map(\.id) == ["role:design", "agent:b", "person:u"])
    #expect(list.first?.animal?.id == "rabbit")
    #expect(list.first?.machine == "studio")
    #expect(list[1].online == false)
    let people = try #require(t.requests.first { $0.method == "POST" })
    #expect(api.body(people)["threadId"] as? String == "thread1")
    let matches = try await client.directory(artifactId: "a", query: "DES", thread: "thread1")
    #expect(matches.compactMap(\.key) == ["role:design"])
  }

  @Test func postsAndReplies() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: ["id":"t"]))
    t.enqueue(.init(json: ["id":"r"]))
    let client = try await api.client(t)
    var draft = CommentDraft("👋 @de")
    draft.insert(MentionTarget(name: "Design", key: "role:design"))
    draft.insert(MentionTarget(name: "Maya", userID: "u"))
    try await client.submit(artifactId: "a", draft: draft, quote: quote, thread: nil)
    try await client.submit(artifactId: "a", draft: draft, quote: quote, thread: "t")
    let first = api.body(t.requests[0])
    let anchor = try #require(first["anchor"] as? [String:Any])
    #expect(anchor["kind"] as? String == "text")
    #expect(anchor["version"] as? Int == 4)
    #expect(anchor["prefix"] as? String == "📈 ")
    #expect(anchor["suffix"] as? String == " reached")
    #expect(anchor["exact"] as? String == "Net retention")
    for request in t.requests {
      #expect(request.method == "POST")
      #expect(request.headers["Cookie"] != nil && request.headers["Authorization"] == nil)
      #expect(api.body(request)["mentions"] as? [[String:String]] == [["key":"role:design"]])
      #expect(api.body(request)["people"] as? [String] == ["u"])
    }
    #expect(t.requests[1].url.path == "/api/v1/artifacts/a/comments/t/replies")
    #expect(api.body(t.requests[1])["anchor"] == nil)
  }

  @MainActor @Test func rollbackAndRetry() async throws {
    let t = MockHTTPTransport()
    let row: [String:Any] = ["id":"t", "status":"open", "createdAt":"2026-01-01", "comments":[]]
    t.enqueue(.init(json: ["threads":[row], "open":1, "truncated":false] as [String:Any]))
    t.enqueue(.init(json: ["error":"forbidden"], statusCode: 403))
    t.enqueue(.init(json: row.merging(["status":"resolved"]) { _, new in new }))
    t.enqueue(.init(json: row))
    t.enqueue(.init(json: ["error":"offline"], statusCode: 503))
    let reader = ReaderModel(artifactId: "a", title: "Test", version: 1, source: try await api.client(t))
    await reader.loadComments()
    let thread = try #require(reader.threads.first)
    await reader.toggleResolved(thread)
    #expect(reader.threads == [thread])
    #expect(reader.actionError != nil)
    await reader.toggleResolved(thread)
    #expect(reader.threads.first?.status == "resolved")
    #expect(reader.actionError == nil)
    await reader.toggleResolved(reader.threads[0])
    #expect(reader.threads.first?.status == "open")
    #expect(t.requests[3].method == "PATCH")
    #expect(api.body(t.requests[3])["status"] as? String == "open")
    let sent = await reader.post(CommentDraft("Try me"), quote: quote, replyTo: nil)
    #expect(!sent && !reader.sending)
    #expect(reader.actionError != nil)
  }

  @MainActor @Test func committedReplyStaysInThread() async throws {
    let t = MockHTTPTransport()
    let row: [String:Any] = ["id":"t", "status":"open", "createdAt":"2026-01-01", "comments":[]]
    let reply: [String:Any] = ["id":"r", "body":"Accepted", "createdAt":"2026-01-02",
                               "author":["kind":"user", "name":"Maya"]]
    t.enqueue(.init(json: ["threads":[row], "open":1, "truncated":false] as [String:Any]))
    t.enqueue(.init(json: reply, statusCode: 201))
    let reader = ReaderModel(artifactId: "a", title: "Test", version: 1, source: try await api.client(t))
    await reader.loadComments()
    let sent = await reader.post(CommentDraft("Accepted"), quote: quote, replyTo: "t")
    #expect(sent)
    #expect(reader.threads.count == 1)
    #expect(reader.threads.first?.comments.map(\.id) == ["r"])
    #expect(t.requests.count == 2)
  }

  @Test func rollout() async throws {
    let t = MockHTTPTransport()
    let me: [String:Any] = [
      "user":["id":"a", "email":"a@example.org", "role":"member"],
      "instance":["name":"Test","defaultVisibility":"private","appUrl":"https://test.example.org",
                  "mcpUrl":"https://test.example.org/mcp","emailEnabled":true, "plan":"free"] as [String:Any]
    ]
    t.enqueue(.init(json: me))
    t.enqueue(.init(json: me.merging(["flags":["mobile.native_comments":true]]) { _, new in new }))
    t.enqueue(.init(json: ["error":"failed"], statusCode: 500))
    let client = try await api.client(t)
    #expect(await client.nativeCommentsEnabled() == false)
    #expect(await client.nativeCommentsEnabled())
    #expect(await client.nativeCommentsEnabled() == false)
  }

  @Test func voiceMentionUsesIdentityAndCompleteTokens() {
    var speech = DictationState()
    speech.begin(base: "@Designer")
    speech.permission(granted: true)
    speech.partial("Check the chart")
    let target = MentionTarget(name: "Design", key: "role:design")
    var draft = CommentDraft()
    speech.mention(target, in: &draft)
    speech.mention(target, in: &draft)
    #expect(speech.text == "@Design @Designer Check the chart")
    speech.partial("Check the chart again")
    draft.update(speech.text)
    #expect(draft.recipients.map(\.id) == ["role:design"])
    #expect(draft.tokens.count == 1)
    speech.mention("Des")
    #expect(speech.text.hasPrefix("@Des @Design "))
  }

  @MainActor @Test func failedAnswerKeepsLoadedComments() async throws {
    let t = MockHTTPTransport()
    let thread = CommentThread(id: "t", createdAt: "now", comments: [
      Comment(id: "c", body: "", author: .init(kind: .agent, name: "Design"), createdAt: "now",
              ask: .init(question: "Proceed?", options: [.init(id: "yes", label: "Yes")], role: "decide"))
    ])
    t.enqueue(.init(data: try JSONEncoder().encode(CommentList(threads: [thread], open: 1))))
    t.enqueue(.init(json: ["error":"forbidden"], statusCode: 403))
    let reader = ReaderModel(artifactId: "a", title: "Test", version: 1, source: try await api.client(t))
    await reader.loadComments()
    let card = try #require(reader.openAsks.first)
    let answered = await reader.answer(card, optionId: "yes")
    #expect(!answered)
    #expect(reader.commentsState == .loaded)
    #expect(reader.actionError != nil)
    #expect(reader.openAsks == [card])
  }

  @Test func notifyPageAgentOptOutEncoding() async throws {
    let t = MockHTTPTransport()
    for _ in 0..<11 { t.enqueue(.init(json: ["id": "ok"])) }
    let client = try await api.client(t)

    // 1. New thread with unticked page agent encodes notifyPageAgent: false.
    var unticked = CommentDraft("Plain comment", notifyPageAgent: false)
    try await client.submit(artifactId: "a", draft: unticked, quote: nil, thread: nil)
    #expect(api.body(t.requests[0])["notifyPageAgent"] as? Bool == false)

    // 2. Default ticked page agent omits notifyPageAgent.
    try await client.submit(artifactId: "a", draft: CommentDraft("Default comment"), quote: nil, thread: nil)
    #expect(api.body(t.requests[1])["notifyPageAgent"] == nil)

    // 3. Explicit notifyPageAgent: false parameter encodes notifyPageAgent: false.
    try await client.submit(artifactId: "a", draft: CommentDraft("Param opt-out"), quote: quote, thread: nil,
                            notifyPageAgent: false)
    #expect(api.body(t.requests[2])["notifyPageAgent"] as? Bool == false)

    // 4. Explicit notifyPageAgent: true overrides draft opt-out and omits the field.
    try await client.submit(artifactId: "a", draft: unticked, quote: nil, thread: nil, notifyPageAgent: true)
    #expect(api.body(t.requests[3])["notifyPageAgent"] == nil)

    // 5. Unticked page agent with an @-mentioned agent omits notifyPageAgent (matching notifyChip.tsx).
    unticked.update("Plain comment @de")
    unticked.insert(MentionTarget(name: "Design", key: "role:design"))
    try await client.submit(artifactId: "a", draft: unticked, quote: nil, thread: nil)
    #expect(api.body(t.requests[4])["notifyPageAgent"] == nil)
    #expect(api.body(t.requests[4])["mentions"] as? [[String: String]] == [["key": "role:design"]])

    // 6. Unticked page agent with only a person @-mention still encodes notifyPageAgent: false.
    var personOnly = CommentDraft("Check @ma", notifyPageAgent: false)
    personOnly.insert(MentionTarget(name: "Maya", userID: "u-maya"))
    try await client.submit(artifactId: "a", draft: personOnly, quote: nil, thread: nil)
    #expect(api.body(t.requests[5])["notifyPageAgent"] as? Bool == false)
    #expect(api.body(t.requests[5])["people"] as? [String] == ["u-maya"])

    // 7. Replies never send notifyPageAgent.
    try await client.submit(artifactId: "a", draft: CommentDraft("Reply", notifyPageAgent: false),
                            quote: nil, thread: "t1")
    #expect(t.requests[6].url.path == "/api/v1/artifacts/a/comments/t1/replies")
    #expect(api.body(t.requests[6])["notifyPageAgent"] == nil)

    // 8. Replies with explicit replyNotifyKeys encode notify array (empty opts out of Assistant).
    let quietReply = CommentDraft("Quiet reply", replyNotifyKeys: [])
    try await client.submit(artifactId: "a", draft: quietReply, quote: nil, thread: "t1")
    #expect(api.body(t.requests[7])["notify"] as? [[String: String]] == [])

    // 9-11. addNote encodes notifyPageAgent: false only when explicitly false.
    try await client.addNote(artifactId: "a", body: "Silent note", notifyPageAgent: false)
    #expect(api.body(t.requests[8])["notifyPageAgent"] as? Bool == false)
    try await client.addNote(artifactId: "a", body: "Loud note", notifyPageAgent: true)
    #expect(api.body(t.requests[9])["notifyPageAgent"] == nil)
    try await client.addNote(artifactId: "a", body: "Default note")
    #expect(api.body(t.requests[10])["notifyPageAgent"] == nil)
  }

  @Test func draftOptOutPreservedAcrossEditsAndResets() throws {
    var draft = CommentDraft("Draft note", notifyPageAgent: false)
    #expect(draft.resolvedNotifyPageAgent == false)

    draft.update("Draft note edited @de")
    #expect(draft.notifyPageAgent == false)
    #expect(draft.resolvedNotifyPageAgent == false)

    draft.insert(MentionTarget(name: "Design", key: "role:design"))
    #expect(draft.notifyPageAgent == false)
    #expect(draft.resolvedNotifyPageAgent == nil)

    draft.replace(draft.tokens[0].range, with: "")
    #expect(draft.notifyPageAgent == false)
    #expect(draft.resolvedNotifyPageAgent == false)

    // Codable round-trip preserves opt-out state (e.g. offline outbox).
    let encoded = try JSONEncoder().encode(draft)
    let decoded = try JSONDecoder().decode(CommentDraft.self, from: encoded)
    #expect(decoded == draft)
    #expect(decoded.notifyPageAgent == false)

    // Legacy persisted CommentDraft JSON without notifyPageAgent decodes as true.
    let baseData = try JSONEncoder().encode(CommentDraft("Old queued draft"))
    var baseDict = try #require(try JSONSerialization.jsonObject(with: baseData) as? [String: Any])
    baseDict.removeValue(forKey: "notifyPageAgent")
    baseDict.removeValue(forKey: "replyNotifyKeys")
    let legacyData = try JSONSerialization.data(withJSONObject: baseDict)
    let legacy = try JSONDecoder().decode(CommentDraft.self, from: legacyData)
    #expect(legacy.text == "Old queued draft")
    #expect(legacy.notifyPageAgent == true)

    draft.reset()
    #expect(draft.text.isEmpty)
    #expect(draft.tokens.isEmpty)
    #expect(draft.notifyPageAgent == true)
    #expect(draft.replyNotifyKeys == nil)
    #expect(draft.resolvedNotifyPageAgent == nil)
  }

  @MainActor @Test func readerModelSendDraftPreservesOptOutOnFailureAndResetsOnSuccess() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: ["error": "offline"], statusCode: 503))
    t.enqueue(.init(json: ["id": "t-note"], statusCode: 201))
    t.enqueue(.init(json: ["threads": [] as [Any], "open": 0, "truncated": false] as [String: Any]))
    let reader = ReaderModel(artifactId: "a", title: "Test", version: 1, source: try await api.client(t))

    reader.draft = "Quiet note"
    reader.notifyPageAgent = false
    let failed = await reader.sendDraft()
    #expect(!failed)
    #expect(reader.draft == "Quiet note")
    #expect(reader.notifyPageAgent == false)

    let sent = await reader.sendDraft()
    #expect(sent)
    #expect(reader.draft.isEmpty)
    #expect(reader.notifyPageAgent == true)
    #expect(api.body(t.requests[1])["notifyPageAgent"] as? Bool == false)
  }

  @Test func decodesHostedPageAgentAndThreadAgents() throws {
    let artifactJSON = """
    {
      "id": "a1", "title": "Memo", "format": "doc", "visibility": "private",
      "owner": { "id": "u1", "name": "Leo" }, "currentVersion": 2,
      "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-02T00:00:00Z",
      "pageAgent": {
        "key": "hosted:assistant", "name": "Assistant", "for": "Leo", "me": true, "hosted": true
      }
    }
    """
    let artifact = try JSONDecoder().decode(ArtifactSummary.self, from: Data(artifactJSON.utf8))
    let pageAgent = try #require(artifact.pageAgent)
    #expect(pageAgent.key == MentionTarget.hostedAssistantKey)
    #expect(pageAgent.name == "Assistant")
    #expect(pageAgent.hosted == true)
    #expect(pageAgent.isHostedAssistant)

    let threadJSON = """
    {
      "id": "t1", "status": "open", "createdAt": "2026-01-01T00:00:00Z", "comments": [],
      "agents": [
        { "key": "hosted:assistant", "name": "Assistant", "hosted": true, "canRemove": true, "canMute": true },
        { "key": "role:design", "name": "Design", "for": "Leo", "canRemove": true, "removed": true }
      ]
    }
    """
    let thread = try JSONDecoder().decode(CommentThread.self, from: Data(threadJSON.utf8))
    let agents = try #require(thread.agents)
    #expect(agents.count == 2)
    #expect(agents[0].isHostedAssistant)
    #expect(agents[0].isNotified)
    #expect(agents[0].canRemove)
    #expect(agents[0].canMute == true)
    #expect(agents[1].owner == "Leo")
    #expect(!agents[1].isNotified)
  }

  @MainActor @Test func threadAgentMuteRemoveAndRestore() async throws {
    let t = MockHTTPTransport()
    let row: [String: Any] = [
      "id": "t1", "status": "open", "createdAt": "2026-01-01", "comments": [] as [Any],
      "agents": [
        ["key": "hosted:assistant", "name": "Assistant", "hosted": true, "canRemove": true] as [String: Any],
      ],
    ]
    t.enqueue(.init(json: ["threads": [row], "open": 1, "truncated": false] as [String: Any]))
    t.enqueue(.init(json: ["error": "forbidden"], statusCode: 403))
    t.enqueue(.init(data: Data(), statusCode: 204))
    t.enqueue(.init(data: Data(), statusCode: 204))
    let reader = ReaderModel(artifactId: "a", title: "Test", version: 1, source: try await api.client(t))
    await reader.loadComments()

    let thread = try #require(reader.threads.first)
    #expect(thread.agents?.first?.isNotified == true)

    // Refusal rolls back optimistic removal and surfaces an error.
    let refused = await reader.setThreadAgent("hosted:assistant", in: thread, removed: true)
    #expect(!refused)
    #expect(reader.threads.first?.agents?.first?.isNotified == true)
    #expect(reader.actionError != nil)
    #expect(t.requests[1].method == "DELETE")
    #expect(t.requests[1].url.path == "/api/v1/artifacts/a/comments/t1/agents/hosted:assistant")
    #expect(t.requests[1].body == nil)

    // 204 commits removal.
    let removed = await reader.setThreadAgent("hosted:assistant", in: thread, removed: true)
    #expect(removed)
    #expect(reader.threads.first?.agents?.first?.removed == true)
    #expect(reader.threads.first?.agents?.first?.isNotified == false)
    #expect(reader.actionError == nil)

    // 204 restores agent via PUT.
    let updated = try #require(reader.threads.first)
    let restored = await reader.setThreadAgent("hosted:assistant", in: updated, removed: false)
    #expect(restored)
    #expect(reader.threads.first?.agents?.first?.removed == nil)
    #expect(reader.threads.first?.agents?.first?.isNotified == true)
    #expect(t.requests[3].method == "PUT")
    #expect(t.requests[3].url.path == "/api/v1/artifacts/a/comments/t1/agents/hosted:assistant")
    #expect(t.requests[3].body == nil)
  }

  @MainActor @Test func readerModelLoadsSummaryPageAgentAndDemoSubmitRespectsOptOut() async throws {
    let source = DemoDataSource(scenario: .nativeReader("m1-reader"))
    let reader = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: source)
    await reader.load()
    #expect(reader.pageAgent?.key == MentionTarget.hostedAssistantKey)
    #expect(reader.pageAgent?.name == "Assistant")

    let quiet = CommentDraft("Quiet demo note", notifyPageAgent: false)
    #expect(await reader.post(quiet, quote: nil, replyTo: nil))
    let quietThread = try #require(reader.threads.first)
    #expect(quietThread.agents?.isEmpty == true)

    let loud = CommentDraft("Loud demo note", notifyPageAgent: true)
    #expect(await reader.post(loud, quote: nil, replyTo: nil))
    let loudThread = try #require(reader.threads.first)
    #expect(loudThread.agents?.map(\.key) == [MentionTarget.hostedAssistantKey])
  }
}
