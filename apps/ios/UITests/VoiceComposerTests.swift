import XCTest

final class VoiceComposerTests: XCTestCase {
  @MainActor
  func testStopAndEditKeepsTheTranscript() {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US",
                           "-OADemoMode", "YES", "-OAStudioProof", "YES", "-OADemoScreen", "voice"]
    app.launch()
    XCTAssertTrue(app.windows["studio-web-ready"].waitForExistence(timeout: 20))
    let stop = app.buttons["Stop & edit"]
    XCTAssertTrue(stop.waitForExistence(timeout: 10))
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = "voice-listening"
    shot.lifetime = .keepAlways
    add(shot)
    stop.tap()
    let editor = app.textViews.firstMatch
    XCTAssertTrue(editor.waitForExistence(timeout: 10))
    XCTAssertTrue((editor.value as? String)?.contains("2.8x conversion rate") == true)
    XCTAssertTrue(app.buttons["Post comment"].isEnabled)
  }
}
