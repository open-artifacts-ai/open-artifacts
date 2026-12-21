import XCTest

final class VoiceProofTests: XCTestCase {
  @MainActor
  func testVoiceStates() {
    for (screen, signal) in [("m1-voice", "Stop & edit"), ("m1-review", "Keep as text"), ("voice-denied", "Try again")] {
      let app = XCUIApplication()
      app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US", "-OADemoMode", "YES", "-OAStudioProof", "YES", "-OADemoScreen", screen]
      app.launch()
      _ = app.windows["studio-web-ready"].waitForExistence(timeout: 20)
      let ready = app.buttons[signal].waitForExistence(timeout: 12)
      let shot = XCTAttachment(screenshot: app.screenshot())
      shot.name = screen
      shot.lifetime = .keepAlways
      add(shot)
      XCTAssertTrue(ready)
      if screen == "m1-voice" { XCTAssertFalse(app.buttons["Send now"].isEnabled) }
      if screen == "m1-review" && ready {
        XCTAssertFalse(app.buttons["Send comment"].isEnabled)
        app.buttons[signal].tap()
        XCTAssertTrue(app.buttons["Send comment"].isEnabled)
      }
      app.terminate()
    }
  }
}
