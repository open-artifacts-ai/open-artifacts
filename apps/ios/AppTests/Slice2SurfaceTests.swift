import OpenArtifactsCore
import SwiftUI
import XCTest
@testable import OpenArtifacts

@MainActor
final class Slice2SurfaceTests: XCTestCase {
  private func makeSession(_ tab: OATab = .inbox) async throws -> (StudioEnvironment, InboxSearchModel, AgentsModel, APIClient) {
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
    return (env, try XCTUnwrap(native.inbox), native.agents, client)
  }

  func testInboxNeedsYouUpdatesSeparationAndInlineGraceRender() async throws {
    let (env, model, _, _) = try await makeSession(.inbox)
    XCTAssertEqual(InboxModel.Segment.allCases, [.needsYou, .updates])
    XCTAssertEqual(model.badge, 2)
    XCTAssertEqual(model.unreadUpdates, 2)
    await model.load()

    let ask = CommentAsk(
      question: "Use $4.2M as the headline ARR in the board deck?",
      options: [
        AskOption(id: "use", label: "Use $4.2M"),
        AskOption(id: "hold", label: "Hold for review"),
      ],
      role: "decide"
    )
    let first = try XCTUnwrap(model.sections.first?.items.first)
    model.registerInlineAsk(
      InboxModel.AskRef(artifactId: "memo", threadId: "t-arr", commentId: "arr", ask: ask),
      for: first.id
    )
    XCTAssertTrue(model.chooseInlineOption(itemId: first.id, optionId: "use"))
    XCTAssertTrue(model.inlinePhases[first.id]?.isGrace == true)

    let host = UIHostingController(rootView: TriageInbox(model: model).environment(env))
    let size = host.sizeThatFits(in: CGSize(width: 390, height: 844))
    XCTAssertGreaterThan(size.height, 0)

    model.undoInlineChoice(itemId: first.id)
    XCTAssertNil(model.inlinePhases[first.id])
    XCTAssertEqual(model.badge, 2)
  }

  func testLibraryPinnedAndPageLabelRender() async throws {
    let (env, _, _, client) = try await makeSession(.library)
    let model = LibraryModel(source: client)
    await model.load()
    XCTAssertEqual(Presentation.formatLabel("html"), "Page")
    XCTAssertEqual(model.rootPinned.map(\.id), ["memo"])

    let host = UIHostingController(rootView: LibraryView(model: model).environment(env))
    let size = host.sizeThatFits(in: CGSize(width: 390, height: 844))
    XCTAssertGreaterThan(size.height, 0)
  }

  func testAgentsSearchAndFailedSelfCheckRouting() async throws {
    let (env, _, agents, _) = try await makeSession(.inbox)
    env.agentsPath = [.reader(ReaderTarget(
      artifactId: "memo", title: "Q4 Board Memo", version: 2, backTitle: "Agents", openSheet: false
    ))]
    // Simulates tapping a failed self-check (machine_update) from Updates
    env.showAgentStatus()
    XCTAssertEqual(env.tab, .agents)
    XCTAssertTrue(env.agentsPath.isEmpty)

    await agents.refresh()
    XCTAssertEqual(agents.filteredGroups.count, 2)
    agents.query = "Noah"
    XCTAssertTrue(agents.filteredGroups.isEmpty)

    let host = UIHostingController(rootView: AgentsView().environment(env))
    let size = host.sizeThatFits(in: CGSize(width: 390, height: 844))
    XCTAssertGreaterThan(size.height, 0)
  }
}
