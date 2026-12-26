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

/// DoR Settings screen (`t1ia9hczm6Ud8YjC` v3): three cards with titles inside
/// each card for Appearance (#4657 / #5493), Notifications (#4378), and Workspace.
struct SettingsView: View {
  @State var model: SettingsModel
  @Environment(StudioEnvironment.self) private var env
  @Environment(AppearanceStore.self) private var envAppearance: AppearanceStore?
  @Environment(\.scenePhase) private var scenePhase
  @State private var path: [StudioRoute] = []

  private var appearance: AppearanceStore { envAppearance ?? .shared }

  var body: some View {
    NavigationStack(path: $path) {
      ScrollView {
        VStack(alignment: .leading, spacing: 11) {
          appearanceCard
          notificationsCard
          workspaceCard
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
        .padding(.bottom, 18)
      }
      .background(OA.bg.ignoresSafeArea())
      .refreshable { await refresh() }
      .navigationTitle("Settings")
      .navigationBarTitleDisplayMode(.large)
      .oaTabBarMinimize(false)
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          WorkspaceToolbarButton(label: env.workspaceLabel, action: env.showWorkspaces)
        }
      }
      .navigationDestination(for: StudioRoute.self) { route in
        route.destination(env: env)
      }
    }
    .task { await refresh() }
    .onChange(of: scenePhase) { _, phase in
      if phase == .active {
        Task { await refresh() }
      }
    }
  }

  private var appearanceCard: some View {
    @Bindable var store = appearance
    return OACard(spacing: 10) {
      Text("Appearance")
        .oaText(17, 700, tracking: -0.3)
        .foregroundStyle(OA.text)
        .accessibilityAddTraits(.isHeader)

      Picker("Appearance", selection: $store.selection) {
        ForEach(AppAppearance.allCases) { option in
          Text(option.title).tag(option)
        }
      }
      .pickerStyle(.segmented)
      .accessibilityIdentifier("settings-appearance-picker")

      Text("Applies only to this iPhone.")
        .font(.oa(14))
        .foregroundStyle(OA.text2)
        .fixedSize(horizontal: false, vertical: true)
    }
  }

  private var notificationsCard: some View {
    OACard(spacing: 10) {
      Text("Notifications")
        .oaText(17, 700, tracking: -0.3)
        .foregroundStyle(OA.text)
        .accessibilityAddTraits(.isHeader)

      HStack(spacing: 12) {
        VStack(alignment: .leading, spacing: 2) {
          Text("iPhone Push Alerts")
            .font(.oa(15))
            .foregroundStyle(OA.text)
          if model.push != .on {
            Text(pushDetail)
              .font(.oa(13))
              .foregroundStyle(OA.muted)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        Spacer(minLength: 8)
        pushControl
      }

      if let prefs = model.prefs {
        Text("Notify me about")
          .font(.oa(14))
          .foregroundStyle(OA.text2)

        VStack(spacing: 0) {
          ForEach(NotifyLevel.displayOrder, id: \.self) { level in
            let on = prefs.level == level
            if level != NotifyLevel.displayOrder.first {
              OAHairline()
            }
            Button {
              Task { await model.setLevel(level) }
            } label: {
              HStack(spacing: 12) {
                Image(systemName: "bell")
                  .font(.system(size: 17, weight: .regular))
                  .foregroundStyle(OA.accentFg)
                  .frame(width: 22)
                  .accessibilityHidden(true)
                Text(level.title)
                  .font(.oa(15.5, on ? .semibold : .regular))
                  .foregroundStyle(on ? OA.accentFg : OA.text)
                  .frame(maxWidth: .infinity, alignment: .leading)
                if on {
                  Image(systemName: "checkmark")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(OA.accentFg)
                    .accessibilityHidden(true)
                }
              }
              .multilineTextAlignment(.leading)
              .frame(minHeight: 48)
              .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(model.saving)
            .accessibilityAddTraits(on ? .isSelected : [])
          }
        }
        if let error = model.prefsError {
          Text(error)
            .font(.caption)
            .foregroundStyle(OA.danger)
            .fixedSize(horizontal: false, vertical: true)
        }
      } else if let error = model.prefsError {
        Text(error)
          .font(.footnote)
          .foregroundStyle(OA.danger)
          .fixedSize(horizontal: false, vertical: true)
      } else {
        HStack {
          Spacer()
          ProgressView()
          Spacer()
        }
        .padding(.vertical, 6)
      }
    }
  }

  private var workspaceCard: some View {
    OACard(spacing: 10) {
      Text("Workspace")
        .oaText(17, 700, tracking: -0.3)
        .foregroundStyle(OA.text)
        .accessibilityAddTraits(.isHeader)

      Button(action: env.showWorkspaces) {
        HStack(spacing: 12) {
          Image(systemName: "globe")
            .font(.system(size: 17, weight: .regular))
            .foregroundStyle(OA.accentFg)
            .frame(width: 22)
            .accessibilityHidden(true)
          Text("Switch or add workspace")
            .font(.oa(15.5, .regular))
            .foregroundStyle(OA.text)
            .frame(maxWidth: .infinity, alignment: .leading)
          Image(systemName: "chevron.right")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(OA.muted)
            .accessibilityHidden(true)
        }
        .frame(minHeight: 48)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Switch or add workspace")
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
      Button("Turn on") { Task { await turnOn() } }
        .buttonStyle(OAButtonStyle(kind: .accent, minimumHitSize: 44))
    case .systemOff:
      Button("Open Settings") { SpeechDictation.openSystemSettings() }
        .buttonStyle(OAButtonStyle(minimumHitSize: 44))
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
