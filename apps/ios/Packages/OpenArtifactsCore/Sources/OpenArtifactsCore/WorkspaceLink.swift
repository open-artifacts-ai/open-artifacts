import Foundation

/// Only typed destinations cross into the app. A link never supplies a web view URL.
public struct WorkspaceNavigation: Sendable {
  public enum Destination: Equatable, Sendable {
    case inbox
    case folder(Folder)
    case reader(ArtifactSummary, CommentLink?)
  }

  public let workspace: Workspace
  public let destination: Destination
}

public enum WorkspaceLinkError: Error, Equatable {
  case invalid, unknownWorkspace, signedOut
}

public struct CommentLink: Sendable, Hashable {
  public let threadId: String?
  public let commentId: String?

  public init(threadId: String?, commentId: String? = nil) {
    self.threadId = threadId
    self.commentId = commentId
  }

  /// A comment-only link can find its thread. When both IDs are supplied
  /// they must refer to the same conversation on this page.
  public func thread(in threads: [CommentThread]) -> CommentThread? {
    threads.first { thread in
      if let threadId, thread.id != threadId { return false }
      if let commentId { return thread.comments.contains { $0.id == commentId } }
      return threadId != nil
    }
  }
}

struct WorkspaceLink {
  enum Path: Equatable {
    case inbox, folder(String), artifact(String), slug(handle: String, slug: String)
  }

  let address: WorkspaceAddress
  let path: Path
  let comment: CommentLink?

  init(_ input: String, allowDevHTTP: Bool = false) throws {
    let invalid = WorkspaceLinkError.invalid
    // Unwrap exactly once. Reject additional parameters and fragments on
    // the envelope, including attempts to smuggle in a second target.
    let raw: String
    if let match = input.wholeMatch(of: #/(?i:open-artifacts://open)/?\?url=([^&#]+)/#) {
      guard let decoded = match.1.removingPercentEncoding else { throw invalid }
      raw = decoded
    } else {
      raw = input
    }
    guard !raw.contains("\\"),
          !raw.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
          let parts = URLComponents(string: raw, encodingInvalidCharacters: false),
          let scheme = parts.scheme?.lowercased(), scheme == "https" || scheme == "http",
          parts.user == nil, parts.password == nil,
          let host = parts.percentEncodedHost?.lowercased(), !host.contains("%"),
          parts.port.map({ (1...65535).contains($0) }) ?? true
    else { throw invalid }
    let origin = "\(scheme)://\(host)" + (parts.port.map { ":\($0)" } ?? "")
    guard raw.lowercased().hasPrefix(origin + "/"),
          let address = try? WorkspaceAddress(raw: origin, allowInsecureLocalhost: allowDevHTTP)
    else { throw invalid }
    self.address = address

    // Inspect the encoded path before normalization can erase dot segments.
    // Decode each component once, then require the server's route vocabulary.
    var segments = parts.percentEncodedPath.dropFirst().split(separator: "/", omittingEmptySubsequences: false)
    if segments.last == "" { segments.removeLast() }
    let fields = try segments.map { segment in
      guard let field = segment.removingPercentEncoding, !field.isEmpty else { throw invalid }
      return field
    }
    guard let first = fields.first else { throw invalid }
    if first == "inbox", fields.dropFirst().allSatisfy(Self.isID) {
      path = .inbox
    } else if first == "a", fields.count == 2 || (fields.count == 3 && fields[2] == "full"),
              Self.isID(fields[1]) {
      path = .artifact(fields[1])
    } else if (first == "folders" || first == "f"), fields.count == 2, Self.isID(fields[1]) {
      path = .folder(fields[1])
    } else if fields.count == 2, !first.contains(".."),
              first.wholeMatch(of: /@[a-zA-Z0-9._-]{2,30}/) != nil,
              fields[1].utf8.count <= 64,
              fields[1].wholeMatch(of: /[a-zA-Z0-9]+(?:-[a-zA-Z0-9]+)*/) != nil {
      path = .slug(handle: String(first.dropFirst()), slug: fields[1])
    } else {
      throw invalid
    }

    var ids: [String: String] = [:]
    for item in parts.queryItems ?? [] where item.name == "thread" || item.name == "comment" {
      guard ids[item.name] == nil, let value = item.value, Self.isID(value) else { throw invalid }
      ids[item.name] = value
    }
    comment = ids.isEmpty ? nil : CommentLink(threadId: ids["thread"], commentId: ids["comment"])
  }

  static func isID(_ value: String) -> Bool {
    value.wholeMatch(of: /[A-Za-z0-9_-]{1,128}/) != nil
  }

  func matches(_ workspace: Workspace) -> Bool {
    guard let saved = URL(string: workspace.address.origin), let requested = URL(string: address.origin),
          saved.scheme == requested.scheme, saved.host == requested.host else { return false }
    let defaultPort = saved.scheme == "https" ? 443 : 80
    return (saved.port ?? defaultPort) == (requested.port ?? defaultPort)
  }
}

extension APIClient {
  func resolve(_ link: WorkspaceLink) async throws -> WorkspaceNavigation.Destination {
    let id: String
    switch link.path {
    case .inbox:
      return .inbox
    case .folder(let folderId):
      let (data, _) = try await authenticatedRequest(path: "/api/v1/folders/\(folderId)", method: "GET")
      let folder = try Self.decode(Folder.self, data)
      guard folder.id == folderId else { throw APIError.notFound }
      return .folder(folder)
    case .artifact(let artifactId):
      id = artifactId
    case .slug(let handle, let slug):
      // Old handles and slugs resolve server-side under the caller's access.
      // Ignore redirect paths and URLs in the response.
      struct Resolved: Decodable { let id: String }
      let (data, _) = try await authenticatedRequest(
        path: "/api/v1/resolve-slug/\(handle)/\(slug)", method: "GET"
      )
      id = try Self.decode(Resolved.self, data).id
      guard WorkspaceLink.isID(id) else { throw APIError.notFound }
    }
    let page = try await artifact(id: id)
    guard page.id == id, page.deletedAt == nil else { throw APIError.notFound }
    return .reader(page, link.comment)
  }
}
