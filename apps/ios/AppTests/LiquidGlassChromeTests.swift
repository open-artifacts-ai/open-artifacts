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

  func testProgressiveGlassHelpersMeasureCleanly() {
    let sample = OAGlassContainer(spacing: 8) {
      HStack(spacing: 8) {
        Text("Comments (3)")
          .padding(.horizontal, 12)
          .padding(.vertical, 8)
          .oaGlassCapsule()
        Text("Voice")
          .padding(.horizontal, 12)
          .padding(.vertical, 8)
          .oaGlassCapsule(interactive: true, fallback: .thin)
        OAHairline()
      }
      .padding(8)
      .oaGlassSurface(in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }

    let standardSize = UIHostingController(rootView: sample).sizeThatFits(in: CGSize(width: 390, height: 200))
    XCTAssertGreaterThan(standardSize.width, 0)
    XCTAssertGreaterThan(standardSize.height, 0)

    let accessible = sample
      .environment(\.dynamicTypeSize, .accessibility3)
    let accessibleHost = UIHostingController(rootView: accessible)
    accessibleHost.traitOverrides.accessibilityContrast = .high
    let accessibleSize = accessibleHost.sizeThatFits(in: CGSize(width: 390, height: 400))
    XCTAssertGreaterThanOrEqual(accessibleSize.height, standardSize.height)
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
}
