import Foundation

/// What the Reader loads into its WKWebView.
public enum ReaderSource: Sendable, Equatable {
  /// The workspace's chromeless viewer owns the sandboxed artifact iframe.
  case viewer(ReaderPage)
  /// Inline HTML (demo mode and tests).
  case html(String)
}

/// The API uses a different cursor format for each order.
public enum ArtifactSort: String, CaseIterable, Sendable {
  case updated, created, title

  /// Immediate feedback while fetching the first server-sorted page.
  func ordered(_ items: [ArtifactSummary]) -> [ArtifactSummary] {
    items.sorted { lhs, rhs in
      switch self {
      case .updated: lhs.updatedAt > rhs.updatedAt
      case .created: lhs.createdAt > rhs.createdAt
      case .title: lhs.title.localizedCaseInsensitiveCompare(rhs.title) == .orderedAscending
      }
    }
  }
}

/// Everything the Inbox, Library and Reader read and write. The live app uses
/// `APIClient`; screenshots and tests use `DemoDataSource`.
public protocol StudioDataSource: Sendable {
  func inbox() async throws -> InboxResponse
  func snoozeInboxItem(id: String) async throws
  func markInboxDone(ids: [String]) async throws
  func markAllUpdatesRead() async throws

  func recentArtifacts(query: String?, format: String?, cursor: String?, sort: ArtifactSort) async throws -> ArtifactListPage
  func topFolders() async throws -> FolderListPage
  func folderChildren(id: String, cursor: String?, sort: ArtifactSort) async throws -> FolderChildren

  func artifact(id: String) async throws -> ArtifactSummary
  func readerSource(artifactId: String) async throws -> ReaderSource
  func comments(artifactId: String) async throws -> CommentList
  func answerAsk(artifactId: String, threadId: String, commentId: String, optionId: String) async throws
  func reply(artifactId: String, threadId: String, body: String) async throws
  func addNote(artifactId: String, body: String) async throws
  func addNote(artifactId: String, body: String, notifyPageAgent: Bool?) async throws
}

public extension StudioDataSource {
  func markAllUpdatesRead() async throws {}
  func addNote(artifactId: String, body: String, notifyPageAgent: Bool?) async throws {
    try await addNote(artifactId: artifactId, body: body)
  }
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

  public func recentArtifacts(query: String?, format: String?, cursor: String?, sort: ArtifactSort) async throws -> ArtifactListPage {
    try await artifacts(cursor: cursor, limit: 40, query: query, format: format, sort: sort)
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
