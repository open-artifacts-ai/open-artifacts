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

  func testShareDemoScreenMountsTallTopAlignedSheetInPortrait() async throws {
    let model = ShareModel.demo("share-signed-out", close: {})
    let mounted = try await mountInWindow(
      size: CGSize(width: 390, height: 844),
      view: ShareDemoScreen(model: model).tint(OA.accent)
    )
    defer { mounted.teardown() }

    let scrollView = try XCTUnwrap(firstScrollView(in: mounted.host.view))
    let scrollRect = scrollView.convert(scrollView.bounds, to: mounted.window)
    let safeArea = mounted.window.safeAreaInsets
    let grabberHeight: CGFloat = 17
    let sheetMinY = scrollRect.minY - grabberHeight
    let sheetMaxY = scrollRect.maxY + safeArea.bottom

    // The inner UIScrollView fills the tall sheet (~787pt installed height, not a ~150pt fitted card).
    XCTAssertGreaterThan(scrollRect.height, 650)
    // Sheet top starts 10pt below the top safe area (y = 57 on iPhone), matching the installed extension.
    XCTAssertGreaterThanOrEqual(sheetMinY, safeArea.top + 10 - 1)
    XCTAssertLessThan(sheetMinY, safeArea.top + 20)
    // Sheet sits flush to the bottom of the window (0pt exposed bottom strip).
    XCTAssertEqual(sheetMaxY, mounted.window.bounds.height, accuracy: 1)
    // Content starts at the top of the scroll view rather than vertically centered.
    XCTAssertLessThanOrEqual(scrollView.contentOffset.y + scrollView.adjustedContentInset.top, 1)
    let contentSubviews = scrollView.subviews.filter { $0.frame.width >= scrollView.bounds.width - 2 }
    if let contentHost = contentSubviews.first {
      XCTAssertLessThanOrEqual(contentHost.frame.minY, 20)
    }
    XCTAssertGreaterThan(scrollView.contentSize.height, 0)
    XCTAssertLessThan(scrollView.contentSize.height, scrollView.bounds.height)
  }

  func testCompactViewportAndAccessibilityTypeStayBoundedAndScrollable() async throws {
    let model = ShareModel.demo("share-save-error", close: {})
    model.note = "Follow up with @Product on renewal terms and timeline before Friday review."
    let compactSize = CGSize(width: 390, height: 320)
    let mounted = try await mountInWindow(
      size: compactSize,
      view: ShareDemoScreen(model: model)
        .environment(\.dynamicTypeSize, .accessibility3)
        .tint(OA.accent)
    )
    defer { mounted.teardown() }

    let scrollView = try XCTUnwrap(firstScrollView(in: mounted.host.view))
    let scrollRect = scrollView.convert(scrollView.bounds, to: mounted.window)

    // Compact viewports shorter than 360pt never overflow the window height.
    XCTAssertLessThanOrEqual(scrollRect.maxY, compactSize.height + 1)
    XCTAssertGreaterThan(scrollRect.height, 0)
    // Tall accessibility content overflows scrollView bounds and remains scrollable.
    XCTAssertGreaterThanOrEqual(scrollView.contentSize.height, scrollView.bounds.height)
  }

  func testShareModelRealTransitionsAcrossDefaultsSaveAndOfflineRetry() async throws {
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
    } else {
      XCTFail("Expected .saved after save(), got \(model.phase)")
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
