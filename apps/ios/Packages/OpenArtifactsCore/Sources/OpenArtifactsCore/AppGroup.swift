import CryptoKit
import Foundation

/// Storage the app and its Share Extension share: the workspace list in the
/// App Group's UserDefaults and tokens in the shared Keychain access group.
public enum AppGroup {
  public static let identifier = "group.app.openartifacts.ios"
  /// `$(AppIdentifierPrefix)` is prepended by the Keychain at runtime when
  /// the entitlement lists `$(AppIdentifierPrefix)app.openartifacts.shared`.
  public static let keychainGroupSuffix = "app.openartifacts.shared"
  public static let keychainService = "app.openartifacts.ios"

  /// The shared Keychain access group with the team prefix, read from the
  /// bundle's `AppIdentifierPrefix` Info.plist key; nil in tests and in builds
  /// without the key (the Keychain then uses the app's default group).
  public static func keychainAccessGroup(bundle: Bundle = .main) -> String? {
    guard let prefix = bundle.object(forInfoDictionaryKey: "AppIdentifierPrefix") as? String,
          !prefix.isEmpty, !prefix.hasPrefix("$(") else { return nil }
    return prefix + keychainGroupSuffix
  }

  /// The App Group defaults, or `.standard` when the group is unavailable
  /// (unsigned simulator builds), so nothing crashes.
  public static func defaults() -> UserDefaults {
    UserDefaults(suiteName: identifier) ?? .standard
  }

  /// A signed prefix alone does not guarantee Keychain Sharing. The store
  /// falls back to private storage when iOS rejects the shared entitlement.
  public static func credentialStore(bundle: Bundle = .main) -> KeychainCredentialStore {
    KeychainCredentialStore(service: keychainService, accessGroup: keychainAccessGroup(bundle: bundle))
  }
}

/// The workspace list in UserDefaults (the App Group suite in the app and the
/// Share Extension), so the extension sees the same workspaces.
public actor UserDefaultsWorkspaceListPersistence: WorkspaceListPersistence {
  private let suiteName: String?
  private let listKey: String
  private let activeKey: String

  /// `suiteName` nil is `.standard`; an App Group id shares with the extension.
  public init(suiteName: String? = AppGroup.identifier, keyPrefix: String = "oa.workspaces") {
    self.suiteName = suiteName
    self.listKey = "\(keyPrefix).list"
    self.activeKey = "\(keyPrefix).active"
  }

  private var defaults: UserDefaults {
    suiteName.flatMap { UserDefaults(suiteName: $0) } ?? .standard
  }

  public func save(_ workspaces: [Workspace]) async throws {
    defaults.set(try JSONEncoder().encode(workspaces), forKey: listKey)
  }

  public func load() async throws -> [Workspace] {
    guard let data = defaults.data(forKey: listKey) else { return [] }
    return try JSONDecoder().decode([Workspace].self, from: data)
  }

  public func saveActiveId(_ id: String) async throws {
    defaults.set(id, forKey: activeKey)
  }

  public func loadActiveId() async throws -> String? {
    defaults.string(forKey: activeKey)
  }
}

/// The registration id is public device metadata, never a token or a cookie.
/// Scope it to the login so switching accounts on one server cannot mix rows.
struct PushRegistration: Sendable {
  let origin: String
  let tokenId: String
  private var key: String { "oa.push.\(origin).\(tokenId)" }
  var id: String? { UserDefaults.standard.string(forKey: key) }
  func save(_ id: String) { UserDefaults.standard.set(id, forKey: key) }
  func clear() { UserDefaults.standard.removeObject(forKey: key) }
}

/// Keep the opt-in separate from a login's short-lived device binding.
/// Remember only the most recently enrolled account at each workspace.
struct PushOptIn {
  let origin: String

  private func digest(_ value: String) -> String {
    Data(SHA256.hash(data: Data(value.utf8))).base64EncodedString()
  }

  private var key: String { "oa.push.optIn." + digest(origin) }
  var exists: Bool { UserDefaults.standard.string(forKey: key) != nil }

  func clear() { UserDefaults.standard.removeObject(forKey: key) }

  func remember(_ userId: String) {
    UserDefaults.standard.set(digest(origin + "|" + userId), forKey: key)
  }

  func matches(_ userId: String) -> Bool {
    UserDefaults.standard.string(forKey: key) == digest(origin + "|" + userId)
  }
}
