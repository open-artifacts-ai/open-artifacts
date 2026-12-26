import OpenArtifactsCore
import SwiftUI
import XCTest
@testable import OpenArtifacts

@MainActor
final class LiquidGlassChromeTests: XCTestCase {
  func testFourNativeTabsWithoutDecisionsOrSearch() {
    XCTAssertEqual(OATab.allCases, [.inbox, .library, .agents, .settings])
    XCTAssertEqual(OATab.allCases.map(\.title), ["Inbox", "Library", "Agents", "Settings"])
    for tab in OATab.allCases {
      XCTAssertNotNil(UIImage(systemName: tab.systemImage), "Missing SF Symbol \(tab.systemImage) for \(tab.title)")
    }
  }

  func testDividerWidthStrengthensForIncreasedContrast() {
    XCTAssertEqual(OA.dividerWidth(for: .standard), OA.hairline)
    XCTAssertEqual(OA.dividerWidth(for: .increased), 1)
  }

  func testActiveSearchPersistsPerTabAcrossSwitches() {
    let source = DemoDataSource()
    let env = StudioEnvironment(
      source: source,
      workspaceLabel: "acme.open-artifacts.app",
      workspaceOrigin: "https://acme.open-artifacts.app",
      thumbnailLoader: ThumbnailLoader(client: nil)
    )
    XCTAssertFalse(env.isSearching)

    env.tab = .inbox
    env.setSearching(true, for: .inbox)
    XCTAssertTrue(env.isSearching)

    env.tab = .library
    XCTAssertFalse(env.isSearching)

    env.tab = .inbox
    XCTAssertTrue(env.isSearching)

    env.setSearching(false, for: .inbox)
    XCTAssertFalse(env.isSearching)
  }

  func testProgressiveGlassHelpersMeasureWithoutNesting() {
    let siblings = OAGlassContainer(spacing: 8) {
      HStack(spacing: 8) {
        Text("Comments (3)")
          .padding(.horizontal, 12)
          .padding(.vertical, 8)
          .oaGlassCapsule()
        Text("Voice")
          .padding(.horizontal, 12)
          .padding(.vertical, 8)
          .oaGlassCapsule(interactive: true, fallback: .thin)
      }
    }

    let standaloneSurface = VStack(spacing: 8) {
      Text("Floating bar")
      OAHairline()
    }
    .padding(10)
    .oaGlassSurface(in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    .oaAnimation(.snappy(duration: 0.22), value: true)

    let standardSiblings = UIHostingController(rootView: siblings)
      .sizeThatFits(in: CGSize(width: 390, height: 200))
    let standardStandalone = UIHostingController(rootView: standaloneSurface)
      .sizeThatFits(in: CGSize(width: 390, height: 200))
    XCTAssertGreaterThan(standardSiblings.width, 0)
    XCTAssertGreaterThan(standardSiblings.height, 0)
    XCTAssertGreaterThan(standardStandalone.width, 0)
    XCTAssertGreaterThan(standardStandalone.height, 0)

    let accessibleHost = UIHostingController(rootView: VStack(spacing: 12) {
      siblings
      standaloneSurface
    }.environment(\.dynamicTypeSize, .accessibility3))
    accessibleHost.traitOverrides.accessibilityContrast = .high
    let accessibleSize = accessibleHost.sizeThatFits(in: CGSize(width: 390, height: 500))
    XCTAssertGreaterThan(accessibleSize.height, standardSiblings.height + standardStandalone.height)
  }

  func testTabBarMinimizeHelperComposesInStandardAndAccessibilitySizes() {
    let minimized = TabView {
      Text("Inbox").tabItem { Label("Inbox", systemImage: "tray") }
    }
    .oaTabBarMinimize(true)

    let pinned = TabView {
      Text("Settings").tabItem { Label("Settings", systemImage: "gearshape") }
    }
    .oaTabBarMinimize(false)
    .environment(\.dynamicTypeSize, .accessibility3)

    let minSize = UIHostingController(rootView: minimized).sizeThatFits(in: CGSize(width: 390, height: 844))
    let pinSize = UIHostingController(rootView: pinned).sizeThatFits(in: CGSize(width: 390, height: 844))
    XCTAssertGreaterThan(minSize.height, 0)
    XCTAssertGreaterThan(pinSize.height, 0)
  }

  func testSettingsViewAndTabShellRenderNatively() async throws {
    let source = DemoDataSource()
    let env = StudioEnvironment(
      source: source,
      workspaceLabel: "acme.open-artifacts.app",
      workspaceOrigin: "https://acme.open-artifacts.app",
      deviceLabel: "this iPhone",
      thumbnailLoader: ThumbnailLoader(client: nil)
    )
    env.inboxBadge = 2

    let settingsModel = SettingsModel(source: source)
    await settingsModel.load(systemAuthorized: true)
    try await studioCapture("slice1-settings", env: env, view: SettingsView(model: settingsModel))

    let shell = TabShell(initialScreen: "inbox", initialRoute: nil)
    try await studioCapture("slice1-tabshell", env: env, view: shell)
  }

  func testInboxSegmentControlMeasuresWithCountPills() {
    let segment = InboxSegmentControl(
      selection: .needsYou,
      needsYouCount: 3,
      unreadUpdatesCount: 2,
      onSelect: { _ in }
    )
    let standard = UIHostingController(rootView: segment)
      .sizeThatFits(in: CGSize(width: 358, height: 100))
    let accessible = UIHostingController(
      rootView: segment.environment(\.dynamicTypeSize, .accessibility3)
    )
    .sizeThatFits(in: CGSize(width: 358, height: 200))
    XCTAssertGreaterThan(standard.width, 0)
    XCTAssertGreaterThan(standard.height, 0)
    XCTAssertGreaterThanOrEqual(accessible.height, standard.height)
  }
}
