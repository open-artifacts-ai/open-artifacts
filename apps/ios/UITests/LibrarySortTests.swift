import XCTest

final class LibrarySortTests: XCTestCase {
  @MainActor
  func testLibraryAndFolderSort() {
    continueAfterFailure = false
    for screen in ["library", "folder"] {
      let app = XCUIApplication()
      app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US",
                             "-OADemoMode", "YES", "-OAStudioProof", "YES", "-OADemoScreen", screen]
      app.launch()
      let sort = app.buttons["artifact-sort"]
      let roi = app.buttons["artifact-a-roi"]
      let poll = app.buttons["artifact-a-q3-poll"]
      let memo = app.buttons["artifact-a-q4-memo"]
      func capture(_ state: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "\(screen)-\(state)"
        shot.lifetime = .keepAlways
        add(shot)
      }
      func checkFirst(_ first: XCUIElement, _ order: String) {
        XCTAssertTrue(first.waitForExistence(timeout: 10))
        XCTAssertEqual(first.frame.minX, 16, accuracy: 1)
        XCTAssertLessThanOrEqual(first.frame.minY, min(roi.frame.minY, poll.frame.minY))
        XCTAssertEqual(sort.value as? String, order)
      }
      checkFirst(screen == "library" ? memo : poll, "Updated")
      capture("Updated")
      for order in ["Created", "Title", "Updated"] {
        sort.tap()
        let choice = app.buttons[order]
        XCTAssertTrue(choice.waitForExistence(timeout: 5))
        if order == "Created" { capture("Menu") }
        choice.tap()
        XCTAssertTrue(choice.waitForNonExistence(timeout: 5))
        checkFirst(order == "Created" ? roi : (order == "Updated" && screen == "library" ? memo : poll), order)
        if order != "Updated" { capture(order) }
      }
      app.terminate()
    }
  }
}
