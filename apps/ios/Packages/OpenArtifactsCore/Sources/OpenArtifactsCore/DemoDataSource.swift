import Foundation

/// In-memory workspace with the iOS Studio UI DoR's own content
/// (artifact dM8aCSRgMuvHGHD1). Used by `-OADemoMode` for simulator
/// screenshots and by the Core tests. Writes change the in-memory state.
public actor DemoDataSource: StudioDataSource {
  public static let workspaceLabel = "artifacts.leourbina.com"
  /// The iPhone's name on the DoR's Settings screen.
  public static let deviceLabel = "Leo's iPhone 16 Pro"

  /// A signed-in workspace on the DoR's switcher sheet.
  public struct DemoWorkspace: Sendable, Equatable {
    public let name: String
    public let host: String
    /// Open asks waiting in that workspace ("3 asks"; 0 reads "Signed in").
    public let asks: Int
  }

  /// The switcher's two workspaces, in the DoR's order; the first is active.
  public static let workspaces = [
    DemoWorkspace(name: "Leo's Artifacts", host: workspaceLabel, asks: 3),
    DemoWorkspace(name: "Open Artifacts HQ", host: "hq.open-artifacts.app", asks: 0),
  ]

  /// Which of the DoR's drawn states the data is in.
  public enum Scenario: Sendable, Equatable {
    /// Inbox with the ask card and the mention card (inbox-needs).
    case standard
    /// The second Needs you item is the DoR's swipe row (inbox-swipe).
    case swipe
    /// No Needs you items (inbox-empty). The count stays 3, as drawn.
    case caughtUp
    /// The Reader page as the voice states draw it behind the composer.
    case voice
    /// Extended Library list so UI tests can scroll content under the tab bar.
    case scrollLibrary
    case nativeReader(String)

    /// The scenario a `-OADemoScreen` name stands for.
    public init(demoScreen: String) {
      switch demoScreen {
      case let s where s.hasPrefix("m1-"): self = .nativeReader(s)
      case "inbox-swipe": self = .swipe
      case "inbox-empty": self = .caughtUp
      case "library-scroll": self = .scrollLibrary
      case let s where s.hasPrefix("voice"): self = .voice
      default: self = .standard
      }
    }
  }

  private let now: Date
  let scenario: Scenario
  private var inboxState: InboxResponse
  var threadsByArtifact: [String: [CommentThread]]
  let artifacts: [ArtifactSummary]
  private let folders: [Folder]
  private let folderContents: [String: FolderChildren]
  public private(set) var answers: [(commentId: String, optionId: String)] = []
  public private(set) var notes: [String] = []
  public internal(set) var published: [PublishRequest] = []
  var registeredDevices: [ApnsDevice] = []
  var demoPrefs = NotificationPrefs(
    interrupt: "mentions", quietHours: .init(start: "22:00", end: "08:00"), timeZone: "America/New_York"
  )

  public init(now: Date = Date(), scenario: Scenario = .standard) {
    self.init(now: now, scenario: scenario, inbox: nil)
  }

  /// `inbox` replaces the scenario's inbox (tests that need other items).
  init(now: Date, scenario: Scenario = .standard, inbox: InboxResponse?) {
    self.now = now
    self.scenario = scenario
    let fixtures = DemoFixtures(now: now)
    inboxState = inbox ?? fixtures.inbox(scenario)
    threadsByArtifact = fixtures.threads
    if case .nativeReader(let screen) = scenario {
      threadsByArtifact["a-q4-memo"] = fixtures.readerThreads(screen)
    }
    artifacts = scenario == .scrollLibrary ? fixtures.longLibraryArtifacts : fixtures.artifacts
    folders = fixtures.folders
    folderContents = fixtures.folderContents
  }

  public func inbox() async throws -> InboxResponse { inboxState }

  public func snoozeInboxItem(id: String) async throws {
    let target = inboxState.needsYou.first { $0.id == id } ?? inboxState.updates.first { $0.id == id }
    dropInboxItem(id)
    if let target {
      let snoozed = InboxItem(
        id: target.id, level: target.level, kind: target.kind, artifact: target.artifact,
        actor: target.actor, text: target.text, excerpt: target.excerpt, href: target.href,
        createdAt: target.createdAt, readAt: target.readAt, doneAt: target.doneAt,
        urgency: target.urgency, agentState: target.agentState, snoozed: true,
        snoozedUntil: Self.isoHourLater(from: now)
      )
      inboxState = InboxResponse(
        needsYou: inboxState.needsYou,
        later: inboxState.later.filter { $0.id != id } + [snoozed],
        updates: inboxState.updates,
        cursor: inboxState.cursor,
        counts: inboxState.counts
      )
    }
  }

  private static func isoHourLater(from date: Date) -> String {
    DemoFixtures.iso(date.addingTimeInterval(3600))
  }

  public func markInboxDone(ids: [String]) async throws { ids.forEach(dropInboxItem) }

  public func markAllUpdatesRead() async throws {
    inboxState = InboxResponse(
      needsYou: inboxState.needsYou,
      later: inboxState.later,
      updates: inboxState.updates.map { item in
        InboxItem(
          id: item.id, level: item.level, kind: item.kind, artifact: item.artifact,
          actor: item.actor, text: item.text, excerpt: item.excerpt, href: item.href,
          createdAt: item.createdAt, readAt: item.readAt ?? now.ISO8601Format()
        )
      },
      cursor: inboxState.cursor,
      counts: InboxCounts(needsYou: inboxState.counts.needsYou, unreadUpdates: 0)
    )
  }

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

  public func recentArtifacts(query: String?, format: String?, cursor: String? = nil, sort: ArtifactSort = .updated) async throws -> ArtifactListPage {
    var items = artifacts
    if let format { items = items.filter { $0.format == format } }
    if let q = query, !q.isEmpty { items = items.filter { $0.title.localizedCaseInsensitiveContains(q) } }
    return ArtifactListPage(items: sort.ordered(items), nextCursor: nil)
  }

  public func topFolders() async throws -> FolderListPage {
    FolderListPage(items: folders, nextCursor: nil)
  }

  private var retriedFolder = false

  public func folderChildren(id: String, cursor: String? = nil, sort: ArtifactSort = .updated) async throws -> FolderChildren {
    if id == "f-error" {
      guard retriedFolder else {
        retriedFolder = true
        throw APIError.notFound
      }
      return try await folderChildren(id: "f-oa", sort: sort)
    }
    guard let children = folderContents[id] else { throw APIError.notFound }
    return FolderChildren(folders: children.folders, items: sort.ordered(children.items), nextCursor: children.nextCursor)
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
    if case .nativeReader = scenario { return .html(DemoFixtures.memo) }
    let title = artifacts.first { $0.id == artifactId }?.title ?? "Untitled"
    return .html(DemoFixtures.readerHTML(title: title, voiceBackdrop: scenario == .voice))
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
    try await addNote(artifactId: artifactId, body: body, notifyPageAgent: nil)
  }

  public func addNote(artifactId: String, body: String, notifyPageAgent: Bool?) async throws {
    notes.append(body)
    let agents: [ThreadAgent]
    if notifyPageAgent != false,
       let pageAgent = artifacts.first(where: { $0.id == artifactId })?.pageAgent,
       let key = pageAgent.key {
      agents = [ThreadAgent(
        key: key, name: pageAgent.name, hosted: pageAgent.hosted, linked: pageAgent.linked,
        product: pageAgent.product, appKind: pageAgent.appKind, animal: pageAgent.animal,
        owner: pageAgent.owner, machine: pageAgent.machine, canRemove: true
      )]
    } else {
      agents = []
    }
    let thread = CommentThread(
      id: "t-note-\(notes.count)", createdAt: DemoFixtures.iso(now),
      comments: [Comment(id: "c-note-\(notes.count)", body: body, author: DemoFixtures.leo, createdAt: DemoFixtures.iso(now))],
      agents: agents
    )
    threadsByArtifact[artifactId, default: []].append(thread)
  }
}

struct DemoFixtures {
  static let leo = Author(kind: .user, id: "u-leo", name: "Leo")
  static let design = Author(kind: .agent, name: "Design")
  static let product = Author(kind: .agent, name: "Product")
  static let manager = Author(kind: .agent, name: "Manager")

  static func iso(_ date: Date) -> String {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    return f.string(from: date)
  }

  let now: Date

  func ago(_ minutes: Double) -> String { Self.iso(now.addingTimeInterval(-minutes * 60)) }

  /// The standard inbox: the DoR's two Needs you cards under a count of 3.
  var inbox: InboxResponse { inbox(.standard) }

  func inbox(_ scenario: DemoDataSource.Scenario) -> InboxResponse {
    let ask = InboxItem(
      id: "ask:c-dor-ask", level: .needsYou, kind: "ask",
      artifact: ArtifactRef(id: "a-ios-dor", title: "#4453 Open Artifacts iOS DoR"), actor: Self.design,
      text: "Design asked you a question", href: "/a/a-ios-dor?thread=t-dor", createdAt: ago(2),
      urgency: "approval", agentState: "live"
    )
    let mention = InboxItem(
      id: "i-memo-mention", level: .needsYou, kind: "mention",
      artifact: ArtifactRef(id: "a-q4-memo", title: "Q4 Board Memo"), actor: Self.product,
      text: "Product mentioned you",
      excerpt: "@leo updated the cohort table in Slide 4, ready for a quick skim.",
      href: "/a/a-q4-memo?thread=t-memo-2", createdAt: ago(12),
      agentState: "live"
    )
    // The swipe state's row: "Mention", no actor, the text unquoted.
    let swipeRow = InboxItem(
      id: "i-memo-mention", level: .needsYou, kind: "mention",
      artifact: ArtifactRef(id: "a-q4-memo", title: "Q4 Board Memo"), actor: nil,
      text: "@leo updated ARR slide with latest cohorts.", href: "/a/a-q4-memo", createdAt: ago(12)
    )
    let needsYou: [InboxItem]
    switch scenario {
    case .standard, .voice, .scrollLibrary, .nativeReader: needsYou = [ask, mention]
    case .swipe: needsYou = [ask, swipeRow]
    case .caughtUp: needsYou = []
    }
    return InboxResponse(
      needsYou: needsYou,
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
      // The DoR counts 3 in every Inbox state: beside two cards (the third
      // ask sits on the memo), and beside "All caught up" too, where the
      // mock's count is hardcoded. The fixture reproduces the drawing; a
      // real server sends 0 with an empty list.
      counts: InboxCounts(needsYou: 3, unreadUpdates: 3)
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
        // An answered ask whose thread is still open: it counts toward
        // "Comments (3)" and shows only under Decisions.
        CommentThread(id: "t-memo-decided", createdAt: ago(300), comments: [
          Comment(
            id: "c-memo-decided", body: "", author: Self.design, createdAt: ago(300),
            ask: CommentAsk(
              question: "Use cohort chart v2 on Slide 4?",
              options: [AskOption(id: "v2", label: "Use v2"), AskOption(id: "v1", label: "Keep v1")],
              role: "decide",
              answer: AskAnswer(optionId: "v2", by: Self.leo, at: ago(240))
            )
          ),
        ]),
        // Resolved, so neither counted nor listed; its author is the third @mention chip.
        CommentThread(id: "t-memo-manager", status: "resolved", createdAt: ago(600), comments: [
          Comment(
            id: "c-memo-manager", body: "Board pre-read goes out Thursday.",
            author: Self.manager, createdAt: ago(600)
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
        pinned: true, asksForYou: 1,
        pageAgent: MentionTarget(name: "Assistant", key: MentionTarget.hostedAssistantKey, hosted: true)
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
        currentVersion: 1, createdAt: ago(5000), updatedAt: ago(180), thumbnailUrl: "demo-thumb://roi"
      ),
    ]
  }

  var longLibraryArtifacts: [ArtifactSummary] {
    let extras: [(String, String, String, String)] = [
      ("a-q4-plan", "Q4 Launch Plan", "Release milestones and rollout gates.", "doc"),
      ("a-pricing", "Pricing Matrix", "Tier breakdown and annual discount table.", "html"),
      ("a-security", "Security Review", "SOC 2 Type II readiness checklist.", "doc"),
      ("a-design-sys", "Design Tokens", "Light and dark semantic surface palette.", "html"),
      ("a-onboarding", "Guided Onboarding", "First-run setup flow for new teams.", "slides"),
      ("a-retention", "Cohort Retention", "12-month net dollar retention summary.", "doc"),
      ("a-infra", "Edge Architecture", "Regional failover and storage topology.", "doc"),
      ("a-support", "Support SLA", "Response targets by workspace tier.", "html"),
      ("a-mobile", "iOS 26 Readiness", "Liquid Glass adoption and navigation audit.", "doc"),
      ("a-roadmap", "H1 Product Roadmap", "Prioritized bets across Studio and Bus.", "slides"),
      ("a-brand", "Brand Guidelines", "Typography, mark usage, and contrast rules.", "html"),
      ("a-changelog", "December Changelog", "Highlights shipped across desktop and iPhone.", "doc"),
      ("a-enterprise", "Enterprise FAQ", "SSO, SCIM, and audit export answers.", "doc"),
      ("a-billing", "Usage Metering", "Monthly seat and storage billing details.", "html"),
      ("a-api-spec", "Public API Spec", "Endpoints, scopes, and pagination notes.", "doc"),
      ("a-webhooks", "Webhook Delivery", "Retry cadence and signature verification.", "doc"),
      ("a-search", "Search Indexing", "Folder-scoped and qualifier query behavior.", "html"),
      ("a-offline", "Offline Cache", "Read-only saved copies and sync recovery.", "doc"),
      ("a-voice", "Voice Dictation", "On-device recognition and review states.", "doc"),
      ("a-share-ext", "Share Extension", "Host sheet handoff and destination picker.", "slides"),
      ("a-accessibility", "Accessibility Audit", "Dynamic Type, Contrast, and Reduce Motion.", "doc"),
      ("a-push", "APNs Enrollment", "Quiet Hours and per-workspace push alerts.", "html"),
      ("a-bus", "Agent Bus Protocol", "Presence, roles, and machine handoffs.", "doc"),
      ("a-metrics", "Weekly Metrics", "Active workspaces, asks answered, and NPS.", "slides"),
      ("a-field", "Customer Notes", "Interviews from ten December design partners.", "doc"),
      ("a-migration", "Schema Migrations", "Additive rollout and zero-downtime policy.", "doc"),
      ("a-incidents", "Incident Runbook", "Escalation tree and status page templates.", "html"),
      ("a-retro", "Q4 Retrospective", "Wins, gaps, and carry-forward experiments.", "doc"),
    ]
    return artifacts + extras.enumerated().map { index, item in
      ArtifactSummary(
        id: item.0, title: item.1, description: item.2, format: item.3, owner: Self.owner,
        currentVersion: 1, createdAt: ago(Double(10000 + index * 120)), updatedAt: ago(Double(240 + index * 60))
      )
    }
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
    let children = [
      Folder(id: "f-ios", name: "iOS", parentId: "f-oa", createdAt: ago(9000), updatedAt: ago(2), itemCount: 4),
      Folder(id: "f-desktop", name: "Desktop", parentId: "f-oa", createdAt: ago(9000), updatedAt: ago(90)),
    ]
    let longTitle = ArtifactSummary(
      id: all[1].id, title: "International launch readiness and localization checklist", format: "html",
      owner: Self.owner, currentVersion: 2, createdAt: ago(9000), updatedAt: ago(60),
      thumbnailUrl: all[1].thumbnailUrl
    )
    let noPreview = ArtifactSummary(
      id: all[3].id, title: all[3].title, format: "html", owner: Self.owner,
      currentVersion: 1, createdAt: ago(9000), updatedAt: ago(180)
    )
    return [
      "f-oa": FolderChildren(folders: children, items: [all[1], all[3]], nextCursor: nil),
      "f-only": FolderChildren(folders: children, items: [], nextCursor: nil),
      "f-long": FolderChildren(folders: [
        Folder(id: "f-ios", name: "iOS accessibility and internationalization",
               createdAt: ago(9000), updatedAt: ago(2), itemCount: 4),
        children[1],
        Folder(id: "f-design", name: "Research", createdAt: ago(9000), updatedAt: ago(2)),
        Folder(id: "f-q4", name: "Operations", createdAt: ago(9000), updatedAt: ago(2)),
      ], items: [longTitle, noPreview], nextCursor: nil),
      "f-q4": FolderChildren(folders: [], items: [all[0], all[2]], nextCursor: nil),
      "f-design": FolderChildren(folders: [], items: [], nextCursor: nil),
      "f-ios": FolderChildren(folders: [], items: all, nextCursor: nil),
      "f-desktop": FolderChildren(folders: [], items: [], nextCursor: nil),
    ]
  }

  /// The Reader body from the DoR's Reader screen, as a page would serve it.
  /// `voiceBackdrop` is the shorter page the voice states draw behind the
  /// composer (the heading and the paragraph that holds the highlight).
  static func readerHTML(title: String, voiceBackdrop: Bool = false) -> String {
    let safeTitle = title
      .replacingOccurrences(of: "&", with: "&amp;")
      .replacingOccurrences(of: "<", with: "&lt;")
    let style = """
    <!DOCTYPE html><html><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
    :root{--s:#fff;--s2:#f5f6f8;--sep:rgba(60,60,67,.14);--t:#15181c;--t2:#454c56;--m:#6e7682;--as:#e7edfc;--af:#1d45b8;color-scheme:light dark}
    @media (prefers-color-scheme: dark){:root{--s:#1c1c1e;--s2:#2c2c2e;--sep:rgba(84,84,88,.55);--t:#f3f5f8;--t2:#b8bfc9;--m:#8e8e93;--as:rgba(127,156,255,.18);--af:#a3b8ff}}
    *{box-sizing:border-box}
    html,body{margin:0;background:var(--s);color:var(--t);font:400 13.5px/1.45 -apple-system,system-ui,sans-serif;-webkit-text-size-adjust:100%}
    main{padding:18px 16px 84px;display:flex;flex-direction:column;gap:12px}
    .row{display:flex;align-items:center;gap:6px}
    .pill{display:inline-flex;align-items:center;gap:4px;padding:2.5px 8px;border-radius:999px;font:600 11px/1.2 -apple-system,system-ui,sans-serif;white-space:nowrap;background:var(--as);color:var(--af)}
    .note{font-size:11.5px;color:var(--m)}
    h2{margin:0;font-size:22px;letter-spacing:-.02em}
    h2.plain{letter-spacing:normal}
    .kpis{display:grid;grid-template-columns:repeat(2,1fr);gap:8px}
    .kpi{padding:10px;border-radius:10px;background:var(--s2);border:.5px solid var(--sep)}
    .kpi b{display:block;font-size:18px;font-weight:700}
    .kpi span{display:block;font-size:11px;color:var(--m)}
    p{margin:0;font-size:14px;line-height:1.6;color:var(--t2)}
    p.plain{color:var(--t)}
    .hl{background:var(--as);color:var(--af);padding:1px 4px;border-radius:4px;font-weight:500}
    </style></head><body><main>
    """
    if voiceBackdrop {
      return style + """
      <h2 class="plain">\(safeTitle)</h2>
      <p class="plain"><span class="hl">Net retention reached 124%.</span> Teams that added a second workspace were twice as likely to renew.</p>
      </main></body></html>
      """
    }
    return style + """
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
