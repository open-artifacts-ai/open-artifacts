import SwiftUI
import UIKit
import UniformTypeIdentifiers
import OpenArtifactsCore

/// The Share Extension's entry point: reads the shared item, then shows the
/// SwiftUI sheet (DoR screen 6).
final class ShareViewController: UIViewController {
  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .clear
    let model = ShareModel(close: { [weak self] in
      self?.extensionContext?.completeRequest(returningItems: nil)
    })
    let host = UIHostingController(rootView: ShareSheetView(model: model).tint(OA.accent))
    host.view.backgroundColor = .clear
    addChild(host)
    host.view.frame = view.bounds
    host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(host.view)
    host.didMove(toParent: self)

    let providers = (extensionContext?.inputItems as? [NSExtensionItem] ?? [])
      .flatMap { $0.attachments ?? [] }
    let pageTitle = (extensionContext?.inputItems.first as? NSExtensionItem)?.attributedContentText?.string
    Task { await model.start(providers: providers, pageTitle: pageTitle) }
  }
}

/// Turns NSItemProviders into a SharedItem (first supported one wins).
@MainActor
enum SharedItemLoader {
  static func load(_ providers: [NSItemProvider], pageTitle: String?) async -> SharedItem? {
    // Files and images first (Photos, Files, Mail), then links, then text.
    for p in providers {
      if p.hasItemConformingToTypeIdentifier(UTType.pdf.identifier),
         let item = await file(p, type: .pdf, fallbackName: "Shared.pdf") { return item }
      if p.hasItemConformingToTypeIdentifier(UTType.image.identifier),
         let item = await image(p) { return item }
      for (type, name) in [(UTType(filenameExtension: "md") ?? .plainText, "Shared.md"), (.html, "Shared.html")]
      where p.hasItemConformingToTypeIdentifier(type.identifier) && type != .plainText {
        if let item = await file(p, type: type, fallbackName: name) { return item }
      }
    }
    for p in providers where p.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
      if let url = await loadURL(p), url.scheme == "https" || url.scheme == "http" {
        return .url(url, title: pageTitle?.trimmingCharacters(in: .whitespacesAndNewlines))
      }
    }
    for p in providers where p.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
      if let text = await loadText(p), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        if let url = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
           url.scheme == "https", url.host != nil {
          return .url(url, title: pageTitle)
        }
        return .text(text)
      }
    }
    return nil
  }

  private static func file(_ p: NSItemProvider, type: UTType, fallbackName: String) async -> SharedItem? {
    let suggested = p.suggestedName
    return await withCheckedContinuation { c in
      _ = p.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
        guard let url, let data = try? Data(contentsOf: url) else { return c.resume(returning: nil) }
        let name = suggested.map { $0 + "." + (type.preferredFilenameExtension ?? "") } ?? url.lastPathComponent
        c.resume(returning: .file(
          data: data, filename: name.isEmpty ? fallbackName : name,
          contentType: type.preferredMIMEType ?? ShareComposer.contentType(for: fallbackName)
        ))
      }
    }
  }

  /// Images become PNG/JPEG; HEIC and others are transcoded to JPEG.
  private static func image(_ p: NSItemProvider) async -> SharedItem? {
    let base = (p.suggestedName ?? "Photo").replacingOccurrences(of: "/", with: "-")
    for type in [UTType.png, .jpeg, .gif] where p.hasItemConformingToTypeIdentifier(type.identifier) {
      if let data = await loadData(p, type: type), let ext = type.preferredFilenameExtension {
        return .file(data: data, filename: "\(base).\(ext)", contentType: type.preferredMIMEType ?? "image/\(ext)")
      }
    }
    guard let data = await loadData(p, type: .image),
          let image = UIImage(data: data),
          let jpeg = image.jpegData(compressionQuality: 0.88) else { return nil }
    return .file(data: jpeg, filename: "\(base).jpg", contentType: "image/jpeg")
  }

  private static func loadData(_ p: NSItemProvider, type: UTType) async -> Data? {
    await withCheckedContinuation { c in
      _ = p.loadDataRepresentation(forTypeIdentifier: type.identifier) { data, _ in c.resume(returning: data) }
    }
  }

  private static func loadURL(_ p: NSItemProvider) async -> URL? {
    await withCheckedContinuation { c in
      _ = p.loadObject(ofClass: URL.self) { url, _ in c.resume(returning: url) }
    }
  }

  private static func loadText(_ p: NSItemProvider) async -> String? {
    await withCheckedContinuation { c in
      _ = p.loadObject(ofClass: String.self) { text, _ in c.resume(returning: text) }
    }
  }
}
