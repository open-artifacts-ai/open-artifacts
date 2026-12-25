import Foundation

/// Something another app shared into Open Artifacts.
public enum SharedItem: Sendable, Equatable {
  /// A Safari or app link, with the page title and optional selected text when the host gave them.
  case url(URL, title: String?, excerpt: String? = nil)
  /// Selected or copied text (Markdown renders as-is).
  case text(String)
  /// A file: image, PDF, Markdown, HTML or plain text.
  case file(data: Data, filename: String, contentType: String)

  /// "Q4-Vendor-Contract.pdf", "openartifacts.com", "Shared note".
  public var displayName: String {
    switch self {
    case .url(let url, let title, _): title?.nonEmpty ?? url.host ?? url.absoluteString
    case .text(let text): ShareComposer.title(fromText: text)
    case .file(_, let name, _): name
    }
  }

  /// `detail` with the app the item came from, when it is known:
  /// "PDF Document · 1.4 MB · From Mail". iOS does not tell a share
  /// extension its host app, so today only a caller that really knows the
  /// source passes one.
  public func detail(source: String?) -> String {
    guard let source = source?.nonEmpty else { return detail }
    return "\(detail) · From \(source)"
  }

  /// "PDF Document · 1.4 MB", "Link · openartifacts.com", "Text · 42 words".
  public var detail: String {
    switch self {
    case .url(let url, _, let excerpt):
      let host = url.host ?? url.absoluteString
      if let excerpt = excerpt?.nonEmpty {
        let preview = excerpt.count > 72 ? String(excerpt.prefix(71)) + "\u{2026}" : excerpt
        return "\(host) · \u{201C}\(preview)\u{201D}"
      }
      return "Link · \(host)"
    case .text(let text):
      let words = text.split { $0.isWhitespace || $0.isNewline }.count
      return "Text · \(words) \(words == 1 ? "word" : "words")"
    case .file(let data, let name, _):
      return "\(ShareComposer.kindLabel(filename: name)) · \(ShareComposer.byteLabel(data.count))"
    }
  }
}

/// Where a share goes.
public struct ShareDestination: Sendable, Equatable {
  public enum Mode: Sendable, Equatable {
    /// A new private artifact, optionally in a folder.
    case newArtifact(folderId: String?)
    /// An attachment on an existing page (#4363).
    case attach(toArtifactId: String)
  }

  public var mode: Mode

  public init(mode: Mode) {
    self.mode = mode
  }
}

public struct ShareOutcome: Sendable, Equatable {
  public let artifactId: String
  public let title: String
  public let url: String
  public let pendingNote: PendingNote?

  /// The published file is final. Retain only the text and original comment
  /// target for recovery, including when that target is the parent page.
  public struct PendingNote: Sendable, Equatable {
    public let targetId: String
    public let text: String

    public init(targetId: String, text: String) {
      self.targetId = targetId
      self.text = text
    }
  }

  public func retryNote(using api: any ShareUploading) async throws -> ShareOutcome {
    guard let pendingNote else { return self }
    try await api.addNote(artifactId: pendingNote.targetId, body: pendingNote.text)
    return ShareOutcome(artifactId: artifactId, title: title, url: url)
  }

  public init(artifactId: String, title: String, url: String, pendingNote: PendingNote? = nil) {
    self.pendingNote = pendingNote
    self.artifactId = artifactId
    self.title = title
    self.url = url
  }
}

public enum ShareError: Error, Equatable, LocalizedError {
  case empty
  case tooLarge(limitMB: Int)
  case unsupported(String)

  public var errorDescription: String? {
    switch self {
    case .empty: "There's nothing to save."
    case .tooLarge(let mb): "This file is over \(mb) MB, the most one upload can hold."
    case .unsupported(let kind): "Open Artifacts can't save \(kind) files yet."
    }
  }
}

/// Pure rules that turn a shared item into a publish (and, for binary files
/// or attachments, an upload first).
public enum ShareComposer {
  /// Upload size cap (the server measures up to 25 MB at PUT).
  public static let maxUploadBytes = 25 * 1024 * 1024
  /// Text kept inline in the publish body; anything bigger goes through an upload.
  public static let maxInlineTextBytes = 100 * 1024

  public enum Plan: Sendable, Equatable {
    case inline(PublishRequest)
    /// Upload `data` as `path`, then publish `request` with the reserved id and
    /// `files[path] = uploadId`.
    case upload(path: String, contentType: String, data: Data, attachTo: String?, label: String?, request: PublishRequest)
  }

  public static func plan(_ item: SharedItem, destination: ShareDestination) throws -> Plan {
    let file = try normalizedFile(item)
    let format = formatFor(filename: file.filename)
    guard let format else { throw ShareError.unsupported(ext(file.filename).uppercased()) }
    guard !file.data.isEmpty else { throw ShareError.empty }
    guard file.data.count <= maxUploadBytes else { throw ShareError.tooLarge(limitMB: maxUploadBytes / 1024 / 1024) }

    let title = file.title
    var request = PublishRequest(
      title: title, format: format, visibility: "private", message: "Shared from iPhone"
    )
    var attachTo: String?
    switch destination.mode {
    case .newArtifact(let folderId): request.folderId = folderId
    case .attach(let parent): attachTo = parent
    }

    let isText = ["markdown", "html", "code"].contains(format)
    if attachTo == nil, isText, file.data.count <= maxInlineTextBytes,
       let text = String(data: file.data, encoding: .utf8) {
      request.content = text
      return .inline(request)
    }
    request.entry = file.filename
    return .upload(
      path: file.filename, contentType: file.contentType, data: file.data,
      attachTo: attachTo, label: attachTo == nil ? nil : title, request: request
    )
  }

  struct NormalizedFile {
    let data: Data
    let filename: String
    let contentType: String
    let title: String
  }

  static func normalizedFile(_ item: SharedItem) throws -> NormalizedFile {
    switch item {
    case .url(let url, let pageTitle, let excerpt):
      guard let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http" else {
        throw ShareError.unsupported("\(url.scheme ?? "this") link")
      }
      let title = pageTitle?.nonEmpty ?? url.host ?? "Shared link"
      var md = "# \(escapeHeading(title))\n\n<\(url.absoluteString)>\n"
      if let excerpt = excerpt?.nonEmpty {
        let quoted = excerpt
          .split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
          .map { "> \($0)" }
          .joined(separator: "\n")
        md += "\n\(quoted)\n"
      }
      return NormalizedFile(
        data: Data(md.utf8), filename: slug(title) + ".md", contentType: "text/markdown", title: String(title.prefix(200))
      )
    case .text(let text):
      let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else { throw ShareError.empty }
      let title = title(fromText: trimmed)
      return NormalizedFile(
        data: Data((trimmed + "\n").utf8), filename: slug(title) + ".md", contentType: "text/markdown", title: title
      )
    case .file(let data, let name, let type):
      let clean = sanitizeFilename(name)
      let stem = (clean as NSString).deletingPathExtension
      return NormalizedFile(
        data: data, filename: clean, contentType: type.isEmpty ? contentType(for: clean) : type,
        title: String((stem.isEmpty ? clean : stem).prefix(200))
      )
    }
  }

  /// The first line, without Markdown heading marks, at most 80 characters.
  public static func title(fromText text: String) -> String {
    let first = text.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
    var line = first.trimmingCharacters(in: .whitespaces)
    while line.hasPrefix("#") { line.removeFirst() }
    line = line.trimmingCharacters(in: .whitespaces)
    if line.isEmpty { return "Shared note" }
    return line.count > 80 ? String(line.prefix(79)) + "\u{2026}" : line
  }

  public static func formatFor(filename: String) -> String? {
    switch ext(filename) {
    case "md", "markdown", "mdx", "txt": "markdown"
    case "html", "htm": "html"
    case "pdf": "pdf"
    case "png", "jpg", "jpeg", "gif", "webp", "svg": "image"
    default: nil
    }
  }

  public static func contentType(for filename: String) -> String {
    switch ext(filename) {
    case "md", "markdown", "mdx": "text/markdown"
    case "txt": "text/plain"
    case "html", "htm": "text/html"
    case "pdf": "application/pdf"
    case "png": "image/png"
    case "jpg", "jpeg": "image/jpeg"
    case "gif": "image/gif"
    case "webp": "image/webp"
    case "svg": "image/svg+xml"
    default: "application/octet-stream"
    }
  }

  public static func kindLabel(filename: String) -> String {
    switch ext(filename) {
    case "pdf": "PDF Document"
    case "png", "jpg", "jpeg", "gif", "webp", "heic", "svg": "Image"
    case "md", "markdown", "mdx": "Markdown"
    case "html", "htm": "HTML"
    case "txt": "Text"
    default: "File"
    }
  }

  /// "980 KB", "1.4 MB".
  public static func byteLabel(_ bytes: Int) -> String {
    if bytes < 1024 * 1024 {
      return "\(max(1, Int((Double(bytes) / 1024).rounded()))) KB"
    }
    return String(format: "%.1f MB", Double(bytes) / 1024 / 1024)
  }

  static func ext(_ name: String) -> String { (name as NSString).pathExtension.lowercased() }

  /// A file name from a provider's suggested name and the type's extension,
  /// without doubling it ("Contract.pdf" + "pdf" is "Contract.pdf";
  /// "IMG_1234.HEIC" + "jpg" is "IMG_1234.jpg"). No extension keeps the name.
  public static func filename(suggested: String?, ext newExt: String?, fallback: String) -> String {
    let raw = suggested?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !raw.isEmpty else { return fallback }
    guard let newExt, !newExt.isEmpty else { return raw }
    var stem = (raw as NSString).deletingPathExtension
    while stem.hasSuffix(".") { stem.removeLast() }
    return (stem.isEmpty ? fallback : stem + "." + newExt)
  }

  /// Refuse a file before reading it into the extension's small memory budget.
  public static func checkSize(_ bytes: Int?) throws {
    if let bytes, bytes > maxUploadBytes {
      throw ShareError.tooLarge(limitMB: maxUploadBytes / 1024 / 1024)
    }
  }

  /// A safe single path segment: no slashes, no leading dots, at most 120 characters.
  static func sanitizeFilename(_ raw: String) -> String {
    let base = (raw as NSString).lastPathComponent
    var cleaned = base.map { ch -> Character in
      ch.isLetter || ch.isNumber || "-_. ".contains(ch) ? ch : "-"
    }.reduce(into: "") { $0.append($1) }
    while cleaned.hasPrefix(".") { cleaned.removeFirst() }
    cleaned = cleaned.trimmingCharacters(in: .whitespaces)
    if cleaned.isEmpty { cleaned = "shared" }
    if cleaned.count > 120 {
      let e = ext(cleaned)
      cleaned = String(cleaned.prefix(110)) + (e.isEmpty ? "" : ".\(e)")
    }
    return cleaned
  }

  static func slug(_ title: String) -> String {
    let lowered = title.lowercased().map { $0.isLetter || $0.isNumber ? $0 : "-" }
    let collapsed = String(lowered).split(separator: "-").joined(separator: "-")
    return collapsed.isEmpty ? "shared" : String(collapsed.prefix(60))
  }

  static func escapeHeading(_ s: String) -> String {
    s.replacingOccurrences(of: "\n", with: " ")
  }
}

/// What the Share Extension calls.
public protocol ShareUploading: Sendable {
  func publish(_ request: PublishRequest) async throws -> PublishResult
  func createUpload(path: String, size: Int, contentType: String, attachTo: String?, label: String?) async throws -> UploadCreated
  func putUpload(url: String, data: Data, contentType: String) async throws
  func addNote(artifactId: String, body: String) async throws
}

extension APIClient: ShareUploading {
  public func createUpload(
    path: String, size: Int, contentType: String, attachTo: String?, label: String?
  ) async throws -> UploadCreated {
    var payload: [String: Any] = ["path": path, "size": size, "contentType": contentType]
    if let attachTo { payload["attachTo"] = attachTo }
    if let label { payload["label"] = String(label.prefix(200)) }
    let (data, _) = try await authenticatedRequest(path: "/api/v1/uploads", method: "POST", body: try Self.json(payload))
    return try Self.decode(UploadCreated.self, data)
  }
}

public enum ShareService {
  /// Save a shared item; an optional note starts a comment thread (never posted when blank).
  public static func save(
    _ item: SharedItem, to destination: ShareDestination, note: String?, using api: any ShareUploading
  ) async throws -> ShareOutcome {
    let plan = try ShareComposer.plan(item, destination: destination)
    let result: PublishResult
    switch plan {
    case .inline(let request):
      result = try await api.publish(request)
    case .upload(let path, let type, let data, let attachTo, let label, var request):
      let upload = try await api.createUpload(
        path: path, size: data.count, contentType: type, attachTo: attachTo, label: label
      )
      try await api.putUpload(url: upload.url, data: data, contentType: type)
      request.id = upload.artifactId
      request.files = [path: .upload(upload.uploadId)]
      if attachTo != nil { request.folderId = nil }
      result = try await api.publish(request)
    }
    var pendingNote: ShareOutcome.PendingNote?
    if let note, !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      // On an attachment the note goes on the page people read, not the child.
      let noteTarget: String
      switch destination.mode {
      case .attach(let parent): noteTarget = parent
      case .newArtifact: noteTarget = result.id
      }
      do {
        try await api.addNote(artifactId: noteTarget, body: note)
      } catch {
        pendingNote = .init(targetId: noteTarget, text: note)
      }
    }
    return ShareOutcome(
      artifactId: result.id, title: result.title ?? item.displayName, url: result.url, pendingNote: pendingNote
    )
  }
}

extension String {
  var nonEmpty: String? {
    let t = trimmingCharacters(in: .whitespacesAndNewlines)
    return t.isEmpty ? nil : t
  }
}
