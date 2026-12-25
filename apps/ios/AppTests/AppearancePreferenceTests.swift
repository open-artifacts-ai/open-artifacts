import OpenArtifactsCore
import SwiftUI
import XCTest
@testable import OpenArtifacts

@MainActor
final class AppearancePreferenceTests: XCTestCase {
  private func makeIsolatedDefaults() -> (UserDefaults, String) {
    let suite = "app.openartifacts.tests.appearance.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defaults.removePersistentDomain(forName: suite)
    return (defaults, suite)
  }

  func testDefaultAndCorruptValuesFallbackToSystem() {
    let (defaults, suite) = makeIsolatedDefaults()
    defer { defaults.removePersistentDomain(forName: suite) }

    XCTAssertEqual(AppAppearance.load(from: defaults), .system)

    defaults.set("sepia", forKey: AppAppearance.storageKey)
    XCTAssertEqual(AppAppearance.load(from: defaults), .system)
  }

  func testColorSchemeAndUserInterfaceStyleMappings() {
    XCTAssertEqual(AppAppearance.allCases, [.system, .light, .dark])
    XCTAssertEqual(AppAppearance.allCases.map(\.title), ["System", "Light", "Dark"])

    XCTAssertNil(AppAppearance.system.colorScheme)
    XCTAssertEqual(AppAppearance.system.userInterfaceStyle, .unspecified)

    XCTAssertEqual(AppAppearance.light.colorScheme, .light)
    XCTAssertEqual(AppAppearance.light.userInterfaceStyle, .light)

    XCTAssertEqual(AppAppearance.dark.colorScheme, .dark)
    XCTAssertEqual(AppAppearance.dark.userInterfaceStyle, .dark)
  }

  func testPersistenceAndShareExtensionReloadParity() {
    let (defaults, suite) = makeIsolatedDefaults()
    defer { defaults.removePersistentDomain(forName: suite) }

    let appStore = AppearanceStore(defaults: defaults)
    XCTAssertEqual(appStore.selection, .system)

    appStore.selection = .dark
    XCTAssertEqual(defaults.string(forKey: AppAppearance.storageKey), "dark")

    // Cold Share Extension instance reading the same App Group suite.
    let extensionStore = AppearanceStore(defaults: defaults)
    XCTAssertEqual(extensionStore.selection, .dark)
    XCTAssertEqual(extensionStore.selection.colorScheme, .dark)
    XCTAssertEqual(extensionStore.selection.userInterfaceStyle, .dark)

    // Warm Share Extension reloading after user changes Settings in the main app.
    appStore.selection = .light
    extensionStore.reload()
    XCTAssertEqual(extensionStore.selection, .light)
    XCTAssertEqual(extensionStore.selection.colorScheme, .light)
    XCTAssertEqual(extensionStore.selection.userInterfaceStyle, .light)

    appStore.selection = .system
    extensionStore.reload()
    XCTAssertEqual(extensionStore.selection, .system)
    XCTAssertNil(extensionStore.selection.colorScheme)
    XCTAssertEqual(extensionStore.selection.userInterfaceStyle, .unspecified)
  }

  func testAppGroupIdentifierMatchesSharedContainer() {
    XCTAssertEqual(AppGroup.identifier, "group.app.openartifacts.ios")
    XCTAssertEqual(AppAppearance.storageKey, "oa.appearance")
  }

  func testSettingsAndShareSheetMeasureAcrossAllAppearances() async {
    let (defaults, suite) = makeIsolatedDefaults()
    defer { defaults.removePersistentDomain(forName: suite) }

    let store = AppearanceStore(defaults: defaults)
    let source = DemoDataSource()
    let env = StudioEnvironment(
      source: source,
      workspaceLabel: "acme.open-artifacts.app",
      workspaceOrigin: "https://acme.open-artifacts.app",
      deviceLabel: "this iPhone",
      thumbnailLoader: ThumbnailLoader(client: nil)
    )
    let settingsModel = SettingsModel(source: source)
    await settingsModel.load(systemAuthorized: true)

    for mode in AppAppearance.allCases {
      store.selection = mode

      let settingsHost = UIHostingController(
        rootView: SettingsView(model: settingsModel)
          .environment(env)
          .environment(store)
          .oaAppearance(store.selection)
      )
      let settingsSize = settingsHost.sizeThatFits(in: CGSize(width: 390, height: 844))
      XCTAssertGreaterThan(settingsSize.width, 0)
      XCTAssertGreaterThan(settingsSize.height, 0)

      let shareModel = ShareModel.demo("share-dest-error", close: {})
      let shareHost = UIHostingController(
        rootView: ShareSheetView(model: shareModel)
          .environment(store)
          .oaAppearance(store.selection)
      )
      let shareSize = shareHost.sizeThatFits(in: CGSize(width: 390, height: 640))
      XCTAssertGreaterThan(shareSize.width, 0)
      XCTAssertGreaterThan(shareSize.height, 0)
    }
  }

  func testReaderWebViewsSyncInterfaceStyleForLightAndDark() {
    XCTAssertEqual(ArtifactWebView.interfaceStyle(for: .light), .light)
    XCTAssertEqual(ArtifactWebView.interfaceStyle(for: .dark), .dark)
    XCTAssertEqual(SavedReader.interfaceStyle(for: .light), .light)
    XCTAssertEqual(SavedReader.interfaceStyle(for: .dark), .dark)

    let savedHTML = SavedReader.html("<p>Offline summary</p>")
    XCTAssertTrue(savedHTML.contains("@media(prefers-color-scheme:dark)"))
    XCTAssertTrue(savedHTML.contains("@media(prefers-color-scheme:light)"))
  }

  func testAgentsSkeletonMeasuresInStandardAndAccessibilityType() {
    let standard = UIHostingController(rootView: StudioSkeleton(surface: .agents))
      .sizeThatFits(in: CGSize(width: 358, height: 600))
    XCTAssertGreaterThan(standard.width, 0)
    XCTAssertGreaterThan(standard.height, 0)

    let accessible = UIHostingController(
      rootView: StudioSkeleton(surface: .agents).environment(\.dynamicTypeSize, .accessibility3)
    )
    accessible.traitOverrides.userInterfaceStyle = .dark
    let accessibleSize = accessible.sizeThatFits(in: CGSize(width: 358, height: 600))
    XCTAssertGreaterThan(accessibleSize.width, 0)
    XCTAssertGreaterThan(accessibleSize.height, 0)
  }
}
