import OpenArtifactsCore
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

  func testRevealScrollsQuoteAboveSheetClearance() async throws {
    let web = ReaderWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 800), configuration: WKWebViewConfiguration())
    web.additionalBottomInset = 380
    web.applyBottomInset()
    XCTAssertGreaterThanOrEqual(web.scrollView.contentInset.bottom, 380)

    let selection = ReaderSelection()
    selection.demoVersion = 4
    selection.view = web

    let spacer = String(repeating: "<p style='height:90px'>Filler paragraph for scroll clearance.</p>", count: 14)
    let html = """
      <!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
      <body style="margin:0;padding:16px">
        \(spacer)
        <p id="target">Intro context <span id="q">Net retention reached 124%.</span> Closing context.</p>
        \(spacer)
      </body>
      """
    try await ReaderExample.loadHTML(html, in: web)

    let quote = try XCTUnwrap(ReaderQuote(
      exact: "Net retention reached 124%.",
      prefix: "Intro context ",
      suffix: " Closing context.",
      version: 4
    ))
    let revealed = await selection.reveal(quote, clearanceFraction: 0.52, reduceMotion: true)
    XCTAssertTrue(revealed)

    let topValue = try await web.evaluateJavaScript(
      "document.getElementById('q').getBoundingClientRect().top",
      in: nil,
      contentWorld: ReaderSelection.world
    )
    let top = try XCTUnwrap(topValue as? Double)
    XCTAssertGreaterThanOrEqual(top, 0)
    XCTAssertLessThan(top, 400, "Highlighted quote should sit in the unobstructed top band above the sheet (#1865)")
  }

  func testChooseCurrentSelectionReadsIsolatedDOMWhenIPCPending() async throws {
    let web = ReaderWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 600), configuration: WKWebViewConfiguration())
    let selection = ReaderSelection()
    selection.demoVersion = 4
    selection.view = web

    let html = """
      <!doctype html><body><p>Alpha <span id="q">Net retention reached 124%.</span> Omega</p></body>
      """
    try await ReaderExample.loadHTML(html, in: web)

    // With no DOM selection, chooseCurrentSelection is a clean no-op.
    var picked: (ReaderQuote, Bool)?
    selection.onSelect = { quote, voice in picked = (quote, voice) }
    await selection.chooseCurrentSelection(voice: false)
    XCTAssertNil(picked)

    // With a DOM selection present even if selection.quote hasn't arrived over IPC yet,
    // chooseCurrentSelection reads exact/prefix/suffix/version from ReaderSelection.world.
    _ = try await web.evaluateJavaScript("""
      const r = document.createRange();
      r.selectNodeContents(document.getElementById('q'));
      const s = getSelection();
      s.removeAllRanges();
      s.addRange(r);
      true;
      """, in: nil, contentWorld: ReaderSelection.world)
    XCTAssertNil(selection.quote)
    await selection.chooseCurrentSelection(voice: true)
    XCTAssertEqual(picked?.0.exact, "Net retention reached 124%.")
    XCTAssertEqual(picked?.0.prefix, "Alpha ")
    XCTAssertEqual(picked?.0.suffix, " Omega")
    XCTAssertEqual(picked?.0.version, 4)
    XCTAssertEqual(picked?.1, true)

    // Changing the DOM selection after a cached quote exists must pick the fresh selection,
    // not the stale cached quote.
    let staleFields = ["exact": "Alpha", "prefix": "", "suffix": " Net"]
    let staleLayer: [String: Any] = ["version": 4, "source": ""]
    selection.apply(staleFields, from: "", sequence: 1, layer: staleLayer)
    XCTAssertEqual(selection.quote?.exact, "Alpha")
    picked = nil
    await selection.chooseCurrentSelection(voice: false)
    XCTAssertEqual(picked?.0.exact, "Net retention reached 124%.")
    XCTAssertEqual(picked?.1, false)

    // Without demoVersion and without an authorized ReaderPage, readCurrentSelection fails closed.
    selection.demoVersion = nil
    let unauthorized = await selection.readCurrentSelection()
    XCTAssertNil(unauthorized)
  }

  func testRevealSmoothScrollDoesNotOvershootOrDoubleScroll() async throws {
    let web = ReaderWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 800), configuration: WKWebViewConfiguration())
    web.additionalBottomInset = 380
    web.applyBottomInset()

    let selection = ReaderSelection()
    selection.demoVersion = 4
    selection.view = web

    let spacer = String(repeating: "<p style='height:90px'>Smooth clearance paragraph.</p>", count: 14)
    let html = """
      <!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
      <body style="margin:0;padding:16px">
        \(spacer)
        <p id="mid">Mid prefix <span id="qmid">Mid-page target sentence.</span> Mid suffix</p>
        \(spacer)
        <p id="end">End prefix <span id="qend">Final line target sentence.</span> End suffix</p>
      </body>
      """
    try await ReaderExample.loadHTML(html, in: web)

    // Mid-page quote with reduceMotion: false uses window.scrollBy only (no competing setContentOffset).
    let midQuote = try XCTUnwrap(ReaderQuote(
      exact: "Mid-page target sentence.",
      prefix: "Mid prefix ",
      suffix: " Mid suffix",
      version: 4
    ))
    let midRevealed = await selection.reveal(midQuote, clearanceFraction: 0.52, reduceMotion: false)
    XCTAssertTrue(midRevealed)

    // Bottom-of-page quote needing contentInset.bottom clearance delegates cleanly to UIScrollView.
    let endQuote = try XCTUnwrap(ReaderQuote(
      exact: "Final line target sentence.",
      prefix: "End prefix ",
      suffix: " End suffix",
      version: 4
    ))
    let endRevealedSmooth = await selection.reveal(endQuote, clearanceFraction: 0.52, reduceMotion: false)
    XCTAssertTrue(endRevealedSmooth)
    let endRevealedInstant = await selection.reveal(endQuote, clearanceFraction: 0.52, reduceMotion: true)
    XCTAssertTrue(endRevealedInstant)
    XCTAssertGreaterThan(web.scrollView.contentOffset.y, 0)
  }
}
