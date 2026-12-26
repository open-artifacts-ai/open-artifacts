import CryptoKit
import Foundation

#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

/// A single offline share capture persisted in the shared App Group container.
/// Binary payloads live as sibling files under `payloads/` so the queue index
/// stays small and writes remain atomic even under the Share Extension's tight
/// memory budget.
public struct QueuedShare: Codable, Sendable, Equatable, Identifiable {
  public enum PayloadKind: String, Codable, Sendable, Equatable {
    case url
    case text
    case file
  }

  public enum Status: String, Codable, Sendable, Equatable {
    case pending
    case failed
  }

  public let id: UUID
  public let workspaceOrigin: String
  public let workspaceHost: String
  /// Optional SHA-256 hash of `origin|userId` binding the queued capture to
  /// the account that created it so another user on the same origin can never
  /// upload it.
  public let ownerKey: String?
  public let kind: PayloadKind
  public let displayName: String
  public let detailLabel: String
  public let urlString: String?
  public let title: String?
  public let excerpt: String?
  public let text: String?
  public let filename: String?
  public let contentType: String?
  public let payloadFile: String?
  public let byteCount: Int
  public let folderId: String?
  public let folderName: String
  public let attachToArtifactId: String?
  public let note: String?
  /// Deterministic SHA-256 fingerprint preventing duplicate queued uploads
  /// when the user taps Save twice or retries the same share while offline.
  public let fingerprint: String
  public let createdAt: Date
  public var attempts: Int
  public var status: Status
  public var lastError: String?

  public var isAttachment: Bool { attachToArtifactId != nil }

  public var destination: ShareDestination {
    if let attachToArtifactId {
      return ShareDestination(mode: .attach(toArtifactId: attachToArtifactId))
    }
    return ShareDestination(mode: .newArtifact(folderId: folderId))
  }

  public init(
    id: UUID = UUID(),
    workspaceOrigin: String,
    workspaceHost: String,
    ownerKey: String? = nil,
    kind: PayloadKind,
    displayName: String,
    detailLabel: String,
    urlString: String? = nil,
    title: String? = nil,
    excerpt: String? = nil,
    text: String? = nil,
    filename: String? = nil,
    contentType: String? = nil,
    payloadFile: String? = nil,
    byteCount: Int,
    folderId: String? = nil,
    folderName: String = ShareDestinations.unfiledLabel,
    attachToArtifactId: String? = nil,
    note: String? = nil,
    fingerprint: String,
    createdAt: Date = Date(),
    attempts: Int = 0,
    status: Status = .pending,
    lastError: String? = nil
  ) {
    self.id = id
    self.workspaceOrigin = workspaceOrigin
    self.workspaceHost = workspaceHost
    self.ownerKey = ownerKey
    self.kind = kind
    self.displayName = displayName
    self.detailLabel = detailLabel
    self.urlString = urlString
    self.title = title
    self.excerpt = excerpt
    self.text = text
    self.filename = filename
    self.contentType = contentType
    self.payloadFile = payloadFile
    self.byteCount = byteCount
    self.folderId = folderId
    self.folderName = folderName
    self.attachToArtifactId = attachToArtifactId
    self.note = note
    self.fingerprint = fingerprint
    self.createdAt = createdAt
    self.attempts = attempts
    self.status = status
    self.lastError = lastError
  }
}

public enum OfflineShareQueueError: Error, Equatable, LocalizedError {
  case itemTooLarge(limitMB: Int)
  case queueFull(maxItems: Int)
  case queueStorageLimit(limitMB: Int)
  case invalidDestination
  case unreadableQueue

  public var errorDescription: String? {
    switch self {
    case .itemTooLarge(let mb):
      "This file is over \(mb) MB, the most one upload can hold."
    case .queueFull(let max):
      "Offline queue is full (\(max) items). Reconnect and open Open Artifacts to finish uploading."
    case .queueStorageLimit(let mb):
      "Offline queue reached the \(mb) MB device limit. Reconnect and open Open Artifacts to finish uploading."
    case .invalidDestination:
      "Couldn't queue this item. Check the destination and try again."
    case .unreadableQueue:
      "Couldn't read queued captures on this device. Unlock your device and try again."
    }
  }
}

public struct OfflineShareDrainReport: Sendable, Equatable {
  public var uploaded: [UUID] = []
  public var outcomes: [UUID: ShareOutcome] = [:]
  public var pendingNotes: [UUID: ShareOutcome.PendingNote] = [:]
  public var skippedUnauthorized: [UUID] = []
  public var failedErrors: [UUID: String] = [:]
  public var offlineIds: [UUID] = []
  public var removedMismatchedOwner: [UUID] = []
  public var remaining: Int = 0

  public init(
    uploaded: [UUID] = [],
    outcomes: [UUID: ShareOutcome] = [:],
    pendingNotes: [UUID: ShareOutcome.PendingNote] = [:],
    skippedUnauthorized: [UUID] = [],
    failedErrors: [UUID: String] = [:],
    offlineIds: [UUID] = [],
    removedMismatchedOwner: [UUID] = [],
    remaining: Int = 0
  ) {
    self.uploaded = uploaded
    self.outcomes = outcomes
    self.pendingNotes = pendingNotes
    self.skippedUnauthorized = skippedUnauthorized
    self.failedErrors = failedErrors
    self.offlineIds = offlineIds
    self.removedMismatchedOwner = removedMismatchedOwner
    self.remaining = remaining
  }
}

/// Persistent offline share queue backed by the shared App Group container.
/// Uses cross-process file locking (`flock`), atomic writes with
/// after-first-unlock protection, content-hash deduplication, bounded
/// item/byte limits, account binding, and per-origin cleanup on sign-out.
public actor OfflineShareQueue {
  public static let maxItems = 25
  public static let maxTotalBytes = 50 * 1024 * 1024
  public static let maxAttempts = 5
  private static let indexFilename = "queue.json"
  private static let payloadsDirname = "payloads"
  private static let lockFilename = ".queue.lock"
  private static let drainLockFilename = ".drain.lock"

  /// Shared container queue used by both the main app and Share Extension.
  public static let shared = OfflineShareQueue(directory: defaultDirectory())

  private let directory: URL
  private var draining = false

  public init(directory: URL) {
    self.directory = directory
  }

  public static func defaultDirectory(fileManager: FileManager = .default) -> URL {
    if let groupURL = fileManager.containerURL(forSecurityApplicationGroupIdentifier: AppGroup.identifier) {
      return groupURL.appendingPathComponent("OfflineShares", isDirectory: true)
    }
    let fallback = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? fileManager.temporaryDirectory
    return fallback.appendingPathComponent("OpenArtifactsOfflineShares", isDirectory: true)
  }

  /// Compute a non-secret account binding key for queued shares.
  public static func ownerKey(origin: String, userId: String) -> String {
    Data(SHA256.hash(data: Data("\(origin)|\(userId)".utf8))).map { String(format: "%02x", $0) }.joined()
  }

  private var indexURL: URL { directory.appendingPathComponent(Self.indexFilename) }
  private var payloadsURL: URL { directory.appendingPathComponent(Self.payloadsDirname, isDirectory: true) }
  private var lockURL: URL { directory.appendingPathComponent(Self.lockFilename) }
  private var drainLockURL: URL { directory.appendingPathComponent(Self.drainLockFilename) }

  // MARK: - Enqueue / Read / Remove

  /// Persist a share capture for later upload. If an identical capture is
  /// already queued for the same workspace, owner, and destination, returns the
  /// existing entry without writing a duplicate file.
  @discardableResult
  public func enqueue(
    _ item: SharedItem,
    workspace: WorkspaceAddress,
    destination: ShareDestination,
    folderName: String,
    note: String?,
    ownerKey: String? = nil,
    now: Date = Date()
  ) throws -> QueuedShare {
    let trimmedNote = note?.trimmingCharacters(in: .whitespacesAndNewlines)
    let normalizedNote = (trimmedNote?.isEmpty == false) ? trimmedNote : nil
    let fingerprint = try Self.fingerprint(
      item: item,
      origin: workspace.origin,
      destination: destination,
      note: normalizedNote,
      ownerKey: ownerKey
    )

    return try withFileLock {
      var entries = try loadEntriesStrict()
      pruneOrphanedPayloads(keeping: entries)

      if let existing = entries.first(where: { $0.fingerprint == fingerprint }) {
        return existing
      }

      guard entries.count < Self.maxItems else {
        throw OfflineShareQueueError.queueFull(maxItems: Self.maxItems)
      }

      let id = UUID()
      let byteCount: Int
      let kind: QueuedShare.PayloadKind
      var urlString: String?
      var title: String?
      var excerpt: String?
      var text: String?
      var filename: String?
      var contentType: String?
      var payloadFile: String?

      switch item {
      case .url(let url, let pageTitle, let selectedText):
        guard let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http" else {
          throw ShareError.unsupported("\(url.scheme ?? "this") link")
        }
        kind = .url
        urlString = url.absoluteString
        title = pageTitle
        excerpt = selectedText
        byteCount = url.absoluteString.utf8.count
          + (pageTitle?.utf8.count ?? 0)
          + (selectedText?.utf8.count ?? 0)
      case .text(let value):
        guard !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
          throw ShareError.empty
        }
        kind = .text
        text = value
        byteCount = value.utf8.count
      case .file(let data, let name, let type):
        guard !data.isEmpty else { throw ShareError.empty }
        guard data.count <= ShareComposer.maxUploadBytes else {
          throw OfflineShareQueueError.itemTooLarge(limitMB: ShareComposer.maxUploadBytes / 1024 / 1024)
        }
        kind = .file
        let cleanName = ShareComposer.sanitizeFilename(name)
        filename = cleanName
        contentType = type.isEmpty ? ShareComposer.contentType(for: cleanName) : type
        byteCount = data.count
        payloadFile = "\(id.uuidString).bin"
      }

      let usedBytes = entries.reduce(0) { $0 + $1.byteCount }
      guard usedBytes + byteCount <= Self.maxTotalBytes else {
        throw OfflineShareQueueError.queueStorageLimit(limitMB: Self.maxTotalBytes / 1024 / 1024)
      }

      let folderId: String?
      let attachTo: String?
      switch destination.mode {
      case .newArtifact(let fId):
        folderId = fId
        attachTo = nil
      case .attach(let parentId):
        folderId = nil
        attachTo = parentId
      }

      try ensureDirectories()

      if let payloadFile, case .file(let data, _, _) = item {
        let target = payloadsURL.appendingPathComponent(payloadFile)
        try writeAtomically(data, to: target)
      }

      let entry = QueuedShare(
        id: id,
        workspaceOrigin: workspace.origin,
        workspaceHost: workspace.host,
        ownerKey: ownerKey,
        kind: kind,
        displayName: item.displayName,
        detailLabel: item.detail,
        urlString: urlString,
        title: title,
        excerpt: excerpt,
        text: text,
        filename: filename,
        contentType: contentType,
        payloadFile: payloadFile,
        byteCount: byteCount,
        folderId: folderId,
        folderName: folderName,
        attachToArtifactId: attachTo,
        note: normalizedNote,
        fingerprint: fingerprint,
        createdAt: now
      )

      entries.append(entry)
      do {
        try saveEntries(entries)
      } catch {
        if let payloadFile {
          try? FileManager.default.removeItem(at: payloadsURL.appendingPathComponent(payloadFile))
        }
        throw error
      }
      return entry
    }
  }

  public func items(forOrigin origin: String? = nil) -> [QueuedShare] {
    let entries = (try? withFileLock { try loadEntriesStrict() }) ?? []
    guard let origin else { return entries }
    return entries.filter { $0.workspaceOrigin == origin }
  }

  public func count(forOrigin origin: String? = nil) -> Int {
    items(forOrigin: origin).count
  }

  public func loadItem(for entry: QueuedShare) -> SharedItem? {
    if case .loaded(let item) = loadItemStatus(for: entry) {
      return item
    }
    return nil
  }

  private enum LoadedItemStatus {
    case loaded(SharedItem)
    case missing
    case unreadable
  }

  private func loadItemStatus(for entry: QueuedShare) -> LoadedItemStatus {
    switch entry.kind {
    case .url:
      guard let urlString = entry.urlString, let url = URL(string: urlString) else { return .missing }
      return .loaded(.url(url, title: entry.title, excerpt: entry.excerpt))
    case .text:
      guard let text = entry.text else { return .missing }
      return .loaded(.text(text))
    case .file:
      guard let filename = entry.filename,
            let fileURL = validatedPayloadURL(for: entry) else { return .missing }
      do {
        let values = try fileURL.resourceValues(forKeys: [.isSymbolicLinkKey, .isRegularFileKey])
        if values.isSymbolicLink == true || values.isRegularFile == false {
          return .unreadable
        }
        let data = try Data(contentsOf: fileURL)
        guard !data.isEmpty else { return .missing }
        return .loaded(.file(
          data: data,
          filename: filename,
          contentType: entry.contentType ?? ShareComposer.contentType(for: filename)
        ))
      } catch {
        if Self.isNoSuchFileError(error) { return .missing }
        return .unreadable
      }
    }
  }

  public func remove(id: UUID) {
    _ = try? withFileLock {
      var entries = try loadEntriesStrict()
      if let idx = entries.firstIndex(where: { $0.id == id }) {
        let removed = entries.remove(at: idx)
        deletePayload(removed)
        try saveEntries(entries)
      }
      pruneOrphanedPayloads(keeping: entries)
    }
  }

  /// Remove all queued shares belonging to a workspace (used on sign-out or
  /// when a different interactive session replaces the stored credential).
  public func removeAll(forOrigin origin: String) {
    _ = try? withFileLock {
      let entries = try loadEntriesStrict()
      var kept: [QueuedShare] = []
      for entry in entries {
        if entry.workspaceOrigin == origin {
          deletePayload(entry)
        } else {
          kept.append(entry)
        }
      }
      if kept.count != entries.count {
        try saveEntries(kept)
      }
      pruneOrphanedPayloads(keeping: kept)
    }
  }

  // MARK: - Drain

  /// Upload queued shares for `workspace` in FIFO order. Coordinates across
  /// processes with a non-blocking drain lock so the Share Extension and main
  /// app never double-upload the same queued item.
  public func drain(
    for workspace: WorkspaceAddress,
    using api: any ShareUploading,
    ownerKey: String? = nil,
    includeFailed: Bool = false
  ) async -> OfflineShareDrainReport {
    guard !draining else {
      return OfflineShareDrainReport(remaining: count(forOrigin: workspace.origin))
    }
    guard let drainFD = tryAcquireNonBlockingLock(at: drainLockURL) else {
      return OfflineShareDrainReport(remaining: count(forOrigin: workspace.origin))
    }
    draining = true
    defer {
      draining = false
      releaseLock(drainFD)
    }

    var report = OfflineShareDrainReport()
    let snapshot: [QueuedShare]
    do {
      snapshot = try withFileLock {
        let entries = try loadEntriesStrict()
        pruneOrphanedPayloads(keeping: entries)
        return entries.filter { $0.workspaceOrigin == workspace.origin }
      }
    } catch {
      report.remaining = count(forOrigin: workspace.origin)
      return report
    }

    for entry in snapshot {
      if Task.isCancelled { break }
      if entry.status == .failed && !includeFailed { continue }
      if let ownerKey, let entryOwner = entry.ownerKey, entryOwner != ownerKey {
        remove(id: entry.id)
        report.removedMismatchedOwner.append(entry.id)
        continue
      }

      let status = loadItemStatus(for: entry)
      let sharedItem: SharedItem
      switch status {
      case .loaded(let loaded):
        sharedItem = loaded
      case .missing:
        remove(id: entry.id)
        continue
      case .unreadable:
        let message = "Couldn't read queued file on this device. Unlock your device and try again."
        report.failedErrors[entry.id] = message
        updateEntry(id: entry.id) { current in
          current.lastError = message
        }
        continue
      }

      do {
        let outcome = try await ShareService.save(
          sharedItem,
          to: entry.destination,
          note: entry.note,
          using: api
        )
        remove(id: entry.id)
        report.uploaded.append(entry.id)
        report.outcomes[entry.id] = outcome
        if let pendingNote = outcome.pendingNote {
          report.pendingNotes[entry.id] = pendingNote
        }
      } catch APIError.unauthorized {
        report.skippedUnauthorized.append(entry.id)
        break
      } catch let error where isDisconnected(error) {
        let message = "You're offline. Upload resumes when you reconnect."
        report.offlineIds.append(entry.id)
        updateEntry(id: entry.id) { current in
          // Do not burn retry attempts on transient connectivity drops.
          current.lastError = message
        }
        break
      } catch {
        let message = (error as? LocalizedError)?.errorDescription ?? "Couldn't upload this queued capture."
        report.failedErrors[entry.id] = message
        updateEntry(id: entry.id) { current in
          current.attempts += 1
          current.lastError = message
          if current.attempts >= Self.maxAttempts {
            current.status = .failed
          }
        }
      }
    }

    report.remaining = count(forOrigin: workspace.origin)
    return report
  }

  // MARK: - Fingerprint

  public static func fingerprint(
    item: SharedItem,
    origin: String,
    destination: ShareDestination,
    note: String?,
    ownerKey: String? = nil
  ) throws -> String {
    var hasher = SHA256()
    func feed(_ s: String) {
      hasher.update(data: Data(s.utf8))
      hasher.update(data: Data([0]))
    }

    feed(origin)
    feed(ownerKey ?? "")
    switch destination.mode {
    case .newArtifact(let folderId):
      feed("new")
      feed(folderId ?? "")
    case .attach(let parentId):
      feed("attach")
      feed(parentId)
    }
    feed(note ?? "")

    switch item {
    case .url(let url, let title, let excerpt):
      feed("url")
      feed(url.absoluteString)
      feed(title ?? "")
      feed(excerpt ?? "")
    case .text(let value):
      feed("text")
      feed(value)
    case .file(let data, let filename, let contentType):
      feed("file")
      feed(ShareComposer.sanitizeFilename(filename))
      feed(contentType)
      hasher.update(data: data)
    }

    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  // MARK: - Cross-Process Locking

  private func withFileLock<T>(_ body: () throws -> T) throws -> T {
    try ensureDirectories()
    let fd = open(lockURL.path, O_CREAT | O_RDWR, 0o600)
    guard fd >= 0 else {
      throw OfflineShareQueueError.unreadableQueue
    }
    defer {
      _ = flock(fd, LOCK_UN)
      _ = close(fd)
    }
    guard flock(fd, LOCK_EX) == 0 else {
      throw OfflineShareQueueError.unreadableQueue
    }
    return try body()
  }

  private func tryAcquireNonBlockingLock(at url: URL) -> Int32? {
    guard (try? ensureDirectories()) != nil else { return nil }
    let fd = open(url.path, O_CREAT | O_RDWR, 0o600)
    guard fd >= 0 else { return nil }
    if flock(fd, LOCK_EX | LOCK_NB) != 0 {
      _ = close(fd)
      return nil
    }
    return fd
  }

  private func releaseLock(_ fd: Int32) {
    _ = flock(fd, LOCK_UN)
    _ = close(fd)
  }

  // MARK: - Disk Helpers

  private static func isNoSuchFileError(_ error: Error) -> Bool {
    let nsError = error as NSError
    if nsError.domain == NSCocoaErrorDomain && nsError.code == NSFileReadNoSuchFileError {
      return true
    }
    if nsError.domain == NSPOSIXErrorDomain && nsError.code == Int(ENOENT) {
      return true
    }
    return false
  }

  private func loadEntriesStrict() throws -> [QueuedShare] {
    do {
      let data = try Data(contentsOf: indexURL)
      guard !data.isEmpty else { return [] }
      do {
        return try JSONDecoder().decode([QueuedShare].self, from: data)
      } catch {
        throw OfflineShareQueueError.unreadableQueue
      }
    } catch let error as OfflineShareQueueError {
      throw error
    } catch {
      if Self.isNoSuchFileError(error) { return [] }
      throw OfflineShareQueueError.unreadableQueue
    }
  }

  private func saveEntries(_ entries: [QueuedShare]) throws {
    try ensureDirectories()
    let data = try JSONEncoder().encode(entries)
    try writeAtomically(data, to: indexURL)
  }

  private func updateEntry(id: UUID, mutate: (inout QueuedShare) -> Void) {
    _ = try? withFileLock {
      var entries = try loadEntriesStrict()
      guard let idx = entries.firstIndex(where: { $0.id == id }) else { return }
      mutate(&entries[idx])
      try saveEntries(entries)
    }
  }

  private func validatedPayloadURL(for entry: QueuedShare) -> URL? {
    let expectedName = "\(entry.id.uuidString).bin"
    guard entry.payloadFile == expectedName else { return nil }
    let dirURL = payloadsURL.standardizedFileURL
    let candidate = dirURL.appendingPathComponent(expectedName).standardizedFileURL
    guard candidate.deletingLastPathComponent().path == dirURL.path else { return nil }
    return candidate
  }

  private func deletePayload(_ entry: QueuedShare) {
    guard let fileURL = validatedPayloadURL(for: entry) else { return }
    try? FileManager.default.removeItem(at: fileURL)
  }

  private func pruneOrphanedPayloads(keeping entries: [QueuedShare]) {
    let fm = FileManager.default
    let validNames = Set(entries.compactMap { entry -> String? in
      let expected = "\(entry.id.uuidString).bin"
      return entry.payloadFile == expected ? expected : nil
    })
    guard let contents = try? fm.contentsOfDirectory(
      at: payloadsURL,
      includingPropertiesForKeys: [.isSymbolicLinkKey, .isRegularFileKey],
      options: [.skipsHiddenFiles]
    ) else { return }
    for url in contents {
      let name = url.lastPathComponent
      guard name.hasSuffix(".bin"), !validNames.contains(name) else { continue }
      let stem = String(name.dropLast(4))
      guard UUID(uuidString: stem) != nil else { continue }
      let values = try? url.resourceValues(forKeys: [.isSymbolicLinkKey, .isRegularFileKey])
      if values?.isSymbolicLink == true { continue }
      try? fm.removeItem(at: url)
    }
  }

  private func ensureDirectories() throws {
    let fm = FileManager.default
    try fm.createDirectory(at: directory, withIntermediateDirectories: true)
    try fm.createDirectory(at: payloadsURL, withIntermediateDirectories: true)
    #if os(iOS)
    var dir = directory
    var resources = URLResourceValues()
    resources.isExcludedFromBackup = true
    try? dir.setResourceValues(resources)
    var pDir = payloadsURL
    try? pDir.setResourceValues(resources)
    #endif
  }

  private func writeAtomically(_ data: Data, to url: URL) throws {
    var options: Data.WritingOptions = [.atomic]
    #if os(iOS)
    options.insert(.completeFileProtectionUntilFirstUserAuthentication)
    #endif
    try data.write(to: url, options: options)
  }
}

/// Public connectivity helper so the Share Extension and app share the exact
/// same offline classification as `ReaderActions`.
public enum ShareNetwork {
  public static func isOffline(_ error: Error) -> Bool {
    isDisconnected(error)
  }
}
