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

    // Notifications and Workspace cards match `t1ia9hczm6Ud8YjC` v3 (no APNs Active pill or Quiet Hours row).
    XCTAssertTrue(app.staticTexts["iPhone Push Alerts"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.staticTexts["Notify me about"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["Asks and @-mentions"].waitForExistence(timeout: 5))
    XCTAssertFalse(app.staticTexts["Quiet Hours"].exists)
    XCTAssertFalse(app.staticTexts["APNs Active"].exists)
    XCTAssertTrue(app.buttons["Switch or add workspace"].waitForExistence(timeout: 5))
  }

  private func capture(_ app: XCUIApplication, _ name: String) {
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = name
    shot.lifetime = .keepAlways
    add(shot)
  }
}
