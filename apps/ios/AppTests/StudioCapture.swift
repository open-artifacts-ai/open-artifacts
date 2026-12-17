import SwiftUI
import XCTest
@testable import OpenArtifacts

@MainActor
extension XCTestCase {
  func studioCapture<V: View>(_ state: String, env: StudioEnvironment, view: V,
                              received: XCTestExpectation? = nil, prepare: ((UIWindow) -> Void)? = nil,
                              ready: ((UIWindow) -> Bool)? = nil) async throws {
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    let prior = scene.keyWindow
    let window = UIWindow(windowScene: scene)
    let host = UIHostingController(rootView: view.environment(env).tint(OA.accent))
    window.rootViewController = host
    defer {
      window.isHidden = true
      window.rootViewController = nil
      prior?.makeKey()
    }
    try await render(state) {
      window.makeKeyAndVisible()
      window.layoutIfNeeded()
    }
    if let received {
      try await Self.waitForSignal(received, state: state)
      try await render(state) { window.layoutIfNeeded() }
    }
    if let prepare {
      try await render(state) {
        var transaction = Transaction()
        transaction.disablesAnimations = true
        withTransaction(transaction) { prepare(window) }
        window.layoutIfNeeded()
      }
    }
    if let ready {
      let start = ContinuousClock.now
      while !ready(window) {
        guard start.duration(to: .now) < .seconds(15) else { throw CaptureError.timedOut(state, "Content ready") }
        try await render(state) { window.layoutIfNeeded() }
      }
      try await render(state) { window.layoutIfNeeded() }
    }
    let png = UIGraphicsImageRenderer(bounds: window.bounds).pngData { _ in
      XCTAssertTrue(window.drawHierarchy(in: window.bounds, afterScreenUpdates: true))
    }
    XCTAssertFalse(png.isEmpty)
    let shot = XCTAttachment(data: png, uniformTypeIdentifier: "public.png")
    shot.name = "\(state).png"
    shot.lifetime = .keepAlways
    add(shot)
  }

  /// Wait for a display refresh. A transaction completion can wait forever
  /// when a system view or a text cursor has a repeating animation.
  @MainActor private final class Frame: NSObject {
    let rendered = XCTestExpectation(description: "Display refresh")

    @objc func draw(_ link: CADisplayLink) {
      link.invalidate()
      rendered.fulfill()
    }
  }

  private func render(_ state: String, _ updates: () -> Void) async throws {
    UIView.performWithoutAnimation(updates)
    let frame = Frame()
    let link = CADisplayLink(target: frame, selector: #selector(Frame.draw(_:)))
    link.add(to: .main, forMode: .common)
    defer { link.invalidate() }
    try await Self.waitForSignal(frame.rendered, state: state)
  }

  private enum CaptureError: Error { case timedOut(String, String) }

  private nonisolated static func waitForSignal(_ ready: XCTestExpectation, state: String) async throws {
    let result = await XCTWaiter.fulfillment(of: [ready], timeout: 10)
    guard result == .completed else { throw CaptureError.timedOut(state, ready.expectationDescription) }
  }
}
