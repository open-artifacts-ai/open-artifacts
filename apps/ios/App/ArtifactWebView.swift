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
    let request = URLRequest(url: url)
    webView.load(request)
  }

  final class Coordinator: NSObject, WKNavigationDelegate {
    let workspaceOrigin: String

    init(workspaceOrigin: String) {
      self.workspaceOrigin = workspaceOrigin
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

      let targetOrigin = "\(url.scheme ?? "")://\(url.host ?? "")"
      if targetOrigin == workspaceOrigin {
        decisionHandler(.allow)
      } else {
        // Open external links in system browser
        UIApplication.shared.open(url)
        decisionHandler(.cancel)
      }
    }
  }
}
#endif
