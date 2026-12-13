import XCTest

/// Exercise the same sheet the extension uses, with deterministic failures
/// supplied by the Debug host. Network behavior is covered in ShareTests.
@MainActor
final class ShareRecoveryTests: XCTestCase {
  private func launch(_ screen: String) -> XCUIApplication {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US",
                           "-OADemoMode", "YES", "-OADemoScreen", screen]
    app.launch()
    return app
  }

  func testUnavailableDestinationsAllowOnlyUnfiledUntilRetry() {
    let app = launch("share-dest-error")
    let fallback = app.buttons["Save to Unfiled"]
    XCTAssertTrue(fallback.waitForExistence(timeout: 15))
    XCTAssertTrue(fallback.isEnabled)
    XCTAssertFalse(app.buttons["Only me"].exists)
    app.buttons["Attach to page"].tap()
    let attach = app.buttons["Attach"]
    XCTAssertTrue(attach.waitForExistence(timeout: 5))
    XCTAssertFalse(attach.isEnabled)
    app.buttons["Retry"].tap()
    XCTAssertTrue(app.buttons["share-target-page"].waitForExistence(timeout: 5))
    XCTAssertFalse(attach.isEnabled)
    app.buttons["New artifact"].tap()
    XCTAssertTrue(app.buttons["Save to Open Artifacts"].waitForExistence(timeout: 5))
  }

  func testSavedFileOffersNoteOnlyRetry() {
    let app = launch("share-note-error")
    let retry = app.buttons["Retry note"]
    XCTAssertTrue(retry.waitForExistence(timeout: 15))
    XCTAssertTrue(app.staticTexts["@Product summarize key renewal terms"].exists)
    XCTAssertTrue(app.buttons["Skip & Done"].exists)
    XCTAssertFalse(app.buttons["Save to Open Artifacts"].exists)
    retry.tap()
    XCTAssertTrue(app.staticTexts["Note posted to the new page."].waitForExistence(timeout: 5))
    XCTAssertFalse(retry.exists)
    XCTAssertFalse(app.buttons["Save to Open Artifacts"].exists)
  }
}
