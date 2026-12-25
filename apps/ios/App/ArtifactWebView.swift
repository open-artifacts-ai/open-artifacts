import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
import UIKit
import WebKit

/// The workspace viewer embeds the artifact under its normal sandbox and CSP.
/// Each reader has a separate, non-persistent cookie store.
struct ArtifactWebView: UIViewRepresentable {
  let source: ReaderSource
  let workspaceOrigin: String
  var selection: ReaderSelection? = nil
  /// Extra bottom scroll inset so the last line scrolls cleanly above the
  /// floating dock (or above a half-height sheet for `#1865` quote clearance).
  var extraBottomInset: CGFloat = 84
  @Environment(\.dismiss) private var dismiss
  @Environment(\.colorScheme) private var colorScheme

  static func interfaceStyle(for colorScheme: ColorScheme) -> UIUserInterfaceStyle {
    colorScheme == .dark ? .dark : .light
  }

  func makeCoordinator() -> Coordinator {
    Coordinator(workspaceOrigin: workspaceOrigin, dismiss: dismiss)
  }

  func makeUIView(context: Context) -> WKWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.defaultWebpagePreferences.allowsContentJavaScript = true
    config.allowsInlineMediaPlayback = true

    selection?.install(in: config.userContentController)
    let webView = ReaderWebView(frame: .zero, configuration: config)
    webView.selectionBridge = selection
    selection?.view = webView
    webView.navigationDelegate = context.coordinator
    context.coordinator.observeLocation(of: webView)
    webView.isInspectable = false
    webView.isOpaque = false
    webView.backgroundColor = .clear
    webView.scrollView.backgroundColor = .clear
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    webView.overrideUserInterfaceStyle = Self.interfaceStyle(for: colorScheme)
    // Room for the floating dock over the end of the page.
    webView.additionalBottomInset = extraBottomInset
    webView.applyBottomInset()
    return webView
  }

  func updateUIView(_ webView: WKWebView, context: Context) {
    // Keep the existing WKWebView theme bridge synced with SwiftUI colorScheme
    // (propagates root .preferredColorScheme without overriding authored content).
    let interfaceStyle = Self.interfaceStyle(for: colorScheme)
    if webView.overrideUserInterfaceStyle != interfaceStyle {
      webView.overrideUserInterfaceStyle = interfaceStyle
    }
    if let readerWebView = webView as? ReaderWebView {
      readerWebView.additionalBottomInset = extraBottomInset
      readerWebView.applyBottomInset()
    }
    guard context.coordinator.loaded != source else { return }
    context.coordinator.loaded = source
    selection?.reset()
    switch source {
    case .viewer(let page):
      guard Coordinator.origin(of: page.url) == context.coordinator.workspaceOrigin else { return }
      selection?.page = page
      let url = selection == nil ? page.url : page.nativeURL
      let coordinator = context.coordinator
      let cookies = webView.configuration.websiteDataStore.httpCookieStore
      Task { @MainActor [weak webView, weak coordinator] in
        await cookies.setCookie(page.cookie)
        guard coordinator?.loaded == .viewer(page) else { return }
        webView?.load(URLRequest(url: url))
      }
    case .html(let html):
      webView.loadHTMLString(html, baseURL: nil)
    }
  }

  static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
    webView.configuration.userContentController.removeAllScriptMessageHandlers()
    (webView as? ReaderWebView)?.selectionBridge?.reset()
    webView.stopLoading()
  }

  @MainActor
  final class Coordinator: NSObject, WKNavigationDelegate {
    let workspaceOrigin: String
    var loaded: ReaderSource?

    private let dismiss: DismissAction
    private var location: NSKeyValueObservation?

    init(workspaceOrigin: String, dismiss: DismissAction) {
      self.workspaceOrigin = workspaceOrigin.lowercased()
      self.dismiss = dismiss
    }

    /// The dashboard router can leave /full using history.pushState without
    /// consulting WKNavigationDelegate. Treat that as exiting the native reader.
    func observeLocation(of webView: WKWebView) {
      location = webView.observe(\.url, options: [.new]) { [weak self] view, change in
        guard let url = change.newValue ?? nil else { return }
        // WKWebView delivers URL changes on its UI thread. Hide the web view
        // synchronously, before the next dashboard route paints.
        MainActor.assumeIsolated {
          guard let self, case .viewer(let page) = self.loaded,
                !page.allows(url, mainFrame: true) else { return }
          self.exit(view)
        }
      }
    }

    #if DEBUG
    // A modal sheet can hide the web view's own accessibility tree even
    // after its backdrop loads. Signal only the explicit gallery harness.
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
      if LaunchOptions.demoMode, UserDefaults.standard.bool(forKey: "OAStudioProof"), case .html = loaded {
        webView.window?.accessibilityIdentifier = "studio-web-ready"
      }
    }
    #endif

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
      if case .viewer(let page) = loaded { (webView as? ReaderWebView)?.selectionBridge?.onFailure?(error, page) }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
      if case .viewer(let page) = loaded { (webView as? ReaderWebView)?.selectionBridge?.onFailure?(error, page) }
    }

    private func exit(_ webView: WKWebView) {
      guard location != nil else { return }
      location = nil
      webView.isHidden = true
      webView.stopLoading()
      dismiss()
    }

    static func origin(of url: URL) -> String? {
      guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased() else {
        return nil
      }
      if let port = url.port {
        return "\(scheme)://\(host):\(port)"
      }
      return "\(scheme)://\(host)"
    }

    func webView(
      _ webView: WKWebView,
      decidePolicyFor navigationAction: WKNavigationAction,
      decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
      guard let url = navigationAction.request.url else {
        decisionHandler(.cancel)
        return
      }

      if url.scheme == "about" {
        if case .viewer = loaded, navigationAction.targetFrame?.isMainFrame != false {
          decisionHandler(.cancel)
        } else {
          decisionHandler(.allow)
        }
        return
      }

      if case .viewer(let page) = loaded, let frame = navigationAction.targetFrame,
         page.allows(url, mainFrame: frame.isMainFrame) {
        decisionHandler(.allow)
        return
      }

      if case .viewer = loaded, navigationAction.targetFrame?.isMainFrame == true,
         Self.origin(of: url) == workspaceOrigin {
        decisionHandler(.cancel)
        exit(webView)
        return
      }

      // Only open user-tapped external HTTP(S) main-frame links in the system browser.
      // Never auto-open custom schemes (tel:, itms-apps:, etc.) or subframe redirects.
      let scheme = url.scheme?.lowercased()
      if navigationAction.targetFrame?.isMainFrame == true,
         navigationAction.navigationType == .linkActivated,
         scheme == "https" || scheme == "http" {
        UIApplication.shared.open(url)
      }
      decisionHandler(.cancel)
    }
  }
}
#endif
