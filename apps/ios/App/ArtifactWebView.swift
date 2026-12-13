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

  func makeCoordinator() -> Coordinator {
    Coordinator(workspaceOrigin: workspaceOrigin)
  }

  func makeUIView(context: Context) -> WKWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.defaultWebpagePreferences.allowsContentJavaScript = true
    config.allowsInlineMediaPlayback = true

    let webView = WKWebView(frame: .zero, configuration: config)
    webView.navigationDelegate = context.coordinator
    webView.isInspectable = false
    webView.isOpaque = false
    webView.backgroundColor = .clear
    webView.scrollView.backgroundColor = .clear
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    // Room for the floating dock over the end of the page.
    webView.scrollView.contentInset.bottom = 72
    webView.scrollView.verticalScrollIndicatorInsets.bottom = 72
    return webView
  }

  func updateUIView(_ webView: WKWebView, context: Context) {
    guard context.coordinator.loaded != source else { return }
    context.coordinator.loaded = source
    switch source {
    case .viewer(let page):
      guard Coordinator.origin(of: page.url) == context.coordinator.workspaceOrigin else { return }
      let coordinator = context.coordinator
      let cookies = webView.configuration.websiteDataStore.httpCookieStore
      Task { @MainActor [weak webView, weak coordinator] in
        await cookies.setCookie(page.cookie)
        guard coordinator?.loaded == .viewer(page) else { return }
        webView?.load(URLRequest(url: page.url))
      }
    case .html(let html):
      webView.loadHTMLString(html, baseURL: nil)
    }
  }

  final class Coordinator: NSObject, WKNavigationDelegate {
    let workspaceOrigin: String
    var loaded: ReaderSource?

    init(workspaceOrigin: String) {
      self.workspaceOrigin = workspaceOrigin.lowercased()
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
        decisionHandler(.allow)
        return
      }

      if case .viewer(let page) = loaded, let frame = navigationAction.targetFrame,
         page.allows(url, mainFrame: frame.isMainFrame) {
        decisionHandler(.allow)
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
