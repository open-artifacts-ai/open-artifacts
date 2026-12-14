import XCTest
import WebKit
@testable import OpenArtifacts

@MainActor
final class ReaderSelectionTests: XCTestCase {
  func testPageWorldHasNoHandler() async throws {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    let selection = ReaderSelection()
    selection.install(in: configuration.userContentController)
    let web = ReaderWebView(frame: .zero, configuration: configuration)
    let probe = "typeof window.webkit?.messageHandlers?.selection?.postMessage"
    let page = try await web.evaluateJavaScript(probe, in: nil, contentWorld: .page)
    let isolated = try await web.evaluateJavaScript(probe, in: nil, contentWorld: ReaderSelection.world)
    XCTAssertEqual(page as? String, "undefined")
    XCTAssertEqual(isolated as? String, "function")
    XCTAssertNil(selection.quote)
  }

  func testSelectionCannotSpecifyVersionOrAction() {
    var payload = ["exact":"text", "prefix":"", "suffix":""]
    XCTAssertEqual(ReaderSelection.decode(payload, version: 3)?.version, 3)
    XCTAssertNil(ReaderSelection.decode(payload, version: 0))
    payload["version"] = "9"
    XCTAssertNil(ReaderSelection.decode(payload, version: 3))
    payload["prefix"] = nil
    XCTAssertNil(ReaderSelection.decode(payload, version: 3))
    payload["action"] = "post"
    XCTAssertNil(ReaderSelection.decode(payload, version: 3))
  }
}
