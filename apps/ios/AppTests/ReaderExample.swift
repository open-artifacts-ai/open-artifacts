import OpenArtifactsCore
import SwiftUI
import WebKit
import XCTest
@testable import OpenArtifacts

/// Only the document inside the reader is example HTML. The navigation,
/// sheets, conversation, capture, progress and offline views run as shipped.
@MainActor
enum ReaderExample {
  // Document content and tokens from iXKMp3zLdZV6sNYc/v/4 · reader.
  static let chart = """
    <div class="v"><div class="between"><b>Expansion revenue</b><span class="ok">+38% QoQ</span></div>
    <div class="plot"><i style="height:34%"></i><i style="height:45%"></i><i style="height:58%"></i>
    <i style="height:66%"></i><i style="height:79%"></i><i style="height:98%"></i></div>
    <div class="between tiny"><span>Jul</span><span>Aug</span><span>Sep</span><span>Oct</span><span>Nov</span><span>Dec</span></div></div>
    """
  static let document = """
    <div class="between"><span class="cap">Acme Platform</span><span class="tiny">Dec 10</span></div>
    <h2>Q4 Board Memo</h2>
    <div class="wk-kpi-grid">
      <div class="wk-kpi"><b>$4.2M</b><div class="tiny">Ending ARR</div></div>
      <div class="wk-kpi"><b>124%</b><div class="tiny">Net dollar retention</div></div>
    </div>
    <p>Workspace expansion drove 64% of new revenue this quarter.</p>
    <p><span class="wk-hl">Net retention reached 124%.</span> Teams that added a second workspace were twice as likely to renew.</p>
    \(chart)
    <h3>Looking ahead</h3><p>Next quarter, we’ll test guided setup with the teams that joined in December.</p>
    """
  static func html(_ content: String, inset: Int) -> String {
    """
    <!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
    :root{--ink:#15181c;--paper:#fff;--well:#f5f6f8;--line:rgba(60,60,67,.14);--soft:#e7edfc;--accent:#2350d0;
          --blue:#1d45b8;--sub:#454c56;--dim:#6e7682;--ok:#16783a;--ok-bg:#e1f4e7}
    @media(prefers-color-scheme:dark){
      :root{--ink:#f3f5f8;--paper:#1c1c1e;--well:#2c2c2e;--line:rgba(84,84,88,.55);--soft:rgba(127,156,255,.18);
            --accent:#7f9cff;--blue:#a3b8ff;--sub:#b8bfc9;--dim:#8e8e93;--ok:#7ddc9e;--ok-bg:#164026}
    }
    *{margin:0;box-sizing:border-box}
    body{color:var(--ink);background:var(--paper);font:15.5px/1.55 -apple-system,sans-serif}
    .wk-body,.v{padding:\(inset)px 19px 110px;display:flex;flex-direction:column;gap:16px}
    .between{display:flex;align-items:center;justify-content:space-between}
    .v{padding:0;gap:10px}.tiny,.cap{color:var(--dim);font-size:12px}.cap{font-weight:560;letter-spacing:.18px}
    .ok{padding:2px 8px;border-radius:20px;font-size:12px;color:var(--ok);background:var(--ok-bg)}
    .wk-kpi-grid{display:grid;grid-template-columns:repeat(2,1fr);gap:8px}
    .wk-kpi{padding:10px;border-radius:10px;background:var(--well);border:.5px solid var(--line)}
    .wk-kpi b{font-size:20px;display:block}
    .wk-hl{background:var(--soft);color:var(--blue);padding:1px 4px;border-radius:4px;font-weight:500}
    h2{letter-spacing:-.85px;font-size:26px}h3{font-size:17px}p{color:var(--sub)}
    .plot{height:106px;display:flex;gap:14px;align-items:end;border-bottom:1px solid var(--line);
          background:repeating-linear-gradient(0deg,transparent 0 33px,var(--line) 33px 34px)}
    .plot i{flex:1;background:var(--soft);border-radius:6px 6px 0 0}.plot i:last-child{background:var(--accent)}
    </style>
    <body><div class="oa-vlayer"><div data-oa-ios-version="4"><article class="wk-body">\(content)</article></div></div></body>
    """
  }

  static func web(in view: UIView) -> WKWebView? {
    if let page = view as? WKWebView { return page }
    for child in view.subviews { if let page = web(in: child) { return page } }
    return nil
  }

  static func ready(_ window: UIWindow) -> Bool {
    guard let page = web(in: window), !page.isLoading, page.estimatedProgress == 1,
          page.bounds.width > 140, page.bounds.height > 82 else { return false }
    // A completed navigation can precede WebKit's first composited frame.
    // Wait until the actual document header contains ink on paper. This also
    // exercises the saved, script-free reader without relying on JavaScript.
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let size = CGSize(width: 140, height: 82)
    let top = UIGraphicsImageRenderer(size: size, format: format).image { _ in
      _ = page.drawHierarchy(in: page.bounds, afterScreenUpdates: true)
    }
    guard let image = top.cgImage,
          let gray = CGContext(data: nil, width: 70, height: 41, bitsPerComponent: 8, bytesPerRow: 70,
                               space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue),
          let data = gray.data else { return false }
    gray.draw(image, in: CGRect(x: 0, y: 0, width: 70, height: 41))
    let tones = UnsafeBufferPointer(start: data.assumingMemoryBound(to: UInt8.self), count: 70 * 41)
    return withExtendedLifetime(gray) {
      Int(tones.max() ?? 0) - Int(tones.min() ?? 0) > 40
    }
  }

  private final class Navigation: NSObject, WKNavigationDelegate {
    let ready = XCTestExpectation(description: "Example page loaded")
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { ready.fulfill() }
  }

  static func load(_ content: String, height: CGFloat = 700, inset: Int = 0) async throws -> WKWebView {
    let page = WKWebView(frame: CGRect(x: 0, y: 0, width: 352, height: height))
    try await loadHTML(html(content, inset: inset), in: page)
    return page
  }

  static func loadHTML(_ markup: String, in page: WKWebView) async throws {
    let listener = Navigation()
    page.navigationDelegate = listener
    page.loadHTMLString(markup, baseURL: nil)
    let signal = await XCTWaiter.fulfillment(of: [listener.ready], timeout: 15)
    XCTAssertEqual(signal, .completed)
  }
}
