import XCTest

@MainActor
final class NativeReaderTests: XCTestCase {
  private func launch(_ screen: String = "reader") -> XCUIApplication {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US",
                           "-OADemoMode", "YES", "-OAStudioProof", "YES", "-OADemoScreen", "m1-" + screen]
    app.launch()
    XCTAssertTrue(app.windows["studio-web-ready"].waitForExistence(timeout: 20))
    return app
  }

  private func shot(_ app: XCUIApplication, _ name: String) {
    let image = XCTAttachment(screenshot: app.screenshot())
    image.name = "M1-" + name
    image.lifetime = .keepAlways
    add(image)
  }

  private func wait(_ element: XCUIElement) {
    XCTAssertTrue(element.waitForExistence(timeout: 8), "Missing \(element)")
  }

  private func assertFullyVisible(
    _ element: XCUIElement,
    in app: XCUIApplication,
    file: StaticString = #filePath,
    line: UInt = #line
  ) {
    let windowFrame = app.frame
    let frame = element.frame
    XCTAssertFalse(frame.isEmpty, "Expected non-empty frame for \(element)", file: file, line: line)
    XCTAssertTrue(
      windowFrame.contains(frame),
      "Expected \(element) frame \(frame) to fit within window \(windowFrame) without clipping",
      file: file,
      line: line
    )
    XCTAssertTrue(element.isHittable, "Expected \(element) to be visible without scrolling", file: file, line: line)
  }

  private func assertFullyVisibleAndHittable(
    _ element: XCUIElement,
    in app: XCUIApplication,
    file: StaticString = #filePath,
    line: UInt = #line
  ) {
    let windowFrame = app.frame
    let frame = element.frame
    XCTAssertFalse(frame.isEmpty, "Expected non-empty frame for \(element)", file: file, line: line)
    XCTAssertGreaterThanOrEqual(frame.height, 44, "Expected 44pt hit target for \(element), got \(frame)", file: file, line: line)
    XCTAssertTrue(
      windowFrame.contains(frame),
      "Expected \(element) frame \(frame) to fit within window \(windowFrame) without clipping",
      file: file,
      line: line
    )
    XCTAssertTrue(element.isHittable, "Expected \(element) to be hittable without scrolling", file: file, line: line)
  }

  private func selectPassage(in app: XCUIApplication) {
    let passage = app.webViews.firstMatch.staticTexts["Net retention reached 124%."]
    wait(passage)
    let word = passage.coordinate(withNormalizedOffset: .init(dx: 0.3, dy: 0.5))
    word.press(forDuration: 1)
    // WebKit can leave selection handles without presenting the edit menu.
    // Clear and reselect once, but never retry a menu missing a custom action.
    if !app.menuItems.firstMatch.waitForExistence(timeout: 3) {
      passage.coordinate(withNormalizedOffset: .init(dx: 0.85, dy: 0.5)).tap()
      word.press(forDuration: 1)
    }
    wait(app.menuItems["Comment"])
    wait(app.menuItems["Voice"])
  }

  func testHighlight() {
    let app = launch()
    wait(app.buttons["Comments (3)"])
    shot(app, "reader")
    selectPassage(in: app)
    shot(app, "select")
    app.menuItems["Comment"].tap()
    wait(app.staticTexts["New comment"])
    wait(app.keyboards.firstMatch)
    shot(app, "compose")
    app.buttons["Mention"].tap()
    let design = app.buttons["mention-role:design"]
    wait(design)
    shot(app, "mention")
    design.tap()
    app.textViews.firstMatch.typeText("Please update the chart.")
    shot(app, "chosen")
    app.buttons["Send"].tap()
    wait(app.buttons["Add comment"])
    let created = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "@Design Please update the chart.")).firstMatch
    wait(created)
    created.tap()
    wait(app.buttons["Reply"])
    shot(app, "anchored")
  }

  func testConversation() {
    let app = launch()
    app.buttons["1 ask"].tap()
    wait(app.buttons["Send answer"])
    app.buttons["Use $4.2M"].tap()
    shot(app, "ask")
    app.buttons["Done"].tap()
    wait(app.buttons["Asks (2)"])
    wait(app.buttons["Use $4.2M"])
    let decided = app.buttons["thread-t-memo-decided"]
    wait(decided)
    XCTAssertTrue(decided.label.contains("Use cohort chart v2 on Slide 4?"))
    shot(app, "asks")
    // Verify cross-filter Undo persistence in All (avoid waitForExistence's 1s poll inside the 5s window).
    app.buttons["Use $4.2M"].tap()
    app.buttons["All (3)"].tap()
    XCTAssertTrue(app.buttons["Undo send"].exists)
    XCTAssertTrue(app.buttons["Send now"].exists)
    shot(app, "inline-undo-all")
    app.buttons["Undo send"].tap()
    XCTAssertTrue(app.buttons["Undo send"].waitForNonExistence(timeout: 5))
    // Verify cross-filter Undo persistence in Resolved.
    app.buttons["Asks (2)"].tap()
    XCTAssertTrue(app.buttons["Use $4.2M"].exists)
    XCTAssertTrue(app.buttons["Use $4.2M"].isEnabled)
    app.buttons["Use $4.2M"].tap()
    app.buttons["Resolved (0)"].tap()
    XCTAssertTrue(app.buttons["Undo send"].exists)
    XCTAssertTrue(app.buttons["Send now"].exists)
    shot(app, "inline-undo-resolved")
    app.buttons["Undo send"].tap()
    XCTAssertTrue(app.buttons["Undo send"].waitForNonExistence(timeout: 5))
    app.buttons["All (3)"].tap()
    wait(app.buttons["Add comment"])
    let thread = app.buttons["thread-renewal"]
    wait(thread)
    shot(app, "comments")
    thread.tap()
    wait(app.buttons["Reply"])
    shot(app, "thread")
    app.buttons["Reply"].tap()
    wait(app.keyboards.firstMatch)
    if app.keyboards.buttons["Continue"].exists { app.keyboards.buttons["Continue"].tap() }
    app.textViews.firstMatch.typeText("I’ll check the cohort chart.")
    shot(app, "reply")
    app.buttons["Send"].tap()
    wait(app.staticTexts["I’ll check the cohort chart."])
    XCTAssertTrue(app.keyboards.firstMatch.waitForNonExistence(timeout: 8))
    shot(app, "sent")
    app.buttons["Resolve"].tap()
    wait(app.buttons["Reopen"])
    shot(app, "resolved")
    app.buttons["Done"].tap()
    wait(app.buttons["Resolved (1)"])
    app.buttons["Resolved (1)"].tap()
    wait(app.buttons["thread-renewal"])
    shot(app, "resolved-list")
    app.buttons["thread-renewal"].tap()
    wait(app.buttons["Reopen"])
    app.buttons["Reopen"].tap()
    wait(app.buttons["Resolve"])
    shot(app, "reopened")
  }

  func testResolvedDeepLinkRevealsTargetInResolved() {
    let app = launch("resolved-deeplink")
    wait(app.buttons["Reopen"])
    shot(app, "resolved-deeplink-thread")
    app.buttons["Done"].tap()
    wait(app.buttons["Resolved (1)"])
    wait(app.buttons["thread-renewal"])
    shot(app, "resolved-deeplink")
  }

  func testInlineUndoPinnedWhenScrolledDown() {
    let app = launch("scrolled-undo")
    wait(app.buttons["Add comment"])
    let scrollView = app.scrollViews["reader-sheet-scroll"]
    wait(scrollView)
    let option = app.buttons["Use $4.2M"]
    for _ in 0..<12 where !option.isHittable {
      scrollView.swipeUp()
    }
    XCTAssertTrue(option.isHittable, "Lower Ask option should be scrolled into view")
    XCTAssertFalse(app.buttons["All (13)"].isHittable, "Filter row should be scrolled out of view")
    XCTAssertFalse(app.buttons["Add comment"].isHittable, "Top actions should be scrolled out of view")

    option.tap()
    XCTAssertTrue(app.buttons["Undo send"].exists)
    XCTAssertTrue(app.buttons["Undo send"].isHittable, "Pinned Undo send must be hittable without scrolling")
    XCTAssertTrue(app.buttons["Send now"].isHittable, "Pinned Send now must be hittable without scrolling")
    XCTAssertFalse(app.buttons["Add comment"].isHittable, "Sheet must still be scrolled below the filter row")
    shot(app, "inline-undo-scrolled")

    app.buttons["Undo send"].tap()
    XCTAssertTrue(app.buttons["Undo send"].waitForNonExistence(timeout: 5))
    XCTAssertTrue(option.exists)
    XCTAssertTrue(option.isEnabled, "Undoing must leave the Ask open with zero submissions")
  }

  func testVoice() {
    let app = launch()
    selectPassage(in: app)
    app.menuItems["Voice"].tap()
    let chip = app.buttons["mention-role:design"]
    let stop = app.buttons["Stop & edit"]
    let sendNow = app.buttons["Send now"]
    let notifyToggle = app.buttons["notify-primary-toggle"]
    let indicator = app.descendants(matching: .any)["voice-listening-indicator"]
    wait(chip)
    wait(stop)
    wait(sendNow)
    wait(notifyToggle)
    wait(indicator)
    shot(app, "notify-voice")
    assertFullyVisible(indicator, in: app)
    XCTAssertLessThanOrEqual(
      indicator.frame.maxY,
      notifyToggle.frame.minY,
      "Expected listening indicator above Notify before @Design"
    )
    assertFullyVisibleAndHittable(notifyToggle, in: app)
    assertFullyVisibleAndHittable(stop, in: app)
    assertFullyVisibleAndHittable(sendNow, in: app)
    chip.tap()
    let staticRecipient = app.descendants(matching: .any)["notify-static-recipient"]
    wait(staticRecipient)
    shot(app, "voice")
    assertFullyVisible(indicator, in: app)
    XCTAssertLessThanOrEqual(
      indicator.frame.maxY,
      staticRecipient.frame.minY,
      "Expected listening indicator above Notify after @Design"
    )
    XCTAssertTrue(app.frame.contains(staticRecipient.frame), "Expected Notify recipient to remain visible after @Design")
    assertFullyVisibleAndHittable(stop, in: app)
    assertFullyVisibleAndHittable(sendNow, in: app)
    stop.tap()
    wait(app.buttons["Send comment"])
    XCTAssertTrue((app.textViews.firstMatch.value as? String)?.hasPrefix("@Design ") == true)
    shot(app, "review")
    app.buttons["Send comment"].tap()
    wait(app.buttons["Add comment"])
  }

  func testNotifyOptOutAndThreadParticipants() {
    let app = launch()
    wait(app.buttons["Comments (3)"])
    app.buttons["Comments (3)"].tap()
    wait(app.buttons["Add comment"])
    app.buttons["Add comment"].tap()

    let toggle = app.buttons["notify-primary-toggle"]
    wait(toggle)
    XCTAssertEqual(toggle.label, "Notify @Assistant")
    XCTAssertEqual(toggle.value as? String, "On")
    XCTAssertTrue(toggle.isSelected)
    shot(app, "notify-on")

    // One-tap opt-out shows "No one" when zero recipients remain.
    toggle.tap()
    XCTAssertEqual(toggle.value as? String, "Off, No one")
    XCTAssertFalse(toggle.isSelected)
    shot(app, "notify-off")

    // Opt-out persists across text entry and edits.
    let editor = app.textViews.firstMatch
    wait(editor)
    editor.tap()
    if app.keyboards.buttons["Continue"].exists { app.keyboards.buttons["Continue"].tap() }
    editor.typeText("Quiet note")
    XCTAssertEqual(toggle.value as? String, "Off, No one")
    editor.typeText(" for later")
    XCTAssertEqual(toggle.value as? String, "Off, No one")

    // Posting without @Assistant creates a thread with no woken @Assistant participant.
    app.buttons["Send"].tap()
    wait(app.buttons["Add comment"])
    let created = app.buttons.containing(NSPredicate(format: "label CONTAINS %@", "Quiet note for later")).firstMatch
    wait(created)
    created.tap()
    wait(app.buttons["Reply"])
    XCTAssertFalse(app.buttons["notify-primary-toggle"].exists)
    app.buttons["Done"].tap()

    // Starting a new comment resets the opt-out cleanly back to @Assistant.
    wait(app.buttons["Add comment"])
    app.buttons["Add comment"].tap()
    wait(toggle)
    XCTAssertEqual(toggle.value as? String, "On")
    XCTAssertTrue(toggle.isSelected)
    app.buttons["Cancel"].tap()

    // Existing thread with multiple agents keeps @Assistant directly toggleable,
    // never shows "No one" while @Product remains, and opens the checklist from @Product.
    wait(app.buttons["thread-renewal"])
    app.buttons["thread-renewal"].tap()
    wait(toggle)
    XCTAssertEqual(toggle.label, "Notify @Assistant")
    XCTAssertEqual(toggle.value as? String, "On")
    let more = app.buttons["notify-recipients-more"]
    wait(more)
    shot(app, "notify-thread-on")
    toggle.tap()
    expectation(for: NSPredicate(format: "value == %@", "Off"), evaluatedWith: toggle)
    waitForExpectations(timeout: 5)
    more.tap()
    let productRow = app.buttons["notify-checklist-role:product"]
    wait(productRow)
    shot(app, "notify-checklist")
    productRow.tap()
    expectation(for: NSPredicate(format: "value == %@", "Off"), evaluatedWith: productRow)
    waitForExpectations(timeout: 5)
    let checklistDone = app.navigationBars["Who is notified"].buttons["Done"]
    wait(checklistDone)
    checklistDone.tap()
    wait(toggle)
    expectation(for: NSPredicate(format: "value == %@", "Off, No one"), evaluatedWith: toggle)
    waitForExpectations(timeout: 5)
    XCTAssertEqual(more.label, "Manage thread participants")
    shot(app, "notify-thread-off")
  }

  func testFallbacks() {
    for (name, label) in [("blank", "Start the conversation"), ("long", "mention-role:design"),
                          ("mentionfail", "Can’t load people and agents. Retry"),
                          ("nomatch", "No matches in Acme. Try another name."), ("voicefail", "Type instead")] {
      let app = launch(name)
      wait(app.descendants(matching: .any)[label])
      shot(app, name)
      if name == "voicefail" {
        app.buttons["Type instead"].tap()
        wait(app.textViews.firstMatch)
        XCTAssertTrue((app.textViews.firstMatch.value as? String)?.contains("December cohort") == true)
      }
      app.terminate()
    }
  }
}
