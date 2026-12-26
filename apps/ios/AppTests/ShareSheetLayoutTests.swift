import OpenArtifactsCore
import SwiftUI
import UIKit
import XCTest
@testable import OpenArtifacts

@MainActor
final class ShareSheetLayoutTests: XCTestCase {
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

  func testShareDemoScreenRendersTallSheetAcrossModesAndAccessibilityType() {
    let model = ShareModel.demo("share-signed-out", close: {})
    let standard = UIHostingController(rootView: ShareDemoScreen(model: model).tint(OA.accent))
      .sizeThatFits(in: CGSize(width: 390, height: 844))
    XCTAssertEqual(standard.width, 390, accuracy: 1)
    XCTAssertEqual(standard.height, 844, accuracy: 1)

    let capture = ShareModel.demo("share", close: {})
    let accessible = UIHostingController(
      rootView: ShareDemoScreen(model: capture)
        .environment(\.dynamicTypeSize, .accessibility3)
        .tint(OA.accent)
    )
    .sizeThatFits(in: CGSize(width: 390, height: 844))
    XCTAssertEqual(accessible.width, 390, accuracy: 1)
    XCTAssertEqual(accessible.height, 844, accuracy: 1)
  }

  func testShareModelTransitionsCleanlyAcrossCaptureModes() {
    let model = ShareModel.demo("share", close: {})
    XCTAssertEqual(model.phase, .ready)
    XCTAssertEqual(model.mode, .newArtifact)
    XCTAssertFalse(model.editingDefaults)

    model.openCaptureDefaults()
    XCTAssertTrue(model.editingDefaults)

    model.cancelCaptureDefaults()
    XCTAssertFalse(model.editingDefaults)

    model.mode = .attach
    XCTAssertEqual(model.mode, .attach)

    model.phase = .saved(ShareOutcome(artifactId: "a-contract", title: "Launch brief.pdf", url: ""))
    if case .saved(let outcome) = model.phase {
      XCTAssertEqual(outcome.artifactId, "a-contract")
    } else {
      XCTFail("Expected saved phase")
    }
  }
}
