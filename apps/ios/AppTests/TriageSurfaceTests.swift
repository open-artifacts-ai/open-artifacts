import OpenArtifactsCore
import SwiftUI
import XCTest
@testable import OpenArtifacts

/// Render the production views against the locked examples in both simulator
/// appearances. Only the test target has these responses. Requests still go
/// through APIClient, with no network or access to a saved workspace.
@MainActor
final class TriageSurfaceTests: XCTestCase {
  private struct Session {
    let routes: SurfaceResponses
    let client: APIClient
    let env: StudioEnvironment
    let native: NativeTriage
    let inbox: InboxSearchModel
  }

  private func session(_ tab: OATab) async throws -> Session {
    let workspace = try WorkspaceAddress(raw: "https://studio.example.com")
    let store = InMemoryCredentialStore()
    let routes = SurfaceResponses()
    var credential = OAuthCredential(accessToken: "simulator")
    let session = try JSONSerialization.data(withJSONObject: [
      "origin": workspace.origin, "value": "simulator",
      "expiresAt": Date.now.addingTimeInterval(3600).timeIntervalSinceReferenceDate,
    ])
    credential.webSession = try JSONDecoder().decode(WorkspaceSession.self, from: session)
    try await store.save(credential, for: workspace.origin)
    let client = APIClient(workspace: workspace, credentialStore: store, transport: routes)
    let me = try await client.me()
    let env = StudioEnvironment(source: client, workspaceLabel: "Acme", workspaceOrigin: workspace.origin,
                                thumbnailLoader: ThumbnailLoader(client: client))
    let native = try XCTUnwrap(NativeTriage(client: client, origin: workspace.origin, me: me))
    env.triage = native
    env.tab = tab
    env.inboxBadge = me.inbox?.needsYou ?? 0
    return Session(routes: routes, client: client, env: env, native: native, inbox: try XCTUnwrap(native.inbox))
  }

  func testCompactControlsAndReadingSize() {
    let chip = CGRect(x: 4, y: 10, width: 90, height: 32)
    let xmark = CGRect(x: 0, y: 0, width: 12, height: 12)
    let large = CGRect(x: 0, y: 0, width: 180, height: 60)
    XCTAssertEqual(OAHitArea().path(in: chip).boundingRect, CGRect(x: 4, y: 4, width: 90, height: 44))
    XCTAssertEqual(OAHitArea().path(in: xmark).boundingRect, CGRect(x: -16, y: -16, width: 44, height: 44))
    XCTAssertEqual(OAHitArea().path(in: large).boundingRect, large)
    XCTAssertEqual(OAHitArea(minimum: 0).path(in: chip).boundingRect, chip)

    func height(at size: DynamicTypeSize) -> CGFloat {
      let text = Text("Checking the Q4 renewal chart").triageText(14, lineHeight: 1.35).dynamicTypeSize(size)
      return UIHostingController(rootView: text).sizeThatFits(in: CGSize(width: 220, height: 2000)).height
    }
    XCTAssertGreaterThan(height(at: .accessibility3), height(at: .large))
  }

  func testInboxAndSheets() async throws {
    let session = try await session(.inbox)
    let model = session.inbox
    let view = TriageInbox(model: model)
    await model.load()
    XCTAssertEqual(model.badge, 2)
    let first = try XCTUnwrap(model.sections.first?.items.first)
    XCTAssertEqual(first.commentLink?.commentId, "arr")
    try await capture("inbox", session, view)
    model.revealedID = first.id
    try await capture("swipe", session, view)
    XCTAssertEqual(model.revealedID, first.id)
    model.revealedID = nil
    try await capture("filters", session, view.oaSheet(isPresented: .constant(true), triage: true) {
      InboxFilterSheet(model: model, close: {})
    })
    await model.loadSaved()
    XCTAssertEqual(model.saved.count, 2)
    try await capture("saved", session, view.oaSheet(isPresented: .constant(true), triage: true) {
      SavedSearchSheet(model: model, close: {}, name: "Board requests")
    })
    try await capture("snooze", session, view.oaSheet(isPresented: .constant(true), triage: true) {
      SnoozeSheet(item: first, close: {}, choose: { _ in })
    })
    try await capture("custom", session, view.oaSheet(isPresented: .constant(true), triage: true) {
      SnoozeSheet(item: first, close: {}, choose: { _ in }, custom: true)
    })
    model.filters.select(.snoozed)
    await model.load()
    XCTAssertEqual(model.sections.first?.items.first?.snoozed, true)
    try await capture("snoozed", session, view)
    model.filters.select(.updates)
    await model.load()
    let own = try XCTUnwrap(model.sections.flatMap(\.items).first(where: \.isOwnOpenAsk))
    let verified = await model.withdrawalDetails(own)
    let question = try XCTUnwrap(verified)
    try await capture("updates", session, view)
    await session.routes.showOnlyOwn(true)
    await model.load()
    try await capture("own", session, view)
    try await capture("withdraw", session, view.oaSheet(isPresented: .constant(true), triage: true) {
      WithdrawSheet(item: own, ask: question, close: {}, confirm: {})
    })
    await session.routes.showOnlyOwn(false)
    model.filters.select(.mentions)
    await model.load()
    XCTAssertEqual(model.sections.flatMap(\.items).map(\.kind), ["mention"])
    try await capture("mentions", session, view)
    model.filters.select(.needsYou)
    model.filters.search("project:acme type:ask")
    await model.load()
    XCTAssertEqual(model.suggestions, ["project:acme", "from:Product", "folder:board", "type:ask", "is:blocking",
                                      "agent:Design", "page:Q4", "is:decided", "is:changed", "type:mention"])
    try await capture("query", session, view) { window in
      self.field(in: window)?.becomeFirstResponder()
    }
    model.filters.search("from:Noah")
    await model.load()
    XCTAssertTrue(model.sections.isEmpty)
    XCTAssertEqual(model.badge, 2)
    try await capture("zero", session, view)
  }

  func testLibraryAndFolder() async throws {
    let session = try await session(.library)
    XCTAssertEqual(session.native.libraryFormats, LibraryFormat.allCases)
    let model = LibraryModel(source: session.client)
    let view = LibraryView(model: model)
    await model.load()
    XCTAssertEqual(model.recent.count, 10)
    let folder = try XCTUnwrap(model.folders.first)
    try await capture("library", session, view)
    try await capture("formats", session, view.oaSheet(isPresented: .constant(true), triage: true) {
      LibraryFilterSheet(model: model, close: {})
    })
    model.filters.formats = [.doc, .pdf]
    await model.search()
    XCTAssertEqual(model.recent.map(\.format), ["doc", "pdf"])
    try await capture("filtered", session, view)
    model.clearFilters()
    model.query = "Volcano"
    await model.search()
    XCTAssertTrue(model.recent.isEmpty)
    try await capture("libzero", session, view)
    let child = LibraryModel(source: session.client, folder: folder)
    await child.load()
    XCTAssertEqual(child.visibleFolders.count, 2)
    try await capture("folder", session, NavigationStack {
      LibraryBrowser(model: child, backTitle: "Library")
    })
    await session.routes.showEmptyBoard()
    let empty = LibraryModel(source: session.client, folder: folder)
    await empty.load()
    XCTAssertTrue(empty.visibleFolders.isEmpty && empty.recent.isEmpty)
    try await capture("folderempty", session, NavigationStack {
      LibraryBrowser(model: empty, backTitle: "Library")
    })
  }

  func testPresenceAndRecovery() async throws {
    let session = try await session(.inbox)
    session.env.agentsPath = [.reader(ReaderTarget(artifactId: "memo", title: "Q4 Board Memo",
                                                  version: 2, backTitle: "Agents", openSheet: false))]
    session.env.showAgentStatus()
    XCTAssertEqual(session.env.tab, .agents)
    XCTAssertTrue(session.env.agentsPath.isEmpty)
    let model = session.native.agents
    await model.refresh()
    XCTAssertEqual(model.groups.count, 2)
    XCTAssertEqual(model.groups.map(\.title), ["Acme Platform · acme/platform", "Finance · acme/finance"])
    XCTAssertEqual(model.groups.first?.cards.last?.pending.count, 1)
    XCTAssertEqual(model.groups.first?.cards.first?.artifact?.title, "Q4 Board Memo")
    try await capture("agents", session, AgentsView())
    await session.routes.setRoster(.offline)
    await model.refresh()
    XCTAssertTrue(model.unavailable)
    XCTAssertEqual(model.groups.count, 2)
    try await capture("agentfail", session, AgentsView())
    await session.routes.setRoster(.long)
    await model.refresh()
    XCTAssertNil(model.groups.first?.cards.last?.agent.machine)
    try await capture("agentlong", session, AgentsView())
    await session.routes.setRoster(.empty)
    await model.refresh()
    XCTAssertFalse(model.unavailable)
    XCTAssertTrue(model.groups.isEmpty)
    try await capture("agentempty", session, AgentsView())
  }

  private func field(in view: UIView) -> UITextField? {
    if let field = view as? UITextField { return field }
    for child in view.subviews {
      if let field = field(in: child) { return field }
    }
    return nil
  }

  private func capture<V: View>(_ state: String, _ session: Session, _ view: V,
                                prepare: ((UIWindow) -> Void)? = nil) async throws {
    print("Rendering M2 \(state)")
    // The cards hydrate the visible rows after the first layout pass.
    // Capture the rendered recipient and child counts, not a network race.
    let paths = switch state {
    case "own", "withdraw", "updates": ["/api/v1/artifacts/memo/comments"]
    case "library", "formats", "filtered", "libzero":
      ["board", "design", "finance"].map { "/api/v1/folders/\($0)/children" }
    case "folder": ["r", "a"].map { "/api/v1/folders/\($0)/children" }
    default: [String]()
    }
    let received = await session.routes.expectRequests(paths)
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let prior = scene.keyWindow
    let window = UIWindow(windowScene: scene)
    let host = UIHostingController(rootView: view.environment(session.env).tint(OA.accent))
    window.rootViewController = host
    defer {
      window.isHidden = true
      window.rootViewController = nil
      prior?.makeKey()
    }
    try await render(state) {
      window.makeKeyAndVisible()
      window.layoutIfNeeded()
    }
    if let received {
      try await Self.waitForSignal(received, state: state)
      try await render(state) { window.layoutIfNeeded() }
    }
    if let prepare {
      try await render(state) {
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) { prepare(window) }
        window.layoutIfNeeded()
      }
    }
    let png = UIGraphicsImageRenderer(bounds: window.bounds).pngData { _ in
      XCTAssertTrue(window.drawHierarchy(in: window.bounds, afterScreenUpdates: true))
    }
    XCTAssertFalse(png.isEmpty)
    let shot = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
    shot.name = "m2-\(state).png"
    shot.lifetime = .keepAlways
    add(shot)
  }

  /// Wait for a display refresh. A transaction completion can wait forever
  /// when a system view or a text cursor has a repeating animation.
  @MainActor private final class Frame: NSObject {
    let rendered = XCTestExpectation(description: "Display refresh")

    @objc func draw(_ link: CADisplayLink) {
      link.invalidate()
      rendered.fulfill()
    }
  }

  private func render(_ state: String, _ updates: () -> Void) async throws {
    UIView.performWithoutAnimation(updates)
    let frame = Frame()
    let link = CADisplayLink(target: frame, selector: #selector(Frame.draw(_:)))
    link.add(to: .main, forMode: .common)
    defer { link.invalidate() }
    try await Self.waitForSignal(frame.rendered, state: state)
  }

  private enum CaptureError: Error { case timedOut(String, String) }

  private nonisolated static func waitForSignal(_ ready: XCTestExpectation, state: String) async throws {
    let result = await XCTWaiter.fulfillment(of: [ready], timeout: 10)
    guard result == .completed else { throw CaptureError.timedOut(state, ready.expectationDescription) }
  }
}
