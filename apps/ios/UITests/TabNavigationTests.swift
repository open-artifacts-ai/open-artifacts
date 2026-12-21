import XCTest

@MainActor
final class TabNavigationTests: XCTestCase {
  func testNativeFourTabNavigationAndReaderHidesTabBar() {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchArguments = [
      "-AppleLanguages", "(en)", "-AppleLocale", "en_US",
      "-OADemoMode", "YES", "-OADemoScreen", "inbox",
    ]
    app.launch()

    XCTAssertTrue(app.buttons["Send answer"].waitForExistence(timeout: 20))

    let inboxTab = app.tabBars.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Inbox")).firstMatch
    let libraryTab = app.tabBars.buttons["Library"]
    let agentsTab = app.tabBars.buttons["Agents"]
    let settingsTab = app.tabBars.buttons["Settings"]

    XCTAssertTrue(inboxTab.waitForExistence(timeout: 5))
    XCTAssertTrue(libraryTab.exists)
    XCTAssertTrue(agentsTab.exists)
    XCTAssertTrue(settingsTab.exists)
    XCTAssertFalse(app.tabBars.buttons["Decisions"].exists)
    XCTAssertFalse(app.tabBars.buttons["Search"].exists)
    XCTAssertTrue(app.buttons["workspace-switcher"].waitForExistence(timeout: 5))
    capture(app, "Nav-inbox")

    libraryTab.tap()
    let memo = app.buttons["artifact-a-q4-memo"]
    XCTAssertTrue(memo.waitForExistence(timeout: 10))
    capture(app, "Nav-library")

    agentsTab.tap()
    XCTAssertTrue(app.staticTexts["Coming soon"].waitForExistence(timeout: 10))
    capture(app, "Nav-agents")

    settingsTab.tap()
    XCTAssertTrue(app.buttons["Switch or add workspace"].waitForExistence(timeout: 10))
    capture(app, "Nav-settings")

    libraryTab.tap()
    XCTAssertTrue(memo.waitForExistence(timeout: 10))
    memo.tap()

    let comments = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Comments (")).firstMatch
    XCTAssertTrue(comments.waitForExistence(timeout: 15))
    XCTAssertTrue(libraryTab.waitForNonExistence(timeout: 5), "Reader must hide the root tab bar")
    capture(app, "Nav-reader")

    let back = app.navigationBars.buttons.element(boundBy: 0)
    XCTAssertTrue(back.waitForExistence(timeout: 5))
    back.tap()

    XCTAssertTrue(libraryTab.waitForExistence(timeout: 10), "Returning from Reader must restore the tab bar")
  }

  func testScrollUnderTabBarMinimizesAndRestores() {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchArguments = [
      "-AppleLanguages", "(en)", "-AppleLocale", "en_US",
      "-OADemoMode", "YES", "-OADemoScreen", "library-scroll",
    ]
    app.launch()

    let memo = app.buttons["artifact-a-q4-memo"]
    XCTAssertTrue(memo.waitForExistence(timeout: 20))

    let libraryTab = app.tabBars.buttons["Library"]
    let inboxTab = app.tabBars.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Inbox")).firstMatch
    let settingsTab = app.tabBars.buttons["Settings"]
    XCTAssertTrue(libraryTab.waitForExistence(timeout: 5))
    XCTAssertTrue(settingsTab.exists)

    let scroll = app.scrollViews.firstMatch
    XCTAssertTrue(scroll.waitForExistence(timeout: 5))
    scroll.swipeUp(velocity: .fast)
    scroll.swipeUp(velocity: .fast)

    let bottomCard = app.buttons["artifact-a-changelog"]
    XCTAssertTrue(bottomCard.waitForExistence(timeout: 10))
    capture(app, "Nav-scroll-down")

    scroll.swipeDown(velocity: .fast)
    XCTAssertTrue(libraryTab.waitForExistence(timeout: 10))
    XCTAssertTrue(settingsTab.waitForExistence(timeout: 10))
    capture(app, "Nav-scroll-up")

    inboxTab.tap()
    XCTAssertTrue(app.buttons["Send answer"].waitForExistence(timeout: 10))
    capture(app, "Nav-tab-press")
  }

  private func capture(_ app: XCUIApplication, _ name: String) {
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }
}
