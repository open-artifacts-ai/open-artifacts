import OpenArtifactsCore
import UIKit
import WebKit

/// The page world has neither a handler nor a callable native API. Only a
/// native menu tap can use a selection, and that tap only opens a draft.
@MainActor
final class ReaderSelection: NSObject, WKScriptMessageHandler {
  static let world = WKContentWorld.world(name: "app.openartifacts.reader.selection")
  static let channel = "selection"
  var onSelect: ((ReaderQuote, Bool) -> Void)?
  var page: ReaderPage?
  var demoVersion: Int?
  private(set) var quote: ReaderQuote?
  private var generation = 0
  weak var view: WKWebView?
  private var contentFrame: WKFrameInfo?

  func install(in controller: WKUserContentController) {
    controller.add(self, contentWorld: Self.world, name: Self.channel)
    controller.addUserScript(WKUserScript(source: Self.script, injectionTime: .atDocumentEnd,
                                           forMainFrameOnly: false, in: Self.world))
  }

  func reset() {
    generation += 1
    quote = nil
    contentFrame = nil
  }

  static let script = #"""
    (() => {
      if (window.parent !== window.top) return;
      const send = value => window.webkit.messageHandlers.selection.postMessage(value);
      if (window !== window.top) send("ready");
      document.addEventListener("selectionchange", () => {
        const s = getSelection();
        if (!s || s.isCollapsed || s.rangeCount !== 1) { send("clear"); return; }
        const r = s.getRangeAt(0);
        const root = window === window.top && location.protocol !== "about:"
          ? document.querySelector(".oa-vlayer:not([inert]) [data-oa-ios-version]") : document.body;
        if (!root || !root.contains(r.commonAncestorContainer) || !document.hasFocus()) {
          send("clear"); return;
        }
        const exact = r.toString();
        if (!exact.trim() || exact.length > 1000) { send("clear"); return; }
        const before = document.createRange(), after = document.createRange();
        before.selectNodeContents(root);
        before.setEnd(r.startContainer, r.startOffset);
        after.selectNodeContents(root);
        after.setStart(r.endContainer, r.endOffset);
        send({exact, prefix: before.toString().slice(-64).replace(/^[\uDC00-\uDFFF]/, ""),
                     suffix: after.toString().slice(0,64).replace(/[\uD800-\uDBFF]$/, "")});
      });
    })();
    """#

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard message.name == Self.channel, message.world == Self.world,
          let web = message.webView, web === view, let url = web.url else { return }
    let frame = message.frameInfo
    if let page {
      guard page.allows(url, mainFrame: true), url.query == "embed=ios",
            let frameURL = frame.request.url, page.allows(frameURL, mainFrame: frame.isMainFrame) else { return }
    } else {
      guard demoVersion != nil, frame.isMainFrame, url.scheme == "about" else { return }
    }
    if !frame.isMainFrame { contentFrame = frame }
    if message.body as? String == "ready" { return }
    generation += 1
    let current = generation
    quote = nil
    guard let fields = message.body as? [String: String], fields.count == 3 else { return }
    if let demoVersion {
      quote = Self.decode(fields, version: demoVersion)
      return
    }
    // Never trust a version supplied by a content frame. Read the visible
    // dashboard layer, including after a live version swap.
    let source = frame.isMainFrame ? Self.versionScript : Self.focusedFrameVersion
    web.evaluateJavaScript(source, in: nil, in: Self.world) { [weak self] result in
      guard let self, self.generation == current, case .success(let value) = result,
            let version = value as? Int else { return }
      self.quote = Self.decode(fields, version: version)
    }
  }

  static func decode(_ fields: [String: String], version: Int) -> ReaderQuote? {
    guard fields.count == 3, let exact = fields["exact"], let prefix = fields["prefix"],
          let suffix = fields["suffix"] else { return nil }
    return ReaderQuote(exact: exact, prefix: prefix, suffix: suffix, version: version)
  }

  // A preloaded or outgoing iframe must never borrow the visible version.
  static let focusedFrameVersion = """
    Number(document.activeElement?.closest('.oa-vlayer:not([inert]) [data-oa-ios-version]')?.dataset.oaIosVersion)
    """

  static let versionScript = """
    Number(document.querySelector('.oa-vlayer:not([inert]) [data-oa-ios-version]')?.dataset.oaIosVersion)
    """

  func reveal(_ quote: ReaderQuote) async -> Bool {
    guard let view else { return false }
    if demoVersion != quote.version {
      guard let version = try? await view.evaluateJavaScript(Self.versionScript, in: nil, contentWorld: Self.world) as? Int,
            version == quote.version else { return false }
    }
    // Only jump to a unique match in the same version. Never interpolate a
    // comment into script source or expose its text to the page world.
    let found = try? await view.callAsyncJavaScript(#"""
      const root = document.querySelector('.oa-vlayer:not([inert]) [data-oa-ios-version]') || document.body;
      const all = root.textContent, needle = prefix + exact + suffix;
      const pos = all.indexOf(needle);
      if (pos < 0 || pos !== all.lastIndexOf(needle)) return false;
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let offset = pos + prefix.length;
      while (w.nextNode()) {
        if (offset < w.currentNode.length) {
          w.currentNode.parentElement.scrollIntoView({block:"center"}); return true;
        }
        offset -= w.currentNode.length;
      }
      return false;
      """#, arguments: ["exact": quote.exact, "prefix": quote.prefix, "suffix": quote.suffix],
      in: contentFrame, contentWorld: Self.world)
    return found as? Bool == true
  }
}

final class ReaderWebView: WKWebView {
  var selectionBridge: ReaderSelection?

  override func buildMenu(with builder: any UIMenuBuilder) {
    super.buildMenu(with: builder)
    guard let bridge = selectionBridge, let quote = bridge.quote else { return }
    let actions = ["Comment", "Voice"].map { title in
      UIAction(title: title) { [weak bridge] _ in bridge?.onSelect?(quote, title == "Voice") }
    }
    builder.insertSibling(UIMenu(options: .displayInline, children: actions), afterMenu: .standardEdit)
  }
}
