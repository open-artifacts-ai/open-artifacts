import CryptoKit
import Foundation

/// A snapshot contains a static copy from the displayed layer. No cookies,
/// mint URLs, script bridges, comments, attachment URLs or live controls.
public struct SavedReading: Codable, Equatable, Sendable, Identifiable {
  public let page: ArtifactSummary
  public let savedAt: Date
  public let document: String
  public var id: String { page.id + "/" + String(page.currentVersion) }

  init(page: ArtifactSummary, version: Int, document: String, now: Date) {
    // Whitelist the display fields needed for Recent. Never cache grants,
    // capability flags or a publisher's private identifiers in a snapshot.
    self.page = ArtifactSummary(id: page.id, title: page.title, format: page.format, visibility: page.visibility,
                                owner: ArtifactOwner(id: "", name: page.owner.name), currentVersion: version,
                                createdAt: page.createdAt, updatedAt: page.updatedAt)
    self.savedAt = now
    self.document = document
  }
}

/// One envelope per record type. The session remains in Keychain. Derive a
/// separate encryption key from it, binding each record to its origin, type
/// and member. Replacing the login cannot unlock an earlier account's data.
actor ReaderStorage {
  static let shared = ReaderStorage(directory: FileManager.default
    .urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appending(path: "Reader"))
  static let maxDocumentBytes = 1_048_576
  static let maxTotalBytes = 4 * maxDocumentBytes
  static let maxDocuments = 12

  struct Key: Sendable {
    fileprivate let origin: String
    fileprivate let generation: Int
    fileprivate let expiresAt: Date
    fileprivate let material: Data
    fileprivate var secret: SymmetricKey { SymmetricKey(data: material) }
    fileprivate let directory: URL
  }

  private let directory: URL
  private var generations: [String: Int] = [:]
  init(directory: URL) { self.directory = directory }

  private func location(_ origin: String) -> URL {
    let name = SHA256.hash(data: Data(origin.utf8)).map { String(format: "%02x", $0) }.joined()
    return directory.appending(path: name, directoryHint: .isDirectory)
  }

  func key(for session: WorkspaceSession) -> Key {
    let secret = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: Data(session.value.utf8)),
                                       salt: Data(session.origin.utf8), info: Data("OA.Reader.v1".utf8),
                                       outputByteCount: 32)
    return Key(origin: session.origin, generation: generations[session.origin, default: 0],
               expiresAt: session.expiresAt, material: secret.withUnsafeBytes { Data($0) }, directory: location(session.origin))
  }

  func revoke(_ origin: String) {
    generations[origin, default: 0] += 1
    try? FileManager.default.removeItem(at: location(origin))
  }

  // A delayed refusal for a former login must never erase the replacement
  // account's outbox. Sign-in and sign-out advance the origin generation.
  func revoke(_ key: Key, user: String?) {
    guard generations[key.origin, default: 0] == key.generation else { return }
    if let user, let live = profile(key), live.user.id != user { return }
    revoke(key.origin)
  }

  private func valid(_ key: Key) -> Bool {
    key.expiresAt > Date() && generations[key.origin, default: 0] == key.generation
  }

  private func read<T: Decodable>(_ type: T.Type, _ name: String, _ key: Key, user: String) -> T? {
    guard valid(key), let bytes = try? Data(contentsOf: key.directory.appending(path: name)),
          let box = try? AES.GCM.SealedBox(combined: bytes),
          let plain = try? AES.GCM.open(box, using: key.secret, authenticating: Data((name + "/" + user).utf8))
    else { return nil }
    return try? JSONDecoder().decode(T.self, from: plain)
  }

  private func write<T: Encodable>(_ value: T, _ name: String, _ key: Key, user: String) throws {
    guard valid(key) else { throw APIError.unauthorized }
    var folder = key.directory
    try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    var options: Data.WritingOptions = [.atomic]
    #if os(iOS)
    var resources = URLResourceValues()
    resources.isExcludedFromBackup = true
    try folder.setResourceValues(resources)
    options.insert(.completeFileProtection)
    #endif
    let box = try AES.GCM.seal(JSONEncoder().encode(value), using: key.secret,
                               authenticating: Data((name + "/" + user).utf8))
    guard let bytes = box.combined else { throw CocoaError(.fileWriteUnknown) }
    try bytes.write(to: folder.appending(path: name), options: options)
  }

  func profile(_ key: Key) -> MeResponse? { read(MeResponse.self, "profile", key, user: "") }

  func saveProfile(_ me: MeResponse, key: Key) {
    guard valid(key) else { return }
    if StudioFeatures(flags: me.flags).readerActions {
      try? write(me, "profile", key, user: "")
    } else {
      // A server kill switch must survive the next disconnected launch.
      try? FileManager.default.removeItem(at: key.directory.appending(path: "profile"))
      try? FileManager.default.removeItem(at: key.directory.appending(path: "pages"))
    }
  }

  func pages(_ key: Key, user: String) -> [SavedReading] {
    read([SavedReading].self, "pages", key, user: user) ?? []
  }

  func save(_ page: SavedReading, key: Key, user: String) throws -> [SavedReading] {
    let dataSize = page.document.utf8.count
    guard dataSize > 0, dataSize <= Self.maxDocumentBytes else { throw CocoaError(.fileReadTooLarge) }
    var index = [page]
    var bytes = dataSize
    for other in pages(key, user: user) where other.id != page.id {
      let size = other.document.utf8.count
      guard index.count < Self.maxDocuments, bytes + size <= Self.maxTotalBytes else { break }
      index.append(other)
      bytes += size
    }
    try write(index, "pages", key, user: user)
    return index
  }

  func forget(_ id: String, key: Key, user: String) {
    guard valid(key) else { return }
    let keep = pages(key, user: user).filter { $0.page.id != id }
    do { try write(keep, "pages", key, user: user) }
    catch { try? FileManager.default.removeItem(at: key.directory.appending(path: "pages")) }
  }

  func pending(_ key: Key, user: String) -> [PendingAction] {
    read([PendingAction].self, "outbox", key, user: user) ?? []
  }

  func store(_ queue: [PendingAction], key: Key, user: String) throws {
    try write(queue, "outbox", key, user: user)
  }
}
