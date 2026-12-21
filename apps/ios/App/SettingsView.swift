import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
import UIKit
import UserNotifications

/// Bridges UIApplication's device-token callbacks to async code.
@MainActor
final class PushRegistrar {
  static let shared = PushRegistrar()
  private var waiting: CheckedContinuation<Result<Data, Error>, Never>?

  /// Ask iOS for alert permission (once), then for a device token.
  func requestToken() async -> Result<Data, Error>? {
    let center = UNUserNotificationCenter.current()
    let settings = await center.notificationSettings()
    if settings.authorizationStatus == .notDetermined {
      let granted = (try? await center.requestAuthorization(options: [.alert, .badge, .sound])) ?? false
      guard granted else { return nil }
    } else if settings.authorizationStatus == .denied {
      return nil
    }
    return await currentToken()
  }

  /// A token when alerts are already allowed (refreshes the registration).
  func currentToken() async -> Result<Data, Error> {
    waiting?.resume(returning: .failure(CancellationError()))
    return await withCheckedContinuation { c in
      waiting = c
      UIApplication.shared.registerForRemoteNotifications()
    }
  }

  func didRegister(_ token: Data) {
    waiting?.resume(returning: .success(token))
    waiting = nil
  }

  func didFail(_ error: Error) {
    waiting?.resume(returning: .failure(error))
    waiting = nil
  }

  #if DEBUG
  static let isDebug = true
  #else
  static let isDebug = false
  #endif

  static var bundleId: String { Bundle.main.bundleIdentifier ?? "app.openartifacts.ios" }

  /// A stable id for this install, kept in the App Group.
  static var installationId: String {
    let defaults = AppGroup.defaults()
    if let id = defaults.string(forKey: "oa.installationId") { return id }
    let id = UUID().uuidString.lowercased()
    defaults.set(id, forKey: "oa.installationId")
    return id
  }

  /// Renew an existing opt-in on launch without prompting or enrolling another workspace.
  func refreshEnrollment(_ api: APIClient) async {
    guard await api.hasPushOptIn(), await Self.systemAuthorized() == true,
          case .success(let token) = await currentToken() else { return }
    let hex = Apns.hexToken(token)
    guard Apns.isValidToken(hex) else { return }
    try? await api.refreshApnsDevice(.init(
      deviceToken: hex, environment: Apns.environment(isDebug: Self.isDebug),
      bundleId: Self.bundleId, label: UIDevice.current.name, installationId: Self.installationId
    ))
  }

  static func systemAuthorized() async -> Bool? {
    switch await UNUserNotificationCenter.current().notificationSettings().authorizationStatus {
    case .authorized, .provisional, .ephemeral: true
    case .denied: false
    default: nil
    }
  }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
  func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
    MainActor.assumeIsolated { PushRegistrar.shared.didRegister(deviceToken) }
  }

  func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    MainActor.assumeIsolated { PushRegistrar.shared.didFail(error) }
  }
}

/// DoR screen 3, Settings sub-screen: Notifications (#4378) and Workspace.
struct SettingsView: View {
  @State var model: SettingsModel
  @Environment(StudioEnvironment.self) private var env
  @State private var path: [StudioRoute] = []

  var body: some View {
    NavigationStack(path: $path) {
      ScrollView {
        VStack(spacing: 11) {
          notificationsCard
          OACard {
            SectionLabel(text: "Workspace")
            Button("Switch or add workspace", action: env.showWorkspaces)
              .buttonStyle(OAButtonStyle(fullWidth: true))
          }
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
        .padding(.bottom, 18)
      }
      .refreshable { await refresh() }
      .background(OA.bg.ignoresSafeArea())
      .navigationTitle("Settings")
      .navigationBarTitleDisplayMode(.large)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          WorkspaceToolbarButton(label: env.workspaceLabel, action: env.showWorkspaces)
        }
        if let pill = model.headerPill {
          ToolbarItem(placement: .topBarTrailing) {
            OAPill(text: pill.text, tone: pill.tone)
          }
        }
      }
      .navigationDestination(for: StudioRoute.self) { route in
        route.destination(env: env)
      }
    }
    .task { await refresh() }
  }

  private var notificationsCard: some View {
    OACard {
      SectionLabel(text: "Notifications")
      HStack(spacing: 8) {
        VStack(alignment: .leading, spacing: 2) {
          Text("iPhone Push Alerts").font(.oa(14, .semibold)).foregroundStyle(OA.text)
          Text(pushDetail).font(.oa(12)).foregroundStyle(OA.muted).fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 8)
        pushControl
      }
      Divider().overlay(OA.sep)
      if let prefs = model.prefs {
        Text("Notify me about").font(.oa(13, .semibold)).foregroundStyle(OA.text)
        Text(NotifyLevel.summary)
          .oaText(12, lineHeight: 1.4).foregroundStyle(OA.text2)
          .fixedSize(horizontal: false, vertical: true)
        VStack(spacing: 0) {
          ForEach(NotifyLevel.displayOrder, id: \.self) { level in
            let on = prefs.level == level
            if level != NotifyLevel.displayOrder.first { OAHairline() }
            Button {
              Task { await model.setLevel(level) }
            } label: {
              HStack(alignment: .top, spacing: 8) {
                Circle()
                  .strokeBorder(on ? OA.accent : OA.muted, lineWidth: 1)
                  .overlay { if on { Circle().fill(OA.accent).padding(3) } }
                  .frame(width: 16, height: 16)
                  .padding(.top, 1)
                  .frame(width: 18, alignment: .leading)
                VStack(alignment: .leading, spacing: 3) {
                  Text(level.title).oaText(13, 700).foregroundStyle(on ? OA.accentFg : OA.text)
                  Text(level.detail).oaText(12, lineHeight: 1.4).foregroundStyle(OA.text2)
                }
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
              }
              .multilineTextAlignment(.leading)
              .padding(.vertical, 8)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(model.saving)
            .accessibilityAddTraits(on ? .isSelected : [])
          }
        }
        Divider().overlay(OA.sep)
        HStack {
          Text("Quiet Hours").font(.oa(13)).foregroundStyle(OA.text)
          Spacer()
          Text(prefs.quietHoursLabel()).font(.oa(13)).foregroundStyle(OA.muted)
        }
      } else if let error = model.prefsError {
        Text(error).font(.oa(13)).foregroundStyle(OA.danger)
      } else {
        ProgressView().frame(maxWidth: .infinity)
      }
    }
  }

  private var pushDetail: String {
    switch model.push {
    case .on: "On for \(env.deviceLabel)"
    case .registering: "Turning on\u{2026}"
    case .notDetermined: "Get asks and @-mentions on this iPhone."
    case .systemOff: "Turned off for Open Artifacts in iOS Settings."
    case .unavailable: "Push to iPhone isn't on for this workspace yet."
    case .failed(let message): message
    }
  }

  @ViewBuilder private var pushControl: some View {
    switch model.push {
    case .notDetermined, .failed:
      Button("Turn on") { Task { await turnOn() } }.buttonStyle(OAButtonStyle(kind: .accent))
    case .systemOff:
      Button("Open Settings") { SpeechDictation.openSystemSettings() }.buttonStyle(OAButtonStyle())
    default:
      OAPill(text: model.pushPill.text, tone: model.pushPill.tone)
    }
  }

  private func refresh() async {
    if LaunchOptions.demoMode {
      // Demo: this iPhone is already registered, as the DoR draws it.
      await model.load(systemAuthorized: true)
      if model.push == .notDetermined { await turnOn() }
      return
    }
    let authorized = await PushRegistrar.systemAuthorized()
    await model.load(systemAuthorized: authorized)
    // System authorization applies to the app. A new workspace account
    // still needs its own explicit "Turn on" before enrolling this phone.
  }

  private func turnOn() async {
    if LaunchOptions.demoMode {
      await model.register(
        token: Data(repeating: 0xAB, count: 32), bundleId: PushRegistrar.bundleId, label: env.deviceLabel,
        installationId: PushRegistrar.installationId, isDebug: true
      )
      return
    }
    model.willRegister()
    guard let result = await PushRegistrar.shared.requestToken() else {
      model.systemDenied()
      return
    }
    await register(result)
  }

  private func register(_ result: Result<Data, Error>) async {
    switch result {
    case .success(let token):
      await model.register(
        token: token, bundleId: PushRegistrar.bundleId, label: env.deviceLabel,
        installationId: PushRegistrar.installationId, isDebug: PushRegistrar.isDebug
      )
    case .failure:
      model.registrationFailed("iOS couldn't register for notifications. Try again.")
    }
  }
}
#endif
