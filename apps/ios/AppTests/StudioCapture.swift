import SwiftUI
import XCTest
@testable import OpenArtifacts

@MainActor
extension XCTestCase {
  func studioCapture<V: View>(_ state: String, env: StudioEnvironment, view: V,
                              received: XCTestExpectation? = nil, prepare: ((UIWindow) -> Void)? = nil,
                              ready: ((UIWindow) -> Bool)? = nil,
                              following: [(name: String, advance: () -> Void, ready: () -> Bool)] = []) async throws {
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
    try await record(state, in: window, ready: ready)
    // Keep the initiating view and its task mounted across state changes.
    // A previous window may still be tearing down when the next one opens.
    for next in following {
      next.advance()
      try await record(next.name, in: window, ready: { _ in next.ready() })
    }
  }

  private func record(_ state: String, in window: UIWindow, ready: ((UIWindow) -> Bool)?) async throws {
    if let ready {
      let start = ContinuousClock.now
      while !ready(window) {
        guard start.duration(to: .now) < .seconds(30) else {
          XCTFail("Content did not become ready for \(state)")
          throw CaptureError.timedOut(state, "Content ready")
        }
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
    let continuation: CheckedContinuation<Void, Never>
    init(_ continuation: CheckedContinuation<Void, Never>) { self.continuation = continuation }

    @objc func draw(_ link: CADisplayLink) {
      link.invalidate()
      continuation.resume()
    }
  }

  private func render(_ state: String, _ updates: () -> Void) async throws {
    UIView.performWithoutAnimation(updates)
    await withCheckedContinuation { continuation in
      let frame = Frame(continuation)
      let link = CADisplayLink(target: frame, selector: #selector(Frame.draw(_:)))
      link.add(to: .main, forMode: .common)
    }
  }

  private enum CaptureError: Error { case timedOut(String, String) }

  private nonisolated static func waitForSignal(_ ready: XCTestExpectation, state: String) async throws {
    let result = await XCTWaiter.fulfillment(of: [ready], timeout: 10)
    guard result == .completed else { throw CaptureError.timedOut(state, ready.expectationDescription) }
  }
}
