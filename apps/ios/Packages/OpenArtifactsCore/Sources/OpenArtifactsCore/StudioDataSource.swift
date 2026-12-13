import Foundation

/// What the Reader loads into its WKWebView.
public enum ReaderSource: Sendable, Equatable {
  /// The workspace's chromeless viewer owns the sandboxed artifact iframe.
  case viewer(ReaderPage)
  /// Inline HTML (demo mode and tests).
  case html(String)
}

/// Everything the Inbox, Library and Reader read and write. The live app uses
/// `APIClient`; screenshots and tests use `DemoDataSource`.
public protocol StudioDataSource: Sendable {
  func inbox() async throws -> InboxResponse
  func snoozeInboxItem(id: String) async throws
  func markInboxDone(ids: [String]) async throws

  func recentArtifacts(query: String?, format: String?, cursor: String?) async throws -> ArtifactListPage
  func topFolders() async throws -> FolderListPage
  func folderChildren(id: String, cursor: String?) async throws -> FolderChildren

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

  public func recentArtifacts(query: String?, format: String?, cursor: String?) async throws -> ArtifactListPage {
    try await artifacts(cursor: cursor, limit: 40, query: query, format: format)
  }

  public func topFolders() async throws -> FolderListPage {
    // Search matches folder names locally across the entire top-level strip.
    var cursor: String?
    var visited = Set<String>()
    var seen = Set<String>()
    var result: [Folder] = []
    do {
      repeat {
        try Task.checkCancellation()
        let page = try await folders(cursor: cursor)
        result += page.items.filter { seen.insert($0.id).inserted }
        cursor = page.nextCursor
      } while cursor.map({ visited.insert($0).inserted }) == true
    } catch APIError.notFound where cursor == nil {
      // The folders flag is off. Recent artifacts remain available.
      return FolderListPage(items: [], nextCursor: nil)
    }
    return FolderListPage(items: result, nextCursor: nil)
  }
}
