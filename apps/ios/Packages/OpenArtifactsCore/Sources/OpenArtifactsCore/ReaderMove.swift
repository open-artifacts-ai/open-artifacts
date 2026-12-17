import Foundation
import Observation

/// Same counts and wording as the web move preview. Names of people affected
/// by a change in inherited access never enter this model.
struct AccessPreview: Decodable, Sendable {
  struct Effect: Decodable, Sendable {
    let people, pages: Int
    let folders: Int?
    let role, from, to: ReaderRole?
    var scope: String {
      let parts = [(folders ?? 0, "folder"), (pages, "page")].compactMap { count, noun in
        count > 0 ? plural(count, noun) : nil
      }
      return parts.isEmpty ? "this item" : parts.joined(separator: " and ")
    }
    var who: String { people == 1 ? "1 person" : "\(people) people" }
  }
  struct Links: Decodable, Sendable { let lost: Bool; let pages: Int }
  struct Comments: Decodable, Sendable { let gained, lost: Effect }
  let preview: Bool
  let confirmToken, expiresAt: String
  let gains, roleChanges: [Effect]
  let losses, trashedOpens: Effect
  let publicLinksLost: Links
  let commentReadChanges: Comments?
  let guestReactivated, overBound: Bool?

  private static func plural(_ count: Int, _ noun: String) -> String {
    "\(count) \(noun)" + (count == 1 ? "" : "s")
  }

  func lines() throws -> [String] {
    guard preview, !confirmToken.isEmpty, overBound != true else { throw APIError.forbidden }
    var lines = [String]()
    for row in gains where row.people > 0 {
      guard let role = row.role else { throw APIError.forbidden }
      lines.append("\(row.who) will gain \(role.rawValue.capitalized) access to \(row.scope).")
    }
    for row in roleChanges where row.people > 0 {
      guard let from = row.from, let to = row.to else { throw APIError.forbidden }
      lines.append("\(row.who) will change from \(from.rawValue.capitalized) to \(to.rawValue.capitalized) on \(row.scope).")
    }
    if let changes = commentReadChanges {
      for (row, verb) in [(changes.gained, "gain"), (changes.lost, "lose")] where row.people > 0 {
        lines.append("\(row.who) will \(verb) comment read access on \(Self.plural(row.pages, "page")).")
      }
    }
    if losses.people > 0 {
      lines.append("\(losses.who) will lose access to \(losses.scope).")
    }
    if trashedOpens.people > 0 {
      lines.append("\(trashedOpens.who) would also gain access to \(trashedOpens.scope) currently in Trash if restored.")
    }
    if publicLinksLost.lost {
      lines.append("Public links will stop working on \(Self.plural(publicLinksLost.pages, "page")).")
    }
    if guestReactivated == true { lines.append("A lapsed guest account will be reactivated.") }
    return lines.isEmpty ? ["No access changes."] : lines
  }
}

extension APIClient {
  func destinationFolders(space: String?, parent: String?) async throws -> [Folder] {
    var cursor: String?, seen = Set<String>(), results = [Folder]()
    repeat {
      try Task.checkCancellation()
      var query = [URLQueryItem(name: "limit", value: "100")]
      if let cursor { query.append(.init(name: "cursor", value: cursor)) }
      if let parent {
        let page: FolderChildren = try await get("/api/v1/folders/\(Self.pathSegment(parent))/children", queryItems: query)
        results += page.folders
        // Children are sorted folders first. Do not fetch the remaining pages.
        cursor = page.items.isEmpty ? page.nextCursor : nil
      } else {
        if let space { query.append(.init(name: "spaceId", value: space)) }
        let page: FolderListPage = try await get("/api/v1/folders", queryItems: query)
        results += page.items
        cursor = page.nextCursor
      }
      if let cursor, !seen.insert(cursor).inserted { throw APIError.decodingError("Repeated cursor") }
    } while cursor != nil
    return results.filter { folder in
      folder.kind == "normal" && folder.parentId == parent && (space == nil || folder.spaceId == space)
    }
  }

  func filePage<T: Decodable & Sendable>(_ id: String, in folder: String?, token: String? = nil) async throws -> T {
    var payload: [String: Any] = ["folderId": folder as Any? ?? NSNull()]
    if let token { payload["confirmToken"] = token }
    let (data, _) = try await authenticatedRequest(path: Self.pagePath(id) + "/folder", method: "POST",
                                                   body: Self.json(payload))
    return try Self.decode(T.self, data)
  }
}

@Observable @MainActor
public final class ReaderMove {
  public struct Destination: Identifiable, Hashable, Sendable {
    public let id: String?
    public let path: String
  }

  private let actions: ReaderActions
  private var token: String?
  private var generation = 0
  public private(set) var options: [Destination] = []
  public private(set) var selected: Destination?
  public private(set) var lines: [String] = []
  public private(set) var expires: Date?
  public private(set) var loading = false
  public private(set) var checking = false
  public private(set) var saving = false
  public private(set) var error: String?
  public var current: String? { actions.page?.folder?.id }
  public var currentPath: String {
    actions.page?.folderBreadcrumb?.map(\.name).joined(separator: " / ").nonEmpty
      ?? actions.page?.folder?.name ?? root
  }
  private var root: String {
    if let space = actions.page?.space, space.kind == "shared" { return space.name }
    return "Library"
  }

  public init(actions: ReaderActions) { self.actions = actions }

  public func load() async {
    guard !loading, !saving, actions.canMove else { return }
    loading = true
    defer { loading = false }
    generation += 1
    selected = nil
    error = nil
    token = nil
    checking = false
    expires = nil
    lines = []
    options = []
    do {
      var pending = [Destination(id: nil, path: root)]
      var seen = Set<String>()
      let space = actions.page?.space?.id
      while let parent = pending.popLast() {
        let children = try await actions.client.destinationFolders(space: space, parent: parent.id)
        try Task.checkCancellation()
        if parent.id != nil || current != nil { options.append(parent) }
        for folder in children.reversed() where seen.insert(folder.id).inserted {
          let path = (parent.id == nil ? "" : parent.path + " / ") + folder.name
          pending.append(Destination(id: folder.id, path: path))
        }
      }
    } catch { if !Task.isCancelled { self.error = "Couldn’t load folders. Try again." } }
  }

  public func select(_ destination: Destination) async {
    guard actions.canMove, !saving, options.contains(destination), destination.id != current else { return }
    generation += 1
    let request = generation
    token = nil
    expires = nil
    lines = []
    selected = destination
    checking = true
    error = nil
    defer { if generation == request { checking = false } }
    do {
      let preview: AccessPreview = try await actions.client.filePage(actions.id, in: destination.id)
      guard generation == request else { return }
      try Task.checkCancellation()
      guard let expiry = Presentation.parseISO(preview.expiresAt), expiry > Date() else { throw APIError.serverError(409) }
      lines = try preview.lines()
      expires = expiry
      token = preview.confirmToken
    } catch {
      if generation == request { self.error = "Couldn’t check access changes. Try again." }
    }
  }

  public func canMove(at now: Date) -> Bool {
    guard let selected, let expires, token != nil, error == nil, !saving, !checking else { return false }
    return actions.canMove && expires > now && selected.id != current
  }

  public func commit() async -> Bool {
    guard canMove(at: Date()), let selected, let token else { return false }
    saving = true
    defer { saving = false }
    self.token = nil
    do {
      let moved: ArtifactSummary = try await actions.client.filePage(actions.id, in: selected.id, token: token)
      guard moved.id == actions.id, moved.folder?.id == selected.id else { throw APIError.notFound }
      actions.acceptMove(moved)
      return true
    } catch {
      self.error = "Couldn’t confirm the move. Check access changes again."
      expires = nil
      lines = []
      return false
    }
  }

  public func retry() async -> Bool {
    guard let selected else { await load(); return false }
    do {
      try await actions.refresh()
      if current == selected.id { return true }
      guard actions.canMove else { throw APIError.forbidden }
      await select(selected)
    } catch { self.error = "Couldn’t check access changes. Try again." }
    return false
  }
}
