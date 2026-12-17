import Foundation
import Observation

public enum ReaderVisibility: String, Sendable, CaseIterable, Decodable {
  case restricted = "private", workspace = "team", anyone = "public"
  public var label: String {
    switch self { case .restricted: "Restricted"; case .workspace: "Workspace"; case .anyone: "Anyone with the link" }
  }
}

public enum ReaderCommentPolicy: String, Sendable, CaseIterable {
  case signedIn = "signed-in", everyone, off
  public var label: String { self == .signedIn ? "Signed in" : rawValue.capitalized }
}

public enum ReaderRole: String, Sendable, CaseIterable, Decodable {
  case viewer, commenter, editor
}

public struct ReaderGrant: Sendable, Decodable, Identifiable {
  public let email: String
  public let name: String?
  public let role: ReaderRole
  public let guest: Bool?
  public let viewOnly: Bool?
  public let from: FolderRef?
  public var id: String { email.lowercased() }
  public var restricted: Bool { guest == true || viewOnly == true }
}

extension APIClient {
  func grants(_ id: String) async throws -> [ReaderGrant] {
    try await get(Self.pagePath(id) + "/shares")
  }

  func inheritedGrants(_ id: String) async throws -> [ReaderGrant] {
    struct Page: Decodable { let inherited: [ReaderGrant]; let nextCursor: String? }
    var cursor: String?, seen = Set<String>(), items = [ReaderGrant]()
    repeat {
      try Task.checkCancellation()
      var query = [URLQueryItem(name: "inherited", value: "1")]
      if let cursor { query.append(.init(name: "cursor", value: cursor)) }
      let page: Page = try await get(Self.pagePath(id) + "/shares", queryItems: query)
      items += page.inherited
      cursor = page.nextCursor
    } while cursor.map({ seen.insert($0).inserted }) == true
    return items
  }

  func share(_ id: String, email: String, role: ReaderRole) async throws -> ReaderGrant {
    let (data, _) = try await authenticatedRequest(path: Self.pagePath(id) + "/shares", method: "PUT",
      body: Self.json(["email": email, "role": role.rawValue]))
    let grant = try Self.decode(ReaderGrant.self, data)
    guard grant.id == email.lowercased(), grant.role == role else { throw APIError.serverError(409) }
    return grant
  }

  func patchAccess(_ id: String, fields: [String: String]) async throws -> ArtifactSummary {
    let (data, _) = try await authenticatedRequest(path: Self.pagePath(id), method: "PATCH", body: Self.json(fields))
    let page = try Self.decode(ArtifactSummary.self, data)
    guard page.id == id else { throw APIError.notFound }
    return page
  }
}

extension ArtifactSummary {
  var commentPolicy: ReaderCommentPolicy? {
    guard let comments else { return nil }
    return comments ? commenters.flatMap(ReaderCommentPolicy.init(rawValue:)) : .off
  }
}

/// Direct grants and page policy use separate endpoints. A receipt updates
/// only its own row. Never present a staged edit as an effective permission.
@MainActor @Observable
public final class ReaderAccess {
  private let actions: ReaderActions
  private var page: ArtifactSummary?
  public private(set) var grants: [ReaderGrant] = []
  public private(set) var inherited: [ReaderGrant] = []
  public private(set) var pending: [String: ReaderRole] = [:]
  public private(set) var failed = Set<String>()
  public var visibility: ReaderVisibility?
  public var comments: ReaderCommentPolicy?
  public private(set) var loaded = false
  public private(set) var busy = false
  public private(set) var error: String?
  public private(set) var warning: String?
  public var email = ""
  public var role: ReaderRole = .viewer
  public var pageNoun: String { actions.pageNoun }
  public var canInvite: Bool { loaded && page?.can?.share == true }
  public var canSetVisibility: Bool { loaded && page?.can?.setVisibility == true && visibility != nil }
  public var canSetComments: Bool { canSetVisibility && page?.can?.edit == true && comments != nil }
  public var publicLinks: Bool { page?.space?.publicLinks != false }
  public var newAddresses: [String] {
    pending.keys.filter { address in !grants.contains { $0.id == address } }.sorted()
  }

  public init(actions: ReaderActions) { self.actions = actions }

  private var policyChanges: [String: String] {
    var changes: [String: String] = [:]
    if let visibility, visibility.rawValue != page?.visibility { changes["visibility"] = visibility.rawValue }
    if let comments, comments != page?.commentPolicy { changes["comments"] = comments.rawValue }
    return changes
  }

  public var canSave: Bool {
    guard loaded, !busy, pending.isEmpty || canInvite else { return false }
    let changes = policyChanges
    if changes["visibility"] != nil && (!canSetVisibility || (visibility == .anyone && !publicLinks)) { return false }
    if changes["comments"] != nil && !canSetComments { return false }
    return !changes.isEmpty || !pending.isEmpty
  }

  public var address: String? {
    let value = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard value.utf8.count <= 254, !value.contains(".."),
          value.range(of: #"^[a-z0-9!#$%&'*+/=?^_{}|~-]+(?:\.[a-z0-9!#$%&'*+/=?^_{}|~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$"#,
                      options: .regularExpression) != nil else { return nil }
    return value
  }

  public func stage(_ address: String, role: ReaderRole) {
    guard canInvite, !busy else { return }
    let key = address.lowercased()
    let existing = grants.first { $0.id == key }
    guard existing?.restricted != true else { return }
    pending[key] = existing?.role == role ? nil : role
    failed.remove(key)
  }

  public func load() async {
    guard !busy else { return }
    busy = true
    defer { busy = false }
    error = nil
    do {
      try await actions.refresh()
      guard let fresh = actions.page, actions.canShare else { throw APIError.forbidden }
      if fresh.can?.share == true {
        grants = try await actions.client.grants(actions.id)
        if actions.features.folders && fresh.folder != nil {
          inherited = try await actions.client.inheritedGrants(actions.id)
        }
      }
      page = fresh
      visibility = ReaderVisibility(rawValue: fresh.visibility)
      comments = fresh.commentPolicy
      loaded = true
    } catch { self.error = "Couldn’t load access. Try again." }
  }

  /// Re-read before retrying an ambiguous response. Shared invites that
  /// landed before a connection dropped must not trigger a second email.
  private func reconcile() async throws {
    let dirty = policyChanges
    try await actions.refresh()
    guard let fresh = actions.page, actions.canShare else { throw APIError.forbidden }
    if dirty["visibility"] == nil { visibility = ReaderVisibility(rawValue: fresh.visibility) }
    if dirty["comments"] == nil { comments = fresh.commentPolicy }
    if !pending.isEmpty {
      guard fresh.can?.share == true else { throw APIError.forbidden }
      grants = try await actions.client.grants(actions.id)
      for grant in grants where pending[grant.id] == grant.role {
        pending[grant.id] = nil
        failed.remove(grant.id)
      }
    }
    page = fresh
  }

  public func save() async -> Bool {
    guard canSave else { return false }
    busy = true
    defer { busy = false }
    if error != nil {
      do { try await reconcile() } catch {
        self.error = "Couldn’t verify access. Try again."
        return false
      }
    }
    error = nil
    failed.removeAll()
    var saved = false
    var uncertain = false
    for (address, role) in pending.sorted(by: { $0.key < $1.key }) {
      if Task.isCancelled { return false }
      do {
        guard canInvite, grants.first(where: { $0.id == address })?.restricted != true else {
          throw APIError.forbidden
        }
        let grant = try await actions.client.share(actions.id, email: address, role: role)
        grants.removeAll { $0.id == address }
        grants.append(grant)
        pending[address] = nil
        saved = true
      } catch {
        failed.insert(address)
        uncertain = uncertain || !ReaderWorkspace.denied(error)
        if isDisconnected(error) { break }
      }
    }
    let changes = policyChanges
    if !changes.isEmpty && failed.isEmpty && !Task.isCancelled {
      do {
        guard (changes["visibility"] == nil || (canSetVisibility && (visibility != .anyone || publicLinks))),
              (changes["comments"] == nil || canSetComments) else { throw APIError.forbidden }
        page = try await actions.client.patchAccess(actions.id, fields: changes)
        warning = page?.warning
        saved = true
      } catch { uncertain = !ReaderWorkspace.denied(error) }
    }
    if !pending.isEmpty || !policyChanges.isEmpty {
      // "No permissions changed" requires an explicit refusal. A lost
      // response is ambiguous until the next reconcile.
      if saved { error = "Some changes weren’t saved." }
      else if uncertain { error = "Couldn’t save access. Try again." }
      else { error = "Couldn’t save access. No permissions changed. Try again." }
      return false
    }
    return true
  }
}
