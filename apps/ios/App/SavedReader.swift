import OpenArtifactsCore
import SwiftUI
import UIKit
import WebKit

/// These scripts run only in the isolated selection world, and only with M3.
/// The body script builds a fresh, inert tree. It never serializes the live
/// DOM, authenticated resource URLs, editable controls or frame contents.
enum ReadingSnapshot {
  static let observer = #"""
    (() => {
      if (window.parent !== window.top) return;
      const source = window === window.top ? "" : location.href;
      let scheduled = false, stopped = false, previous = "";
      const changed = () => {
        if (scheduled || document.readyState !== 'complete') return;
        scheduled = true;
        requestAnimationFrame(() => {
          scheduled = false;
          if (stopped) return;
          const root = window === window.top
            ? document.querySelector('.oa-vlayer:not([inert]) [data-oa-ios-version]') : document.body;
          if (!root || root.querySelector('iframe.oa-vframe:not([hidden])')) return;
          if (!root.textContent.trim() && !root.querySelector('img,canvas,svg')) return;
          const key = [root.dataset.oaIosVersion, root.textContent.length, root.childElementCount,
            root.querySelectorAll('img,canvas,svg').length].join('/');
          if (key === previous) return;
          previous = key;
          window.webkit.messageHandlers.selection.postMessage({source, value:"snapshot"});
        });
      };
      addEventListener("load", changed, true);
      const changes = new MutationObserver(changed);
      changes.observe(document, {
        subtree:true, childList:true, characterData:true, attributes:true, attributeFilter:["data-oa-ios-version","inert"]
      });
      // This callback lives only in the isolated native content world.
      window.oaFinishSnapshot = () => {
        stopped = true;
        changes.disconnect();
        removeEventListener("load", changed, true);
        delete window.oaFinishSnapshot;
      };
    })();
    """#

  static let body = #"""
    (() => {
      const root = window === window.top
        ? document.querySelector('.oa-vlayer:not([inert]) [data-oa-ios-version]') : document.body;
      if (!root || root.querySelector('iframe.oa-vframe:not([hidden])')) return null;
      const clean = document.implementation.createHTMLDocument("");
      const tags = new Set("article section aside header footer main div span h1 h2 h3 h4 h5 h6 p br hr ol ul li dl dt dd b strong em i u s small sup sub code pre kbd blockquote figure figcaption table caption thead tbody tr th td".split(" "));
      const omit = new Set("script style noscript template iframe button input textarea select form object embed video audio link meta nav dialog source".split(" "));
      const dark = matchMedia("(prefers-color-scheme: dark)").matches;
      const rgb = /^rgba?\([\d., ]+\)$/;
      let nodes = 0, characters = 0;
      function copy(node, parent, depth, parentColor) {
        if (++nodes > 6000 || depth > 80) throw Error();
        if (node.nodeType === 3) {
          if ((characters += node.length) > 350000) throw Error();
          parent.appendChild(clean.createTextNode(node.data));
          return;
        }
        if (node.nodeType !== 1) return;
        const name = node.localName;
        if (omit.has(name) || node.hidden || node.inert || node.isContentEditable ||
            node.matches('[role=button],[role=toolbar],[role=menu],[role=dialog],[role=textbox],[aria-busy=true],[aria-hidden=true]')) return;
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return;
        if (name === 'img' || name === 'canvas') {
          // Rasterize already loaded pixels only. Never fetch to fill gaps or
          // bypass a tainted canvas. Limit memory even on very large images.
          const w = node.naturalWidth || node.width, h = node.naturalHeight || node.height;
          if (w && h) try {
            const scale = Math.min(1, 960 / Math.max(w, h));
            const canvas = clean.createElement('canvas');
            canvas.width = Math.max(1, w * scale);
            canvas.height = Math.max(1, h * scale);
            canvas.getContext("2d").drawImage(node, 0, 0, canvas.width, canvas.height);
            const image = clean.createElement("img");
            image.src = canvas.toDataURL("image/jpeg", .82);
            image.alt = node.alt || "";
            parent.appendChild(image);
            return;
          } catch {}
          if (node.alt) parent.appendChild(clean.createTextNode(node.alt));
          return;
        }
        if (name === "svg") {
          const title = node.getAttribute("aria-label") || node.querySelector("title")?.textContent;
          if (title) parent.appendChild(clean.createTextNode(title));
          return;
        }
        const target = clean.createElement(tags.has(name) ? name : "span");
        const layout = ["display","font-size","font-weight","line-height","letter-spacing","text-align","gap",
          "flex-grow","flex-shrink","flex-basis","flex-direction","flex-wrap","justify-content","align-items",
          "padding","margin","border-radius","border-width","border-style"];
        for (const prop of layout) {
          const value = style.getPropertyValue(prop);
          if (/^[\w.% -]+$/.test(value)) target.style.setProperty(prop, value);
        }
        if (style.display === "grid") {
          const columns = style.gridTemplateColumns.split(" ").length;
          if (columns > 1 && columns <= 6) target.style.gridTemplateColumns = "repeat("+columns+",minmax(0,1fr))";
        }
        // Keep CSS charts legible. Never freeze text heights, import stylesheets
        // or copy a background image, filter, font URL or custom property.
        if ((node.childElementCount === 0 || style.display === "flex" || style.display === "grid") &&
            /^\d+(\.\d+)?px$/.test(style.height) && !node.textContent.trim())
          target.style.height = Math.min(parseFloat(style.height), 1200) + "px";
        if (name !== "a" && rgb.test(style.color) && style.color !== parentColor)
          target.style.color = style.color;
        if (rgb.test(style.backgroundColor) && style.backgroundColor !== "rgba(0, 0, 0, 0)") {
          target.className = "well";
          target.style.backgroundColor = style.backgroundColor;
        }
        if (parent === clean.body) {
          target.dataset.appearance = dark ? "dark" : "light";
          if (parseFloat(style.paddingLeft) >= 12 && parseFloat(style.paddingRight) >= 12)
            target.dataset.inset = "";
        }
        for (const child of node.childNodes) copy(child, target, depth + 1, style.color);
        parent.appendChild(target);
      }
      try { for (const child of root.childNodes) copy(child, clean.body, 0); } catch { return null; }
      if (!clean.body.textContent.trim() && !clean.body.querySelector("img")) return null;
      const result = clean.body.innerHTML;
      if (result.length > 1048576) return null;
      window.oaFinishSnapshot?.();
      return result;
    })()
    """#
}

/// The read-only viewer has its own nonpersistent store, no session, no
/// selection bridge and no JavaScript. CSP also blocks subresources and forms.
struct SavedReader: UIViewRepresentable {
  let copy: SavedReading
  @Environment(\.colorScheme) private var colorScheme

  static func interfaceStyle(for colorScheme: ColorScheme) -> UIUserInterfaceStyle {
    colorScheme == .dark ? .dark : .light
  }

  static func html(_ body: String) -> String {
    """
    <!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
      :root { --ink:#15181c; --paper:#fff; --well:#f5f6f8; --line:rgba(60,60,67,.14) }
      @media(prefers-color-scheme:dark) {
        :root { --ink:#f3f5f8; --paper:#1c1c1e; --well:#2c2c2e; --line:rgba(84,84,88,.55) }
      }
      body { margin:0; padding:16px 19px 24px; font:16px/1.5 -apple-system,sans-serif;
             color:var(--ink); background:var(--paper); overflow-wrap:anywhere }
      body:has(> [data-inset]:first-child) { padding:0 }
      * { box-sizing:border-box; border-color:var(--line); max-width:100% }
      @media(prefers-color-scheme:dark) {
        [data-appearance=light], [data-appearance=light] * { color:inherit!important; background:transparent!important }
        [data-appearance=light] .well { background:var(--well)!important }
      }
      @media(prefers-color-scheme:light) {
        [data-appearance=dark], [data-appearance=dark] * { color:inherit!important; background:transparent!important }
        [data-appearance=dark] .well { background:var(--well)!important }
      }
      .well { background:var(--well) } img { height:auto; display:block } pre { white-space:pre-wrap }
    </style>
    <body>\(body)</body>
    """
  }

  func makeCoordinator() -> Navigation { Navigation() }

  func makeUIView(context: Context) -> WKWebView {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    configuration.defaultWebpagePreferences.allowsContentJavaScript = false
    let web = WKWebView(frame: .zero, configuration: configuration)
    web.allowsLinkPreview = false
    web.isOpaque = false
    web.backgroundColor = .clear
    web.scrollView.backgroundColor = .clear
    web.navigationDelegate = context.coordinator
    web.scrollView.contentInsetAdjustmentBehavior = .never
    web.overrideUserInterfaceStyle = Self.interfaceStyle(for: colorScheme)
    web.loadHTMLString(Self.html(copy.document), baseURL: nil)
    return web
  }

  func updateUIView(_ webView: WKWebView, context: Context) {
    let style = Self.interfaceStyle(for: colorScheme)
    if webView.overrideUserInterfaceStyle != style {
      webView.overrideUserInterfaceStyle = style
    }
  }

  final class Navigation: NSObject, WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void) {
      decisionHandler(action.request.url?.absoluteString == "about:blank" ? .allow : .cancel)
    }
  }
}
