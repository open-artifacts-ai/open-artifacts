import XCTest

/// Deterministic reference captures for Studio review. Fixture UI only.
/// The separate LaunchTests always start the real app without demo arguments.
final class PreviewTests: XCTestCase {
  @MainActor
  func testPreviewGallery() {
    let states = [
      ("signin", "Continue"), ("signin-switcher", "Add workspace"), ("signin-error", "Try again"),
      ("inbox", "Send answer"), ("inbox-swipe", "Snooze"), ("inbox-empty", "All caught up"),
      ("library", "Q4 Board Memo"), ("folder", "ROI Calculator"), ("settings", "Nothing (Inbox only)"),
      ("folder-leaf", "Q4 Board Memo"), ("folder-empty", "No artifacts in this folder yet"),
      ("folder-folders", "Desktop"), ("folder-long", "International launch readiness"),
      ("folder-search", "Q3 Launch Poll"), ("folder-filtered", "ROI Calculator"),
      ("folder-none", "Clear search and filters"), ("folder-loading", "Loading folder"),
      ("folder-error", "Try again"),
      ("reader", "Comments ("), ("sheet", "Done"),
      ("voice", "Stop & edit"), ("voice-review", "Post comment"), ("voice-denied", "Type instead"),
      ("share", "Save to Open Artifacts"), ("share-attach", "Attach to Q4 Board Memo"),
      ("share-attach-saved", "Attached to Q4 Board Memo"), ("share-attach-queued", "Queued on this device"),
      ("share-saved", "Saved to Captures"), ("share-dest-error", "Save to Unfiled"),
      ("share-note-error", "Retry note"), ("share-queued", "Queued on this device"),
      ("share-reauth", "Sign in again")
    ]
    for (screen, signal) in states {
      let app = XCUIApplication()
      app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US",
                             "-OADemoMode", "YES", "-OAStudioProof", "YES", "-OADemoScreen", screen]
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
      if screen == "folder-long" {
        let long = app.buttons["artifact-a-q3-poll"]
        let short = app.buttons["artifact-a-roi"]
        XCTAssertTrue(long.exists && short.exists)
        XCTAssertEqual(long.frame.maxY, short.frame.maxY, accuracy: 0.5)
        XCTAssertEqual(long.frame.width, short.frame.width, accuracy: 0.5)
      }
      if screen == "folder-error" || screen == "folder-none" {
        app.buttons[signal].tap()
        let restored = app.descendants(matching: .any)
          .matching(NSPredicate(format: "label CONTAINS %@", "ROI Calculator")).firstMatch
        XCTAssertTrue(restored.waitForExistence(timeout: 10), screen)
      }
      app.terminate()
    }
  }

  @MainActor
  func testPDFActivitySheet() {
    let app = XCUIApplication()
    app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US",
                           "-OADemoMode", "YES", "-OAStudioProof", "YES", "-OADemoScreen", "m1-pdf-handoff"]
    app.launch()
    defer { app.terminate() }
    let systemAction = app.descendants(matching: .any).matching(NSPredicate(
      format: "label CONTAINS[c] 'Save to Files' OR label == 'AirDrop' OR label == 'Copy' OR label == 'Print'"
    )).firstMatch
    let presented = systemAction.waitForExistence(timeout: 45)
    let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    shot.name = "m3-sharepdf"
    shot.lifetime = .keepAlways
    add(shot)
    XCTAssertTrue(presented, "Expected the system activity list for the exported file")
  }

  @MainActor
  func testSwipeMentionToSnooze() {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US",
                           "-OADemoMode", "YES", "-OADemoScreen", "inbox"]
    app.launch()
    let row = app.staticTexts["Q4 Board Memo"]
    XCTAssertTrue(row.waitForExistence(timeout: 15))
    let snooze = app.buttons["swipe-snooze"]
    XCTAssertFalse(snooze.exists)
    let body = app.staticTexts.matching(
      NSPredicate(format: "label CONTAINS %@", "updated the cohort table")
    ).firstMatch
    XCTAssertTrue(body.waitForExistence(timeout: 5))
    body.swipeLeft()
    XCTAssertTrue(snooze.waitForExistence(timeout: 10))
    XCTAssertEqual(snooze.label, "Snooze 1 hour")
    XCTAssertTrue(app.buttons["swipe-done"].exists)
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = "Gesture-revealed-actions"
    shot.lifetime = .keepAlways
    add(shot)
    snooze.tap()
    XCTAssertTrue(row.waitForNonExistence(timeout: 10))
    XCTAssertTrue(app.buttons["Send answer"].exists)
  }
}
