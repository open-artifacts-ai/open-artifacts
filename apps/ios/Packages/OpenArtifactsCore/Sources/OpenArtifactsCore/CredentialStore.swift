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

public final class KeychainCredentialStore: CredentialStore, @unchecked Sendable {
  private let service: String
  private let accessGroup: String?
  private let lock = NSLock()

  public init(service: String = "app.openartifacts.ios", accessGroup: String? = nil) {
    self.service = service
    self.accessGroup = accessGroup
  }

  public func save(_ credential: OAuthCredential, for origin: String) async throws {
    let data = try JSONEncoder().encode(credential)
    try lock.withLock {
      try _delete(origin: origin)

      var query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrAccount as String: origin,
        kSecValueData as String: data,
        kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
      ]
      if let group = accessGroup {
        query[kSecAttrAccessGroup as String] = group
      }

      let status = SecItemAdd(query as CFDictionary, nil)
      guard status == errSecSuccess else {
        throw KeychainError.unhandled(status)
      }
    }
  }

  public func load(for origin: String) async throws -> OAuthCredential? {
    lock.withLock {
      var query: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: service,
        kSecAttrAccount as String: origin,
        kSecReturnData as String: true,
        kSecMatchLimit as String: kSecMatchLimitOne,
      ]
      if let group = accessGroup {
        query[kSecAttrAccessGroup as String] = group
      }

      var result: AnyObject?
      let status = SecItemCopyMatching(query as CFDictionary, &result)
      guard status == errSecSuccess, let data = result as? Data else {
        if status == errSecItemNotFound { return nil }
        return nil
      }
      return try? JSONDecoder().decode(OAuthCredential.self, from: data)
    }
  }

  public func delete(for origin: String) async throws {
    try lock.withLock {
      try _delete(origin: origin)
    }
  }

  private func _delete(origin: String) throws {
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: origin,
    ]
    if let group = accessGroup {
      query[kSecAttrAccessGroup as String] = group
    }

    let status = SecItemDelete(query as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw KeychainError.unhandled(status)
    }
  }
}

public enum KeychainError: Error {
  case unhandled(OSStatus)
}
#endif
