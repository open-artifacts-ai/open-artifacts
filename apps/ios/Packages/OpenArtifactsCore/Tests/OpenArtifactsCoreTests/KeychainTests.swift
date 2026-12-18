import Foundation
import Security
import Testing
@testable import OpenArtifactsCore

private final class FakeKeychain: KeychainItems, @unchecked Sendable {
  private let lock = NSLock()
  private var values: [String: Data] = [:]
  let sharedStatus: OSStatus
  let privateStatus: OSStatus
  let hideGroup: Bool

  init(shared: OSStatus = errSecMissingEntitlement, local: OSStatus = errSecSuccess, hideGroup: Bool = false) {
    self.hideGroup = hideGroup
    sharedStatus = shared
    privateStatus = local
  }

  private func status(_ query: [String: Any]) -> OSStatus {
    query[kSecAttrAccessGroup as String] == nil ? privateStatus : sharedStatus
  }

  private func key(_ query: [String: Any]) -> String {
    (query[kSecAttrService as String] as! String) + (query[kSecAttrAccount as String] as! String)
  }

  func write(_ data: Data, query: [String: Any]) -> OSStatus {
    if status(query) == errSecSuccess { lock.withLock { values[key(query)] = data } }
    return status(query)
  }

  func read(_ query: [String: Any]) -> (OSStatus, Data?) {
    if hideGroup, query[kSecAttrAccessGroup as String] != nil { return (errSecItemNotFound, nil) }
    if status(query) != errSecSuccess { return (status(query), nil) }
    guard let data = lock.withLock({ values[key(query)] }) else { return (errSecItemNotFound, nil) }
    return (errSecSuccess, data)
  }

  func delete(_ query: [String: Any]) -> OSStatus {
    if hideGroup, query[kSecAttrAccessGroup as String] != nil { return errSecItemNotFound }
    guard status(query) == errSecSuccess else { return status(query) }
    return lock.withLock { values.removeValue(forKey: key(query)) == nil ? errSecItemNotFound : errSecSuccess }
  }

  func store() -> KeychainCredentialStore {
    KeychainCredentialStore(service: "test", accessGroup: "TEAM.shared", items: self)
  }
}

@Suite("Keychain credentials")
struct KeychainTests {
  @Test func localizedErrors() {
    #expect(KeychainError.unhandled(-34018).localizedDescription.contains("Keychain Sharing"))
    #expect(KeychainError.unhandled(errSecInteractionNotAllowed).localizedDescription.contains("Unlock"))
    #expect(KeychainError.unhandled(-12345).localizedDescription.contains("Keychain code -12345"))
  }

  @Test(arguments: [false, true])
  func privateFallbackSurvivesRelaunchAndSignOut(hidden: Bool) async throws {
    let items = FakeKeychain(hideGroup: hidden)
    let store = items.store()
    let credential = OAuthCredential(accessToken: "test")
    try await store.save(credential, for: "one")
    try await store.save(credential, for: "two")
    #expect(try await store.load(for: "one") == credential)
    #expect(try await items.store().load(for: "one") == credential)
    try await items.store().delete(for: "one")
    #expect(try await store.load(for: "one") == nil)
    #expect(try await store.load(for: "two") == credential)
  }

  @Test func entitledWritesRemainShared() async throws {
    let items = FakeKeychain(shared: errSecSuccess)
    let credential = OAuthCredential(accessToken: "shared")
    try await items.store().save(credential, for: "one")
    #expect(try await items.store().load(for: "one") == credential)
    try await items.store().delete(for: "one")
    #expect(try await items.store().load(for: "one") == nil)
  }

  @Test func privateKeychainErrorsAreSurfaced() async {
    let store = FakeKeychain(local: errSecNotAvailable).store()
    await #expect(throws: KeychainError.self) {
      try await store.save(OAuthCredential(accessToken: "test"), for: "one")
    }
    await #expect(throws: KeychainError.self) { try await store.load(for: "one") }
    await #expect(throws: KeychainError.self) { try await store.delete(for: "one") }
  }

  @Test func otherFailuresDoNotBypassTheGroup() async {
    let store = FakeKeychain(shared: errSecInteractionNotAllowed).store()
    await #expect(throws: KeychainError.self) {
      try await store.save(OAuthCredential(accessToken: "test"), for: "one")
    }
    await #expect(throws: KeychainError.self) { try await store.load(for: "one") }
    await #expect(throws: KeychainError.self) { try await store.delete(for: "one") }
  }
}
