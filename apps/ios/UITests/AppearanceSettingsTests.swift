import XCTest

@MainActor
final class AppearanceSettingsTests: XCTestCase {
  func testAppearancePickerAndIndependentNotificationsInSettings() {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchArguments = [
      "-AppleLanguages", "(en)", "-AppleLocale", "en_US",
      "-OADemoMode", "YES", "-OADemoScreen", "settings", "-OAResetAppearance", "YES",
    ]
    app.launch()

    let systemButton = app.buttons["System"]
    let lightButton = app.buttons["Light"]
    let darkButton = app.buttons["Dark"]

    XCTAssertTrue(systemButton.waitForExistence(timeout: 15))
    XCTAssertTrue(lightButton.exists)
    XCTAssertTrue(darkButton.exists)
    XCTAssertTrue(app.staticTexts["Applies only to this iPhone."].exists)

    lightButton.tap()
    XCTAssertTrue(lightButton.isSelected)
    capture(app, "settings-appearance-light")

    darkButton.tap()
    XCTAssertTrue(darkButton.isSelected)
    capture(app, "settings-appearance-dark")

    // Restore System so subsequent test runs inherit simulator appearance.
    systemButton.tap()
    XCTAssertTrue(systemButton.isSelected)
    capture(app, "settings-appearance-system")

    // Notifications, Quiet Hours, and Workspace remain independent and accessible.
    XCTAssertTrue(app.staticTexts["iPhone Push Alerts"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["Quiet Hours"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["Switch or add workspace"].waitForExistence(timeout: 5))
  }

  private func capture(_ app: XCUIApplication, _ name: String) {
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }
}
