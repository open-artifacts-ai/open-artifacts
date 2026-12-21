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
  var reselecting = false {
    didSet {
      if oldValue != reselecting { UIMenuSystem.main.setNeedsRebuild() }
    }
  }
  var canComment = true {
    didSet {
      if oldValue != canComment { UIMenuSystem.main.setNeedsRebuild() }
    }
  }
  var canVoice = true {
    didSet {
      if oldValue != canVoice { UIMenuSystem.main.setNeedsRebuild() }
    }
  }
  private var capturing = false
  private var pendingSnapshots: [(source: String, frame: WKFrameInfo)] = []
  private var captured = false
  var onSelect: ((ReaderQuote, Bool) -> Void)?
  var page: ReaderPage?
  var demoVersion: Int?
  var onQuoteChanged: ((Bool) -> Void)?
  private(set) var quote: ReaderQuote? {
    didSet {
      onQuoteChanged?(quote != nil)
      if oldValue != quote { UIMenuSystem.main.setNeedsRebuild() }
    }
  }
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

  private static let currentSelectionScript = #"""
    (() => {
      const s = getSelection();
      if (!s || s.isCollapsed || s.rangeCount !== 1) return null;
      const r = s.getRangeAt(0);
      const root = window === window.top && location.protocol !== "about:"
        ? document.querySelector(".oa-vlayer:not([inert]) [data-oa-ios-version]") : document.body;
      if (!root || !root.contains(r.commonAncestorContainer)) return null;
      const exact = r.toString();
      if (!exact.trim() || exact.length > 1000) return null;
      const before = document.createRange(), after = document.createRange();
      before.selectNodeContents(root);
      before.setEnd(r.startContainer, r.startOffset);
      after.selectNodeContents(root);
      after.setStart(r.endContainer, r.endOffset);
      return {
        exact,
        prefix: before.toString().slice(-64).replace(/^[\uDC00-\uDFFF]/, ""),
        suffix: after.toString().slice(0, 64).replace(/[\uD800-\uDBFF]$/, ""),
      };
    })()
    """#

  private func visibleSource(_ view: WKWebView, version: Int) async -> String? {
    if let demoVersion { return demoVersion == version ? "" : nil }
    guard let layer = try? await view.evaluateJavaScript(Self.layerScript, in: nil, contentWorld: Self.world)
            as? [String: Any], layer["version"] as? Int == version else { return nil }
    return layer["source"] as? String
  }

  /// Read the active DOM selection directly in the isolated content world.
  /// Enforces the same origin/query/frame checks as `userContentController(_:didReceive:)`.
  func readCurrentSelection() async -> (quote: ReaderQuote, source: String)? {
    guard let view else { return nil }
    if let demoVersion {
      guard view.url?.scheme == "about",
            let fields = try? await view.evaluateJavaScript(
              Self.currentSelectionScript, in: nil, contentWorld: Self.world
            ) as? [String: String],
            let quote = Self.decode(fields, version: demoVersion) else { return nil }
      return (quote, "")
    }
    guard let page, let url = view.url,
          page.allows(url, mainFrame: true),
          url.query == page.nativeURL.query else { return nil }
    guard let layer = try? await view.evaluateJavaScript(Self.layerScript, in: nil, contentWorld: Self.world)
            as? [String: Any],
          let version = layer["version"] as? Int, version > 0,
          let activeSource = layer["source"] as? String else { return nil }
    let contentFrame = activeSource.isEmpty ? nil : frames.first(where: { $0.source == activeSource })?.frame
    guard activeSource.isEmpty || contentFrame != nil else { return nil }
    if let contentFrame {
      guard let frameURL = contentFrame.request.url,
            page.allows(frameURL, mainFrame: false) else { return nil }
    }
    guard let fields = try? await view.evaluateJavaScript(
      Self.currentSelectionScript, in: contentFrame, contentWorld: Self.world
    ) as? [String: String],
          let quote = Self.decode(fields, version: version) else { return nil }
    return (quote, activeSource)
  }

  /// Prefer a fresh isolated DOM read over cached IPC state so changing selection
  /// immediately before tapping Comment/Voice cannot anchor to a stale passage.
  func chooseCurrentSelection(voice: Bool) async {
    guard canComment else { return }
    if let captured = await readCurrentSelection() {
      await choose(captured.quote, from: captured.source, voice: voice)
      return
    }
    guard let quote else { return }
    await choose(quote, from: source, voice: voice)
  }

  func choose(_ quote: ReaderQuote, from source: String, voice: Bool) async {
    guard let view, await visibleSource(view, version: quote.version) == source else { return }
    onSelect?(quote, voice)
  }

  func reveal(_ quote: ReaderQuote, clearanceFraction: CGFloat = 0, reduceMotion: Bool = false) async -> Bool {
    guard let view, let active = await visibleSource(view, version: quote.version) else { return false }
    let contentFrame = frames.first(where: { $0.source == active })?.frame
    guard active.isEmpty || contentFrame != nil else { return false }
    // Only jump to a unique match in the same version. Never interpolate a
    // comment into script source or expose its text to the page world.
    let result = try? await view.callAsyncJavaScript(#"""
      const root = document.querySelector('.oa-vlayer:not([inert]) [data-oa-ios-version]') || document.body;
      const all = root.textContent, needle = prefix + exact + suffix;
      const pos = all.indexOf(needle);
      if (pos < 0 || pos !== all.lastIndexOf(needle)) return {found: false, remaining: 0};
      const startTarget = pos + prefix.length;
      const endTarget = startTarget + exact.length;
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let offset = 0;
      let startNode = null, startOffset = 0, endNode = null, endOffset = 0;
      while (w.nextNode()) {
        const len = w.currentNode.length;
        if (!startNode && startTarget < offset + len) {
          startNode = w.currentNode;
          startOffset = startTarget - offset;
        }
        if (startNode && endTarget <= offset + len) {
          endNode = w.currentNode;
          endOffset = endTarget - offset;
          break;
        }
        offset += len;
      }
      if (!startNode) return {found: false, remaining: 0};
      const range = document.createRange();
      range.setStart(startNode, startOffset);
      range.setEnd(endNode || startNode, endNode ? endOffset : Math.min(startNode.length, startOffset + exact.length));
      const behavior = reduceMotion ? "instant" : "smooth";
      if (clearanceFraction > 0 && clearanceFraction < 0.9) {
        const rect = range.getBoundingClientRect();
        const visibleHeight = Math.max(80, window.innerHeight * (1 - clearanceFraction));
        const targetTop = Math.max(24, (visibleHeight - rect.height) / 2);
        const delta = rect.top - targetTop;
        let scroller = startNode.parentElement;
        while (scroller && scroller !== document.body && scroller !== document.documentElement) {
          const style = getComputedStyle(scroller);
          if ((style.overflowY === "auto" || style.overflowY === "scroll") && scroller.scrollHeight > scroller.clientHeight + 1) {
            break;
          }
          scroller = scroller.parentElement;
        }
        if (scroller && scroller !== document.body && scroller !== document.documentElement) {
          scroller.scrollBy({top: delta, behavior});
          return {found: true, remaining: 0};
        }
        const doc = document.documentElement;
        const maxScrollY = Math.max(0, Math.max(doc.scrollHeight, document.body.scrollHeight) - window.innerHeight);
        const targetY = window.scrollY + delta;
        const clamped = Math.min(maxScrollY, Math.max(0, targetY));
        if (Math.abs(targetY - clamped) > 2) {
          return {found: true, remaining: delta};
        }
        window.scrollBy({top: delta, behavior});
        return {found: true, remaining: 0};
      }
      const element = startNode.parentElement;
      element?.scrollIntoView({block: "center", behavior});
      return {found: !!element, remaining: 0};
      """#, arguments: [
        "exact": quote.exact,
        "prefix": quote.prefix,
        "suffix": quote.suffix,
        "clearanceFraction": Double(clearanceFraction),
        "reduceMotion": reduceMotion,
      ],
      in: contentFrame, contentWorld: Self.world)
    guard let payload = result as? [String: Any], payload["found"] as? Bool == true else { return false }
    if clearanceFraction > 0, active.isEmpty, let remaining = payload["remaining"] as? Double, abs(remaining) > 2 {
      let scroll = view.scrollView
      let minY = -scroll.adjustedContentInset.top
      let maxY = max(minY, scroll.contentSize.height + scroll.contentInset.bottom - scroll.bounds.height)
      let targetY = min(maxY, max(minY, scroll.contentOffset.y + CGFloat(remaining)))
      if abs(targetY - scroll.contentOffset.y) > 1 {
        scroll.setContentOffset(CGPoint(x: scroll.contentOffset.x, y: targetY), animated: !reduceMotion)
      }
    }
    return true
  }
}

final class ReaderWebView: WKWebView {
  var selectionBridge: ReaderSelection?
  var additionalBottomInset: CGFloat = 84 {
    didSet {
      guard oldValue != additionalBottomInset else { return }
      applyBottomInset()
    }
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    applyBottomInset()
  }

  func applyBottomInset() {
    let bottom = safeAreaInsets.bottom + additionalBottomInset
    if scrollView.contentInset.bottom != bottom {
      scrollView.contentInset.bottom = bottom
    }
    if scrollView.verticalScrollIndicatorInsets.bottom != bottom {
      scrollView.verticalScrollIndicatorInsets.bottom = bottom
    }
  }

  override func buildMenu(with builder: any UIMenuBuilder) {
    super.buildMenu(with: builder)
    guard builder.system == .context, let bridge = selectionBridge, bridge.canComment else { return }
    let titles: [String]
    if bridge.reselecting {
      titles = ["Use selection"]
    } else if bridge.canVoice {
      titles = ["Comment", "Voice"]
    } else {
      titles = ["Comment"]
    }
    let actions = titles.map { title in
      UIAction(title: title) { [weak bridge] _ in
        Task { await bridge?.chooseCurrentSelection(voice: title == "Voice") }
      }
    }
    builder.insertSibling(UIMenu(options: .displayInline, children: actions), afterMenu: .standardEdit)
  }
}
