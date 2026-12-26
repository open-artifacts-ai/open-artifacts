import SwiftUI
import UIKit
import UniformTypeIdentifiers
import OpenArtifactsCore

/// The Share Extension's entry point: reads the shared item, applies the shared
/// per-device appearance preference (#4657 / #5493), and hosts the SwiftUI sheet.
final class ShareViewController: UIViewController {
  private static let fitDetentIdentifier = UISheetPresentationController.Detent.Identifier("oa.share.fit")

  private let appearance = AppearanceStore()
  private weak var hostingController: UIViewController?
  private var shareModel: ShareModel?
  private var loadTask: Task<Void, Never>?
  private var fittedHeight: CGFloat = 0

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .clear
    syncAppearance()

    let model = ShareModel(close: { [weak self] in
      self?.loadTask?.cancel()
      self?.loadTask = nil
      self?.shareModel?.cancelPendingWork()
      self?.extensionContext?.completeRequest(returningItems: nil)
    })
    shareModel = model
    let host = UIHostingController(rootView: ShareExtensionRoot(
      model: model,
      appearance: appearance,
      onContentHeightChange: { [weak self] height in
        self?.updateSheetHeight(height)
      }
    ))
    host.sizingOptions = .preferredContentSize
    host.view.backgroundColor = .clear
    host.overrideUserInterfaceStyle = appearance.selection.userInterfaceStyle
    hostingController = host

    addChild(host)
    host.view.frame = view.bounds
    host.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(host.view)
    host.didMove(toParent: self)

    let inputItems = extensionContext?.inputItems as? [NSExtensionItem] ?? []
    let providers = inputItems.flatMap { $0.attachments ?? [] }
    let firstItem = inputItems.first
    let pageTitle = firstItem?.attributedTitle?.string.trimmingCharacters(in: .whitespacesAndNewlines)
    let contentText = firstItem?.attributedContentText?.string.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedTitle = (pageTitle?.isEmpty == false ? pageTitle : nil)
      ?? (contentText?.isEmpty == false ? contentText : nil)
    let selectedHint = (pageTitle?.isEmpty == false && contentText?.isEmpty == false && contentText != pageTitle)
      ? contentText
      : nil
    loadTask = Task {
      await model.start {
        try await SharedItemLoader.load(providers, pageTitle: resolvedTitle, selectedText: selectedHint)
      }
    }
  }

  override func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    syncAppearance()
    applySheetDetents(animated: false)
  }

  override func preferredContentSizeDidChange(forChildContentContainer container: any UIContentContainer) {
    super.preferredContentSizeDidChange(forChildContentContainer: container)
    let childHeight = container.preferredContentSize.height
    if childHeight > 0 {
      updateSheetHeight(childHeight)
    }
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    if isBeingDismissed || isMovingFromParent {
      loadTask?.cancel()
      loadTask = nil
      shareModel?.cancelPendingWork()
    }
  }

  private func updateSheetHeight(_ height: CGFloat) {
    let clamped = ceil(max(180, height))
    guard abs(clamped - fittedHeight) > 1 else { return }
    fittedHeight = clamped
    let width = view.bounds.width > 0 ? view.bounds.width : 390
    preferredContentSize = CGSize(width: width, height: clamped)
    applySheetDetents(animated: view.window != nil)
  }

  private func applySheetDetents(animated: Bool) {
    guard let sheet = sheetPresentationController ?? navigationController?.sheetPresentationController else { return }
    let fitDetent = UISheetPresentationController.Detent.custom(identifier: Self.fitDetentIdentifier) { [weak self] context in
      let target = self?.fittedHeight ?? 0
      guard target > 0 else { return min(context.maximumDetentValue, 420) }
      return min(context.maximumDetentValue, max(180, target))
    }
    let update = {
      sheet.detents = [fitDetent, .large()]
      sheet.selectedDetentIdentifier = Self.fitDetentIdentifier
      sheet.prefersGrabberVisible = false
      sheet.prefersScrollingExpandsWhenScrolledToEdge = true
    }
    if animated {
      sheet.animateChanges(update)
    } else {
      update()
    }
  }

  private func syncAppearance() {
    appearance.reload()
    let style = appearance.selection.userInterfaceStyle
    overrideUserInterfaceStyle = style
    hostingController?.overrideUserInterfaceStyle = style
  }
}

private struct ShareExtensionRoot: View {
  let model: ShareModel
  @State var appearance: AppearanceStore
  let onContentHeightChange: @MainActor (CGFloat) -> Void

  var body: some View {
    ShareSheetView(model: model, onContentHeightChange: onContentHeightChange)
      .environment(appearance)
      .oaAppearance(appearance.selection)
      .tint(OA.accent)
  }
}

/// Turns NSItemProviders into a SharedItem (first supported one wins).
/// Files are size-checked before they are read, so a huge file can't push
/// the extension past its memory limit.
@MainActor
enum SharedItemLoader {
  static func load(
    _ providers: [NSItemProvider],
    pageTitle: String?,
    selectedText: String? = nil
  ) async throws -> SharedItem? {
    let trimmedTitle = pageTitle?.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanTitle = (trimmedTitle?.isEmpty == false) ? trimmedTitle : nil
    let trimmedHint = selectedText?.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanHint = (trimmedHint?.isEmpty == false) ? trimmedHint : nil

    // Files and images first (Photos, Files, Mail, Screenshots), then links, then text.
    for p in providers {
      if p.hasItemConformingToTypeIdentifier(UTType.pdf.identifier),
         let item = try await file(p, type: .pdf, fallbackName: "Shared.pdf") { return item }
      if p.hasItemConformingToTypeIdentifier(UTType.image.identifier),
         let item = try await image(p) { return item }
      if let md = UTType(filenameExtension: "md"), md != .plainText,
         p.hasItemConformingToTypeIdentifier(md.identifier),
         let item = try await file(p, type: md, fallbackName: "Shared.md") { return item }
      if p.hasItemConformingToTypeIdentifier(UTType.html.identifier),
         let item = try await file(p, type: .html, fallbackName: "Shared.html") { return item }
    }

    // Collect plain text alongside web URLs so Safari selections stay attached to the source link.
    var companionText: String? = cleanHint
    if companionText == nil {
      for p in providers where p.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
        if let text = await loadText(p) {
          let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
          if !trimmed.isEmpty, URL(string: trimmed)?.host == nil {
            companionText = trimmed
            break
          }
        }
      }
    }

    for p in providers where p.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
      if let url = await loadURL(p),
         let scheme = url.scheme?.lowercased(),
         scheme == "https" || scheme == "http",
         url.host != nil {
        let excerpt = (companionText != cleanTitle && companionText != url.absoluteString) ? companionText : nil
        return .url(url, title: cleanTitle, excerpt: excerpt)
      }
    }

    for p in providers where p.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
      if let text = await loadText(p) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { continue }
        if let url = URL(string: trimmed),
           let scheme = url.scheme?.lowercased(),
           (scheme == "https" || scheme == "http"),
           url.host != nil {
          return .url(url, title: cleanTitle, excerpt: cleanHint)
        }
        return .text(trimmed)
      }
    }
    return nil
  }

  /// A copied file: its size checked, then its bytes and a clean name.
  private struct Loaded: Sendable {
    let data: Data
    let lastPathComponent: String
  }

  private static func readFile(_ p: NSItemProvider, type: UTType) async throws -> Loaded? {
    let result: Result<Loaded?, ShareError> = await withCheckedContinuation { c in
      _ = p.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
        guard let url else { return c.resume(returning: .success(nil)) }
        // The URL is only valid inside this callback: check, then read here.
        do {
          try ShareComposer.checkSize(try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize)
        } catch let e as ShareError {
          return c.resume(returning: .failure(e))
        } catch {
          return c.resume(returning: .success(nil))
        }
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else {
          return c.resume(returning: .success(nil))
        }
        c.resume(returning: .success(Loaded(data: data, lastPathComponent: url.lastPathComponent)))
      }
    }
    return try result.get()
  }

  private static func file(_ p: NSItemProvider, type: UTType, fallbackName: String) async throws -> SharedItem? {
    let suggested = p.suggestedName
    guard let loaded = try await readFile(p, type: type) else { return nil }
    let ext = type.preferredFilenameExtension ?? (fallbackName as NSString).pathExtension
    let name = ShareComposer.filename(suggested: suggested ?? loaded.lastPathComponent, ext: ext, fallback: fallbackName)
    return .file(
      data: loaded.data, filename: name,
      contentType: type.preferredMIMEType ?? ShareComposer.contentType(for: fallbackName)
    )
  }

  /// PNG, JPEG and GIF as they are; HEIC and others transcoded to JPEG inside an
  /// autoreleasepool with a post-transcode size check so the extension stays
  /// well under its memory budget.
  private static func image(_ p: NSItemProvider) async throws -> SharedItem? {
    for type in [UTType.png, .jpeg, .gif] where p.hasItemConformingToTypeIdentifier(type.identifier) {
      if let item = try await file(p, type: type, fallbackName: "Photo.\(type.preferredFilenameExtension ?? "jpg")") {
        return item
      }
    }
    let suggested = p.suggestedName
    guard let loaded = try await readFile(p, type: .image) else { return nil }
    let jpegData: Data? = autoreleasepool {
      guard let image = UIImage(data: loaded.data) else { return nil }
      return image.jpegData(compressionQuality: 0.88)
    }
    guard let jpeg = jpegData else { return nil }
    try ShareComposer.checkSize(jpeg.count)
    let name = ShareComposer.filename(suggested: suggested ?? loaded.lastPathComponent, ext: "jpg", fallback: "Photo.jpg")
    return .file(data: jpeg, filename: name, contentType: "image/jpeg")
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
