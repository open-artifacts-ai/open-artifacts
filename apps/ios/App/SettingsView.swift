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

/// DoR Settings screen: Per-device Appearance (#4657 / #5493), Notifications (#4378),
/// Quiet Hours, and Workspace.
struct SettingsView: View {
  @State var model: SettingsModel
  @Environment(StudioEnvironment.self) private var env
  @Environment(AppearanceStore.self) private var envAppearance: AppearanceStore?
  @Environment(\.scenePhase) private var scenePhase
  @State private var path: [StudioRoute] = []

  private var appearance: AppearanceStore { envAppearance ?? .shared }

  var body: some View {
    NavigationStack(path: $path) {
      Form {
        appearanceSection
        notificationsSection
        workspaceSection
      }
      .formStyle(.grouped)
      .listSectionSpacing(.compact)
      .environment(\.defaultMinListRowHeight, 44)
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

  private var appearanceSection: some View {
    @Bindable var store = appearance
    return Section {
      Picker("Appearance", selection: $store.selection) {
        ForEach(AppAppearance.allCases) { option in
          Text(option.title).tag(option)
        }
      }
      .pickerStyle(.segmented)
      .accessibilityIdentifier("settings-appearance-picker")
      .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
    } header: {
      Text("Appearance")
    } footer: {
      Text("Applies only to this iPhone.")
    }
  }

  private var notificationsSection: some View {
    Section {
      HStack(spacing: 12) {
        VStack(alignment: .leading, spacing: 1) {
          Text("iPhone Push Alerts")
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(OA.text)
          Text(pushDetail)
            .font(.caption)
            .foregroundStyle(OA.muted)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 8)
        pushControl
      }
      .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))

      if let prefs = model.prefs {
        ForEach(NotifyLevel.displayOrder, id: \.self) { level in
          let on = prefs.level == level
          Button {
            Task { await model.setLevel(level) }
          } label: {
            HStack(alignment: .top, spacing: 10) {
              VStack(alignment: .leading, spacing: 1) {
                Text(level.title)
                  .font(.subheadline.weight(.semibold))
                  .foregroundStyle(on ? OA.accentFg : OA.text)
                Text(level.detail)
                  .font(.caption)
                  .foregroundStyle(OA.text2)
                  .fixedSize(horizontal: false, vertical: true)
              }
              .frame(maxWidth: .infinity, alignment: .leading)
              if on {
                Image(systemName: "checkmark")
                  .font(.subheadline.weight(.semibold))
                  .foregroundStyle(OA.accent)
                  .padding(.top, 2)
                  .accessibilityHidden(true)
              }
            }
            .multilineTextAlignment(.leading)
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain)
          .disabled(model.saving)
          .accessibilityAddTraits(on ? .isSelected : [])
          .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 5, trailing: 16))
        }
        if let error = model.prefsError {
          Text(error)
            .font(.caption)
            .foregroundStyle(OA.danger)
            .fixedSize(horizontal: false, vertical: true)
        }

        LabeledContent("Quiet Hours") {
          Text(prefs.quietHoursLabel())
            .foregroundStyle(OA.muted)
        }
        .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
      } else if let error = model.prefsError {
        VStack(alignment: .leading, spacing: 8) {
          Text(error)
            .font(.footnote)
            .foregroundStyle(OA.danger)
            .fixedSize(horizontal: false, vertical: true)
          Button("Try again") { Task { await refresh() } }
            .buttonStyle(OAButtonStyle(minimumHitSize: 44))
        }
        .padding(.vertical, 4)
      } else {
        HStack {
          Spacer()
          ProgressView()
          Spacer()
        }
        .padding(.vertical, 6)
      }
    } header: {
      HStack(spacing: 8) {
        Text("Notifications")
        Spacer(minLength: 8)
        if let pill = model.headerPill {
          OAPill(text: pill.text, tone: pill.tone)
            .textCase(nil)
        }
      }
    } footer: {
      if model.prefs != nil {
        Text(NotifyLevel.summary)
      }
    }
  }

  private var workspaceSection: some View {
    Section("Workspace") {
      Button(action: env.showWorkspaces) {
        Label("Switch or add workspace", systemImage: "globe")
          .frame(maxWidth: .infinity, alignment: .leading)
          .contentShape(Rectangle())
      }
      .accessibilityLabel("Switch or add workspace")
      .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 8, trailing: 16))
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
