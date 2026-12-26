import OpenArtifactsCore
import SwiftUI
import UIKit
import XCTest
@testable import OpenArtifacts

@MainActor
private final class ShareHeightRecorder {
  var latest: CGFloat = 0
  weak var host: UIViewController?
  var maxHeight: Double = 700
  private var pending: XCTestExpectation?
  private var predicate: ((CGFloat) -> Bool)?

  func expect(_ expectation: XCTestExpectation, matching predicate: @escaping (CGFloat) -> Bool = { $0 > 0 }) {
    expectation.assertForOverFulfill = false
    pending = expectation
    self.predicate = predicate
    if latest > 0, predicate(latest) {
      expectation.fulfill()
      pending = nil
      self.predicate = nil
    }
  }

  func record(_ height: CGFloat) {
    latest = height
    let clamped = ShareSheetSizing.clampedSheetHeight(
      measuredHeight: Double(height),
      maxHeight: maxHeight
    )
    host?.preferredContentSize = CGSize(width: 390, height: CGFloat(clamped))
    if let pending, predicate?(height) ?? true {
      pending.fulfill()
      self.pending = nil
      predicate = nil
    }
  }
}

@MainActor
final class ShareSheetSizingAppTests: XCTestCase {
  private func measureShareSheetHeight(
    for model: ShareModel,
    maxHeight: CGFloat = 700,
    width: CGFloat = 390
  ) async throws -> CGFloat {
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let prior = scene.keyWindow
    let window = UIWindow(windowScene: scene)
    window.frame = CGRect(x: 0, y: 0, width: width, height: 844)

    let recorder = ShareHeightRecorder()
    let measuredExp = expectation(description: "ShareSheetView measured content height")
    recorder.expect(measuredExp)

    let host = UIHostingController(
      rootView: VStack(spacing: 0) {
        ShareSheetView(model: model, maxHeight: maxHeight) { height in
          recorder.record(height)
        }
        Spacer(minLength: 0)
      }
      .tint(OA.accent)
    )
    window.rootViewController = host
    defer {
      window.isHidden = true
      window.rootViewController = nil
      prior?.makeKey()
    }

    UIView.performWithoutAnimation {
      window.makeKeyAndVisible()
      window.layoutIfNeeded()
    }

    await fulfillment(of: [measuredExp], timeout: 5)
    return recorder.latest
  }

  func testAllShareStatesFitContentWithoutFullScreenExpansion() async throws {
    let signedOut = ShareModel.demo("share-signed-out", close: {})
    let signedOutHeight = try await measureShareSheetHeight(for: signedOut)
    let signedOutDetent = ShareSheetSizing.resolvedDetentHeight(
      measuredHeight: Double(signedOutHeight),
      maximumDetentValue: 739
    )

    let defaultCapture = ShareModel.demo("share", close: {})
    let defaultHeight = try await measureShareSheetHeight(for: defaultCapture)
    let defaultDetent = ShareSheetSizing.resolvedDetentHeight(
      measuredHeight: Double(defaultHeight),
      maximumDetentValue: 739
    )

    let pdfCapture = ShareModel.demo("share-pdf", close: {})
    let pdfHeight = try await measureShareSheetHeight(for: pdfCapture)

    let selectionCapture = ShareModel.demo("share-selection", close: {})
    let selectionHeight = try await measureShareSheetHeight(for: selectionCapture)

    let attachCapture = ShareModel.demo("share-attach", close: {})
    let attachHeight = try await measureShareSheetHeight(for: attachCapture)

    let editDefaults = ShareModel.demo("share", close: {})
    editDefaults.openCaptureDefaults()
    let editDefaultsHeight = try await measureShareSheetHeight(for: editDefaults)

    // Signed-out card stays compact (far below the 787pt full-screen regression).
    XCTAssertGreaterThanOrEqual(signedOutDetent, ShareSheetSizing.minSheetHeight)
    XCTAssertLessThan(signedOutDetent, 260)

    // Default capture, PDF, selection, and Attach to page stay fitted below 650pt.
    XCTAssertGreaterThan(defaultDetent, signedOutDetent + 120)
    XCTAssertLessThan(defaultDetent, 650)
    XCTAssertGreaterThan(pdfHeight, signedOutHeight)
    XCTAssertLessThan(pdfHeight, 650)
    XCTAssertGreaterThan(selectionHeight, signedOutHeight)
    XCTAssertLessThan(selectionHeight, 650)
    XCTAssertGreaterThan(attachHeight, signedOutHeight)
    XCTAssertLessThan(attachHeight, 650)

    // Edit defaults shrinks cleanly relative to the full capture form.
    XCTAssertGreaterThan(editDefaultsHeight, signedOutHeight)
    XCTAssertLessThan(editDefaultsHeight, defaultHeight)

    // Landscape ceiling clamps tall capture forms cleanly without clipping below min.
    let landscapeMax = ShareSheetSizing.maxContentHeight(
      containerHeight: 390,
      safeAreaTop: 0,
      safeAreaBottom: 21
    )
    let landscapeDetent = ShareSheetSizing.resolvedDetentHeight(
      measuredHeight: Double(defaultHeight),
      maximumDetentValue: landscapeMax
    )
    XCTAssertEqual(landscapeDetent, landscapeMax)
  }

  func testDynamicModeTransitionsUpdatePreferredContentSize() async throws {
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let prior = scene.keyWindow
    let window = UIWindow(windowScene: scene)
    window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)

    let model = ShareModel.demo("share", close: {})
    let recorder = ShareHeightRecorder()
    let initialExp = expectation(description: "Initial default capture height")
    recorder.expect(initialExp)

    let host = UIHostingController(
      rootView: VStack(spacing: 0) {
        ShareSheetView(model: model, maxHeight: 700) { height in
          recorder.record(height)
        }
        Spacer(minLength: 0)
      }
      .tint(OA.accent)
    )
    recorder.host = host
    window.rootViewController = host
    defer {
      recorder.host = nil
      window.isHidden = true
      window.rootViewController = nil
      prior?.makeKey()
    }

    UIView.performWithoutAnimation {
      window.makeKeyAndVisible()
      window.layoutIfNeeded()
    }
    await fulfillment(of: [initialExp], timeout: 5)
    let captureHeight = recorder.latest
    XCTAssertEqual(host.preferredContentSize.height, ceil(captureHeight), accuracy: 1)

    // Transition into Edit defaults -> preferredContentSize shrinks.
    let editExp = expectation(description: "Edit defaults height")
    recorder.expect(editExp) { $0 < captureHeight - 20 }
    UIView.performWithoutAnimation {
      model.openCaptureDefaults()
      window.layoutIfNeeded()
    }
    await fulfillment(of: [editExp], timeout: 5)
    let editHeight = recorder.latest
    XCTAssertLessThan(host.preferredContentSize.height, ceil(captureHeight))

    // Transition back to capture form -> preferredContentSize expands back.
    let backExp = expectation(description: "Restored capture height")
    recorder.expect(backExp) { $0 > editHeight + 20 }
    UIView.performWithoutAnimation {
      model.cancelCaptureDefaults()
      window.layoutIfNeeded()
    }
    await fulfillment(of: [backExp], timeout: 5)
    XCTAssertGreaterThan(host.preferredContentSize.height, ceil(editHeight))

    // Transition to Saved -> preferredContentSize shrinks to compact confirmation card.
    let savedExp = expectation(description: "Saved confirmation height")
    recorder.expect(savedExp) { $0 < captureHeight - 20 }
    UIView.performWithoutAnimation {
      model.phase = .saved(ShareOutcome(artifactId: "a-contract", title: "Launch brief.pdf", url: ""))
      window.layoutIfNeeded()
    }
    await fulfillment(of: [savedExp], timeout: 5)
    XCTAssertLessThan(host.preferredContentSize.height, ceil(captureHeight))
  }
}
