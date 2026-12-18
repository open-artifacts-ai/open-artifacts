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

  func testVisibleLayerOwnsSelectionsAndClears() async throws {
    let web = ReaderWebView(frame: .zero, configuration: WKWebViewConfiguration())
    let selection = ReaderSelection()
    _ = try await web.evaluateJavaScript("""
      document.body.innerHTML = ['leaving','visible','preload'].map((key,i) =>
        '<div class="oa-vlayer" '+(i===1?'':'inert')+'><div data-oa-ios-version="'+(3+i)+'">'+
        '<iframe class="oa-vframe" src="about:blank#'+key+'"></iframe></div></div>').join('');
      """)
    let layer = try await web.evaluateJavaScript(ReaderSelection.layerScript, in: nil, contentWorld: ReaderSelection.world)
    let fields = ["exact":"retention","prefix":"Net ","suffix":" reached"]
    selection.apply(nil, from: "about:blank#leaving", sequence: 4, layer: layer)
    selection.apply(fields, from: "about:blank#visible", sequence: 2, layer: layer)
    XCTAssertEqual(selection.quote?.version, 4)
    selection.apply(nil, from: "about:blank#preload", sequence: 5, layer: layer)
    selection.apply(nil, from: "", sequence: 6, layer: layer)
    XCTAssertEqual(selection.quote?.exact, "retention")
    selection.apply(nil, from: "about:blank#visible", sequence: 7, layer: layer)
    selection.apply(fields, from: "about:blank#visible", sequence: 3, layer: layer)
    XCTAssertNil(selection.quote)
    _ = try await web.evaluateJavaScript("""
      document.querySelectorAll('.oa-vlayer').forEach((el,i) => el.inert = i !== 2)
      """)
    let next = try await web.evaluateJavaScript(ReaderSelection.layerScript, in: nil, contentWorld: ReaderSelection.world)
    selection.apply(fields, from: "about:blank#visible", sequence: 8, layer: next)
    XCTAssertNil(selection.quote)
    selection.apply(fields, from: "about:blank#preload", sequence: 9, layer: next)
    XCTAssertEqual(selection.quote?.version, 5)
  }

  func testOfflineCopySkipsUnreadyAndInactiveLayers() async throws {
    let web = ReaderWebView(frame: .zero, configuration: WKWebViewConfiguration())
    let world = ReaderSelection.world
    _ = try await web.evaluateJavaScript("""
      document.body.innerHTML = '<div class="oa-vlayer" inert><div data-oa-ios-version="4">Old</div></div>' +
        '<div class="oa-vlayer"><div data-oa-ios-version="3"></div></div>';
      """)
    _ = try await web.evaluateJavaScript(ReadingSnapshot.observer + "; true", in: nil, contentWorld: world)
    let empty = try await web.evaluateJavaScript(ReadingSnapshot.body, in: nil, contentWorld: world)
    XCTAssertNil(empty as? String)
    let probe = "typeof window.oaFinishSnapshot"
    let page = try await web.evaluateJavaScript(probe, in: nil, contentWorld: .page)
    let watching = try await web.evaluateJavaScript(probe, in: nil, contentWorld: world)
    XCTAssertEqual(page as? String, "undefined")
    XCTAssertEqual(watching as? String, "function")
    let result = try await web.evaluateJavaScript("""
      document.querySelector('[data-oa-ios-version="3"]').textContent = 'Current selection';
      \(ReadingSnapshot.body)
      """, in: nil, contentWorld: world)
    let document = try XCTUnwrap(result as? String)
    XCTAssertTrue(document.contains("Current selection"))
    XCTAssertFalse(document.contains("Old"))
    let finished = try await web.evaluateJavaScript(probe, in: nil, contentWorld: world)
    XCTAssertEqual(finished as? String, "undefined")
  }

  func testEditorGuardsNativeOffsets() {
    let length = "👋".utf16.count
    XCTAssertTrue(MentionEditor.fits(NSRange(location: 0, length: 2), length: length))
    XCTAssertFalse(MentionEditor.fits(NSRange(location: NSNotFound, length: 1), length: length))
    XCTAssertFalse(MentionEditor.fits(NSRange(location: 2, length: Int.max), length: length))
  }
}
