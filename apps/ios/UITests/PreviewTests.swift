import XCTest

/// Deterministic reference captures for Studio review. Fixture UI only.
/// The separate LaunchTests always start the real app without demo arguments.
final class PreviewTests: XCTestCase {
  @MainActor
  func testPreviewGallery() {
    let states = [
      ("signin", "Continue"), ("signin-switcher", "Add workspace"), ("signin-error", "Try again"),
      ("inbox", "Send answer"), ("inbox-swipe", "Snooze"), ("inbox-empty", "All caught up"),
      ("library", "Q4 Board Memo"), ("folder", "Open Artifacts"), ("settings", "iPhone Push Alerts"),
      ("reader", "Comments ("), ("sheet", "Done"),
      ("voice", "Stop & edit"), ("voice-review", "Post comment"), ("voice-denied", "Type instead"),
      ("share", "Save to Open Artifacts"), ("share-attach", "Attach to Q4 Board Memo"),
      ("share-saved", "Saved to Open Artifacts"), ("share-dest-error", "Save to Unfiled"),
      ("share-note-error", "Retry note")
    ]
    for (screen, signal) in states {
      let app = XCUIApplication()
      app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US",
                             "-OADemoMode", "YES", "-OADemoScreen", screen]
      app.launch()
      let visible = app.descendants(matching: .any)
        .matching(NSPredicate(format: "label CONTAINS[c] %@", signal)).firstMatch
      let ready = visible.waitForExistence(timeout: 12)
      if ["reader", "sheet", "voice", "voice-review", "voice-denied"].contains(screen) {
        XCTAssertTrue(app.windows["studio-web-ready"].waitForExistence(timeout: 20), screen)
      }
      let shot = XCTAttachment(screenshot: app.screenshot())
      shot.name = "Studio-" + screen
      shot.lifetime = .keepAlways
      add(shot)
      XCTAssertTrue(ready, screen + " expected " + signal)
      app.terminate()
    }
  }
}
