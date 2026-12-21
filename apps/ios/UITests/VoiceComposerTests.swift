import XCTest

@MainActor
final class VoiceComposerTests: XCTestCase {
  private func launch(_ screen: String) -> XCUIApplication {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US",
                           "-OADemoMode", "YES", "-OAStudioProof", "YES", "-OADemoScreen", screen]
    app.launch()
    XCTAssertTrue(app.windows["studio-web-ready"].waitForExistence(timeout: 20))
    return app
  }

  private func capture(_ app: XCUIApplication, _ name: String) {
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }

  func testStopAndEditKeepsTheTranscript() {
    let app = launch("voice")
    let stop = app.buttons["Stop & edit"]
    XCTAssertTrue(stop.waitForExistence(timeout: 10))
    capture(app, "voice-listening")
    stop.tap()
    let editor = app.textViews.firstMatch
    XCTAssertTrue(editor.waitForExistence(timeout: 10))
    XCTAssertTrue((editor.value as? String)?.contains("2.8x conversion rate") == true)
    let post = app.buttons["Post comment"]
    XCTAssertTrue(post.waitForExistence(timeout: 5))
    XCTAssertTrue(post.isEnabled)
    XCTAssertTrue(post.isHittable)
    capture(app, "voice-review")
  }

  func testPermissionPrePromptOffersContinueAndTypeInstead() {
    let app = launch("voice-permission")
    let continueButton = app.buttons["Continue"]
    let typeButton = app.buttons["Type instead"]
    XCTAssertTrue(continueButton.waitForExistence(timeout: 10))
    XCTAssertTrue(typeButton.exists)
    XCTAssertFalse(app.buttons["Stop & edit"].exists)
    capture(app, "voice-permission")

    continueButton.tap()
    XCTAssertTrue(app.buttons["Stop & edit"].waitForExistence(timeout: 10))
  }

  func testInterruptionAndSilenceStatesPreserveDraftInReview() {
    let interruptedApp = launch("voice-interrupted")
    XCTAssertTrue(interruptedApp.staticTexts["Dictation interrupted"].waitForExistence(timeout: 10))
    XCTAssertTrue(interruptedApp.buttons["Post comment"].exists)
    capture(interruptedApp, "voice-interrupted")
    interruptedApp.terminate()

    let silenceApp = launch("voice-silence")
    XCTAssertTrue(silenceApp.staticTexts["No speech detected"].waitForExistence(timeout: 10))
    XCTAssertTrue(silenceApp.buttons["Dictate more"].exists)
    capture(silenceApp, "voice-silence")
  }
}
