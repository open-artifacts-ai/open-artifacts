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
    guard await api.hasPushRegistration(), await Self.systemAuthorized() == true,
          case .success(let token) = await currentToken() else { return }
    let model = SettingsModel(source: api)
    await model.register(
      token: token, bundleId: Self.bundleId, label: UIDevice.current.name,
      installationId: Self.installationId, isDebug: Self.isDebug
    )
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

  var body: some View {
    VStack(spacing: 0) {
      StudioHeader(title: "Settings", workspace: env.workspaceLabel, onWorkspace: env.showWorkspaces) {
        if let pill = model.headerPill { OAPill(text: pill.text, tone: pill.tone) }
      } bottom: {
        EmptyView()
      }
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
    }
    .background(OA.bg.ignoresSafeArea())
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
        VStack(spacing: 6) {
          ForEach(NotifyLevel.allCases, id: \.self) { level in
            let on = prefs.level == level
            Button {
              Task { await model.setLevel(level) }
            } label: {
              HStack {
                Text(level.title)
                  .font(.oa(13, on ? .semibold : .regular))
                  .foregroundStyle(on ? OA.accentFg : OA.text2)
                Spacer()
                if on { Image(systemName: "checkmark").font(.system(size: 12, weight: .bold)).foregroundStyle(OA.accentFg) }
              }
              .frame(minHeight: 24)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(model.saving)
            .accessibilityAddTraits(on ? .isSelected : [])
            .accessibilityHint(level.detail)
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
    case .on: "On for \(UIDevice.current.name)"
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
    // Already allowed: refresh this iPhone's token with the server.
    // A failure here stays quiet; "Turn on" is still offered.
    if authorized == true, model.push == .notDetermined, !LaunchOptions.demoMode {
      let result = await PushRegistrar.shared.currentToken()
      if case .success = result { await register(result) }
    }
  }

  private func turnOn() async {
    if LaunchOptions.demoMode {
      await model.register(
        token: Data(repeating: 0xAB, count: 32), bundleId: PushRegistrar.bundleId, label: UIDevice.current.name,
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
        token: token, bundleId: PushRegistrar.bundleId, label: UIDevice.current.name,
        installationId: PushRegistrar.installationId, isDebug: PushRegistrar.isDebug
      )
    case .failure:
      model.registrationFailed("iOS couldn't register for notifications. Try again.")
    }
  }
}
#endif
