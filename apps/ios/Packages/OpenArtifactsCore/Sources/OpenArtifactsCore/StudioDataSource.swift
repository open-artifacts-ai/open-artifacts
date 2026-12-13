import Foundation

/// What the Reader loads into its WKWebView.
public enum ReaderSource: Sendable, Equatable {
  /// A signed (or public) URL on the workspace's content origin.
  case url(URL)
  /// Inline HTML (demo mode and tests).
  case html(String)
}

/// Everything the Inbox, Library and Reader read and write. The live app uses
/// `APIClient`; screenshots and tests use `DemoDataSource`.
public protocol StudioDataSource: Sendable {
  func inbox() async throws -> InboxResponse
  func snoozeInboxItem(id: String) async throws
  func markInboxDone(ids: [String]) async throws

  func recentArtifacts(query: String?, format: String?) async throws -> ArtifactListPage
  func topFolders() async throws -> FolderListPage
  func folderChildren(id: String) async throws -> FolderChildren

  func artifact(id: String) async throws -> ArtifactSummary
  func readerSource(artifactId: String) async throws -> ReaderSource
  func comments(artifactId: String) async throws -> CommentList
  func answerAsk(artifactId: String, threadId: String, commentId: String, optionId: String) async throws
  func reply(artifactId: String, threadId: String, body: String) async throws
  func addNote(artifactId: String, body: String) async throws
}

extension APIClient: StudioDataSource {
  public func inbox() async throws -> InboxResponse {
    // Filter before pagination so completed rows cannot crowd out unread ones.
    try await inbox(cursor: nil, unreadOnly: true)
  }

  public func snoozeInboxItem(id: String) async throws {
    try await snoozeInboxItem(id: id, until: "hour")
  }

  public func markInboxDone(ids: [String]) async throws {
    try await markInboxRead(ids: ids)
  }

  public func recentArtifacts(query: String?, format: String?) async throws -> ArtifactListPage {
    try await artifacts(cursor: nil, limit: 40, query: query, format: format)
  }

  public func topFolders() async throws -> FolderListPage {
    try await folders(cursor: nil)
  }

  public func folderChildren(id: String) async throws -> FolderChildren {
    try await folderChildren(id: id, cursor: nil)
  }

  public func readerSource(artifactId: String) async throws -> ReaderSource {
    let minted = try await contentURL(artifactId: artifactId, version: nil)
    guard let url = URL(string: minted.url), url.scheme == "https" else {
      throw APIError.networkError("Invalid content URL")
    }
    return .url(url)
  }
}
