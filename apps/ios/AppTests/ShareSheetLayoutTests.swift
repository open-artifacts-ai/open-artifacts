import OpenArtifactsCore
import SwiftUI
import UIKit
import XCTest
@testable import OpenArtifacts

@MainActor
private final class LayoutDisplayFrame: NSObject {
  let continuation: CheckedContinuation<Void, Never>
  init(_ continuation: CheckedContinuation<Void, Never>) { self.continuation = continuation }

  @objc func draw(_ link: CADisplayLink) {
    link.invalidate()
    continuation.resume()
  }
}

@MainActor
private final class SheetFrameBox {
  var frame: CGRect?
}

@MainActor
final class ShareSheetLayoutTests: XCTestCase {
  private func nextFrame() async {
    await withCheckedContinuation { continuation in
      let frame = LayoutDisplayFrame(continuation)
      let link = CADisplayLink(target: frame, selector: #selector(LayoutDisplayFrame.draw(_:)))
      link.add(to: .main, forMode: .common)
    }
  }

  private func firstScrollView(in view: UIView) -> UIScrollView? {
    if let scrollView = view as? UIScrollView { return scrollView }
    for child in view.subviews {
      if let match = firstScrollView(in: child) { return match }
    }
    return nil
  }

  private func mountInWindow<V: View>(
    size: CGSize,
    view: V,
    style: UIUserInterfaceStyle = .light
  ) async throws -> (window: UIWindow, host: UIHostingController<V>, teardown: () -> Void) {
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let prior = scene.keyWindow
    let window = UIWindow(windowScene: scene)
    window.frame = CGRect(origin: .zero, size: size)
    window.overrideUserInterfaceStyle = style

    let host = UIHostingController(rootView: view)
    host.overrideUserInterfaceStyle = style
    window.rootViewController = host

    UIView.performWithoutAnimation {
      window.makeKeyAndVisible()
      window.layoutIfNeeded()
    }
    await nextFrame()
    UIView.performWithoutAnimation {
      window.layoutIfNeeded()
    }
    await nextFrame()

    let teardown: () -> Void = {
      window.isHidden = true
      window.rootViewController = nil
      prior?.makeKey()
    }
    return (window, host, teardown)
  }

  func testAllShareStatesRenderCleanlyAtTallSystemSheetHeightInLightAndDark() {
    let screens = [
      "share-signed-out",
      "share-reauth",
      "share",
      "share-pdf",
      "share-selection",
      "share-attach",
      "share-saved",
      "share-queued",
    ]
    let targetSize = CGSize(width: 390, height: 787)

    for style in [UIUserInterfaceStyle.light, UIUserInterfaceStyle.dark] {
      for screen in screens {
        let model = ShareModel.demo(screen, close: {})
        let host = UIHostingController(rootView: ShareSheetView(model: model).tint(OA.accent))
        host.overrideUserInterfaceStyle = style
        let measured = host.sizeThatFits(in: targetSize)
        XCTAssertEqual(measured.width, targetSize.width, accuracy: 1, "\(screen) (\(style.rawValue))")
        XCTAssertEqual(measured.height, targetSize.height, accuracy: 1, "\(screen) (\(style.rawValue))")
      }

      // Edit defaults state also fills the tall system sheet cleanly with content at the top.
      let editModel = ShareModel.demo("share", close: {})
      editModel.openCaptureDefaults()
      XCTAssertTrue(editModel.editingDefaults)
      let editHost = UIHostingController(rootView: ShareSheetView(model: editModel).tint(OA.accent))
      editHost.overrideUserInterfaceStyle = style
      let editMeasured = editHost.sizeThatFits(in: targetSize)
      XCTAssertEqual(editMeasured.width, targetSize.width, accuracy: 1)
      XCTAssertEqual(editMeasured.height, targetSize.height, accuracy: 1)
    }
  }

  func testShareDemoScreenMountsTallTopAlignedSheetFlushToBottomInPortrait() async throws {
    let model = ShareModel.demo("share-signed-out", close: {})
    let sheetBox = SheetFrameBox()
    let probe = ShareSheetLayoutProbe()
    let mounted = try await mountInWindow(
      size: CGSize(width: 390, height: 844),
      view: ShareDemoScreen(model: model) { rect in
        sheetBox.frame = rect
      }
      .environment(probe)
      .tint(OA.accent)
    )
    defer { mounted.teardown() }

    let sheetRect = try XCTUnwrap(sheetBox.frame, "ShareDemoScreen did not report its clipped sheet frame")
    let headerRect = try XCTUnwrap(probe.headerFrame, "ShareSheetView did not report its rendered header frame")
    let scrollView = try XCTUnwrap(firstScrollView(in: mounted.host.view))
    let scrollRect = scrollView.convert(scrollView.bounds, to: mounted.window)
    let safeArea = mounted.window.safeAreaInsets

    // Clipped sheet sits 10pt below the top safe area and flush to the bottom edge (0pt bottom strip).
    XCTAssertEqual(sheetRect.minY, safeArea.top + 10, accuracy: 1)
    XCTAssertEqual(sheetRect.maxY, mounted.window.bounds.height, accuracy: 1)

    // Inner UIScrollView fills the tall sheet (~770pt in portrait, not a ~150pt fitted card).
    XCTAssertGreaterThan(scrollRect.height, 650)
    XCTAssertEqual(scrollRect.minY, sheetRect.minY + 17, accuracy: 2)
    XCTAssertLessThanOrEqual(scrollRect.maxY, mounted.window.bounds.height + 1)

    // Actual rendered header sits right at the 4pt top padding inside ScrollView (never vertically centered).
    XCTAssertLessThanOrEqual(scrollView.contentOffset.y + scrollView.adjustedContentInset.top, 1)
    XCTAssertEqual(headerRect.minY, scrollRect.minY + 4, accuracy: 2)
    XCTAssertGreaterThanOrEqual(headerRect.height, 44)
    XCTAssertGreaterThan(scrollView.contentSize.height, 0)
    XCTAssertLessThan(scrollView.contentSize.height, scrollView.bounds.height)
  }

  func testCompactViewportAndAccessibilityTypeStayBoundedAndScrollableToBottomControl() async throws {
    let model = ShareModel.demo("share-note-error", close: {})
    let compactSize = CGSize(width: 390, height: 320)
    let sheetBox = SheetFrameBox()
    let probe = ShareSheetLayoutProbe()
    let mounted = try await mountInWindow(
      size: compactSize,
      view: ShareDemoScreen(model: model) { rect in
        sheetBox.frame = rect
      }
      .environment(probe)
      .environment(\.dynamicTypeSize, .accessibility3)
      .tint(OA.accent)
    )
    defer { mounted.teardown() }

    let sheetRect = try XCTUnwrap(sheetBox.frame, "ShareDemoScreen did not report its clipped sheet frame")
    let initialButtonRect = try XCTUnwrap(
      probe.bottomActionFrame,
      "ShareSheetView did not report its bottom Retry note button frame"
    )
    let scrollView = try XCTUnwrap(firstScrollView(in: mounted.host.view))
    let scrollRect = scrollView.convert(scrollView.bounds, to: mounted.window)

    // Both sheet and scroll view stay strictly inside the compact viewport (no top or bottom overflow).
    XCTAssertGreaterThanOrEqual(sheetRect.minY, 0)
    XCTAssertLessThanOrEqual(sheetRect.maxY, compactSize.height + 1)
    XCTAssertGreaterThanOrEqual(scrollRect.minY, 0)
    XCTAssertLessThanOrEqual(scrollRect.maxY, compactSize.height + 1)
    XCTAssertGreaterThan(scrollRect.height, 0)

    // Tall accessibility content starts with the bottom primary action strictly below the fold.
    XCTAssertGreaterThan(scrollView.contentSize.height, scrollView.bounds.height)
    XCTAssertGreaterThan(initialButtonRect.minY, scrollRect.maxY)

    // Scroll to the bottom, flush layout + frames, and re-read the live probed button frame.
    let maxOffsetY = max(
      0,
      scrollView.contentSize.height + scrollView.adjustedContentInset.bottom - scrollView.bounds.height
    )
    XCTAssertGreaterThan(maxOffsetY, 20)
    probe.bottomActionFrame = nil
    UIView.performWithoutAnimation {
      scrollView.setContentOffset(CGPoint(x: 0, y: maxOffsetY), animated: false)
      scrollView.setNeedsLayout()
      scrollView.layoutIfNeeded()
      mounted.window.layoutIfNeeded()
    }
    await nextFrame()
    UIView.performWithoutAnimation {
      mounted.window.layoutIfNeeded()
    }
    await nextFrame()
    XCTAssertEqual(scrollView.contentOffset.y, maxOffsetY, accuracy: 1)

    let visibleButtonRect = try XCTUnwrap(
      probe.bottomActionFrame,
      "ShareSheetView did not emit an updated Retry note button frame after scrolling"
    )
    XCTAssertGreaterThanOrEqual(visibleButtonRect.minY, scrollRect.minY - 1)
    XCTAssertLessThanOrEqual(visibleButtonRect.maxY, scrollRect.maxY + 1)
    XCTAssertGreaterThanOrEqual(visibleButtonRect.height, 44)

    let hitPoint = CGPoint(x: visibleButtonRect.midX, y: visibleButtonRect.midY)
    let hitView = try XCTUnwrap(
      mounted.window.hitTest(hitPoint, with: nil),
      "Bottom primary action was not hittable after scrolling to bottom"
    )
    XCTAssertTrue(hitView.isDescendant(of: scrollView))
  }

  func testShareModelRealTransitionsAcrossDefaultsAttachSaveAndOfflineRetry() async throws {
    let defaultsStore = CaptureDefaultsStore()
    defaultsStore.clearAll()
    defer { defaultsStore.clearAll() }

    let model = ShareModel.demo("share", close: {})
    XCTAssertEqual(model.phase, .ready)
    XCTAssertEqual(model.mode, .newArtifact)
    XCTAssertEqual(model.destinationFolderLabel, "Captures")
    XCTAssertFalse(model.editingDefaults)

    // Open and cancel Edit defaults without persisting changes.
    model.openCaptureDefaults()
    XCTAssertTrue(model.editingDefaults)
    model.defaultDraftFolderId = "f-q4"
    XCTAssertTrue(model.defaultDraftDirty)
    model.cancelCaptureDefaults()
    XCTAssertFalse(model.editingDefaults)
    XCTAssertEqual(model.destinationFolderLabel, "Captures")

    // Open and save Edit defaults -> updates active default folder and exits editor.
    model.openCaptureDefaults()
    model.defaultDraftFolderId = "f-q4"
    model.saveCaptureDefaults()
    XCTAssertFalse(model.editingDefaults)
    XCTAssertEqual(model.destinationFolderLabel, "Q4 Board")

    // Real save() transitions .ready -> .saved via the demo fixture.
    await model.save()
    if case .saved(let outcome) = model.phase {
      XCTAssertFalse(outcome.artifactId.isEmpty)
      XCTAssertEqual(model.savedHeading, "Saved to Q4 Board")
    } else {
      XCTFail("Expected .saved after save(), got \(model.phase)")
    }

    // Real Attach-to-page selection and save() flow.
    let attachModel = ShareModel.demo("share", close: {})
    attachModel.mode = .attach
    XCTAssertFalse(attachModel.canSave)
    let memo = try XCTUnwrap(attachModel.choices.pages.first)
    XCTAssertEqual(memo.title, "Q4 Board Memo")
    attachModel.choices.select(page: memo, revision: attachModel.choices.revision)
    XCTAssertEqual(attachModel.target?.id, memo.id)
    XCTAssertEqual(attachModel.saveTitle, "Attach")
    XCTAssertEqual(attachModel.saveAccessibilityLabel, "Attach to Q4 Board Memo")
    XCTAssertTrue(attachModel.canSave)

    await attachModel.save()
    if case .saved(let outcome) = attachModel.phase {
      XCTAssertFalse(outcome.artifactId.isEmpty)
      XCTAssertEqual(attachModel.savedHeading, "Attached to Q4 Board Memo")
      XCTAssertEqual(attachModel.destinationSubtitle, "Studio \u{00B7} Q4 Board Memo")
    } else {
      XCTFail("Expected .saved after attach save(), got \(attachModel.phase)")
    }

    // Real offline save() -> .queued, then retryQueued() -> .saved.
    let offlineModel = ShareModel.demo("share-offline-save", close: {})
    await offlineModel.save()
    if case .queued(let queued) = offlineModel.phase {
      XCTAssertEqual(queued.displayName, "A quieter way to launch")
    } else {
      XCTFail("Expected .queued after offline save(), got \(offlineModel.phase)")
    }

    await offlineModel.retryQueued()
    if case .saved(let outcome) = offlineModel.phase {
      XCTAssertFalse(outcome.artifactId.isEmpty)
    } else {
      XCTFail("Expected .saved after retryQueued(), got \(offlineModel.phase)")
    }
  }
}
