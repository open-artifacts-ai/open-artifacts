import Foundation

/// In-memory workspace with the iOS Studio UI DoR's own content
/// (artifact dM8aCSRgMuvHGHD1). Used by `-OADemoMode` for simulator
/// screenshots and by the Core tests. Writes change the in-memory state.
public actor DemoDataSource: StudioDataSource {
  public static let workspaceLabel = "artifacts.leourbina.com"

  private let now: Date
  private var inboxState: InboxResponse
  private var threadsByArtifact: [String: [CommentThread]]
  private let artifacts: [ArtifactSummary]
  private let folders: [Folder]
  private let folderContents: [String: FolderChildren]
  public private(set) var answers: [(commentId: String, optionId: String)] = []
  public private(set) var notes: [String] = []
  public internal(set) var published: [PublishRequest] = []
  var registeredDevices: [ApnsDevice] = []
  var demoPrefs = NotificationPrefs(
    interrupt: "mentions", quietHours: .init(start: "22:00", end: "08:00"), timeZone: "America/New_York"
  )

  public init(now: Date = Date()) {
    self.now = now
    let fixtures = DemoFixtures(now: now)
    inboxState = fixtures.inbox
    threadsByArtifact = fixtures.threads
    artifacts = fixtures.artifacts
    folders = fixtures.folders
    folderContents = fixtures.folderContents
  }

  public func inbox() async throws -> InboxResponse { inboxState }

  public func snoozeInboxItem(id: String) async throws { dropInboxItem(id) }

  public func markInboxDone(ids: [String]) async throws { ids.forEach(dropInboxItem) }

  private func dropInboxItem(_ id: String) {
    let wasNeeds = inboxState.needsYou.contains { $0.id == id }
    inboxState = InboxResponse(
      needsYou: inboxState.needsYou.filter { $0.id != id },
      later: inboxState.later,
      updates: inboxState.updates.filter { $0.id != id },
      cursor: nil,
      counts: InboxCounts(
        needsYou: inboxState.counts.needsYou - (wasNeeds ? 1 : 0),
        unreadUpdates: inboxState.counts.unreadUpdates
      )
    )
  }

  public func recentArtifacts(query: String?, format: String?) async throws -> ArtifactListPage {
    var items = artifacts
    if let format { items = items.filter { $0.format == format } }
    if let q = query, !q.isEmpty { items = items.filter { $0.title.localizedCaseInsensitiveContains(q) } }
    return ArtifactListPage(items: items, nextCursor: nil)
  }

  public func topFolders() async throws -> FolderListPage {
    FolderListPage(items: folders, nextCursor: nil)
  }

  public func folderChildren(id: String) async throws -> FolderChildren {
    guard let children = folderContents[id] else { throw APIError.notFound }
    return children
  }

  public func artifact(id: String) async throws -> ArtifactSummary {
    if let a = artifacts.first(where: { $0.id == id }) { return a }
    if id == "a-ios-dor" {
      return ArtifactSummary(
        id: id, title: "#4453 Open Artifacts iOS DoR", format: "html", owner: DemoFixtures.owner,
        currentVersion: 1, createdAt: DemoFixtures.iso(now), updatedAt: DemoFixtures.iso(now)
      )
    }
    throw APIError.notFound
  }

  public func readerSource(artifactId: String) async throws -> ReaderSource {
    let title = artifacts.first { $0.id == artifactId }?.title ?? "Untitled"
    return .html(DemoFixtures.readerHTML(title: title))
  }

  public func comments(artifactId: String) async throws -> CommentList {
    let threads = threadsByArtifact[artifactId] ?? []
    return CommentList(threads: threads, open: threads.filter { $0.status == "open" }.count)
  }

  public func answerAsk(artifactId: String, threadId: String, commentId: String, optionId: String) async throws {
    answers.append((commentId, optionId))
    guard var threads = threadsByArtifact[artifactId] else { throw APIError.notFound }
    threads = threads.map { t in
      guard t.id == threadId else { return t }
      return CommentThread(id: t.id, status: t.status, createdAt: t.createdAt, comments: t.comments.map { c in
        guard c.id == commentId, let ask = c.ask else { return c }
        let answered = CommentAsk(
          question: ask.question, options: ask.options, recommended: ask.recommended, role: ask.role,
          answer: AskAnswer(optionId: optionId, by: DemoFixtures.leo, at: DemoFixtures.iso(now))
        )
        return Comment(id: c.id, body: c.body, author: c.author, createdAt: c.createdAt, ask: answered)
      })
    }
    threadsByArtifact[artifactId] = threads
  }

  public func reply(artifactId: String, threadId: String, body: String) async throws {
    notes.append(body)
  }

  public func addNote(artifactId: String, body: String) async throws {
    notes.append(body)
    let thread = CommentThread(
      id: "t-note-\(notes.count)", createdAt: DemoFixtures.iso(now),
      comments: [Comment(id: "c-note-\(notes.count)", body: body, author: DemoFixtures.leo, createdAt: DemoFixtures.iso(now))]
    )
    threadsByArtifact[artifactId, default: []].append(thread)
  }
}

struct DemoFixtures {
  static let leo = Author(kind: .user, id: "u-leo", name: "Leo")
  static let design = Author(kind: .agent, name: "Design")
  static let product = Author(kind: .agent, name: "Product")

  static func iso(_ date: Date) -> String {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f.string(from: date)
  }

  let now: Date

  func ago(_ minutes: Double) -> String { Self.iso(now.addingTimeInterval(-minutes * 60)) }

  var inbox: InboxResponse {
    InboxResponse(
      needsYou: [
        InboxItem(
          id: "ask:c-dor-ask", level: .needsYou, kind: "ask",
          artifact: ArtifactRef(id: "a-ios-dor", title: "#4453 Open Artifacts iOS DoR"), actor: Self.design,
          text: "Design asked you a question", href: "/a/a-ios-dor?thread=t-dor", createdAt: ago(2)
        ),
        InboxItem(
          id: "i-memo-mention", level: .needsYou, kind: "mention",
          artifact: ArtifactRef(id: "a-q4-memo", title: "Q4 Board Memo"), actor: Self.product,
          text: "Product mentioned you",
          excerpt: "@leo updated the cohort table in Slide 4, ready for a quick skim.",
          href: "/a/a-q4-memo?thread=t-memo-2", createdAt: ago(12)
        ),
        InboxItem(
          id: "ask:c-memo-ask", level: .needsYou, kind: "ask",
          artifact: ArtifactRef(id: "a-q4-memo", title: "Q4 Board Memo"), actor: Self.product,
          text: "Product asked you a question", href: "/a/a-q4-memo?thread=t-memo-ask", createdAt: ago(5)
        ),
      ],
      later: [],
      updates: [
        InboxItem(
          id: "i-poll-reply", level: .update, kind: "reply",
          artifact: ArtifactRef(id: "a-q3-poll", title: "Q3 Launch Poll"), actor: Self.design,
          text: "Design replied", excerpt: "Hero visual and pricing FAQ are checked off; smoke check is next.",
          href: "/a/a-q3-poll", createdAt: ago(60)
        ),
        InboxItem(
          id: "i-roi-share", level: .update, kind: "share",
          artifact: ArtifactRef(id: "a-roi", title: "ROI Calculator"), actor: Self.product,
          text: "Product shared ROI Calculator with you", href: "/a/a-roi", createdAt: ago(180)
        ),
        InboxItem(
          id: "i-deck-decision", level: .update, kind: "decision",
          artifact: ArtifactRef(id: "a-q3-deck", title: "Q3 Review Deck"), actor: Self.leo,
          text: "You decided: Use cohort chart v2", href: "/a/a-q3-deck", createdAt: ago(240)
        ),
      ],
      cursor: nil,
      counts: InboxCounts(needsYou: 3, unreadUpdates: 2)
    )
  }

  var threads: [String: [CommentThread]] {
    [
      "a-ios-dor": [
        CommentThread(id: "t-dor", createdAt: ago(2), comments: [
          Comment(
            id: "c-dor-ask", body: "", author: Self.design, createdAt: ago(2),
            ask: CommentAsk(
              question: "Lock native SwiftUI + WKWebView Studio UI DoR for Slice 3?",
              options: [
                AskOption(id: "ready", label: "Ready to build: lock iOS DoR"),
                AskOption(id: "adjust", label: "Needs UI tweaks first"),
              ],
              role: "decide"
            )
          ),
        ]),
      ],
      "a-q4-memo": [
        CommentThread(id: "t-memo-ask", createdAt: ago(5), comments: [
          Comment(
            id: "c-memo-ask", body: "", author: Self.product, createdAt: ago(5),
            ask: CommentAsk(
              question: "Lock Q4 headline ARR number for Slide 4?",
              options: [AskOption(id: "lock", label: "Lock $4.2M"), AskOption(id: "hold", label: "Hold")],
              recommended: AskRecommendation(optionId: "lock", why: "Matches the audited cohort table."),
              role: "decide"
            )
          ),
        ]),
        CommentThread(id: "t-memo-2", createdAt: ago(12), comments: [
          Comment(
            id: "c-memo-2", body: "Highlighted retention line and linked the Q4 cohort chart.",
            author: Self.product, createdAt: ago(12)
          ),
        ]),
        CommentThread(id: "t-memo-3", createdAt: ago(55), comments: [
          Comment(
            id: "c-memo-3", body: "Moved the KPI cards into a 2-up grid so they read on a phone.",
            author: Self.design, createdAt: ago(55)
          ),
        ]),
        CommentThread(id: "t-memo-decided", status: "resolved", createdAt: ago(300), comments: [
          Comment(
            id: "c-memo-decided", body: "", author: Self.product, createdAt: ago(300),
            ask: CommentAsk(
              question: "Use cohort chart v2 on Slide 4?",
              options: [AskOption(id: "v2", label: "Use v2"), AskOption(id: "v1", label: "Keep v1")],
              role: "decide",
              answer: AskAnswer(optionId: "v2", by: Self.leo, at: ago(240))
            )
          ),
        ]),
      ],
    ]
  }

  static let owner = ArtifactOwner(id: "u-leo", name: "Leo Urbina")

  var artifacts: [ArtifactSummary] {
    [
      ArtifactSummary(
        id: "a-q4-memo", title: "Q4 Board Memo",
        description: "Net new ARR grew 38% QoQ across team workspaces.", format: "doc", owner: Self.owner,
        currentVersion: 4, createdAt: ago(9000), updatedAt: ago(12), thumbnailUrl: "demo-thumb://memo",
        pinned: true, asksForYou: 1
      ),
      ArtifactSummary(
        id: "a-q3-poll", title: "Q3 Launch Poll", description: "Launch Checklist", format: "html",
        owner: Self.owner, currentVersion: 2, createdAt: ago(9000), updatedAt: ago(60),
        thumbnailUrl: "demo-thumb://checklist"
      ),
      ArtifactSummary(
        id: "a-q3-deck", title: "Q3 Review Deck", description: "QBR Slides (5)", format: "slides",
        owner: Self.owner, currentVersion: 4, createdAt: ago(9000), updatedAt: ago(120),
        thumbnailUrl: "demo-thumb://deck"
      ),
      ArtifactSummary(
        id: "a-roi", title: "ROI Calculator", description: "ROI Model", format: "html", owner: Self.owner,
        currentVersion: 1, createdAt: ago(9000), updatedAt: ago(180), thumbnailUrl: "demo-thumb://roi"
      ),
    ]
  }

  var folders: [Folder] {
    [
      Folder(id: "f-oa", name: "Open Artifacts", createdAt: ago(90000), updatedAt: ago(12), itemCount: 18),
      Folder(id: "f-q4", name: "Q4 Board", createdAt: ago(90000), updatedAt: ago(30), itemCount: 6),
      Folder(id: "f-design", name: "Design", createdAt: ago(90000), updatedAt: ago(600)),
    ]
  }

  var folderContents: [String: FolderChildren] {
    let all = artifacts
    return [
      "f-oa": FolderChildren(
        folders: [
          Folder(id: "f-ios", name: "iOS", parentId: "f-oa", createdAt: ago(9000), updatedAt: ago(2), itemCount: 4),
          Folder(id: "f-desktop", name: "Desktop", parentId: "f-oa", createdAt: ago(9000), updatedAt: ago(90)),
        ],
        items: [all[1], all[3]], nextCursor: nil
      ),
      "f-q4": FolderChildren(folders: [], items: [all[0], all[2]], nextCursor: nil),
      "f-design": FolderChildren(folders: [], items: [], nextCursor: nil),
      "f-ios": FolderChildren(folders: [], items: [all[0]], nextCursor: nil),
      "f-desktop": FolderChildren(folders: [], items: [], nextCursor: nil),
    ]
  }

  /// The Reader body from the DoR's Reader screen, as a page would serve it.
  static func readerHTML(title: String) -> String {
    let safeTitle = title
      .replacingOccurrences(of: "&", with: "&amp;")
      .replacingOccurrences(of: "<", with: "&lt;")
    return """
    <!DOCTYPE html><html><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
    :root{--s:#fff;--s2:#f5f6f8;--sep:rgba(60,60,67,.14);--t:#15181c;--t2:#454c56;--m:#6e7682;--as:#e7edfc;--af:#1d45b8;color-scheme:light dark}
    @media (prefers-color-scheme: dark){:root{--s:#1c1c1e;--s2:#2c2c2e;--sep:rgba(84,84,88,.55);--t:#f3f5f8;--t2:#b8bfc9;--m:#8e8e93;--as:rgba(127,156,255,.18);--af:#a3b8ff}}
    html,body{margin:0;background:var(--s);color:var(--t);font:400 14px/1.6 -apple-system,system-ui,sans-serif;-webkit-text-size-adjust:100%}
    main{padding:18px 16px 96px;display:flex;flex-direction:column;gap:12px}
    .row{display:flex;align-items:center;gap:6px}
    .pill{display:inline-flex;padding:2.5px 8px;border-radius:999px;font:600 11px/1.2 -apple-system;background:var(--as);color:var(--af)}
    .note{font-size:11.5px;color:var(--m)}
    h2{margin:0;font-size:22px;line-height:1.2;letter-spacing:-.02em}
    .kpis{display:grid;grid-template-columns:repeat(2,1fr);gap:8px}
    .kpi{padding:10px;border-radius:10px;background:var(--s2);border:.5px solid var(--sep)}
    .kpi b{display:block;font-size:18px;line-height:1.3}
    .kpi span{font-size:11px;color:var(--m);line-height:1.3;display:block}
    p{margin:0;color:var(--t2)}
    .hl{background:var(--as);color:var(--af);padding:1px 4px;border-radius:4px;font-weight:500}
    </style></head><body><main>
    <div class="row"><span class="pill">Sandboxed WKWebView</span><span class="note">Pinch-zoom &amp; offline ready</span></div>
    <h2>\(safeTitle)</h2>
    <div class="kpis">
      <div class="kpi"><b>$4.2M</b><span>Ending ARR (+38% QoQ)</span></div>
      <div class="kpi"><b>124%</b><span>Net Dollar Retention</span></div>
    </div>
    <p>Workspace expansion and hosted upgrades drove 64% of net new ARR in Q4. Teams adopting <span class="hl">real-time Docs and collaborative commenting</span> convert at 2.8x the baseline rate.</p>
    <p>For Q1, Open Artifacts for iPhone pairs native APNs decision unblocking with zero-compromise WKWebView reading for HTML apps, Slides, Docs, and PDFs.</p>
    </main></body></html>
    """
  }
}
