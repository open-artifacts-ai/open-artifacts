import SwiftUI
import UIKit
import UniformTypeIdentifiers
import OpenArtifactsCore

/// The Share Extension's entry point: reads the shared item, applies the shared
/// per-device appearance preference (#4657 / #5493), and presents the SwiftUI
/// sheet fitted to its measured content height (#6010).
final class ShareViewController: UIViewController {
  private static let fitDetentIdentifier = UISheetPresentationController.Detent.Identifier("oa.share.fit")

  private let appearance = AppearanceStore()
  private let layoutState = ShareSheetLayoutState()
  private var sheetController: UIHostingController<ShareExtensionRoot>?
  private var shareModel: ShareModel?
  private var loadTask: Task<Void, Never>?
  private var measuredHeight: CGFloat = 0
  private var appliedHeight: CGFloat = 0
  private var resolvedMaximumDetentValue: CGFloat = 0
  private var hasPresentedSheet = false
  private var isClosing = false

  override func viewDidLoad() {
    super.viewDidLoad()
    definesPresentationContext = true
    clearHostBackdrop()
    syncAppearance()
    updateAvailableMaxHeight()

    let backdropTap = UITapGestureRecognizer(target: self, action: #selector(handleBackdropTap))
    backdropTap.cancelsTouchesInView = false
    view.addGestureRecognizer(backdropTap)

    let model = ShareModel(close: { [weak self] in
      self?.closeExtension()
    })
    shareModel = model

    let root = ShareExtensionRoot(
      model: model,
      appearance: appearance,
      layoutState: layoutState,
      onContentHeightChange: { [weak self] height in
        self?.updateSheetHeight(height)
      }
    )
    let host = UIHostingController(rootView: root)
    host.modalPresentationStyle = .pageSheet
    host.view.backgroundColor = Self.sheetSurfaceColor()
    host.overrideUserInterfaceStyle = appearance.selection.userInterfaceStyle
    configureSheetPresentation(for: host)
    sheetController = host

    let initialHeight = ShareSheetSizing.clampedSheetHeight(
      measuredHeight: 0,
      maxHeight: currentMaxHeight
    )
    applyPreferredSizes(for: initialHeight)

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
    clearHostBackdrop()
    syncAppearance()
    updateAvailableMaxHeight()
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    clearHostBackdrop()
    updateAvailableMaxHeight()
    presentSheetIfNeeded()
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    clearHostBackdrop()
    updateAvailableMaxHeight()
  }

  override func viewSafeAreaInsetsDidChange() {
    super.viewSafeAreaInsetsDidChange()
    updateAvailableMaxHeight()
  }

  override func viewWillTransition(
    to size: CGSize,
    with coordinator: any UIViewControllerTransitionCoordinator
  ) {
    super.viewWillTransition(to: size, with: coordinator)
    resolvedMaximumDetentValue = 0
    coordinator.animate(alongsideTransition: { [weak self] _ in
      guard let self else { return }
      self.updateAvailableMaxHeight(forContainerHeight: size.height)
      self.sheetController?.sheetPresentationController?.invalidateDetents()
    }) { [weak self] _ in
      self?.updateAvailableMaxHeight()
    }
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    if isBeingDismissed || isMovingFromParent {
      cancelPendingWork()
    }
  }

  private var canDismissInteractively: Bool {
    guard let shareModel else { return true }
    return shareModel.phase != .saving && !shareModel.postingNote
  }

  private var currentMaxHeight: Double {
    if resolvedMaximumDetentValue > 0 {
      return Double(resolvedMaximumDetentValue)
    }
    if let maxHeight = layoutState.maxHeight, maxHeight > 0 {
      return Double(maxHeight)
    }
    return ShareSheetSizing.maxContentHeight(
      containerHeight: Double(view.bounds.height),
      safeAreaTop: Double(view.safeAreaInsets.top),
      safeAreaBottom: Double(view.safeAreaInsets.bottom)
    )
  }

  private func presentSheetIfNeeded() {
    guard !hasPresentedSheet, !isClosing, let sheetController, presentedViewController == nil else {
      return
    }
    if let coordinator = transitionCoordinator {
      coordinator.animate(alongsideTransition: nil) { [weak self] _ in
        self?.presentSheetIfNeeded()
      }
      return
    }
    hasPresentedSheet = true
    configureSheetPresentation(for: sheetController)
    let animated = !UIAccessibility.isReduceMotionEnabled
    present(sheetController, animated: animated) { [weak self] in
      self?.refreshDetentsAfterPresentation()
    }
  }

  private func configureSheetPresentation(for controller: UIViewController) {
    guard let sheet = controller.sheetPresentationController else { return }
    sheet.delegate = self
    sheet.detents = [makeFitDetent()]
    sheet.selectedDetentIdentifier = Self.fitDetentIdentifier
    sheet.prefersGrabberVisible = false
    sheet.prefersScrollingExpandsWhenScrolledToEdge = false
    sheet.prefersEdgeAttachedInCompactHeight = true
    sheet.preferredCornerRadius = 24
    sheet.largestUndimmedDetentIdentifier = Self.fitDetentIdentifier
  }

  private func makeFitDetent() -> UISheetPresentationController.Detent {
    UISheetPresentationController.Detent.custom(identifier: Self.fitDetentIdentifier) { [weak self] context in
      guard let self else { return nil }
      let maxDetent = context.maximumDetentValue
      if maxDetent.isFinite, maxDetent > 0, abs(maxDetent - self.resolvedMaximumDetentValue) > 0.5 {
        self.resolvedMaximumDetentValue = maxDetent
        Task { @MainActor [weak self] in
          self?.syncMaxHeightFromDetent(maxDetent)
        }
      }
      return CGFloat(ShareSheetSizing.resolvedDetentHeight(
        measuredHeight: Double(self.measuredHeight),
        maximumDetentValue: Double(maxDetent)
      ))
    }
  }

  private func refreshDetentsAfterPresentation() {
    guard !isClosing else { return }
    clearHostBackdrop()
    if measuredHeight > 0 {
      applySheetHeight(animated: false, forceDetentRefresh: true)
    } else {
      sheetController?.sheetPresentationController?.invalidateDetents()
    }
  }

  private func updateAvailableMaxHeight(forContainerHeight overrideHeight: CGFloat? = nil) {
    let containerHeight = overrideHeight ?? view.bounds.height
    let computed = ShareSheetSizing.maxContentHeight(
      containerHeight: Double(containerHeight),
      safeAreaTop: Double(view.safeAreaInsets.top),
      safeAreaBottom: Double(view.safeAreaInsets.bottom)
    )
    let target = resolvedMaximumDetentValue > 0
      ? Double(resolvedMaximumDetentValue)
      : computed
    let targetCG = CGFloat(target)
    if layoutState.maxHeight == nil || abs((layoutState.maxHeight ?? 0) - targetCG) > 0.5 {
      layoutState.maxHeight = targetCG
    }
    if measuredHeight > 0 {
      applySheetHeight(animated: false)
    } else if appliedHeight > 0 {
      applyPreferredSizes(for: Double(appliedHeight))
    }
  }

  private func syncMaxHeightFromDetent(_ maxDetent: CGFloat) {
    guard maxDetent.isFinite, maxDetent > 0 else { return }
    if layoutState.maxHeight == nil || abs((layoutState.maxHeight ?? 0) - maxDetent) > 0.5 {
      layoutState.maxHeight = maxDetent
    }
    if measuredHeight > 0 {
      applySheetHeight(animated: false)
    }
  }

  private func updateSheetHeight(_ height: CGFloat) {
    guard height.isFinite, height > 0 else { return }
    guard ShareSheetSizing.shouldUpdateHeight(
      current: Double(measuredHeight),
      next: Double(height)
    ) else { return }
    measuredHeight = height
    applySheetHeight(animated: hasPresentedSheet && view.window != nil)
  }

  private func applySheetHeight(animated: Bool, forceDetentRefresh: Bool = false) {
    let clamped = ShareSheetSizing.clampedSheetHeight(
      measuredHeight: Double(measuredHeight),
      maxHeight: currentMaxHeight
    )
    let changed = ShareSheetSizing.shouldUpdateHeight(current: Double(appliedHeight), next: clamped)
    guard changed || forceDetentRefresh else { return }
    appliedHeight = CGFloat(clamped)
    applyPreferredSizes(for: clamped)
    guard let sheetController,
          sheetController.presentingViewController != nil,
          let sheet = sheetController.sheetPresentationController else { return }
    if animated, !UIAccessibility.isReduceMotionEnabled {
      sheet.animateChanges {
        sheet.invalidateDetents()
      }
    } else {
      sheet.invalidateDetents()
    }
  }

  private func applyPreferredSizes(for height: Double) {
    let width = view.bounds.width > 0 ? view.bounds.width : CGFloat(ShareSheetSizing.fallbackWidth)
    let size = CGSize(width: width, height: CGFloat(height))
    preferredContentSize = size
    sheetController?.preferredContentSize = size
  }

  private func clearHostBackdrop() {
    view.backgroundColor = .clear
    view.isOpaque = false
    view.window?.backgroundColor = .clear
    view.window?.isOpaque = false
    var ancestor = parent
    while let container = ancestor {
      container.view.backgroundColor = .clear
      container.view.isOpaque = false
      ancestor = container.parent
    }
  }

  private func syncAppearance() {
    appearance.reload()
    let style = appearance.selection.userInterfaceStyle
    overrideUserInterfaceStyle = style
    sheetController?.overrideUserInterfaceStyle = style
    sheetController?.view.backgroundColor = Self.sheetSurfaceColor()
  }

  private static func sheetSurfaceColor() -> UIColor {
    let reduceTransparency = UIAccessibility.isReduceTransparencyEnabled
    return UIColor { trait in
      if reduceTransparency {
        return trait.userInterfaceStyle == .dark ? UIColor(hex: 0x1C1C1E) : UIColor(hex: 0xFFFFFF)
      }
      return trait.userInterfaceStyle == .dark ? UIColor(hex: 0x000000) : UIColor(hex: 0xF2F2F7)
    }
  }

  @objc private func handleBackdropTap() {
    guard canDismissInteractively else { return }
    closeExtension()
  }

  private func cancelPendingWork() {
    loadTask?.cancel()
    loadTask = nil
    shareModel?.cancelPendingWork()
  }

  private func closeExtension() {
    guard !isClosing else { return }
    isClosing = true
    cancelPendingWork()
    if presentedViewController != nil {
      dismiss(animated: !UIAccessibility.isReduceMotionEnabled) { [weak self] in
        self?.extensionContext?.completeRequest(returningItems: nil)
      }
    } else {
      extensionContext?.completeRequest(returningItems: nil)
    }
  }

  private func finishExtensionAfterSheetDismissed() {
    guard !isClosing else { return }
    isClosing = true
    cancelPendingWork()
    extensionContext?.completeRequest(returningItems: nil)
  }
}

extension ShareViewController: UISheetPresentationControllerDelegate {
  func presentationControllerShouldDismiss(_ presentationController: UIPresentationController) -> Bool {
    canDismissInteractively
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    finishExtensionAfterSheetDismissed()
  }
}

@MainActor
@Observable
private final class ShareSheetLayoutState {
  var maxHeight: CGFloat?
}

private struct ShareExtensionRoot: View {
  let model: ShareModel
  @State var appearance: AppearanceStore
  let layoutState: ShareSheetLayoutState
  let onContentHeightChange: @MainActor (CGFloat) -> Void

  var body: some View {
    VStack(spacing: 0) {
      ShareSheetView(
        model: model,
        maxHeight: layoutState.maxHeight,
        onContentHeightChange: onContentHeightChange
      )
      Spacer(minLength: 0)
    }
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
