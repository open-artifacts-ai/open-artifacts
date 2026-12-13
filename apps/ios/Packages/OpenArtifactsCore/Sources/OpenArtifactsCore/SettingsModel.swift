import Foundation
import Observation

/// What Settings reads and writes.
public protocol SettingsDataSource: Sendable {
  func notificationPrefs() async throws -> NotificationPrefs
  func updateNotificationPrefs(_ prefs: NotificationPrefs) async throws -> NotificationPrefs
  func registeredApnsDeviceId() async -> String?
  func apnsDevices() async throws -> ApnsDeviceList?
  func registerApnsDevice(_ body: ApnsRegisterBody) async throws -> ApnsRegistrationResult
}

extension APIClient: SettingsDataSource {}

/// Settings > Notifications and Workspace (DoR screen 3, Settings sub-screen).
@MainActor
@Observable
public final class SettingsModel {
  public enum PushStatus: Sendable, Equatable {
    /// Not asked yet: offer "Turn on".
    case notDetermined
    /// The person turned notifications off for this app in iOS Settings.
    case systemOff
    case registering
    /// Registered with this workspace.
    case on
    /// The workspace has iPhone push off (`mobile.apns_push`, 404).
    case unavailable
    case failed(String)
  }

  public private(set) var prefs: NotificationPrefs?
  public private(set) var prefsError: String?
  public private(set) var push: PushStatus = .notDetermined
  public private(set) var deviceCount = 0
  public private(set) var saving = false

  private var registeredDeviceId: String?
  private let source: any SettingsDataSource

  public init(source: any SettingsDataSource) {
    self.source = source
  }

  public var pushPill: Presentation.Pill {
    switch push {
    case .on: .init(text: "On", tone: .success)
    case .registering: .init(text: "Turning on", tone: .accent)
    case .unavailable: .init(text: "Not available", tone: .neutral)
    case .systemOff: .init(text: "Off in iOS", tone: .neutral)
    case .failed: .init(text: "Error", tone: .danger)
    case .notDetermined: .init(text: "Off", tone: .neutral)
    }
  }

  /// The header pill ("APNs Active") only when push is really on.
  public var headerPill: Presentation.Pill? {
    push == .on ? .init(text: "APNs Active", tone: .success) : nil
  }

  public func load(systemAuthorized: Bool?) async {
    do {
      prefs = try await source.notificationPrefs()
      prefsError = nil
    } catch {
      prefsError = InboxModel.message(for: error)
    }
    do {
      if registeredDeviceId == nil {
        registeredDeviceId = await source.registeredApnsDeviceId()
      }
      if let devices = try await source.apnsDevices() {
        deviceCount = devices.items.count
        if systemAuthorized == false {
          push = .systemOff
        } else if push != .registering {
          let current = devices.items.contains { $0.id == registeredDeviceId }
          push = systemAuthorized == true && current ? .on : .notDetermined
        }
      } else {
        push = .unavailable
      }
    } catch {
      if push != .on { push = systemAuthorized == false ? .systemOff : .notDetermined }
    }
  }

  public func systemDenied() {
    push = .systemOff
  }

  public func willRegister() {
    push = .registering
  }

  /// Hand the device token from `didRegisterForRemoteNotifications` to the server.
  public func register(token: Data, bundleId: String, label: String?, installationId: String?, isDebug: Bool) async {
    let hex = Apns.hexToken(token)
    guard Apns.isValidToken(hex) else {
      push = .failed("iOS gave an invalid device token.")
      return
    }
    push = .registering
    do {
      let body = ApnsRegisterBody(
        deviceToken: hex, environment: Apns.environment(isDebug: isDebug), bundleId: bundleId,
        label: label, installationId: installationId
      )
      switch try await source.registerApnsDevice(body) {
      case .registered(let id):
        registeredDeviceId = id
        push = .on
        deviceCount = max(deviceCount, 1)
      case .unavailable:
        push = .unavailable
      }
    } catch {
      push = .failed(InboxModel.message(for: error))
    }
  }

  public func registrationFailed(_ message: String) {
    push = .failed(message)
  }

  public func setLevel(_ level: NotifyLevel) async {
    guard var next = prefs, next.level != level else { return }
    let previous = prefs
    next.interrupt = level.rawValue
    prefs = next
    saving = true
    defer { saving = false }
    do {
      prefs = try await source.updateNotificationPrefs(next)
    } catch {
      prefs = previous
      prefsError = InboxModel.message(for: error)
    }
  }
}

// MARK: - Demo

extension DemoDataSource: SettingsDataSource, ShareUploading {
  public func notificationPrefs() async throws -> NotificationPrefs {
    demoPrefs
  }

  public func updateNotificationPrefs(_ prefs: NotificationPrefs) async throws -> NotificationPrefs {
    demoPrefs = prefs
    return prefs
  }

  // A new demo Settings instance represents a phone with no saved enrollment.
  public func registeredApnsDeviceId() async -> String? { nil }

  public func apnsDevices() async throws -> ApnsDeviceList? {
    ApnsDeviceList(items: registeredDevices)
  }

  public func registerApnsDevice(_ body: ApnsRegisterBody) async throws -> ApnsRegistrationResult {
    let device = ApnsDevice(
      id: "d-\(registeredDevices.count + 1)", label: body.label, environment: body.environment.rawValue,
      createdAt: DemoFixtures.iso(Date()), lastSentAt: nil
    )
    registeredDevices.append(device)
    return .registered(id: device.id)
  }

  public func publish(_ request: PublishRequest) async throws -> PublishResult {
    published.append(request)
    let id = request.id ?? "a-shared-\(published.count)"
    return PublishResult(id: id, version: 1, url: "https://\(Self.workspaceLabel)/a/\(id)", title: request.title)
  }

  public func createUpload(
    path: String, size: Int, contentType: String, attachTo: String?, label: String?
  ) async throws -> UploadCreated {
    UploadCreated(
      uploadId: "u-\(published.count + 1)", artifactId: "a-upload-\(published.count + 1)",
      url: "https://\(Self.workspaceLabel)/api/v1/uploads/u", expiresAt: DemoFixtures.iso(Date())
    )
  }

  public func putUpload(url: String, data: Data, contentType: String) async throws {}
}
