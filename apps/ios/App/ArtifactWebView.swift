import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
import UIKit
import WebKit

struct ArtifactWebView: UIViewRepresentable {
  let url: URL
  let workspaceOrigin: String

  func makeCoordinator() -> Coordinator {
    Coordinator(workspaceOrigin: workspaceOrigin)
  }

  func makeUIView(context: Context) -> WKWebView {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = .nonPersistent()
    config.defaultWebpagePreferences.allowsContentJavaScript = true

    let webView = WKWebView(frame: .zero, configuration: config)
    webView.navigationDelegate = context.coordinator
    webView.isInspectable = false
    return webView
  }

  func updateUIView(_ webView: WKWebView, context: Context) {
    if webView.url != url {
      webView.load(URLRequest(url: url))
    }
  }

  final class Coordinator: NSObject, WKNavigationDelegate {
    let workspaceOrigin: String

    init(workspaceOrigin: String) {
      self.workspaceOrigin = workspaceOrigin.lowercased()
    }

    private func normalizedOrigin(of url: URL) -> String? {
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
      decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
      guard let url = navigationAction.request.url else {
        decisionHandler(.cancel)
        return
      }

      if let targetOrigin = normalizedOrigin(of: url), targetOrigin == workspaceOrigin {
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
