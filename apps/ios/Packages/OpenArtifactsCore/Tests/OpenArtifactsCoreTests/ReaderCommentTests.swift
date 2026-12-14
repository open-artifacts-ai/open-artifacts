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
}
