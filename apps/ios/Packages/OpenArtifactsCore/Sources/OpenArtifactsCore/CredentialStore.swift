import Foundation

public struct OAuthCredential: Sendable, Codable, Equatable {
  public var tokenId: String?
  public var webSession: WorkspaceSession?
  public var accessToken: String
  public var refreshToken: String?
  public var expiresAt: Date?

  public init(accessToken: String, refreshToken: String? = nil, expiresAt: Date? = nil) {
    self.accessToken = accessToken
    self.refreshToken = refreshToken
    self.expiresAt = expiresAt
  }

  public var isExpired: Bool {
    guard let expiresAt else { return false }
    return Date() >= expiresAt
  }
}

public protocol CredentialStore: Sendable {
  func save(_ credential: OAuthCredential, for origin: String) async throws
  func load(for origin: String) async throws -> OAuthCredential?
  func delete(for origin: String) async throws
}

public actor InMemoryCredentialStore: CredentialStore {
  private var store: [String: OAuthCredential] = [:]

  public init() {}

  public func save(_ credential: OAuthCredential, for origin: String) async throws {
    store[origin] = credential
  }

  public func load(for origin: String) async throws -> OAuthCredential? {
    store[origin]
  }

  public func delete(for origin: String) async throws {
    store.removeValue(forKey: origin)
  }

  public func allOrigins() async -> [String] {
    Array(store.keys)
  }
}

#if canImport(Security)
import Security

protocol KeychainItems: Sendable {
  func write(_ data: Data, query: [String: Any]) -> OSStatus
  func read(_ query: [String: Any]) -> (OSStatus, Data?)
  func delete(_ query: [String: Any]) -> OSStatus
}

private struct SystemKeychain: KeychainItems {
  func write(_ data: Data, query: [String: Any]) -> OSStatus {
    let attributes: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]
    let item = query.merging(attributes) { _, value in value }
    let status = SecItemAdd(item as CFDictionary, nil)
    guard status == errSecDuplicateItem else { return status }
    return SecItemUpdate(query as CFDictionary, attributes as CFDictionary)
  }

  func read(_ query: [String: Any]) -> (OSStatus, Data?) {
    var query = query
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: AnyObject?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    return (status, result as? Data)
  }

  func delete(_ query: [String: Any]) -> OSStatus {
    SecItemDelete(query as CFDictionary)
  }
}

public actor KeychainCredentialStore: CredentialStore {
  private let service: String
  private let accessGroup: String?
  private let items: any KeychainItems

  public init(service: String = "app.openartifacts.ios", accessGroup: String? = nil) {
    self.init(service: service, accessGroup: accessGroup, items: SystemKeychain())
  }

  init(service: String, accessGroup: String?, items: any KeychainItems) {
    self.service = service
    self.accessGroup = accessGroup
    self.items = items
  }

  private func query(_ origin: String, fallback: Bool = false) -> [String: Any] {
    // Without a group, reads and deletes can match *any* entitled group.
    // Isolate fallback items so their cleanup cannot remove a shared login.
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: fallback ? service + ".private" : service,
      kSecAttrAccount as String: origin,
    ]
    if !fallback, let accessGroup { query[kSecAttrAccessGroup as String] = accessGroup }
    return query
  }

  public func save(_ credential: OAuthCredential, for origin: String) throws {
    let data = try JSONEncoder().encode(credential)
    let status = items.write(data, query: query(origin))
    if status == errSecMissingEntitlement, accessGroup != nil {
      let result = items.write(data, query: query(origin, fallback: true))
      guard result == errSecSuccess else { throw KeychainError.unhandled(result) }
      return
    }
    guard status == errSecSuccess else { throw KeychainError.unhandled(status) }
    // A build with restored entitlements supersedes any private copy.
    if accessGroup != nil { try removeFallback(origin) }
  }

  public func load(for origin: String) throws -> OAuthCredential? {
    var (status, data) = items.read(query(origin))
    // iOS may hide an unentitled group as item-not-found on a fresh launch.
    if accessGroup != nil, status == errSecMissingEntitlement || status == errSecItemNotFound {
      (status, data) = items.read(query(origin, fallback: true))
    }
    if status == errSecItemNotFound { return nil }
    guard status == errSecSuccess else { throw KeychainError.unhandled(status) }
    guard let data, let value = try? JSONDecoder().decode(OAuthCredential.self, from: data) else {
      throw KeychainError.unhandled(errSecDecode)
    }
    return value
  }

  public func delete(for origin: String) throws {
    let status = items.delete(query(origin))
    guard status == errSecSuccess || status == errSecItemNotFound ||
      (accessGroup != nil && status == errSecMissingEntitlement) else {
      throw KeychainError.unhandled(status)
    }
    if accessGroup != nil { try removeFallback(origin) }
  }

  private func removeFallback(_ origin: String) throws {
    let status = items.delete(query(origin, fallback: true))
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw KeychainError.unhandled(status)
    }
  }
}

public enum KeychainError: LocalizedError {
  case unhandled(OSStatus)

  public var errorDescription: String? {
    switch self {
    case .unhandled(errSecMissingEntitlement):
      "This build can’t access the Keychain. Check the app’s signing and Keychain Sharing settings."
    case .unhandled(errSecInteractionNotAllowed), .unhandled(errSecNotAvailable):
      "The Keychain is unavailable. Unlock your device and try again."
    case .unhandled(errSecDecode):
      "The saved sign-in couldn’t be read. Sign in again."
    case .unhandled(let status):
      "Couldn’t access your saved sign-in. Try again. If this continues, report Keychain code \(status)."
    }
  }
}
#endif
