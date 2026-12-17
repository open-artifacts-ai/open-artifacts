import XCTest

final class LaunchTests: XCTestCase {
  @MainActor
  func testColdBrowserHandoffToUnknownWorkspaceStaysAtSignIn() throws {
    let app = XCUIApplication()
    app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
    let link = try XCTUnwrap(URL(string: "open-artifacts://open?url=https%3A%2F%2Funknown.example%2Fa%2Fart-1"))
    app.open(link)
    let banner = app.descendants(matching: .any).matching(
      NSPredicate(format: "label CONTAINS %@", "Sign in to this workspace, then open the link again.")
    ).firstMatch
    XCTAssertTrue(banner.waitForExistence(timeout: 20))
    XCTAssertTrue(app.textFields.firstMatch.exists)
    XCTAssertFalse(app.buttons["Continue"].isEnabled)
    XCTAssertFalse(app.webViews.firstMatch.exists)
    let shot = XCTAttachment(screenshot: app.screenshot())
    shot.name = "Unknown workspace link"
    shot.lifetime = .keepAlways
    add(shot)
  }

  @MainActor
  func testFreshLaunchRequiresAWorkspaceAndRejectsHTTP() throws {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
    app.launch()

    let field = app.textFields.firstMatch
    XCTAssertTrue(field.waitForExistence(timeout: 20), "Fresh launch must reach workspace sign-in")
    let signIn = app.buttons["Continue"]
    XCTAssertTrue(signIn.waitForExistence(timeout: 5))
    XCTAssertFalse(signIn.isEnabled)
    let initial = XCTAttachment(screenshot: app.screenshot())
    initial.name = "Fresh launch"
    initial.lifetime = .keepAlways
    add(initial)

    field.tap()
    field.typeText("http://artifacts.example.com")
    XCTAssertTrue(app.staticTexts["Workspace address must use HTTPS."].waitForExistence(timeout: 5))
    XCTAssertFalse(signIn.isEnabled)
    let error = XCTAttachment(screenshot: app.screenshot())
    error.name = "HTTP rejected"
    error.lifetime = .keepAlways
    add(error)
  }
}
