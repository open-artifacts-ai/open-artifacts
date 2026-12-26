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
    let send = app.buttons["Send now"]
    XCTAssertTrue(stop.waitForExistence(timeout: 10))
    XCTAssertTrue(send.exists)
    XCTAssertTrue(app.staticTexts["Voice comment"].exists)
    XCTAssertFalse(app.staticTexts["Voice Comment"].exists)
    XCTAssertTrue(app.staticTexts["Q4 Board Memo \u{00B7} v4"].exists)
    XCTAssertTrue(app.buttons["mention-role:design"].waitForExistence(timeout: 5))
    let listeningIndicator = app.descendants(matching: .any)["voice-listening-indicator"]
    XCTAssertTrue(listeningIndicator.waitForExistence(timeout: 5))
    XCTAssertTrue(app.frame.contains(listeningIndicator.frame))
    XCTAssertTrue(listeningIndicator.label.contains("Listening \u{00B7}"))
    let transcript = app.descendants(matching: .any)["voice-transcript-card"]
    XCTAssertTrue(transcript.waitForExistence(timeout: 5))
    XCTAssertLessThanOrEqual(transcript.frame.maxY, listeningIndicator.frame.minY + 1)
    capture(app, "voice-listening")
    XCTAssertGreaterThanOrEqual(stop.frame.height, 44)
    XCTAssertGreaterThanOrEqual(send.frame.height, 44)
    XCTAssertTrue(app.frame.contains(stop.frame))
    XCTAssertTrue(app.frame.contains(send.frame))
    XCTAssertTrue(stop.isHittable)
    XCTAssertTrue(send.isHittable)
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

  func testLongListeningTranscriptAutoScrollsNewestLineIntoView() {
    let app = launch("voice-listening-long")
    let listeningIndicator = app.descendants(matching: .any)["voice-listening-indicator"]
    XCTAssertTrue(listeningIndicator.waitForExistence(timeout: 10))
    XCTAssertTrue(app.frame.contains(listeningIndicator.frame))
    XCTAssertTrue(listeningIndicator.label.contains("Listening \u{00B7}"))

    let transcript = app.descendants(matching: .any)["voice-transcript-card"]
    XCTAssertTrue(transcript.waitForExistence(timeout: 5))
    XCTAssertTrue(transcript.label.contains("final line stays visible"))
    XCTAssertLessThanOrEqual(transcript.frame.maxY, listeningIndicator.frame.minY + 1)
    XCTAssertTrue(app.frame.contains(CGPoint(x: transcript.frame.midX, y: transcript.frame.maxY - 4)))
    let cancel = app.buttons["Cancel"]
    XCTAssertTrue(cancel.exists)
    XCTAssertTrue(cancel.isHittable)
    XCTAssertTrue(app.frame.contains(cancel.frame))
    XCTAssertTrue(app.staticTexts["Voice comment"].exists)
    capture(app, "voice-listening-long")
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
    let interruptedPost = interruptedApp.buttons["Post comment"]
    let interruptedDictate = interruptedApp.buttons["Dictate more"]
    XCTAssertTrue(interruptedPost.exists)
    XCTAssertTrue(interruptedDictate.exists)
    XCTAssertTrue(interruptedApp.frame.contains(interruptedPost.frame))
    XCTAssertTrue(interruptedApp.frame.contains(interruptedDictate.frame))
    capture(interruptedApp, "voice-interrupted")
    interruptedApp.terminate()

    let silenceApp = launch("voice-silence")
    XCTAssertTrue(silenceApp.staticTexts["No speech detected"].waitForExistence(timeout: 10))
    let silenceDictate = silenceApp.buttons["Dictate more"]
    let silencePost = silenceApp.buttons["Post comment"]
    XCTAssertTrue(silenceDictate.exists)
    XCTAssertTrue(silencePost.exists)
    XCTAssertTrue(silenceApp.frame.contains(silenceDictate.frame))
    XCTAssertTrue(silenceApp.frame.contains(silencePost.frame))
    XCTAssertTrue(silenceDictate.isHittable)
    capture(silenceApp, "voice-silence")
  }

  func testFallbackEmptyListeningFinishingAndDeniedStates() {
    let fallbackApp = launch("voice-fallback")
    XCTAssertTrue(fallbackApp.staticTexts["Speech recognition"].waitForExistence(timeout: 10))
    XCTAssertTrue(fallbackApp.buttons["Continue"].exists)
    XCTAssertTrue(fallbackApp.buttons["Type instead"].exists)
    XCTAssertFalse(fallbackApp.buttons["Stop & edit"].exists)
    capture(fallbackApp, "voice-fallback")
    fallbackApp.terminate()

    let emptyListeningApp = launch("voice-listening-empty")
    let stopEmpty = emptyListeningApp.buttons["Stop & edit"]
    let sendEmpty = emptyListeningApp.buttons["Send now"]
    XCTAssertTrue(stopEmpty.waitForExistence(timeout: 10))
    XCTAssertTrue(stopEmpty.isEnabled)
    XCTAssertTrue(sendEmpty.exists)
    XCTAssertFalse(sendEmpty.isEnabled)
    capture(emptyListeningApp, "voice-listening-empty")
    XCTAssertGreaterThanOrEqual(stopEmpty.frame.height, 44)
    XCTAssertGreaterThanOrEqual(sendEmpty.frame.height, 44)
    XCTAssertTrue(emptyListeningApp.frame.contains(stopEmpty.frame))
    XCTAssertTrue(emptyListeningApp.frame.contains(sendEmpty.frame))
    XCTAssertTrue(stopEmpty.isHittable)
    XCTAssertTrue(sendEmpty.isHittable)
    emptyListeningApp.terminate()

    let finishingApp = launch("voice-finishing")
    let finishingBanner = finishingApp.descendants(matching: .any)["Finishing dictation. Waiting for the last words."]
    XCTAssertTrue(finishingBanner.waitForExistence(timeout: 10))
    XCTAssertTrue(finishingApp.frame.contains(finishingBanner.frame))
    XCTAssertTrue(finishingApp.buttons["Stop & edit"].exists)
    XCTAssertFalse(finishingApp.buttons["Stop & edit"].isEnabled)
    XCTAssertFalse(finishingApp.buttons["Send now"].isEnabled)
    capture(finishingApp, "voice-finishing")
    finishingApp.terminate()

    let deniedApp = launch("voice-denied")
    XCTAssertTrue(deniedApp.staticTexts["Microphone access is turned off"].waitForExistence(timeout: 10))
    XCTAssertTrue(deniedApp.buttons["Open iOS Settings"].exists)
    XCTAssertTrue(deniedApp.buttons["Type instead"].exists)
    XCTAssertFalse(deniedApp.buttons["Stop & edit"].exists)
    capture(deniedApp, "voice-denied")
  }
}
