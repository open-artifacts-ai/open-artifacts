import XCTest

/// Exercise the same sheet the extension uses across the approved Capture DoR
/// states (W8eHSutmuhEdyLae#ios), including attach audience parity, offline
/// queueing, auth recovery, destination errors, and light/dark appearances.
@MainActor
final class ShareRecoveryTests: XCTestCase {
  private func launch(_ screen: String, resetCaptureDefaults: Bool = true) -> XCUIApplication {
    continueAfterFailure = false
    let app = XCUIApplication()
    var args = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US",
                "-OADemoMode", "YES", "-OADemoScreen", screen]
    if resetCaptureDefaults {
      args += ["-OAResetCaptureDefaults", "YES"]
    }
    app.launchArguments = args
    app.launch()
    return app
  }

  private func capture(_ app: XCUIApplication, _ name: String) {
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }

  func testDefaultShareSheetShowsCapturesAndOnlyMe() {
    let app = launch("share")
    let save = app.buttons["share-save"]
    XCTAssertTrue(save.waitForExistence(timeout: 15))
    XCTAssertTrue(save.isEnabled)
    let picker = app.buttons["share-folder-picker"]
    XCTAssertTrue(picker.waitForExistence(timeout: 5))
    XCTAssertEqual(picker.label, "Captures")
    XCTAssertTrue(app.staticTexts["Only me"].exists)
    XCTAssertTrue(app.staticTexts["Default folder"].exists)
    XCTAssertTrue(app.buttons["share-edit-defaults"].exists)
    XCTAssertEqual(app.buttons["share-edit-defaults"].label, "Edit defaults")
    XCTAssertFalse(app.staticTexts["More options"].exists)
    XCTAssertTrue(app.descendants(matching: .any)["share-note-field"].exists)
    XCTAssertTrue(app.staticTexts["Private to you. No AI credits used."].exists)
    capture(app, "share-url-default")
  }

  func testSharePayloadsRenderScreenshotPDFSelectionAndNestedTrail() {
    for screen in ["share-screenshot", "share-pdf", "share-selection"] {
      let app = launch(screen)
      XCTAssertTrue(app.buttons["share-save"].waitForExistence(timeout: 15), screen)
      let picker = app.buttons["share-folder-picker"]
      XCTAssertTrue(picker.waitForExistence(timeout: 5), screen)
      XCTAssertEqual(picker.label, "Captures", screen)
      XCTAssertTrue(app.staticTexts["Only me"].exists, screen)
      capture(app, screen)
      app.terminate()
    }

    let nested = launch("share-nested-folder")
    let picker = nested.buttons["share-folder-picker"]
    XCTAssertTrue(picker.waitForExistence(timeout: 15))
    XCTAssertEqual(picker.label, "Research notes")
    XCTAssertTrue(nested.staticTexts["Captures / Research notes"].exists)
    XCTAssertTrue(nested.staticTexts["This capture only"].exists)
    XCTAssertTrue(nested.buttons["share-edit-defaults"].exists)
    capture(nested, "share-nested-folder")
  }

  func testAttachToPageUsesInheritedAccessAcrossSavingQueuedAndSavedStates() {
    let ready = launch("share-attach")
    XCTAssertTrue(ready.buttons["share-save"].waitForExistence(timeout: 15))
    XCTAssertEqual(ready.buttons["share-save"].label, "Attach to Q4 Board Memo")
    XCTAssertTrue(ready.staticTexts["Inherits page access"].exists)
    XCTAssertFalse(ready.staticTexts["Only me"].exists)
    XCTAssertFalse(ready.buttons["share-edit-defaults"].exists)
    XCTAssertTrue(ready.buttons["share-mode-new"].exists)
    XCTAssertTrue(ready.descendants(matching: .any)["share-note-field"].exists)
    capture(ready, "share-attach-ready")
    ready.terminate()

    let saving = launch("share-attach-saving")
    XCTAssertTrue(saving.staticTexts["Attaching\u{2026}"].waitForExistence(timeout: 15))
    XCTAssertTrue(saving.staticTexts["Inherits page access"].exists)
    XCTAssertFalse(saving.staticTexts["Saving privately\u{2026}"].exists)
    XCTAssertFalse(saving.staticTexts["Only me"].exists)
    capture(saving, "share-attach-saving")
    saving.terminate()

    let queued = launch("share-attach-queued")
    XCTAssertTrue(queued.staticTexts["Queued on this device"].waitForExistence(timeout: 15))
    XCTAssertTrue(queued.staticTexts["Inherits page access"].exists)
    XCTAssertTrue(queued.staticTexts["Studio \u{00B7} Q4 Board Memo"].exists)
    XCTAssertFalse(queued.staticTexts["Only me"].exists)
    XCTAssertFalse(queued.staticTexts["Studio \u{00B7} Captures"].exists)
    capture(queued, "share-attach-queued")
    queued.terminate()

    let saved = launch("share-attach-saved")
    XCTAssertTrue(saved.staticTexts["Attached to Q4 Board Memo"].waitForExistence(timeout: 15))
    XCTAssertTrue(saved.staticTexts["Inherits access from Q4 Board Memo"].exists)
    XCTAssertTrue(saved.staticTexts["Studio \u{00B7} Q4 Board Memo"].exists)
    XCTAssertFalse(saved.staticTexts["Only me"].exists)
    XCTAssertFalse(saved.staticTexts["Saved to Captures"].exists)
    XCTAssertEqual(saved.buttons.matching(NSPredicate(format: "label == %@", "Done")).count, 1)
    XCTAssertFalse(saved.buttons["share-open-page"].exists)
    XCTAssertFalse(saved.buttons["Open page"].exists)
    XCTAssertFalse(saved.buttons["share-open-app"].exists)
    capture(saved, "share-attach-saved")
  }

  func testUnavailableDestinationsAllowOnlyUnfiledUntilRetry() {
    let app = launch("share-dest-error")
    let fallback = app.buttons["share-save"]
    XCTAssertTrue(fallback.waitForExistence(timeout: 15))
    XCTAssertTrue(fallback.isEnabled)
    XCTAssertEqual(fallback.label, "Save to Unfiled")
    XCTAssertFalse(app.buttons["Only me"].exists)
    capture(app, "share-dest-error")

    let attachMode = app.buttons["share-mode-attach"]
    XCTAssertTrue(attachMode.waitForExistence(timeout: 5))
    attachMode.tap()
    let attach = app.buttons["share-save"]
    XCTAssertTrue(attach.waitForExistence(timeout: 5))
    XCTAssertFalse(attach.isEnabled)
    capture(app, "share-attach-error")

    app.buttons["Retry"].tap()
    XCTAssertTrue(app.buttons["share-target-page"].waitForExistence(timeout: 5))
    XCTAssertFalse(attach.isEnabled)
    let newMode = app.buttons["share-mode-new"]
    XCTAssertTrue(newMode.waitForExistence(timeout: 5))
    newMode.tap()
    XCTAssertEqual(app.buttons["share-save"].label, "Save to Open Artifacts")
    let picker = app.buttons["share-folder-picker"]
    XCTAssertTrue(picker.waitForExistence(timeout: 5))
    XCTAssertEqual(picker.label, "Captures")
    capture(app, "share-ready")
  }

  func testEditDefaultsPersistsAcrossSharesWhileOneTimePickDoesNot() {
    let first = launch("share", resetCaptureDefaults: true)
    let picker = first.buttons["share-folder-picker"]
    XCTAssertTrue(picker.waitForExistence(timeout: 15))
    XCTAssertEqual(picker.label, "Captures")
    XCTAssertTrue(first.staticTexts["Default folder"].exists)

    let editDefaults = first.buttons["share-edit-defaults"]
    XCTAssertTrue(editDefaults.exists)
    editDefaults.tap()
    XCTAssertTrue(first.staticTexts["Capture destinations"].waitForExistence(timeout: 5))
    XCTAssertTrue(first.staticTexts["Existing captures stay where they are."].exists)
    let saveChanges = first.buttons["share-defaults-save"]
    XCTAssertTrue(saveChanges.exists)
    XCTAssertFalse(saveChanges.isEnabled)

    let defaultPicker = first.buttons["share-default-folder-picker"]
    XCTAssertTrue(defaultPicker.waitForExistence(timeout: 5))
    defaultPicker.tap()
    let q4Board = first.buttons["Q4 Board"]
    XCTAssertTrue(q4Board.waitForExistence(timeout: 5))
    q4Board.tap()
    XCTAssertTrue(q4Board.waitForNonExistence(timeout: 5))
    XCTAssertTrue(first.staticTexts["Unsaved changes"].exists)
    XCTAssertTrue(saveChanges.isEnabled)
    XCTAssertLessThanOrEqual(saveChanges.frame.height, 48)
    capture(first, "share-capture-destinations")
    saveChanges.tap()

    XCTAssertTrue(picker.waitForExistence(timeout: 5))
    XCTAssertEqual(picker.label, "Q4 Board")
    XCTAssertTrue(first.staticTexts["Default folder"].exists)

    // One-time folder pick overrides only this capture.
    picker.tap()
    let research = first.buttons.matching(
      NSPredicate(format: "identifier != %@ AND label CONTAINS[c] %@", "share-folder-picker", "Research notes")
    ).firstMatch
    XCTAssertTrue(research.waitForExistence(timeout: 5))
    research.tap()
    XCTAssertTrue(first.staticTexts["This capture only"].waitForExistence(timeout: 5))
    XCTAssertEqual(picker.label, "Research notes")
    first.terminate()

    // Next share opens on the saved default (Q4 Board), not the one-time pick.
    let second = launch("share", resetCaptureDefaults: false)
    let secondPicker = second.buttons["share-folder-picker"]
    XCTAssertTrue(secondPicker.waitForExistence(timeout: 15))
    XCTAssertEqual(secondPicker.label, "Q4 Board")
    XCTAssertTrue(second.staticTexts["Default folder"].exists)
    second.terminate()
  }

  func testSavedFileOffersNoteOnlyRetry() {
    let app = launch("share-note-error")
    let retry = app.buttons["Retry note"]
    XCTAssertTrue(retry.waitForExistence(timeout: 15))
    XCTAssertTrue(app.staticTexts["@Product summarize key renewal terms"].exists)
    XCTAssertTrue(app.buttons["Skip & Done"].exists)
    XCTAssertFalse(app.buttons["share-save"].exists)
    capture(app, "share-note-error")
    retry.tap()
    XCTAssertTrue(app.staticTexts["Note posted to the new page."].waitForExistence(timeout: 5))
    XCTAssertFalse(retry.exists)
    XCTAssertFalse(app.buttons["share-save"].exists)
    XCTAssertEqual(app.buttons.matching(NSPredicate(format: "label == %@", "Done")).count, 1)
    XCTAssertFalse(app.buttons["share-open-page"].exists)
    XCTAssertFalse(app.buttons["Open page"].exists)
    capture(app, "share-note-recovered")
  }

  func testSaveFailureShowsErrorBannerAndAllowsRetry() {
    let app = launch("share-save-error")
    let save = app.buttons["share-save"]
    XCTAssertTrue(save.waitForExistence(timeout: 15))
    XCTAssertTrue(save.isEnabled)
    XCTAssertTrue(app.staticTexts["Couldn't save to acme.open-artifacts.app. Check your connection and try again."].exists)
    capture(app, "share-save-error")
    save.tap()
    XCTAssertTrue(app.staticTexts["Saved to Captures"].waitForExistence(timeout: 5))
    XCTAssertEqual(app.buttons.matching(NSPredicate(format: "label == %@", "Done")).count, 1)
    XCTAssertFalse(app.buttons["share-open-page"].exists)
    XCTAssertFalse(app.buttons["Open page"].exists)
    capture(app, "share-saved")
  }

  func testQueuedOfflineCaptureShowsDoneAndRetry() {
    let app = launch("share-queued")
    XCTAssertTrue(app.staticTexts["Queued on this device"].waitForExistence(timeout: 15))
    XCTAssertTrue(app.staticTexts["Only me"].exists)
    XCTAssertTrue(app.staticTexts["You can close this sheet. Upload resumes when you reconnect."].exists)
    capture(app, "share-queued")
    let retry = app.buttons["share-retry-queued"]
    XCTAssertTrue(retry.exists)
    retry.tap()
    XCTAssertTrue(app.staticTexts["Saved to Captures"].waitForExistence(timeout: 5))
    XCTAssertEqual(app.buttons.matching(NSPredicate(format: "label == %@", "Done")).count, 1)
    XCTAssertFalse(app.buttons["share-open-page"].exists)
    XCTAssertFalse(app.buttons["Open page"].exists)
    capture(app, "share-queued-uploaded")
  }

  func testAuthMissingAndReauthRecoveryStates() {
    let signedOut = launch("share-signed-out")
    XCTAssertTrue(signedOut.staticTexts["Sign in to save"].waitForExistence(timeout: 15))
    XCTAssertTrue(signedOut.staticTexts["Open the app and sign in to a workspace, then share again."].exists)
    XCTAssertTrue(signedOut.buttons["share-cancel"].exists)
    XCTAssertFalse(signedOut.buttons["share-open-app"].exists)
    XCTAssertFalse(signedOut.buttons["Open app"].exists)
    capture(signedOut, "share-signed-out")
    signedOut.terminate()

    let reauth = launch("share-reauth")
    XCTAssertTrue(reauth.staticTexts["Sign in again"].waitForExistence(timeout: 15))
    XCTAssertTrue(reauth.staticTexts["Open the app and sign in to Studio. Then share the item again."].exists)
    XCTAssertTrue(reauth.buttons["share-cancel"].exists)
    XCTAssertFalse(reauth.buttons["share-open-app"].exists)
    XCTAssertFalse(reauth.buttons["Open app"].exists)
    capture(reauth, "share-reauth")
  }
}
