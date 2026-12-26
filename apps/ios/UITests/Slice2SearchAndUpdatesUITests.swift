import XCTest

@MainActor
final class Slice2SearchAndUpdatesUITests: XCTestCase {
  func testInboxUpdatesMarkAllReadAndLibrarySearchablePageLabel() {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchArguments = [
      "-AppleLanguages", "(en)", "-AppleLocale", "en_US",
      "-OADemoMode", "YES", "-OADemoScreen", "inbox",
    ]
    app.launch()

    // Needs you and Updates ONLY: zero Decisions tab
    let updatesSegment = app.buttons["Updates (3)"]
    XCTAssertTrue(updatesSegment.waitForExistence(timeout: 20))
    XCTAssertFalse(app.buttons["Decisions"].exists)
    XCTAssertTrue(app.buttons["Needs you (3)"].exists)

    updatesSegment.tap()
    let markAllRead = app.buttons["inbox-mark-all-read"]
    XCTAssertTrue(markAllRead.waitForExistence(timeout: 10))
    XCTAssertTrue(app.searchFields.firstMatch.waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["All"].exists)
    XCTAssertTrue(app.buttons["Unread"].exists)
    XCTAssertTrue(app.buttons["Mentions"].exists)
    XCTAssertTrue(app.buttons["Replies"].exists)
    capture(app, "Slice2UI-inbox-updates")

    // Mark all read affects Updates ONLY; Needs you count stays 3
    markAllRead.tap()
    XCTAssertTrue(markAllRead.waitForNonExistence(timeout: 10))
    XCTAssertTrue(app.buttons["Needs you (3)"].exists)
    capture(app, "Slice2UI-inbox-updates-read")

    // Native .searchable in Library + Page display label for HTML
    let libraryTab = app.tabBars.buttons["Library"]
    XCTAssertTrue(libraryTab.waitForExistence(timeout: 5))
    libraryTab.tap()

    let searchField = app.searchFields.firstMatch
    XCTAssertTrue(searchField.waitForExistence(timeout: 10))
    searchField.tap()
    searchField.typeText("Poll\n")

    let pollCard = app.buttons["artifact-a-q3-poll"]
    XCTAssertTrue(pollCard.waitForExistence(timeout: 10))
    XCTAssertTrue(pollCard.label.contains("Page"))
    capture(app, "Slice2UI-library-searchable-page")
  }

  private func capture(_ app: XCUIApplication, _ name: String) {
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }
}
