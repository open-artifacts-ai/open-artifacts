import OpenArtifactsCore
import SwiftUI
import UserNotifications

#if canImport(UIKit)
import UIKit

@MainActor @Observable
final class PushRouter {
  static let shared = PushRouter()

  struct Destination: Identifiable {
    let id = UUID()
    let workspace: Workspace
    let deviceId: String
    let target: ReaderTarget
  }

  // Retain a cold-start tap until the app has restored its workspace list.
  var destination: Destination?

  func receive(_ push: PushNotification) async throws {
    try await receive(
      push,
      workspaces: { try await UserDefaultsWorkspaceListPersistence().load() },
      resolvePage: { ws, push in
        let client = APIClient(workspace: ws.address, credentialStore: AppGroup.credentialStore())
        return try await client.handlePush(push)
      }
    )
  }

  func receive(
    _ push: PushNotification,
    workspaces: () async throws -> [Workspace],
    resolvePage: (Workspace, PushNotification) async throws -> ArtifactSummary?
  ) async throws {
    guard !LaunchOptions.demoMode,
          let ws = try await workspaces().first(where: {
            $0.address.origin == push.origin
          }) else { return }
    guard let page = try await resolvePage(ws, push) else { return }
    destination = Destination(
      workspace: ws, deviceId: push.deviceId,
      target: ReaderTarget(artifactId: page.id, title: page.title, version: page.currentVersion,
                           backTitle: "Library", openSheet: push.threadId != nil,
                           linkedComment: push.threadId.map { CommentLink(threadId: $0, commentId: push.commentId) })
    )
  }
}

extension AppDelegate: UNUserNotificationCenterDelegate {
  func application(
    _ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    let center = UNUserNotificationCenter.current()
    center.delegate = self
    center.setNotificationCategories([UNNotificationCategory(
      identifier: PushNotification.category,
      actions: [
        UNNotificationAction(identifier: "OA_APPROVE", title: "Approve", options: []),
        UNNotificationAction(identifier: "OA_OPEN", title: "Open page", options: [.foreground])
      ], intentIdentifiers: []
    )])
    return true
  }

  nonisolated func userNotificationCenter(
    _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
  ) async {
    let content = response.notification.request.content
    let action = response.actionIdentifier
    guard action == UNNotificationDefaultActionIdentifier ||
          (content.categoryIdentifier == PushNotification.category && ["OA_OPEN", "OA_APPROVE"].contains(action)),
          let push = PushNotification(userInfo: content.userInfo, approve: action == "OA_APPROVE")
    else { return }
    // Complete background delivery only after the server responds. Never
    // retry a decision or substitute a different workspace on failure.
    try? await PushRouter.shared.receive(push)
  }
}
#endif
