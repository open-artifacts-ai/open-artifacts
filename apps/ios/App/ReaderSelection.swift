import OpenArtifactsCore
import UIKit
import WebKit

/// The page world has neither a handler nor a callable native API. Only a
/// native menu tap can use a selection, and that tap only opens a draft.
@MainActor
final class ReaderSelection: NSObject, WKScriptMessageHandler {
  static let world = WKContentWorld.world(name: "app.openartifacts.reader.selection")
  static let channel = "selection"
  var onSnapshot: ((String, Int) -> Void)?
  var onFailure: ((Error, ReaderPage) -> Void)?
  var reselecting = false
  private var capturing = false
  private var pendingSnapshots: [(source: String, frame: WKFrameInfo)] = []
  private var captured = false
  var onSelect: ((ReaderQuote, Bool) -> Void)?
  var page: ReaderPage?
  var demoVersion: Int?
  var onQuoteChanged: ((Bool) -> Void)?
  private(set) var quote: ReaderQuote? { didSet { onQuoteChanged?(quote != nil) } }
  private var generation = 0
  weak var view: WKWebView?
  // The viewer may keep the previous, visible and preloaded versions alive.
  // Cache their routes separately. A ready event never chooses the target.
  private var frames: [(source: String, frame: WKFrameInfo)] = []
  private var received = 0
  private var applied = 0
  private(set) var source = ""

  func install(in controller: WKUserContentController) {
    if onSnapshot != nil {
      controller.addUserScript(WKUserScript(source: ReadingSnapshot.observer, injectionTime: .atDocumentStart,
                                             forMainFrameOnly: false, in: Self.world))
    }
    controller.add(self, contentWorld: Self.world, name: Self.channel)
    controller.addUserScript(WKUserScript(source: Self.script, injectionTime: .atDocumentStart,
                                           forMainFrameOnly: false, in: Self.world))
  }

  func reset() {
    generation += 1
    captured = false
    capturing = false
    pendingSnapshots.removeAll()
    quote = nil
    frames.removeAll()
    source = ""
  }

  static let script = #"""
    (() => {
      if (window.parent !== window.top) return;
      // Capture the load URL before the runtime removes its fragment. The
      // shell assigns a different fragment to every iframe load.
      const source = window === window.top ? "" : location.href;
      const send = value => window.webkit.messageHandlers.selection.postMessage({source, value});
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
    guard let envelope = message.body as? [String: Any], envelope.count == 2,
          let source = envelope["source"] as? String, let value = envelope["value"] else { return }
    let frame = message.frameInfo
    if let page {
      guard page.allows(url, mainFrame: true), url.query == page.nativeURL.query,
            let frameURL = frame.request.url, page.allows(frameURL, mainFrame: frame.isMainFrame) else { return }
      if frame.isMainFrame {
        guard source.isEmpty else { return }
      } else {
        guard let load = URL(string: source), page.allows(load, mainFrame: false),
              load.absoluteString.split(separator: "#").first == frameURL.absoluteString.split(separator: "#").first
        else { return }
        if value as? String == "ready" {
          frames.removeAll { $0.source == source }
          frames.insert((source, frame), at: 0)
          if frames.count > 3 { frames.removeLast() }
          return
        }
      }
    } else {
      guard demoVersion != nil, source.isEmpty, frame.isMainFrame, url.scheme == "about" else { return }
    }
    if value as? String == "snapshot", !captured, onSnapshot != nil, let page {
      capture(in: web, page: page, frame: frame, sender: source)
      return
    }
    let fields = value as? [String: String]
    guard value as? String == "clear" || fields?.count == 3 else { return }
    if let demoVersion {
      quote = fields.flatMap { Self.decode($0, version: demoVersion) }
      return
    }
    received += 1
    let sequence = received
    let current = generation
    web.evaluateJavaScript(Self.layerScript, in: nil, in: Self.world) { [weak self] result in
      guard let self, self.generation == current, case .success(let layer) = result else { return }
      self.apply(fields, from: source, sequence: sequence, layer: layer)
    }
  }

  private func capture(in web: WKWebView, page: ReaderPage, frame: WKFrameInfo, sender: String) {
    guard let query = URLComponents(url: page.url, resolvingAgainstBaseURL: false)?.queryItems,
          let raw = query.first(where: { $0.name == "v" })?.value, let version = Int(raw), version > 0 else { return }
    // A shell or outgoing frame can signal while the active one loads. Keep
    // the latest signal per frame until the in-flight check finishes.
    pendingSnapshots.removeAll { $0.source == sender }
    pendingSnapshots.append((sender, frame))
    if pendingSnapshots.count > 3 { pendingSnapshots.removeFirst() }
    guard !capturing else { return }
    let current = generation
    capturing = true
    Task { @MainActor [weak self, weak web] in
      guard let self, let web else { return }
      defer { if self.generation == current { self.capturing = false } }
      while self.generation == current, let next = self.pendingSnapshots.popLast() {
        guard await self.visibleSource(web, version: version) == next.source,
              self.generation == current, web.url == page.nativeURL,
              let copy = try? await web.evaluateJavaScript(ReadingSnapshot.body, in: next.frame,
                                                            contentWorld: Self.world) as? String,
              await self.visibleSource(web, version: version) == next.source,
              self.generation == current, web.url == page.nativeURL else { continue }
        self.captured = true
        self.pendingSnapshots.removeAll()
        self.onSnapshot?(copy, version)
        break
      }
    }
  }

  // Reject an inactive sender before advancing the sequence. A later clear
  // from a leaving frame must not invalidate an in-flight visible selection.
  func apply(_ fields: [String: String]?, from sender: String, sequence: Int, layer: Any?) {
    guard sequence > applied, let layer = layer as? [String: Any],
          layer["source"] as? String == sender, let version = layer["version"] as? Int, version > 0 else { return }
    applied = sequence
    source = sender
    quote = fields.flatMap { Self.decode($0, version: version) }
  }

  static func decode(_ fields: [String: String], version: Int) -> ReaderQuote? {
    guard fields.count == 3, let exact = fields["exact"], let prefix = fields["prefix"],
          let suffix = fields["suffix"] else { return nil }
    return ReaderQuote(exact: exact, prefix: prefix, suffix: suffix, version: version)
  }

  // Read the version and its actual frame together in the trusted top world.
  static let layerScript = """
    (() => {
      const body = document.querySelector('.oa-vlayer:not([inert]) [data-oa-ios-version]');
      if (!body) return null;
      const iframe = body.querySelector('iframe.oa-vframe:not([hidden])');
      return {version: Number(body.dataset.oaIosVersion), source: iframe?.src ?? ""};
    })()
    """

  private func visibleSource(_ view: WKWebView, version: Int) async -> String? {
    if let demoVersion { return demoVersion == version ? "" : nil }
    guard let layer = try? await view.evaluateJavaScript(Self.layerScript, in: nil, contentWorld: Self.world)
            as? [String: Any], layer["version"] as? Int == version else { return nil }
    return layer["source"] as? String
  }

  func choose(_ quote: ReaderQuote, from source: String, voice: Bool) async {
    guard let view, await visibleSource(view, version: quote.version) == source else { return }
    onSelect?(quote, voice)
  }

  func reveal(_ quote: ReaderQuote) async -> Bool {
    guard let view, let active = await visibleSource(view, version: quote.version) else { return false }
    let contentFrame = frames.first(where: { $0.source == active })?.frame
    guard active.isEmpty || contentFrame != nil else { return false }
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
          const element = w.currentNode.parentElement;
          element?.scrollIntoView({block:"center"});
          return !!element;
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
    let source = bridge.source
    let actions = (bridge.reselecting ? ["Use selection"] : ["Comment", "Voice"]).map { title in
      UIAction(title: title) { [weak bridge] _ in
        Task { await bridge?.choose(quote, from: source, voice: title == "Voice") }
      }
    }
    builder.insertSibling(UIMenu(options: .displayInline, children: actions), afterMenu: .standardEdit)
  }
}
