import XCTest

final class LaunchTests: XCTestCase {
  @MainActor
  func testFreshLaunchRequiresAWorkspaceAndRejectsHTTP() throws {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
    app.launch()

    let field = app.textFields.firstMatch
    XCTAssertTrue(field.waitForExistence(timeout: 20), "Fresh launch must reach workspace sign-in")
    let signIn = app.buttons["Sign In"]
    XCTAssertTrue(signIn.waitForExistence(timeout: 5))
    XCTAssertFalse(signIn.isEnabled)
    let initial = XCTAttachment(screenshot: app.screenshot())
    initial.name = "Fresh launch"
    initial.lifetime = .keepAlways
    add(initial)

    field.tap()
    field.typeText("http://artifacts.example.com")
    XCTAssertTrue(signIn.isEnabled)
    signIn.tap()
    XCTAssertTrue(app.staticTexts["HTTPS is required"].waitForExistence(timeout: 5))
    let error = XCTAttachment(screenshot: app.screenshot())
    error.name = "HTTP rejected"
    error.lifetime = .keepAlways
    add(error)
  }
}
