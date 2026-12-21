import Foundation

/// A workspace may support the new Library and Agents while its Inbox still
/// uses the pre-search API. Missing flags (including older /me) fail closed.
public struct StudioFeatures: Equatable, Sendable {
  public let readerActions: Bool
  public let libraryActions: Bool
  public let inboxSkeleton: Bool
  public let folders: Bool
  public let pins: Bool
  public let relink: Bool
  public let pdfExport: Bool
  public let nativeTriage: Bool
  public let inboxSearch: Bool
  public let folderLinks: Bool
  public let libraryFormats: [LibraryFormat]

  public init(flags: [String: Bool]? = nil) {
    nativeTriage = flags?["mobile.native_triage"] == true
    inboxSearch = nativeTriage && flags?["inbox.search_v2"] == true
    let actions = flags?["mobile.native_actions"] == true
    readerActions = actions && flags?["mobile.native_comments"] == true
    libraryActions = actions && nativeTriage
    inboxSkeleton = libraryActions && inboxSearch
    folders = flags?["folders.enabled"] == true
    pins = readerActions && flags?["library.pins"] == true
    relink = readerActions && flags?["artifacts.relink_agent"] == true
    pdfExport = readerActions
    folderLinks = nativeTriage && flags?["folders.enabled"] == true && flags?["folders.project_links"] == true
    // Both list endpoints 404 for these two filters while their format
    // is disabled. Offer the same choices as the dashboard.
    libraryFormats = nativeTriage ? LibraryFormat.allCases.filter { format in
      switch format {
      case .slides: flags?["slides.enabled"] == true
      case .design: flags?["design.enabled"] == true
      default: true
      }
    } : []
  }
}

struct InboxSearchPage: Decodable, Sendable {
  let items: [InboxItem]
  let total: Int
  let page: Int
  let hasMore: Bool
}

public struct SavedSearch: Identifiable, Decodable, Sendable, Equatable {
  public let id: String
  public let name: String
  public let query: String
  let updatedAt: String
}

public enum InboxAction: Equatable, Sendable {
  case snooze(Date), wake, done, withdraw

  var name: String {
    switch self {
    case .snooze: "snooze"
    case .wake: "unsnooze"
    case .done: "done"
    case .withdraw: "withdraw"
    }
  }
}

extension InboxItem {
  public var isPending: Bool {
    level == .needsYou && ["ask", "request", "role"].contains(kind) && decision?.status != "decided"
  }
  public var canSnooze: Bool { isPending && kind != "role" && snoozed != true }
  public var canMarkDone: Bool {
    level == .update && !["ask", "request", "role", "machine_update"].contains(kind)
      && doneAt == nil && decision == nil
  }
  public var isOwnOpenAsk: Bool {
    guard kind == "ask", let target = withdrawTarget, canWithdraw == true, actor?.me == true,
          artifact != nil, let decision, decision.status == "open", decision.answer == nil else { return false }
    return target.threadId == decision.threadId && target.commentId == decision.commentId
      && id == "ask:" + target.commentId && !target.threadId.isEmpty && !target.commentId.isEmpty
  }
  public var commentLink: CommentLink? {
    guard let artifact, let path = URLComponents(string: href),
          path.path == "/a/" + artifact.id, path.scheme == nil, path.host == nil else { return nil }
    let thread = decision?.threadId ?? Presentation.threadId(fromHref: href)
    let comment = decision?.commentId ?? path.queryItems?.first(where: { $0.name == "comment" })?.value
    guard thread != nil || comment != nil, [thread, comment].compactMap({ $0 }).allSatisfy(WorkspaceLink.isID)
    else { return nil }
    return CommentLink(threadId: thread, commentId: comment)
  }
}

extension APIClient {
  func searchInbox(query: String, scope: String, order: InboxFilters.Order = .newest,
                   page: Int = 1, limit: Int = 50) async throws -> InboxSearchPage {
    let result: InboxSearchPage = try await get("/api/v1/inbox/search", queryItems: [
      URLQueryItem(name: "q", value: query),
      URLQueryItem(name: "scope", value: scope),
      URLQueryItem(name: "sort", value: order.rawValue.lowercased()),
      // Project/agent headings group the flat result on the phone. The
      // desktop stale drawer must not change newest/oldest ordering.
      URLQueryItem(name: "group", value: "date"),
      URLQueryItem(name: "splitLiveAway", value: "false"),
      URLQueryItem(name: "page", value: String(page)),
      URLQueryItem(name: "limit", value: String(limit)),
    ])
    guard result.page == page else { throw APIError.decodingError("Unexpected inbox page") }
    return result
  }

  /// The server caps open Needs you at 200. Collect every page before
  /// computing an agent's pending count or listing the user's own asks.
  func openAsks(own: Bool) async throws -> [InboxItem] {
    var page = 1
    var items = [InboxItem]()
    var seen = Set<String>()
    repeat {
      let result = try await searchInbox(query: own ? "type:ask from:me" : "type:ask from:agent",
                                         scope: "needs_you", page: page, limit: 100)
      let new = result.items.filter { seen.insert($0.id).inserted }
      items += new.filter { $0.kind == "ask" && $0.isPending && $0.snoozed != true && (!own || $0.isOwnOpenAsk) }
      if !result.hasMore || new.isEmpty { break }
      page += 1
    } while page <= 100
    return items
  }

  func savedSearches() async throws -> [SavedSearch] {
    struct Response: Decodable { let filters: [SavedSearch] }
    let result: Response = try await get("/api/v1/me/inbox/filters")
    return result.filters
  }

  func saveSearch(name: String, query: String) async throws -> SavedSearch {
    let (data, _) = try await authenticatedRequest(path: "/api/v1/me/inbox/filters", method: "POST",
                                                   body: Self.json(["name": name, "query": query]))
    return try Self.decode(SavedSearch.self, data)
  }

  func renameSearch(id: String, name: String) async throws -> SavedSearch {
    let (data, _) = try await authenticatedRequest(
      path: "/api/v1/me/inbox/filters/\(try Self.pathSegment(id))",
      method: "PATCH",
      body: Self.json(["name": name])
    )
    return try Self.decode(SavedSearch.self, data)
  }

  func deleteSearch(id: String) async throws {
    _ = try await authenticatedRequest(
      path: "/api/v1/me/inbox/filters/\(try Self.pathSegment(id))",
      method: "DELETE"
    )
  }

  /// Never trust a stale row or a truncated search excerpt for confirmation.
  func ownAsk(_ item: InboxItem) async throws -> CommentAsk {
    guard item.isOwnOpenAsk, let artifact = item.artifact, let target = item.withdrawTarget else {
      throw APIError.forbidden
    }
    let list = try await comments(artifactId: artifact.id)
    guard let thread = list.threads.first(where: { $0.id == target.threadId && $0.status == "open" }),
          let comment = thread.comments.first(where: { $0.id == target.commentId }),
          comment.author.me == true, let ask = comment.ask, ask.isOpen else { throw APIError.serverError(409) }
    return ask
  }

  func triage(_ item: InboxItem, action: InboxAction, now: Date = .now,
              timeZone: TimeZone = .current) async throws {
    var body: [String: Any] = ["action": action.name, "itemIds": [item.id]]
    switch action {
    case .withdraw:
      guard item.isOwnOpenAsk, let page = item.artifact, let target = item.withdrawTarget else {
        throw APIError.forbidden
      }
      let path = "/api/v1/artifacts/\(try Self.pathSegment(page.id))/comments/"
        + "\(try Self.pathSegment(target.threadId))/comments/\(try Self.pathSegment(target.commentId))/withdraw"
      let (data, _) = try await authenticatedRequest(path: path, method: "POST", body: Self.json([:]))
      let comment = try Self.decode(Comment.self, data)
      guard comment.id == target.commentId, comment.ask?.withdrawn != nil else { throw APIError.serverError(409) }
      return
    case .snooze(let until):
      guard item.canSnooze, until > now, until <= SnoozePreset.latest(from: now) else { throw APIError.forbidden }
      body["until"] = until.ISO8601Format()
      body["timeZone"] = timeZone.identifier
    case .wake:
      guard item.isPending, item.snoozed == true, item.kind != "role" else { throw APIError.forbidden }
    case .done:
      guard item.canMarkDone else { throw APIError.forbidden }
    }
    struct Result: Decodable {
      let ok: Bool
      let action: String
      let updated: Int
      let skipped: Int
      let updatedIds: [String]?
    }
    let (data, _) = try await authenticatedRequest(path: "/api/v1/me/inbox/bulk", method: "POST",
                                                   body: Self.json(body))
    let result = try Self.decode(Result.self, data)
    guard result.ok, result.action == action.name, result.updated == 1, result.skipped == 0,
          result.updatedIds?.contains(item.id) != false else { throw APIError.serverError(409) }
  }
}
