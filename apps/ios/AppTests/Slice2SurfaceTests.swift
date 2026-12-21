import OpenArtifactsCore
import SwiftUI
import XCTest
@testable import OpenArtifacts

/// Deterministic Light + Dark Simulator captures for every Slice 2 surface state:
/// 1. Eligible inline Ask alongside a passkey/sensitive Ask routing to Review ask,
/// 2. Active 5-second grace countdown (Undo send / Send now, no checkmark or amber warning),
/// 3. .uncertain locked state after lost write (never blindly retries),
/// 4. Saved-search rename and native .confirmationDialog deletion,
/// 5. Library root Pinned + Page label + native .searchable,
/// 6. Filtered Agents .searchable (project groups, Away / stale, zero invented online status).
@MainActor
final class Slice2SurfaceTests: XCTestCase {
  private struct Session {
    let routes: SurfaceResponses
    let client: APIClient
    let env: StudioEnvironment
    let native: NativeTriage
    let inbox: InboxSearchModel
  }

  /// Holds the grace countdown deterministically at 5s until cancelled (zero sleeps).
  private actor PauseGate {
    private var waiters: [CheckedContinuation<Void, Error>] = []

    func pause(_: Duration) async throws {
      try await withTaskCancellationHandler {
        try await withCheckedThrowingContinuation { continuation in
          waiters.append(continuation)
        }
      } onCancel: {
        Task { await self.cancelAll() }
      }
    }

    private func cancelAll() {
      let pending = waiters
      waiters.removeAll()
      for waiter in pending {
        waiter.resume(throwing: CancellationError())
      }
    }
  }

  @MainActor
  @Observable
  private final class DeleteConfirmationBox {
    var target: SavedSearch?
  }

  private struct DeleteConfirmationHost: View {
    let model: InboxSearchModel
    @Bindable var box: DeleteConfirmationBox

    var body: some View {
      TriageInbox(model: model)
        .oaSheet(isPresented: .constant(true), triage: true) {
          SavedSearchSheet(model: model, close: {}, deleting: $box.target)
        }
    }
  }

  private func makeSession(_ tab: OATab = .inbox) async throws -> Session {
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
    let env = StudioEnvironment(
      source: client, workspaceLabel: "Acme", workspaceOrigin: workspace.origin,
      thumbnailLoader: ThumbnailLoader(client: client)
    )
    let native = try XCTUnwrap(NativeTriage(client: client, origin: workspace.origin, me: me))
    env.triage = native
    env.tab = tab
    env.inboxBadge = me.inbox?.needsYou ?? 0
    return Session(routes: routes, client: client, env: env, native: native, inbox: try XCTUnwrap(native.inbox))
  }

  func testInboxInlineEligibleGraceUncertainAndUpdatesCaptures() async throws {
    let session = try await makeSession(.inbox)
    let pause = PauseGate()
    let model = InboxSearchModel(
      client: session.client,
      account: session.env.workspaceOrigin + "|u",
      badge: 2,
      unreadUpdates: 2,
      sleepTick: { try await pause.pause($0) }
    )
    XCTAssertEqual(InboxModel.Segment.allCases, [.needsYou, .updates])
    await model.load()

    // Hydrate both open asks from SurfaceResponses:
    // - ask:arr on memo -> eligible for inline choices
    // - ask:cover on cover -> confirm: "passkey", routes to full page Review ask
    let items = model.sections.flatMap(\.items)
    for item in items {
      await model.loadInlineAsk(for: item)
    }
    XCTAssertEqual(model.inlineAsks["ask:arr"]?.ask.isEligibleForInlineChoice, true)
    XCTAssertEqual(model.inlineAsks["ask:cover"]?.ask.isEligibleForInlineChoice, false)

    let view = TriageInbox(model: model)

    // 1. Eligible inline Ask alongside passkey Ask routing to full page
    try await studioCapture("slice2-inbox-inline-eligible", env: session.env, view: view, ready: { _ in
      model.inlineAsks["ask:arr"] != nil && model.inlineAsks["ask:cover"] != nil
    })

    // 2. Active 5-second grace countdown (Undo send / Send now, zero checkmark, zero amber warning)
    XCTAssertTrue(model.chooseInlineOption(itemId: "ask:arr", optionId: "use"))
    XCTAssertEqual(model.inlinePhases["ask:arr"]?.isGrace, true)
    XCTAssertEqual(model.badge, 2)
    try await studioCapture("slice2-inbox-inline-grace", env: session.env, view: view, ready: { _ in
      model.inlinePhases["ask:arr"]?.isGrace == true
    })

    // 3. .uncertain state after 503 / lost write (locked options, honest banner, badge held at 2)
    await session.routes.setFailInlineAnswer(true)
    let committed = await model.sendInlineChoiceNow(itemId: "ask:arr")
    XCTAssertFalse(committed)
    XCTAssertEqual(model.inlinePhases["ask:arr"]?.isUncertain, true)
    XCTAssertEqual(model.badge, 2)
    try await studioCapture("slice2-inbox-inline-uncertain", env: session.env, view: view, ready: { _ in
      model.inlinePhases["ask:arr"]?.isUncertain == true
    })

    // 4. Updates unread bar + Mark all read separate from Needs you count
    model.filters.select(.updates)
    await model.load()
    try await studioCapture("slice2-inbox-updates-unread", env: session.env, view: view, ready: { _ in
      model.state == .loaded && model.unreadUpdates == 2
    })
  }

  func testSavedSearchRenameAndDeleteConfirmationCaptures() async throws {
    let session = try await makeSession(.inbox)
    let model = session.inbox
    await model.load()
    await model.loadSaved()
    let target = try XCTUnwrap(model.saved.first)

    // Saved-search rename sheet preserving original query
    let renameView = TriageInbox(model: model)
      .oaSheet(isPresented: .constant(true), triage: true) {
        SavedSearchSheet(model: model, close: {}, renaming: target, renameDraft: target.name)
      }
    try await studioCapture("slice2-saved-rename", env: session.env, view: renameView)

    // Native .confirmationDialog delete prompt presented over SavedSearchSheet
    let box = DeleteConfirmationBox()
    let deleteHost = DeleteConfirmationHost(model: model, box: box)
    try await studioCapture(
      "slice2-saved-list-before-delete",
      env: session.env,
      view: deleteHost,
      following: [
        (
          name: "slice2-saved-delete-confirm",
          advance: { box.target = target },
          ready: {
            UIApplication.shared.connectedScenes
              .compactMap { $0 as? UIWindowScene }
              .flatMap(\.windows)
              .contains { $0.rootViewController?.presentedViewController != nil }
          }
        ),
      ]
    )
  }

  func testLibraryPinnedAndPageLabelCapture() async throws {
    let session = try await makeSession(.library)
    let model = LibraryModel(source: session.client)
    await model.load()
    XCTAssertEqual(Presentation.formatLabel("html"), "Page")
    XCTAssertEqual(model.rootPinned.map(\.id), ["memo"])

    let folderChecks = await session.routes.expectRequests(
      ["board", "design", "finance"].map { "/api/v1/folders/\($0)/children" }
    )
    try await studioCapture(
      "slice2-library-pinned-page",
      env: session.env,
      view: LibraryView(model: model),
      received: folderChecks,
      ready: { _ in model.state == .loaded }
    )
  }

  func testAgentsSearchFilteredStaleAndZeroCaptures() async throws {
    let session = try await makeSession(.inbox)
    session.env.agentsPath = [.reader(ReaderTarget(
      artifactId: "memo", title: "Q4 Board Memo", version: 2, backTitle: "Agents", openSheet: false
    ))]
    // Failed self-check (machine_update) routing from Updates to Agents
    session.env.showAgentStatus()
    XCTAssertEqual(session.env.tab, .agents)
    XCTAssertTrue(session.env.agentsPath.isEmpty)

    let agents = session.native.agents
    await agents.refresh()
    XCTAssertEqual(agents.groups.count, 2)

    // Filtered by project namespace showing Away agent (never invents Online)
    agents.query = "finance"
    XCTAssertEqual(agents.filteredGroups.map(\.id), ["acme/finance"])
    XCTAssertEqual(agents.filteredGroups.first?.cards.first?.agent.online, false)
    try await studioCapture("slice2-agents-search-filtered", env: session.env, view: AgentsView())

    // Stale/offline roster while filtering by machine (shows Last seen, never Online)
    await session.routes.setRoster(.offline)
    await agents.refresh()
    agents.query = "studio-mac"
    XCTAssertTrue(agents.unavailable)
    XCTAssertEqual(agents.filteredGroups.map(\.id), ["acme/platform"])
    try await studioCapture("slice2-agents-search-stale", env: session.env, view: AgentsView())

    // Zero matches while searching Agents
    await session.routes.setRoster(.normal)
    await agents.refresh()
    agents.query = "Noah"
    XCTAssertTrue(agents.filteredGroups.isEmpty)
    try await studioCapture("slice2-agents-search-zero", env: session.env, view: AgentsView())
  }
}
