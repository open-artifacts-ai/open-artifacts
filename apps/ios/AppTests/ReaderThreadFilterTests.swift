import OpenArtifactsCore
import SwiftUI
import XCTest
@testable import OpenArtifacts

@MainActor
final class ReaderThreadFilterTests: XCTestCase {
  private let product = Author(kind: .agent, name: "Product")
  private let design = Author(kind: .agent, name: "Design")
  private let leo = Author(kind: .user, name: "Leo", me: true)

  private func makeThreads() -> [CommentThread] {
    let options = [
      AskOption(id: "yes", label: "Approve"),
      AskOption(id: "no", label: "Hold"),
    ]
    let viewerOpenAsk = CommentAsk(question: "Ship Slice 3?", options: options, role: "decide")
    let otherRecipientAsk = CommentAsk(question: "Confirm legal review?", options: options, role: nil)
    let selectedAsk = CommentAsk(
      question: "Use cohort chart v2?",
      options: options,
      role: "decide",
      answer: AskAnswer(optionId: "yes", by: leo, at: "2026-12-21T09:00:00Z")
    )
    let weighAsk = CommentAsk(question: "Weigh in on rollout order?", options: options, role: "weigh")
    let resolvedAsk = CommentAsk(question: "Legacy question?", options: options, role: "decide")

    return [
      CommentThread(
        id: "open-comment",
        status: "open",
        createdAt: "2026-12-21T08:00:00Z",
        comments: [
          Comment(id: "c-open", body: "Looks great", author: product, createdAt: "2026-12-21T08:00:00Z"),
        ]
      ),
      CommentThread(
        id: "open-ask-viewer",
        status: "open",
        createdAt: "2026-12-21T08:10:00Z",
        comments: [
          Comment(id: "c-ask-viewer", body: "", author: product, createdAt: "2026-12-21T08:10:00Z", ask: viewerOpenAsk),
        ]
      ),
      CommentThread(
        id: "open-ask-other",
        status: "open",
        createdAt: "2026-12-21T08:15:00Z",
        comments: [
          Comment(id: "c-ask-other", body: "", author: design, createdAt: "2026-12-21T08:15:00Z", ask: otherRecipientAsk),
        ]
      ),
      CommentThread(
        id: "open-ask-selected",
        status: "open",
        createdAt: "2026-12-21T08:20:00Z",
        comments: [
          Comment(id: "c-ask-selected", body: "", author: design, createdAt: "2026-12-21T08:20:00Z", ask: selectedAsk),
        ]
      ),
      CommentThread(
        id: "open-multi-ask",
        status: "open",
        createdAt: "2026-12-21T08:25:00Z",
        comments: [
          Comment(id: "c-multi-1", body: "", author: product, createdAt: "2026-12-21T08:25:00Z", ask: selectedAsk),
          Comment(id: "c-multi-2", body: "", author: product, createdAt: "2026-12-21T08:26:00Z", ask: weighAsk),
        ]
      ),
      CommentThread(
        id: "resolved-comment",
        status: "resolved",
        createdAt: "2026-12-21T07:00:00Z",
        comments: [
          Comment(id: "c-res-comment", body: "Done", author: design, createdAt: "2026-12-21T07:00:00Z"),
        ],
        resolvedBy: leo,
        resolvedAt: "2026-12-21T07:30:00Z"
      ),
      CommentThread(
        id: "resolved-ask",
        status: "resolved",
        createdAt: "2026-12-21T07:10:00Z",
        comments: [
          Comment(id: "c-res-ask", body: "", author: product, createdAt: "2026-12-21T07:10:00Z", ask: resolvedAsk),
        ],
        resolvedBy: leo,
        resolvedAt: "2026-12-21T07:45:00Z"
      ),
    ]
  }

  func testAllAsksResolvedFilteringAndCounts() {
    let threads = makeThreads()

    let all = ReaderThreadFilter.threads(in: threads, for: .all)
    XCTAssertEqual(all.map(\.id), [
      "open-comment",
      "open-ask-viewer",
      "open-ask-other",
      "open-ask-selected",
      "open-multi-ask",
    ])
    XCTAssertEqual(ReaderThreadFilter.count(in: threads, for: .all), 5)

    let asks = ReaderThreadFilter.threads(in: threads, for: .asks)
    XCTAssertEqual(asks.map(\.id), [
      "open-ask-viewer",
      "open-ask-other",
      "open-ask-selected",
      "open-multi-ask",
    ])
    XCTAssertEqual(ReaderThreadFilter.count(in: threads, for: .asks), 4)

    let resolved = ReaderThreadFilter.threads(in: threads, for: .resolved)
    XCTAssertEqual(resolved.map(\.id), ["resolved-comment", "resolved-ask"])
    XCTAssertEqual(ReaderThreadFilter.count(in: threads, for: .resolved), 2)

    // Gold jump includes ONLY unanswered open questions waiting on this viewer.
    let pending = ReaderThreadFilter.viewerPendingAsks(in: threads)
    XCTAssertEqual(pending.map(\.id), ["c-ask-viewer", "c-multi-2"])
    XCTAssertEqual(ReaderThreadFilter.goldJumpLabel(in: threads), "2 asks")

    // When only selected, other-recipient, and resolved asks remain, gold jump hides.
    let nonViewerThreads = threads.filter { !["open-ask-viewer", "open-multi-ask"].contains($0.id) }
    XCTAssertTrue(ReaderThreadFilter.viewerPendingAsks(in: nonViewerThreads).isEmpty)
    XCTAssertNil(ReaderThreadFilter.goldJumpLabel(in: nonViewerThreads))
    XCTAssertEqual(ReaderThreadFilter.count(in: nonViewerThreads, for: .asks), 2)
  }

  func testDeepLinkPreservesAsksFilterAndRevealsResolvedTarget() {
    let threads = makeThreads()
    let model = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: DemoDataSource())
    let session = ReaderConversation(model)

    // Preserve active Asks filter on selected (answered) open Ask deep link.
    session.filter = .asks
    let selectedThread = threads.first { $0.id == "open-ask-selected" }!
    session.applyDeepLink(commentId: "c-ask-selected", thread: selectedThread)
    XCTAssertEqual(session.filter, .asks)
    XCTAssertEqual(session.sheet, .thread("open-ask-selected"))

    // Preserve active Asks filter on other-recipient open Ask deep link.
    session.filter = .asks
    let otherThread = threads.first { $0.id == "open-ask-other" }!
    session.applyDeepLink(commentId: "c-ask-other", thread: otherThread)
    XCTAssertEqual(session.filter, .asks)
    XCTAssertEqual(session.sheet, .thread("open-ask-other"))

    // Preserve active Asks filter on viewer-pending open Ask deep link and jump to decision.
    session.filter = .asks
    let viewerThread = threads.first { $0.id == "open-ask-viewer" }!
    session.applyDeepLink(commentId: "c-ask-viewer", thread: viewerThread)
    XCTAssertEqual(session.filter, .asks)
    XCTAssertEqual(session.sheet, .decision("c-ask-viewer"))

    // Reveal a resolved target (comment or ask) in Resolved regardless of current filter.
    session.filter = .asks
    let resolvedAskThread = threads.first { $0.id == "resolved-ask" }!
    session.applyDeepLink(commentId: "c-res-ask", thread: resolvedAskThread)
    XCTAssertEqual(session.filter, .resolved)
    XCTAssertEqual(session.sheet, .thread("resolved-ask"))
    XCTAssertEqual(session.highlightedThreadID, "resolved-ask")

    session.filter = .all
    let resolvedCommentThread = threads.first { $0.id == "resolved-comment" }!
    session.applyDeepLink(commentId: "c-res-comment", thread: resolvedCommentThread)
    XCTAssertEqual(session.filter, .resolved)
    XCTAssertEqual(session.sheet, .thread("resolved-comment"))

    // Open plain comment switches back to All from Asks or Resolved.
    session.filter = .asks
    let openCommentThread = threads.first { $0.id == "open-comment" }!
    session.applyDeepLink(commentId: "c-open", thread: openCommentThread)
    XCTAssertEqual(session.filter, .all)
    XCTAssertEqual(session.sheet, .thread("open-comment"))
  }

  func testDraftPreservationAcrossDismissalAndDiscard() throws {
    let model = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: DemoDataSource())
    let session = ReaderConversation(model)
    let quote = try XCTUnwrap(ReaderQuote(exact: "Net retention reached 124%.", prefix: "", suffix: " Teams", version: 4))

    // Dismissing preserves a page draft.
    session.begin()
    session.draft = CommentDraft("Check appendix numbers")
    session.dismissSheetPreservingDraft()
    XCTAssertNil(session.sheet)
    XCTAssertEqual(session.savedDraft(for: .page)?.text, "Check appendix numbers")

    // Re-opening page compose restores the saved draft.
    session.begin()
    XCTAssertEqual(session.draft.text, "Check appendix numbers")

    // Quoted and reply drafts are stored independently without colliding.
    session.begin(quote)
    XCTAssertEqual(session.draft.text, "")
    session.draft = CommentDraft("Anchor this figure")
    session.cancel(preserveDraft: true)
    XCTAssertEqual(session.savedDraft(for: .quote(quote))?.text, "Anchor this figure")
    XCTAssertEqual(session.savedDraft(for: .page)?.text, "Check appendix numbers")

    // Explicit destructive discard removes only the active draft key.
    session.begin(quote)
    XCTAssertEqual(session.draft.text, "Anchor this figure")
    session.discardCurrentDraftAndClose()
    XCTAssertNil(session.savedDraft(for: .quote(quote)))
    XCTAssertEqual(session.savedDraft(for: .page)?.text, "Check appendix numbers")
  }

  func testReaderDockAndFilterControlMeasureCleanly() {
    let fullDock = ReaderDock(
      commentsLabel: "Comments (3)",
      askLabel: "1 ask",
      showVoice: true,
      onComments: {},
      onAsks: {},
      onMic: {},
      nativeComments: true
    )
    let compactDock = ReaderDock(
      commentsLabel: "Comments (3)",
      askLabel: nil,
      showVoice: false,
      onComments: {},
      onAsks: {},
      onMic: {},
      nativeComments: true
    )

    let standard = UIHostingController(rootView: fullDock).sizeThatFits(in: CGSize(width: 360, height: 120))
    XCTAssertGreaterThanOrEqual(standard.height, 54)

    let readonly = UIHostingController(rootView: compactDock).sizeThatFits(in: CGSize(width: 360, height: 120))
    XCTAssertGreaterThanOrEqual(readonly.height, 54)

    let largeHost = UIHostingController(rootView: fullDock.environment(\.dynamicTypeSize, .accessibility3))
    largeHost.traitOverrides.accessibilityContrast = .high
    let large = largeHost.sizeThatFits(in: CGSize(width: 360, height: 300))
    XCTAssertGreaterThanOrEqual(large.height, standard.height)

    let threads = makeThreads()
    let filterView = ReaderThreadFilterControl(selection: .constant(.asks), threads: threads)
    let filterStd = UIHostingController(rootView: filterView).sizeThatFits(in: CGSize(width: 358, height: 100))
    XCTAssertGreaterThan(filterStd.height, 0)
    let filterLarge = UIHostingController(rootView: filterView.environment(\.dynamicTypeSize, .accessibility3))
      .sizeThatFits(in: CGSize(width: 358, height: 240))
    XCTAssertGreaterThanOrEqual(filterLarge.height, filterStd.height)
  }

  func testInlineAnswerEligibilityExcludesSensitiveAndNonDeciderAsks() throws {
    let decoder = JSONDecoder()
    func makeComment(_ askJSON: String) throws -> Comment {
      let ask = try decoder.decode(CommentAsk.self, from: Data(askJSON.utf8))
      return Comment(id: "c1", body: "", author: product, createdAt: "2026-12-21T09:00:00Z", ask: ask)
    }

    let eligible = try makeComment("""
      {"question":"Ship now?","role":"decide","options":[{"id":"a","label":"Yes"},{"id":"b","label":"Hold"}]}
      """)
    XCTAssertTrue(ReaderThreadFilter.allowsInlineAnswer(eligible))

    let weighOnly = try makeComment("""
      {"question":"Thoughts?","role":"weigh","options":[{"id":"a","label":"Yes"}]}
      """)
    XCTAssertFalse(ReaderThreadFilter.allowsInlineAnswer(weighOnly))

    let otherRecipient = try makeComment("""
      {"question":"Legal ok?","options":[{"id":"a","label":"Yes"}]}
      """)
    XCTAssertFalse(ReaderThreadFilter.allowsInlineAnswer(otherRecipient))

    let passkeyConfirm = try makeComment("""
      {"question":"Deploy prod?","role":"decide","confirm":"passkey","options":[{"id":"a","label":"Deploy"}]}
      """)
    XCTAssertFalse(ReaderThreadFilter.allowsInlineAnswer(passkeyConfirm))

    let irreversible = try makeComment("""
      {"question":"Purge tenant?","role":"decide","irreversible":true,"options":[{"id":"a","label":"Purge"}]}
      """)
    XCTAssertFalse(ReaderThreadFilter.allowsInlineAnswer(irreversible))

    let signoffShape = try makeComment("""
      {"question":"Sign off?","role":"decide","shape":"signoff","options":[{"id":"a","label":"Sign"}]}
      """)
    XCTAssertFalse(ReaderThreadFilter.allowsInlineAnswer(signoffShape))

    let oneUseAction = try makeComment("""
      {"question":"Run command?","role":"decide","options":[{"id":"a","label":"Run","action":"exec"}]}
      """)
    XCTAssertFalse(ReaderThreadFilter.allowsInlineAnswer(oneUseAction))
  }

  func testInlineGracePeriodUndoAndSendNowCommitOnce() async throws {
    let source = DemoDataSource(scenario: .nativeReader("m1-reader"))
    let model = ReaderModel(artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, source: source)
    await model.load()
    let session = ReaderConversation(model)

    let pendingBefore = ReaderThreadFilter.viewerPendingAsks(in: model.threads)
    let ask = try XCTUnwrap(pendingBefore.first)
    XCTAssertEqual(ask.id, "headline")

    // Staging starts the 5-second grace countdown; Undo cancels locally without sending.
    session.stageInlineChoice(askId: ask.id, optionId: "use")
    XCTAssertEqual(session.inlineGrace?.askId, ask.id)
    XCTAssertEqual(session.inlineGrace?.optionId, "use")
    XCTAssertEqual(session.inlineGrace?.remainingSeconds, 5)
    XCTAssertEqual(session.inlineGrace?.sending, false)

    session.undoInlineChoice()
    XCTAssertNil(session.inlineGrace)
    XCTAssertEqual(ReaderThreadFilter.viewerPendingAsks(in: model.threads).count, 1)

    // Send now commits once and clears gold jump while keeping the open Ask thread in Asks.
    session.stageInlineChoice(askId: ask.id, optionId: "use")
    await session.commitInlineChoice(askId: ask.id)
    XCTAssertNil(session.inlineGrace)
    XCTAssertTrue(ReaderThreadFilter.viewerPendingAsks(in: model.threads).isEmpty)
    XCTAssertNil(ReaderThreadFilter.goldJumpLabel(in: model.threads))
    XCTAssertEqual(ReaderThreadFilter.count(in: model.threads, for: .asks), 2)
  }
}
