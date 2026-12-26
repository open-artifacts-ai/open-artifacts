import Testing
import Foundation
@testable import OpenArtifactsCore

extension DemoFixtures {
  /// A third Needs you item (an ask on the memo), for tests that need more
  /// than the DoR's two inbox cards.
  var inboxWithMemoAsk: InboxResponse {
    let base = inbox
    let memoAsk = InboxItem(
      id: "ask:c-memo-ask", level: .needsYou, kind: "ask",
      artifact: ArtifactRef(id: "a-q4-memo", title: "Q4 Board Memo"), actor: Self.product,
      text: "Product asked you a question", href: "/a/a-q4-memo?thread=t-memo-ask", createdAt: ago(5)
    )
    return InboxResponse(
      needsYou: base.needsYou + [memoAsk], later: base.later, updates: base.updates, cursor: nil, counts: base.counts
    )
  }
}

extension DemoDataSource {
  static func withMemoAsk(now: Date) -> DemoDataSource {
    DemoDataSource(now: now, inbox: DemoFixtures(now: now).inboxWithMemoAsk)
  }
}

@Suite("Demo fixtures match the DoR")
@MainActor
struct DemoFixtureTests {
  let now = Date(timeIntervalSince1970: 1_800_000_000)

  @Test("inbox-needs: two cards under a count of 3")
  func standardInbox() async {
    let m = InboxModel(source: DemoDataSource(now: now))
    await m.load()
    #expect(m.needsYou.map(\.id) == ["ask:c-dor-ask", "i-memo-mention"])
    #expect(m.badgeCount == 3)
    #expect(m.asks["ask:c-dor-ask"]?.ask.options.map(\.label) == ["Ready to build: lock iOS DoR", "Needs UI tweaks first"])
    #expect(Presentation.inboxPill(for: m.needsYou[1]).text == "Mention \u{00B7} Product")
    #expect(Presentation.relativeTime(m.needsYou[0].createdAt, now: now) == "2m ago")
    #expect(Presentation.relativeTime(m.needsYou[1].createdAt, now: now) == "12m ago")
  }

  @Test("inbox-swipe: the second row is the DoR's swipe row")
  func swipeInbox() async {
    let m = InboxModel(source: DemoDataSource(now: now, scenario: .swipe))
    await m.load()
    let row = m.needsYou[1]
    #expect(row.id == "i-memo-mention")
    #expect(Presentation.inboxPill(for: row) == .init(text: "Mention", tone: .neutral))
    #expect(row.artifact?.title == "Q4 Board Memo")
    #expect(Presentation.inboxBody(for: row, ask: nil) == "@leo updated ARR slide with latest cohorts.")
    #expect(Presentation.relativeTime(row.createdAt, now: now) == "12m ago")
    #expect(Presentation.allowsSwipeActions(row))
    #expect(m.revealedItemId == nil)
    m.revealedItemId = row.id
    #expect(m.revealedItemId == "i-memo-mention")
  }

  @Test("inbox-empty: no cards, and the count the DoR still draws")
  func caughtUp() async {
    let m = InboxModel(source: DemoDataSource(now: now, scenario: .caughtUp))
    await m.load()
    #expect(m.state == .loaded)
    #expect(m.needsYou.isEmpty)
    #expect(m.badgeCount == 3)
    #expect(m.updates.count == 3)
  }

  @Test("demo screen names pick their scenario")
  func scenarios() {
    #expect(DemoDataSource.Scenario(demoScreen: "inbox") == .standard)
    #expect(DemoDataSource.Scenario(demoScreen: "inbox-swipe") == .swipe)
    #expect(DemoDataSource.Scenario(demoScreen: "inbox-empty") == .caughtUp)
    #expect(DemoDataSource.Scenario(demoScreen: "voice") == .voice)
    #expect(DemoDataSource.Scenario(demoScreen: "voice-review") == .voice)
    #expect(DemoDataSource.Scenario(demoScreen: "voice-denied") == .voice)
    #expect(DemoDataSource.Scenario(demoScreen: "reader") == .standard)
    #expect(DemoDataSource.Scenario(demoScreen: "signin-switcher") == .standard)
  }

  @Test("reader sheet: the ask card and one comment under Comments (3)")
  func readerSheet() async {
    let m = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: DemoDataSource(now: now))
    await m.load()
    #expect(Presentation.commentsLabel(m.commentCount) == "Comments (3)")
    #expect(m.openAsks.map(\.ask.question) == ["Lock Q4 headline ARR number for Slide 4?"])
    #expect(m.openAsks.first?.ask.options.map(\.label) == ["Lock $4.2M", "Hold"])
    #expect(m.commentThreads.count == 1)
    #expect(m.commentThreads.first?.comments.first?.body == "Highlighted retention line and linked the Q4 cohort chart.")
    #expect(m.commentThreads.first?.comments.first?.author.name == "Product")
    #expect(m.decidedAsks.map(\.ask.question) == ["Use cohort chart v2 on Slide 4?"])
    #expect(m.mentionableAgents == ["Product", "Design", "Manager"])
    #expect(m.voiceAnchor == nil)
  }

  @Test("the voice states' page is the heading and the highlighted paragraph")
  func voiceBackdrop() async throws {
    let reader = try await DemoDataSource(now: now).readerSource(artifactId: "a-q4-memo")
    let voice = try await DemoDataSource(now: now, scenario: .voice).readerSource(artifactId: "a-q4-memo")
    guard case .html(let full) = reader, case .html(let short) = voice else {
      Issue.record("demo pages are inline HTML")
      return
    }
    #expect(full.contains("Sandboxed WKWebView"))
    #expect(full.contains("Net Dollar Retention"))
    #expect(!short.contains("Sandboxed WKWebView"))
    #expect(!short.contains("Net Dollar Retention"))
    #expect(short.contains("Net retention reached 124%.</span> Teams that added a second workspace were twice as likely to renew."))
    #expect(short.contains(">Q4 Board Memo</h2>"))
  }

  @Test("switcher workspaces and the Settings device label")
  func workspaces() throws {
    #expect(DemoDataSource.workspaces.map(\.name) == ["Leo's Artifacts", "Open Artifacts HQ"])
    #expect(DemoDataSource.workspaces.map(\.host) == ["artifacts.leourbina.com", "hq.open-artifacts.app"])
    #expect(DemoDataSource.workspaces.map(\.asks) == [3, 0])
    #expect(DemoDataSource.workspaces[0].host == DemoDataSource.workspaceLabel)
    #expect(DemoDataSource.deviceLabel == "Leo's iPhone 16 Pro")
    for ws in DemoDataSource.workspaces {
      #expect(try WorkspaceAddress(raw: ws.host).host == ws.host)
    }
  }
}
