import CryptoKit
import Foundation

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
    }
  }
}

public struct OfflineShareDrainReport: Sendable, Equatable {
  public var uploaded: [UUID] = []
  public var pendingNotes: [UUID: ShareOutcome.PendingNote] = [:]
  public var skippedUnauthorized: [UUID] = []
  public var remaining: Int = 0

  public init(
    uploaded: [UUID] = [],
    pendingNotes: [UUID: ShareOutcome.PendingNote] = [:],
    skippedUnauthorized: [UUID] = [],
    remaining: Int = 0
  ) {
    self.uploaded = uploaded
    self.pendingNotes = pendingNotes
    self.skippedUnauthorized = skippedUnauthorized
    self.remaining = remaining
  }
}

/// Persistent offline share queue backed by the shared App Group container.
/// Uses atomic writes, content-hash deduplication, bounded item/byte limits,
/// and per-origin cleanup on sign-out so queued private items never leak.
public actor OfflineShareQueue {
  public static let maxItems = 25
  public static let maxTotalBytes = 50 * 1024 * 1024
  public static let maxAttempts = 5
  private static let indexFilename = "queue.json"
  private static let payloadsDirname = "payloads"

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

  private var indexURL: URL { directory.appendingPathComponent(indexFilename) }
  private var payloadsURL: URL { directory.appendingPathComponent(payloadsDirname, isDirectory: true) }

  // MARK: - Enqueue / Read / Remove

  /// Persist a share capture for later upload. If an identical capture is
  /// already queued for the same workspace and destination, returns the
  /// existing entry without writing a duplicate file.
  @discardableResult
  public func enqueue(
    _ item: SharedItem,
    workspace: WorkspaceAddress,
    destination: ShareDestination,
    folderName: String,
    note: String?,
    now: Date = Date()
  ) throws -> QueuedShare {
    let trimmedNote = note?.trimmingCharacters(in: .whitespacesAndNewlines)
    let normalizedNote = (trimmedNote?.isEmpty == false) ? trimmedNote : nil
    let fingerprint = try Self.fingerprint(
      item: item,
      origin: workspace.origin,
      destination: destination,
      note: normalizedNote
    )

    var entries = loadEntries()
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

  public func items(forOrigin origin: String? = nil) -> [QueuedShare] {
    let entries = loadEntries()
    guard let origin else { return entries }
    return entries.filter { $0.workspaceOrigin == origin }
  }

  public func count(forOrigin origin: String? = nil) -> Int {
    items(forOrigin: origin).count
  }

  public func loadItem(for entry: QueuedShare) -> SharedItem? {
    switch entry.kind {
    case .url:
      guard let urlString = entry.urlString, let url = URL(string: urlString) else { return nil }
      return .url(url, title: entry.title, excerpt: entry.excerpt)
    case .text:
      guard let text = entry.text else { return nil }
      return .text(text)
    case .file:
      guard let payloadFile = entry.payloadFile,
            let filename = entry.filename,
            !payloadFile.contains("/"),
            !payloadFile.contains("..") else { return nil }
      let fileURL = payloadsURL.appendingPathComponent(payloadFile)
      guard let data = try? Data(contentsOf: fileURL), !data.isEmpty else { return nil }
      return .file(
        data: data,
        filename: filename,
        contentType: entry.contentType ?? ShareComposer.contentType(for: filename)
      )
    }
  }

  public func remove(id: UUID) {
    var entries = loadEntries()
    if let idx = entries.firstIndex(where: { $0.id == id }) {
      let removed = entries.remove(at: idx)
      deletePayload(removed)
      try? saveEntries(entries)
    }
  }

  /// Remove all queued shares belonging to a workspace (used on sign-out).
  public func removeAll(forOrigin origin: String) {
    let entries = loadEntries()
    var kept: [QueuedShare] = []
    for entry in entries {
      if entry.workspaceOrigin == origin {
        deletePayload(entry)
      } else {
        kept.append(entry)
      }
    }
    if kept.count != entries.count {
      try? saveEntries(kept)
    }
  }

  // MARK: - Drain

  /// Upload queued shares for `workspace` in FIFO order. Stops early if
  /// connectivity drops so remaining entries stay queued cleanly.
  public func drain(
    for workspace: WorkspaceAddress,
    using api: any ShareUploading,
    includeFailed: Bool = false
  ) async -> OfflineShareDrainReport {
    guard !draining else {
      return OfflineShareDrainReport(remaining: count(forOrigin: workspace.origin))
    }
    draining = true
    defer { draining = false }

    var report = OfflineShareDrainReport()
    let snapshot = items(forOrigin: workspace.origin)

    for entry in snapshot {
      if entry.status == .failed && !includeFailed { continue }
      guard let sharedItem = loadItem(for: entry) else {
        remove(id: entry.id)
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
        if let pendingNote = outcome.pendingNote {
          report.pendingNotes[entry.id] = pendingNote
        }
      } catch APIError.unauthorized {
        report.skippedUnauthorized.append(entry.id)
        break
      } catch let error where isDisconnected(error) {
        updateEntry(id: entry.id) { current in
          current.attempts += 1
          current.lastError = "You're offline. Upload resumes when you reconnect."
        }
        break
      } catch {
        updateEntry(id: entry.id) { current in
          current.attempts += 1
          current.lastError = (error as? LocalizedError)?.errorDescription ?? "Couldn't upload this queued capture."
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
    note: String?
  ) throws -> String {
    var hasher = SHA256()
    func feed(_ s: String) {
      hasher.update(data: Data(s.utf8))
      hasher.update(data: Data([0]))
    }

    feed(origin)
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

  // MARK: - Disk Helpers

  private func loadEntries() -> [QueuedShare] {
    guard let data = try? Data(contentsOf: indexURL) else { return [] }
    return (try? JSONDecoder().decode([QueuedShare].self, from: data)) ?? []
  }

  private func saveEntries(_ entries: [QueuedShare]) throws {
    try ensureDirectories()
    let data = try JSONEncoder().encode(entries)
    try writeAtomically(data, to: indexURL)
  }

  private func updateEntry(id: UUID, mutate: (inout QueuedShare) -> Void) {
    var entries = loadEntries()
    guard let idx = entries.firstIndex(where: { $0.id == id }) else { return }
    mutate(&entries[idx])
    try? saveEntries(entries)
  }

  private func deletePayload(_ entry: QueuedShare) {
    guard let payloadFile = entry.payloadFile,
          !payloadFile.contains("/"),
          !payloadFile.contains("..") else { return }
    try? FileManager.default.removeItem(at: payloadsURL.appendingPathComponent(payloadFile))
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
    options.insert(.completeFileProtection)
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
