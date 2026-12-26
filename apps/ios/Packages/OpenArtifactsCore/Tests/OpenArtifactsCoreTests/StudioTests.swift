import Testing
import Foundation
@testable import OpenArtifactsCore

@Suite("Slice 3 API endpoints")
struct StudioAPITests {
  func client(_ transport: MockHTTPTransport) async throws -> APIClient {
    let creds = InMemoryCredentialStore()
    let ws = try WorkspaceAddress(raw: "https://test.open-artifacts.app")
    try await creds.save(interactiveCredential(for: ws), for: ws.origin)
    return APIClient(workspace: ws, credentialStore: creds, transport: transport)
  }

  func body(_ r: MockHTTPTransport.RecordedRequest) -> [String: Any] {
    (try? JSONSerialization.jsonObject(with: r.body ?? Data())) as? [String: Any] ?? [:]
  }

  @Test("artifacts passes q, format and limit")
  func artifactsQuery() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: ["items": [] as [Any], "nextCursor": NSNull()]))
    let c = try await client(t)
    _ = try await c.artifacts(limit: 40, query: "memo", format: "doc")
    let q = URLComponents(url: t.requests[0].url, resolvingAgainstBaseURL: false)!.queryItems!
    #expect(q.contains(URLQueryItem(name: "q", value: "memo")))
    #expect(q.contains(URLQueryItem(name: "format", value: "doc")))
    #expect(q.contains(URLQueryItem(name: "limit", value: "40")))
  }

  @Test("decodes folder children with nextCursor and pinned")
  func folderChildren() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: [
      "folders": [["id": "f2", "name": "Sub", "parentId": "f1", "kind": "normal", "depth": 1,
                   "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z", "deletedAt": NSNull()]],
      "items": [["id": "a1", "title": "Memo", "description": NSNull(), "format": "doc", "visibility": "private",
                 "owner": ["id": "u1", "name": "Leo"], "currentVersion": 2, "createdAt": "2026-01-01T00:00:00Z",
                 "updatedAt": "2026-01-02T00:00:00Z", "deletedAt": NSNull(), "thumbnailUrl": NSNull(),
                 "pinned": true, "asksForYou": 2] as [String: Any]],
      "nextCursor": "next",
    ]))
    let c = try await client(t)
    let page = try await c.folderChildren(id: "f1", cursor: nil)
    #expect(t.requests[0].url.path == "/api/v1/folders/f1/children")
    #expect(page.folders.first?.name == "Sub")
    #expect(page.items.first?.pinned == true)
    #expect(page.items.first?.asksForYou == 2)
    #expect(page.nextCursor == "next")
  }

  @Test("content-url returns an HTTPS frame URL")
  func contentURL() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: ["url": "https://content.example/s/abc/__view", "expiresAt": NSNull(), "version": 3]))
    let c = try await client(t)
    let source = try await c.contentURL(artifactId: "a1")
    #expect(t.requests[0].url.path == "/api/v1/artifacts/a1/content-url")
    #expect(source.url == "https://content.example/s/abc/__view")
  }

  @Test("a personal token alone cannot open a private viewer")
  func rejectTokenOnlyReader() async throws {
    let t = MockHTTPTransport()
    let workspace = try WorkspaceAddress(raw: "acme")
    let creds = InMemoryCredentialStore()
    try await creds.save(OAuthCredential(accessToken: "pat"), for: workspace.origin)
    let c = APIClient(workspace: workspace, credentialStore: creds, transport: t)
    await #expect(throws: APIError.unauthorized) { try await c.readerSource(artifactId: "a1") }
    #expect(t.requests.isEmpty)
  }

  @Test("decodes comments with an open ask and recommendation")
  func comments() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: [
      "threads": [[
        "id": "t1", "anchor": ["kind": "note"], "version": 1, "status": "open", "resolvedBy": NSNull(),
        "resolvedAt": NSNull(), "createdAt": "2026-01-01T00:00:00Z",
        "comments": [[
          "id": "c1", "body": "", "author": ["kind": "agent", "name": "Product"],
          "createdAt": "2026-01-01T00:00:00Z", "editedAt": NSNull(), "typed": false,
          "can": ["edit": false, "delete": false],
          "ask": ["question": "Lock it?", "options": [["id": "lock", "label": "Lock"], ["id": "hold", "label": "Hold"]],
                  "recommended": ["optionId": "lock", "why": "Audited"], "to": [] as [Any], "role": "decide"],
        ] as [String: Any]],
      ] as [String: Any]],
      "open": 1, "truncated": false,
    ]))
    let c = try await client(t)
    let list = try await c.comments(artifactId: "a1")
    let ask = try #require(list.threads.first?.comments.first?.ask)
    #expect(ask.isOpen)
    #expect(ask.recommended?.optionId == "lock")
    #expect(Presentation.primaryOptionId(ask) == "lock")
  }

  @Test("answer posts optionId to the comment's answer route")
  func answer() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: ["ok": true]))
    let c = try await client(t)
    try await c.answerAsk(artifactId: "a1", threadId: "t1", commentId: "c1", optionId: "lock")
    let r = t.requests[0]
    #expect(r.method == "POST")
    #expect(r.url.path == "/api/v1/artifacts/a1/comments/t1/comments/c1/answer")
    #expect(body(r)["optionId"] as? String == "lock")
  }

  @Test("snooze posts until=hour to /later; done marks read by id")
  func snoozeAndDone() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: ["ok": true]))
    t.enqueue(.init(json: ["ok": true]))
    let c = try await client(t)
    try await c.snoozeInboxItem(id: "i1")
    try await c.markInboxDone(ids: ["i2"])
    #expect(t.requests[0].url.path == "/api/v1/me/inbox/i1/later")
    #expect(body(t.requests[0])["until"] as? String == "hour")
    #expect(t.requests[1].url.path == "/api/v1/me/inbox/read")
    #expect(body(t.requests[1])["ids"] as? [String] == ["i2"])
  }

  @Test("note posts a page-note anchor")
  func note() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: ["id": "t9"]))
    let c = try await client(t)
    try await c.addNote(artifactId: "a1", body: "Looks good")
    let b = body(t.requests[0])
    #expect(t.requests[0].url.path == "/api/v1/artifacts/a1/comments")
    #expect((b["anchor"] as? [String: Any])?["kind"] as? String == "note")
    #expect(b["body"] as? String == "Looks good")
  }

  @Test("ids with slashes or dot-dot are refused before any request")
  func badIds() async throws {
    let t = MockHTTPTransport()
    let c = try await client(t)
    await #expect(throws: APIError.self) { try await c.comments(artifactId: "../x") }
    await #expect(throws: APIError.self) { try await c.snoozeInboxItem(id: "a/b", until: "hour") }
    #expect(t.requests.isEmpty)
  }
}

@Suite("Presentation")
struct PresentationTests {
  let now = Date(timeIntervalSince1970: 1_800_000_000)
  func iso(_ minutesAgo: Double) -> String { DemoFixtures.iso(now.addingTimeInterval(-minutesAgo * 60)) }

  @Test("relative time buckets")
  func relative() {
    #expect(Presentation.relativeTime(iso(0.2), now: now) == "now")
    #expect(Presentation.relativeTime(iso(2), now: now) == "2m ago")
    #expect(Presentation.relativeTime(iso(180), now: now) == "3h ago")
    #expect(Presentation.relativeTime(iso(60 * 24 * 2), now: now) == "2d ago")
    #expect(Presentation.relativeTime(iso(60 * 24 * 21), now: now) == "3w ago")
    #expect(Presentation.relativeTime("2026-01-01T00:00:00.123Z", now: now) != "")
    #expect(Presentation.relativeTime("garbage", now: now) == "")
  }

  @Test("inbox pills: amber only for what needs an answer")
  func pills() {
    let fx = DemoFixtures(now: now).inbox
    #expect(Presentation.inboxPill(for: fx.needsYou[0]) == .init(text: "Needs your answer · Design", tone: .amber))
    #expect(Presentation.inboxPill(for: fx.needsYou[1]) == .init(text: "Mention · Product", tone: .neutral))
  }

  @Test("open asks never swipe away (#4433)")
  func swipe() {
    let fx = DemoFixtures(now: now).inbox
    #expect(!Presentation.allowsSwipeActions(fx.needsYou[0]))
    #expect(Presentation.allowsSwipeActions(fx.needsYou[1]))
  }

  @Test("thread id from inbox href")
  func href() {
    #expect(Presentation.threadId(fromHref: "/a/abc?thread=t%201") == "t 1")
    #expect(Presentation.threadId(fromHref: "/a/abc") == nil)
  }

  @Test("card body prefers the ask question, then a quoted excerpt")
  func body() {
    let fx = DemoFixtures(now: now).inbox
    #expect(Presentation.inboxBody(for: fx.needsYou[1], ask: nil)
      == "\u{201C}@leo updated the cohort table in Slide 4, ready for a quick skim.\u{201D}")
    #expect(Presentation.inboxBody(for: fx.updates[1], ask: nil) == "Product shared ROI Calculator with you")
  }

  @Test("library and reader labels")
  func labels() {
    let memo = DemoFixtures(now: now).artifacts[0]
    #expect(Presentation.artifactMeta(memo, now: now) == "Doc · 12m ago")
    // The DoR's four cards, in order.
    #expect(DemoFixtures(now: now).artifacts.map { Presentation.artifactMeta($0, now: now) }
      == ["Doc · 12m ago", "Page · 1h ago", "Slides · v4", "Page · 3h ago"])
    #expect(Presentation.formatLabel("html") == "Page")
    #expect(Presentation.formatLabel("widget") == "Widget")
    #expect(Presentation.versionLabel(4) == "v4 · Current")
    #expect(Presentation.asksForYouLabel(0) == nil)
    #expect(Presentation.asksForYouLabel(1) == "1 ask for you")
    #expect(Presentation.asksForYouLabel(2) == "2 asks for you")
    #expect(Presentation.commentsLabel(3) == "Comments (3)")
  }
}

@Suite("View models")
@MainActor
struct ModelTests {
  let now = Date(timeIntervalSince1970: 1_800_000_000)

  @Test("inbox splits segments and loads inline asks")
  func inboxLoad() async {
    let m = InboxModel(source: DemoDataSource.withMemoAsk(now: now))
    await m.load()
    #expect(m.state == .loaded)
    #expect(m.needsYou.count == 3)
    #expect(InboxModel.Segment.allCases == [.needsYou, .updates])
    m.segment = .updates
    #expect(m.visibleItems.map(\.kind) == ["reply", "share", "decision"])
    #expect(m.badgeCount == 3)
    #expect(m.asks["ask:c-dor-ask"]?.ask.options.count == 2)
    #expect(m.asks["ask:c-memo-ask"]?.commentId == "c-memo-ask")
    #expect(m.asks["i-memo-mention"] == nil)
  }

  @Test("send answer needs a pick, then answers and drops the badge")
  func inboxAnswer() async {
    let source = DemoDataSource(now: now)
    let m = InboxModel(source: source)
    await m.load()
    #expect(await m.sendAnswer(itemId: "ask:c-dor-ask") == false)
    m.pick(itemId: "ask:c-dor-ask", optionId: "ready")
    #expect(await m.sendAnswer(itemId: "ask:c-dor-ask"))
    #expect(m.answered["ask:c-dor-ask"] == "Ready to build: lock iOS DoR")
    #expect(m.badgeCount == 2)
    let answers = await source.answers
    #expect(answers.first?.optionId == "ready")
  }

  @Test("snooze and done skip open asks but clear mentions")
  func inboxSwipe() async {
    let m = InboxModel(source: DemoDataSource.withMemoAsk(now: now))
    await m.load()
    await m.markDone(m.needsYou[0])
    #expect(m.needsYou.count == 3)
    await m.snooze(m.needsYou[1])
    #expect(m.needsYou.map(\.id) == ["ask:c-dor-ask", "ask:c-memo-ask"])
    #expect(m.needsYouCount == 2)
  }

  @Test("library loads folders and filters by search")
  func library() async {
    let m = LibraryModel(source: DemoDataSource(now: now))
    await m.load()
    #expect(m.folders.map(\.name) == ["Open Artifacts", "Q4 Board", "Design"])
    #expect(m.recent.first?.pinned == true)
    m.query = "roi"
    await m.search()
    #expect(m.recent.map(\.title) == ["ROI Calculator"])
    m.query = "q4"
    #expect(m.visibleFolders.map(\.name) == ["Q4 Board"])
  }

  @Test("folder drill-in lists subfolders and pages")
  func folder() async {
    let source = DemoDataSource(now: now)
    let page = try! await source.topFolders()
    let m = FolderModel(folder: page.items[0], source: source)
    await m.load()
    #expect(m.subfolders.map(\.name) == ["iOS", "Desktop"])
    #expect(m.items.count == 2)
  }

  @Test("reader counts open threads, asks for you and decisions")
  func reader() async {
    let m = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: DemoDataSource(now: now))
    await m.load()
    #expect(m.commentCount == 3)
    #expect(m.askPillLabel == "1 ask for you")
    #expect(m.openAsks.count == 1)
    #expect(m.commentThreads.map(\.id) == ["t-memo-2"])
    #expect(m.decidedAsks.count == 1)
    if case .html(let html)? = m.source { #expect(html.contains("Q4 Board Memo")) } else { Issue.record("no source") }
  }

  @Test("answering in the sheet moves the ask to Decisions and hides the pill")
  func readerAnswer() async {
    let m = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: DemoDataSource(now: now))
    await m.load()
    let card = m.openAsks[0]
    #expect(await m.answer(card, optionId: "lock"))
    #expect(m.askPillLabel == nil)
    #expect(m.decidedAsks.count == 2)
  }

  @Test("draft posts a note and clears; blank drafts do nothing")
  func readerDraft() async {
    let m = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: DemoDataSource(now: now))
    await m.load()
    m.draft = "   "
    #expect(await m.sendDraft() == false)
    m.draft = "Ship it"
    #expect(await m.sendDraft())
    #expect(m.draft == "")
    #expect(m.commentCount == 4)
  }
}

@Suite("Reader summary")
@MainActor
struct ReaderSummaryTests {
  @Test("an inbox link without a version fills title and version from the artifact")
  func fillsVersion() async {
    let m = ReaderModel(artifactId: "a-q4-memo", title: "", version: 0, source: DemoDataSource())
    await m.load()
    #expect(m.title == "Q4 Board Memo")
    #expect(m.version == 4)
  }
}

extension StudioAPITests {
  @MainActor
  @Test("Two open asks in a thread keep distinct answers. Missing comments never borrow another Ask.")
  func exactAsk() async throws {
    let transport = MockHTTPTransport()
    let api = try await client(transport)
    let rows = (1...14).map { n in
      InboxItem(id: "ask:c\(n)", level: .needsYou, kind: "ask", artifact: .init(id: "a", title: "Test"),
                actor: nil, text: "", href: "/a/a?thread=topic", createdAt: "")
    }
    let inbox = InboxResponse(needsYou: rows, later: [], updates: [], cursor: nil,
                              counts: .init(needsYou: rows.count, unreadUpdates: 0))
    let comments = [1, 2, 14].map { n in
      Comment(id: "c\(n)", body: "", author: .init(kind: .agent, name: "Team"), createdAt: "",
              ask: .init(question: "Question \(n)", options: [.init(id: "pick\(n)", label: "Answer")], role: "decide"))
    }
    let list = CommentList(threads: [.init(id: "topic", createdAt: "", comments: comments)], open: 1)
    transport.enqueue(.init(data: try JSONEncoder().encode(inbox)))
    transport.enqueue(.init(data: try JSONEncoder().encode(list)))
    let model = InboxModel(source: api)
    await model.load()
    #expect(model.asks["ask:c1"]?.ask.question == "Question 1")
    #expect(model.asks["ask:c2"]?.commentId == "c2")
    #expect(model.asks["ask:c3"] == nil)
    transport.enqueue(.init(data: try JSONEncoder().encode(list)))
    await model.loadVisibleAsk(rows[13])
    #expect(model.asks["ask:c14"]?.commentId == "c14")
    model.pick(itemId: "ask:c1", optionId: "pick2")
    #expect(await model.sendAnswer(itemId: "ask:c1") == false)
    model.pick(itemId: "ask:c1", optionId: "pick1")
    transport.enqueue(.init(json: ["ok": true]))
    #expect(await model.sendAnswer(itemId: "ask:c1"))
    #expect(transport.requests.last?.url.path == "/api/v1/artifacts/a/comments/topic/comments/c1/answer")
    #expect(await model.sendAnswer(itemId: "ask:c1") == false)
  }

  @MainActor
  @Test("Voice reply retries in the original thread and an ordinary draft remains a page note")
  func replyDestination() async throws {
    let transport = MockHTTPTransport()
    let api = try await client(transport)
    let reader = ReaderModel(artifactId: "a", title: "Test", version: 1, source: api)
    reader.draft = "Try again"
    transport.enqueue(.init(data: Data(), statusCode: 403))
    #expect(await reader.sendDraft(replyTo: "topic") == false)
    #expect(reader.draft == "Try again")
    for _ in 0..<2 {
      transport.enqueue(.init(json: ["ok": true]))
      transport.enqueue(.init(data: try JSONEncoder().encode(CommentList(threads: [], open: 0))))
    }
    #expect(await reader.sendDraft(replyTo: "topic"))
    #expect(reader.draft.isEmpty)
    reader.draft = "Page note"
    #expect(await reader.sendDraft())
    let posts = transport.requests.filter { $0.method == "POST" }
    #expect(posts.map(\.url.path) == ["/api/v1/artifacts/a/comments/topic/replies",
                                      "/api/v1/artifacts/a/comments/topic/replies", "/api/v1/artifacts/a/comments"])
    #expect(body(posts[1])["body"] as? String == "Try again")
  }

  @MainActor
  @Test("Legacy voice draft preserves selected mention IDs across edits for both comments and replies")
  func sendDraftPreservesDuplicateNameMentionIdentitiesForCommentsAndReplies() async throws {
    let transport = MockHTTPTransport()
    let api = try await client(transport)
    let alexOne = Author(kind: .user, id: "u-alex-1", name: "Alex")
    let alexTwo = Author(kind: .user, id: "u-alex-2", name: "Alex")
    // On agent comments, `author.id` is the human owner ID the agent acts for, never an agent key.
    let design = Author(kind: .agent, id: "u-owner-leo", name: "Design", product: "Codex")
    let unlistedAgent = Author(kind: .agent, id: "u-owner-leo", name: "Unlisted")
    let commentList = CommentList(threads: [
      CommentThread(
        id: "topic",
        createdAt: "2026-12-26T00:00:00Z",
        comments: [
          Comment(id: "c1", body: "First", author: alexOne, createdAt: "2026-12-26T00:00:00Z"),
          Comment(id: "c2", body: "Second", author: alexTwo, createdAt: "2026-12-26T00:01:00Z"),
          Comment(id: "c3", body: "Agent", author: design, createdAt: "2026-12-26T00:02:00Z"),
          Comment(id: "c4", body: "Other", author: unlistedAgent, createdAt: "2026-12-26T00:03:00Z"),
        ],
        agents: [
          ThreadAgent(key: "role:design", name: "Design", product: "Codex", canRemove: true),
        ]
      )
    ], open: 1)
    transport.enqueue(.init(data: try JSONEncoder().encode(commentList)))

    let reader = ReaderModel(artifactId: "a", title: "Test", version: 1, source: api)
    await reader.loadComments()

    // Fallback targets keep both "Alex" members and offer a single Design target with its verified key,
    // never turning an agent comment's owner `author.id` into a mention key or user target.
    let targets = reader.mentionableTargets
    let alexTargets = targets.filter { $0.name == "Alex" }
    #expect(alexTargets.map(\.userID) == ["u-alex-1", "u-alex-2"])
    let designTargets = targets.filter { $0.name == "Design" }
    #expect(designTargets.count == 1)
    #expect(designTargets.first?.key == "role:design")
    let hasInvalidTarget = targets.contains {
      $0.key == "u-owner-leo" || $0.userID == "u-owner-leo" || $0.name == "Unlisted"
    }
    #expect(!hasInvalidTarget)
    let selectedAlex = try #require(alexTargets.first { $0.userID == "u-alex-2" })
    let designTarget = try #require(designTargets.first)

    // Dictate, tap the second "Alex" and Design, then edit text around the committed mentions.
    var dictation = DictationState()
    dictation.begin(base: "")
    dictation.permission(granted: true)
    dictation.partial("check slide 4")
    var draft = CommentDraft()
    draft.update(dictation.text)
    dictation.mention(selectedAlex, in: &draft)
    dictation.mention(designTarget, in: &draft)
    dictation.stop()
    draft.update(draft.text + " before noon")
    #expect(draft.recipients.map(\.id) == ["person:u-alex-2", "role:design"])

    for _ in 0..<2 {
      transport.enqueue(.init(json: ["ok": true]))
      transport.enqueue(.init(data: try JSONEncoder().encode(commentList)))
    }

    // New comment payload must include exact selected people ID and agent key.
    #expect(await reader.sendDraft(draft, replyTo: nil))
    // Reply payload must also include exact selected people ID and agent key.
    #expect(await reader.sendDraft(draft, replyTo: "topic"))

    let posts = transport.requests.filter { $0.method == "POST" }
    #expect(posts.map(\.url.path) == [
      "/api/v1/artifacts/a/comments",
      "/api/v1/artifacts/a/comments/topic/replies",
    ])
    for post in posts {
      let payload = body(post)
      #expect(payload["people"] as? [String] == ["u-alex-2"])
      let mentions = payload["mentions"] as? [[String: String]]
      #expect(mentions == [["key": "role:design"]])
      #expect((payload["body"] as? String)?.contains("before noon") == true)
    }
  }

  @MainActor
  @Test("InboxModel local filters match InboxQuery presets across mixed fixtures and inbox.later")
  func legacyInboxFiltersMatchInboxQueryPresets() async throws {
    let liveAgent = Author(kind: .agent, name: "Design")
    let awayAgent = Author(kind: .agent, name: "Product")
    let human = Author(kind: .user, id: "u-maya", name: "Maya")
    let page = ArtifactRef(id: "a-1", title: "Q4 Memo")

    let liveApprovalAsk = InboxItem(
      id: "ask:live-approval", level: .needsYou, kind: "ask", artifact: page, actor: liveAgent,
      text: "Approve headline ARR", href: "/a/a-1?thread=t1", createdAt: "2026-12-26T00:00:00Z",
      readAt: nil, urgency: "approval", agentState: "live"
    )
    let liveWaitingAsk = InboxItem(
      id: "ask:live-waiting", level: .needsYou, kind: "ask", artifact: page, actor: liveAgent,
      text: "Clarify scope", href: "/a/a-1?thread=t2", createdAt: "2026-12-26T00:01:00Z",
      readAt: nil, urgency: "waiting", agentState: "live"
    )
    let readApprovalAsk = InboxItem(
      id: "ask:read-approval", level: .needsYou, kind: "ask", artifact: page, actor: liveAgent,
      text: "Already seen approval", href: "/a/a-1?thread=t3", createdAt: "2026-12-26T00:02:00Z",
      readAt: "2026-12-26T00:03:00Z", urgency: "approval", agentState: "live"
    )
    let awayApprovalAsk = InboxItem(
      id: "ask:away-approval", level: .needsYou, kind: "ask", artifact: page, actor: awayAgent,
      text: "Away approval ask", href: "/a/a-1?thread=t4", createdAt: "2026-12-26T00:04:00Z",
      readAt: nil, urgency: "approval", agentState: "away"
    )
    let liveRequest = InboxItem(
      id: "req:live", level: .needsYou, kind: "request", artifact: page, actor: liveAgent,
      text: "Access request", href: "/a/a-1?thread=t5", createdAt: "2026-12-26T00:05:00Z",
      readAt: nil, urgency: "waiting", agentState: "live"
    )
    let awayRole = InboxItem(
      id: "role:away", level: .needsYou, kind: "role", artifact: page, actor: awayAgent,
      text: "Role assignment", href: "/a/a-1?thread=t6", createdAt: "2026-12-26T00:06:00Z",
      readAt: nil, urgency: "waiting", agentState: "away"
    )
    let liveMention = InboxItem(
      id: "m:live", level: .needsYou, kind: "mention", artifact: page, actor: liveAgent,
      text: "Live mention", href: "/a/a-1?thread=t7", createdAt: "2026-12-26T00:07:00Z",
      readAt: nil, agentState: "live"
    )
    // Items in inbox.later are snoozed even when the wire omits `snoozed: true`.
    let laterAsk = InboxItem(
      id: "ask:later", level: .needsYou, kind: "ask", artifact: page, actor: liveAgent,
      text: "Snoozed ask in later", href: "/a/a-1?thread=t8", createdAt: "2026-12-26T00:08:00Z",
      readAt: nil, urgency: "approval", agentState: "live"
    )
    let updateMention = InboxItem(
      id: "u:mention", level: .update, kind: "mention", artifact: page, actor: human,
      text: "Maya mentioned you", href: "/a/a-1?thread=t9", createdAt: "2026-12-26T00:09:00Z",
      readAt: nil
    )
    let updateReply = InboxItem(
      id: "u:reply", level: .update, kind: "reply", artifact: page, actor: liveAgent,
      text: "Design replied", href: "/a/a-1?thread=t10", createdAt: "2026-12-26T00:10:00Z",
      readAt: nil
    )

    let inbox = InboxResponse(
      needsYou: [liveApprovalAsk, liveWaitingAsk, readApprovalAsk, awayApprovalAsk, liveRequest, awayRole, liveMention],
      later: [laterAsk],
      updates: [updateMention, updateReply],
      cursor: nil,
      counts: InboxCounts(needsYou: 7, unreadUpdates: 2)
    )
    let source = DemoDataSource(now: Date(), scenario: .standard, inbox: inbox)
    let model = InboxModel(source: source)
    await model.load()

    // All active Needs you excludes inbox.later.
    #expect(model.filteredItems(chip: .all).map(\.id) == [
      "ask:live-approval", "ask:live-waiting", "ask:read-approval",
      "ask:away-approval", "req:live", "role:away", "m:live",
    ])
    // agent:live -> only items with agentState == "live" (excludes away agents).
    #expect(model.filteredItems(chip: .live).map(\.id) == [
      "ask:live-approval", "ask:live-waiting", "ask:read-approval", "req:live", "m:live",
    ])
    // type:ask agent:live -> only live asks (excludes away asks, requests, roles, mentions).
    #expect(model.filteredItems(chip: .blocking).map(\.id) == [
      "ask:live-approval", "ask:live-waiting", "ask:read-approval",
    ])
    // is:approval is:unread -> only unread items with urgency == "approval".
    #expect(model.filteredItems(chip: .approvals).map(\.id) == [
      "ask:live-approval", "ask:away-approval",
    ])
    // is:snoozed -> surfaces inbox.later items.
    #expect(model.filteredItems(chip: .snoozed).map(\.id) == ["ask:later"])

    // Snoozing a mention moves it out of active Needs you and into Snoozed.
    await model.snooze(liveMention)
    #expect(!model.filteredItems(chip: .all).contains(where: { $0.id == "m:live" }))
    #expect(model.filteredItems(chip: .snoozed).map(\.id) == ["m:live", "ask:later"])

    // Updates segment supports Unread, Mentions, Replies, and search text.
    model.segment = .updates
    #expect(model.filteredItems(chip: .unread).map(\.id) == ["u:mention", "u:reply"])
    #expect(model.filteredItems(chip: .mentions).map(\.id) == ["u:mention"])
    #expect(model.filteredItems(chip: .replies).map(\.id) == ["u:reply"])
    #expect(model.filteredItems(chip: .all, searchText: "maya").map(\.id) == ["u:mention"])
  }
}

@MainActor
@Suite("Library paging")
struct LibraryPagingTests {
  @Test("folder pages continue past an entire response of child folders")
  func folderPage() async throws {
    let t = MockHTTPTransport()
    let client = try await StudioAPITests().client(t)
    let demo = DemoDataSource()
    let folder = try #require(try await demo.topFolders().items.first)
    let page = try #require(try await demo.recentArtifacts(query: nil, format: nil).items.first)
    let first = FolderChildren(folders: [folder], items: [], nextCursor: "pages")
    let next = FolderChildren(folders: [], items: [page], nextCursor: nil)
    t.enqueue(.init(data: try JSONEncoder().encode(first)))
    t.enqueue(.init(data: try JSONEncoder().encode(next)))
    let model = FolderModel(folder: folder, source: client)
    await model.load()
    #expect(model.subfolders == [folder])
    #expect(model.items == [page])
    #expect(t.requests.last?.url.query?.contains("cursor=pages") == true)
  }

  @Test("folder search matches child names and page titles, filtering only pages by format")
  func folderSearch() async throws {
    let demo = DemoDataSource()
    let folder = try #require(try await demo.topFolders().items.first)
    let model = FolderModel(folder: folder, source: demo)
    await model.load()
    model.query = "  POLL "
    #expect(model.visibleItems.map(\.title) == ["Q3 Launch Poll"])
    #expect(model.visibleFolders.isEmpty)
    model.format = "pdf"
    #expect(model.visibleItems.isEmpty)
    model.query = "ios"
    #expect(model.visibleFolders.map(\.name) == ["iOS"])
    model.clearFilters()
    #expect(!model.isFiltering)
    #expect(model.visibleItems == model.items)
    #expect(model.visibleFolders == model.subfolders)
  }

  @Test("a match on the last page survives an intermediate failure and retry")
  func filteredPaging() async throws {
    let transport = MockHTTPTransport()
    let client = try await StudioAPITests().client(transport)
    let demo = DemoDataSource()
    let folder = try #require(try await demo.topFolders().items.first)
    let items = try await demo.recentArtifacts(query: nil, format: nil).items
    let first = FolderChildren(folders: [], items: [items[0]], nextCursor: "cursor1")
    let last = FolderChildren(folders: [], items: [items[1]], nextCursor: "cursor1")
    transport.enqueue(.init(data: try JSONEncoder().encode(first)))
    transport.enqueue(.init(json: [:], statusCode: 500))
    transport.enqueue(.init(data: try JSONEncoder().encode(first)))
    transport.enqueue(.init(data: try JSONEncoder().encode(last)))
    let model = FolderModel(folder: folder, source: client)
    model.query = "poll"
    model.format = "html"
    await model.load()
    guard case .failed = model.state else { Issue.record("Presented a false empty state"); return }
    await model.load()
    #expect(model.state == .loaded)
    #expect(model.visibleItems.map(\.title) == ["Q3 Launch Poll"])
    #expect(model.nextCursor == nil)
    #expect(transport.requests.count == 4)
    model.clearFilters()
    #expect(model.visibleItems.count == 2)
  }

  @Test("a disabled folders flag leaves the Library usable")
  func noFolders() async throws {
    let t = MockHTTPTransport()
    t.enqueue(.init(json: [:], statusCode: 404))
    let client = try await StudioAPITests().client(t)
    #expect(try await client.topFolders().items.isEmpty)
  }

  @Test("paging keeps the submitted query and format, removes duplicates and stops repeated cursors")
  func more() async throws {
    let t = MockHTTPTransport()
    let client = try await StudioAPITests().client(t)
    let demo = DemoDataSource()
    let items = try await demo.recentArtifacts(query: nil, format: nil).items
    for part in [Array(items.prefix(1)), items] {
      t.enqueue(.init(data: try JSONEncoder().encode(ArtifactListPage(items: part, nextCursor: "same"))))
    }
    let model = LibraryModel(source: client)
    model.query = " memo "
    model.format = "doc"
    await model.search()
    model.query = "unsent"
    await model.loadMore()
    await model.loadMore()
    #expect(model.recent == items)
    #expect(model.nextCursor == nil)
    #expect(t.requests.count == 2)
    #expect(t.requests.last?.url.query?.contains("cursor=same") == true)
    #expect(t.requests.last?.url.query?.contains("q=memo") == true)
    #expect(t.requests.last?.url.query?.contains("format=doc") == true)
  }
}

@MainActor
@Suite("Library sort")
struct LibrarySortTests {
  @Test func orderAndScope() async throws {
    let source = DemoDataSource()
    let library = LibraryModel(source: source)
    await library.load()
    let folder = FolderModel(folder: try #require(library.folders.first), source: source)
    await folder.load()
    #expect(library.recent.map(\.id) == ["a-q4-memo", "a-q3-poll", "a-q3-deck", "a-roi"])
    #expect(folder.visibleItems.map(\.id) == ["a-q3-poll", "a-roi"])
    await library.sort(by: .title)
    #expect(library.recent.map(\.id) == ["a-q3-poll", "a-q3-deck", "a-q4-memo", "a-roi"])
    #expect(folder.sort == .updated)
    await library.sort(by: .created)
    await folder.sort(by: .created)
    #expect(library.recent.first?.id == "a-roi")
    #expect(folder.visibleItems.map(\.id) == ["a-roi", "a-q3-poll"])
    folder.query = "poll"
    await folder.sort(by: .title)
    #expect(folder.visibleItems.map(\.id) == ["a-q3-poll"])
    folder.clearFilters()
    #expect(folder.visibleItems.map(\.id) == ["a-q3-poll", "a-roi"])
    await library.sort(by: .updated)
    #expect(library.recent.first?.id == "a-q4-memo")
  }

  @Test func sortRestartsPaginationAndUsesTheNewCursor() async throws {
    let t = MockHTTPTransport()
    let client = try await StudioAPITests().client(t)
    let demo = DemoDataSource()
    let items = try await demo.recentArtifacts(query: nil, format: nil).items
    let folder = try #require(try await demo.topFolders().items.first)
    for _ in 0..<2 {
      for cursor in ["old", "new", "end"] {
        let page = FolderChildren(folders: [], items: items, nextCursor: cursor)
        t.enqueue(.init(data: try JSONEncoder().encode(page)))
      }
    }
    let root = LibraryModel(source: client)
    await root.search()
    await root.sort(by: .title)
    await root.loadMore()
    let child = FolderModel(folder: folder, source: client)
    await child.load()
    await child.sort(by: .created)
    await child.loadMore()
    let queries = t.requests.map { URLComponents(url: $0.url, resolvingAgainstBaseURL: false)!.queryItems! }
    #expect(queries.map { $0.first { $0.name == "sort" }?.value } ==
            ["updated", "title", "title", "updated", "created", "created"])
    #expect(queries.map { $0.first { $0.name == "cursor" }?.value } == [nil, nil, "new", nil, nil, "new"])
  }
}
