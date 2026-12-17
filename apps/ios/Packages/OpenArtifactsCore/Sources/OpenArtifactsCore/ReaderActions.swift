import Foundation
import Observation

/// Only connectivity failures can justify an offline fallback. Authorization,
/// invalid responses and HTTP errors always go through normal error handling.
func isDisconnected(_ error: Error) -> Bool {
  guard let error = error as? URLError else { return false }
  switch error.code {
  case .notConnectedToInternet, .timedOut, .networkConnectionLost, .cannotFindHost, .cannotConnectToHost,
       .dnsLookupFailed, .internationalRoamingOff, .dataNotAllowed, .callIsActive:
    return true
  default: return false
  }
}

/// Keep the current publisher, the displayed version's publisher and the recipient
/// of future requests separate. An explicit null override means "unlinked".
public struct ReaderDetails: Decodable, Sendable {
  public let page: ArtifactSummary
  public let linked: MentionTarget?
  private enum Keys: CodingKey { case linkedAgent }

  init(page: ArtifactSummary, linked: MentionTarget?) {
    self.page = page
    self.linked = linked
  }

  public init(from decoder: Decoder) throws {
    page = try ArtifactSummary(from: decoder)
    let keys = try decoder.container(keyedBy: Keys.self)
    linked = keys.contains(.linkedAgent) ? page.linkedAgent : page.pageAgent
  }
}

public struct ReaderVersion: Decodable, Sendable, Identifiable {
  public let version: Int
  public let createdAt: String
  public let createdBy: ArtifactOwner
  public let format: String
  public let agent: ArtifactSummary.Publisher?
  public var id: Int { version }
  public var author: String { agent?.name ?? createdBy.name ?? "Member" }
  public var publisher: MentionTarget? {
    guard let agent, agent.masked != true else { return nil }
    return MentionTarget(name: agent.name, product: agent.product, machine: agent.machine, animal: agent.animal)
  }
}

extension APIClient {
  static func pagePath(_ id: String) throws -> String {
    "/api/v1/artifacts/\(try pathSegment(id))"
  }

  func readerDetails(_ id: String) async throws -> ReaderDetails {
    let details: ReaderDetails = try await get(Self.pagePath(id))
    guard details.page.id == id, details.page.deletedAt == nil, details.page.currentVersion > 0 else {
      throw APIError.notFound
    }
    return details
  }

  func history(_ id: String, before: Int?) async throws -> [ReaderVersion] {
    let rows: [ReaderVersion] = try await get(Self.pagePath(id) + "/versions",
      queryItems: before.map { [URLQueryItem(name: "before", value: String($0))] } ?? [])
    var upper = before ?? Int.max
    for row in rows {
      guard row.version > 0, row.version < upper else { throw APIError.decodingError("Invalid history") }
      upper = row.version
    }
    return rows
  }

  func pin(_ id: String, pinned: Bool) async throws -> Bool {
    struct Result: Decodable { let id: String; let pinned: Bool }
    let (data, _) = try await authenticatedRequest(path: Self.pagePath(id) + "/pin",
                                                  method: pinned ? "POST" : "DELETE")
    let result = try Self.decode(Result.self, data)
    guard result.id == id else { throw APIError.notFound }
    return result.pinned
  }

  func relink(_ id: String, key: String) async throws {
    _ = try await authenticatedRequest(path: Self.pagePath(id) + "/linked-agent", method: "PUT",
                                       body: Self.json(["agentKey": key]))
  }

  func trash(_ id: String) async throws {
    _ = try await authenticatedRequest(path: Self.pagePath(id), method: "DELETE")
  }

  /// The export URL is a short-lived capability. Never send a cookie to it or
  /// expose it to iOS share destinations. Validate the response before handoff.
  func pdf(_ id: String, version: Int) async throws -> Data {
    struct Export: Decodable { let url, artifactId: String; let version: Int }
    let path = try Self.pagePath(id) + "/pdf"
    let (info, _) = try await authenticatedRequest(path: path, method: "POST", body: Self.json(["version": version]))
    let result = try Self.decode(Export.self, info)
    guard result.artifactId == id, result.version == version, version > 0,
          let url = URL(string: result.url), url.scheme == "https",
          url.user == nil, url.password == nil, url.fragment == nil,
          url.host == workspace.host, url.port == URL(string: workspace.origin)?.port,
          url.path == path + "/download" else { throw APIError.forbidden }
    try Task.checkCancellation()
    var request = URLRequest(url: url)
    request.httpShouldHandleCookies = false
    request.setValue("application/pdf", forHTTPHeaderField: "Accept")
    let (bytes, response) = try await transport.send(request)
    try mapStatusError(response.statusCode)
    guard response.url == url, bytes.starts(with: "%PDF-".utf8) else {
      throw APIError.decodingError("Invalid PDF")
    }
    return bytes
  }
}

@Observable @MainActor
public final class ReaderActions {
  public let client: APIClient
  public let features: StudioFeatures
  public let id: String
  weak var workspace: ReaderWorkspace?
  public private(set) var details: ReaderDetails?
  public var page: ArtifactSummary? { details?.page }
  public private(set) var versions: [ReaderVersion] = []
  public private(set) var agents: [MentionTarget] = []
  public private(set) var pinned = false
  public private(set) var busy = false
  public private(set) var moreHistory = true
  public private(set) var loadingHistory = false
  public var error: String?
  public var current: Int { page?.currentVersion ?? 0 }
  // A memo is a title, not a file format. Keep the specific wording for
  // titles naming a memo and use the general page wording everywhere else.
  public var pageNoun: String {
    let words = page?.title.lowercased().split { !$0.isLetter && !$0.isNumber }
    return words?.contains("memo") == true ? "memo" : "page"
  }
  public var role: String { page?.access?.capitalized ?? "Viewer" }
  public var canShare: Bool { page?.can?.share == true || page?.can?.setVisibility == true }
  public var canTrash: Bool { page?.can?.delete == true }
  public var canPin: Bool {
    features.pins && page?.pinned != nil && ["owner", "manager", "editor"].contains(page?.access ?? "")
      && page?.archived != true
  }
  public var canRelink: Bool { features.relink && page?.can?.edit == true }
  public var canMove: Bool {
    // can.move refers to moving across spaces. Filing in the same space
    // requires personal ownership or a space manager.
    features.folders && page?.folderSealed != true && page?.can?.edit == true
      && (page?.access == "owner" || page?.access == "manager")
  }
  public var linked: MentionTarget? {
    guard let target = details?.linked else { return nil }
    return agents.first { $0.key == target.key } ?? target
  }

  public init?(client: APIClient, features: StudioFeatures, id: String) {
    guard features.readerActions else { return nil }
    self.client = client
    self.features = features
    self.id = id
  }

  public func canExport(_ version: Int) -> Bool {
    guard features.pdfExport, let page, page.format != "design" else { return false }
    if version == current { return true }
    guard let row = versions.first(where: { $0.id == version }) else { return false }
    return row.format != "design"
  }

  public func publisher(_ version: Int) -> MentionTarget? {
    if let target = page?.pageAgent, version == current {
      return agents.first { $0.key == target.key } ?? target
    }
    return versions.first(where: { $0.id == version })?.publisher
  }

  public func refresh() async throws {
    do {
      let result = try await client.readerDetails(id)
      try Task.checkCancellation()
      workspace?.permitted(id)
      details = result
      if !busy { pinned = result.page.pinned == true }
    } catch {
      if ReaderWorkspace.denied(error) {
        details = nil
        versions = []
        agents = []
        await workspace?.accessLost(id)
      }
      throw error
    }
  }

  func acceptMove(_ moved: ArtifactSummary) {
    details = ReaderDetails(page: moved, linked: details?.linked)
    pinned = moved.pinned == true
  }

  public func loadHistory(restart: Bool = false) async {
    guard !loadingHistory, restart || moreHistory else { return }
    loadingHistory = true
    defer { loadingHistory = false }
    error = nil
    do {
      let next = try await client.history(id, before: restart ? nil : versions.last?.version)
      try Task.checkCancellation()
      if restart {
        guard let newest = next.first else { throw APIError.notFound }
        if newest.version != current { try await refresh() }
        versions = next
      } else {
        versions += next
      }
      moreHistory = (next.last?.version ?? 0) > 1
    } catch {
      if !Task.isCancelled { self.error = "Couldn’t load versions. Try again." }
    }
  }

  public func loadAgents(version: Int) async {
    agents = []
    error = nil
    do {
      if versions.first(where: { $0.id == version }) == nil, page?.pageAgent == nil || version != current {
        let slice = try await client.history(id, before: version + 1)
        if let row = slice.first(where: { $0.id == version }) {
          versions.append(row)
        }
      }
      let roster = try await client.agents(APIClient.pagePath(id))
      try Task.checkCancellation()
      agents = roster.filter { $0.key != nil && $0.owner == nil }
    } catch {
      if !Task.isCancelled { self.error = "Couldn’t load agents. Try again." }
    }
  }

  public func changeAgent(to key: String) async -> Bool {
    guard !busy, canRelink, let agent = agents.first(where: { $0.key == key }),
          agent.reachable, key != linked?.key else { return false }
    busy = true
    defer { busy = false }
    error = nil
    do {
      let live = try await client.agents(APIClient.pagePath(id))
      try Task.checkCancellation()
      agents = live.filter { $0.key != nil && $0.owner == nil }
      guard agents.contains(where: { $0.key == key && $0.reachable }) else { throw APIError.notFound }
      try await client.relink(id, key: key)
      try await refresh()
      guard details?.linked?.key == key else { throw APIError.notFound }
      return true
    } catch {
      self.error = "Couldn’t confirm the linked agent. Try again."
      return false
    }
  }

  @discardableResult
  public func togglePin() async -> Bool {
    guard !busy, canPin else { return false }
    busy = true
    defer { busy = false }
    error = nil
    let previous = pinned
    pinned.toggle()
    do {
      pinned = try await client.pin(id, pinned: pinned)
      guard pinned != previous else { throw APIError.serverError(409) }
      return true
    } catch {
      pinned = previous
      self.error = (error as? APIError) == .serverError(409)
        ? "You can pin up to 10 items per folder. Unpin one first to add another."
        : "Couldn’t change the pin. Try again."
      return false
    }
  }

  public func export(version: Int) async throws -> Data {
    guard canExport(version) else { throw APIError.forbidden }
    return try await client.pdf(id, version: version)
  }

  public func moveToTrash() async -> Bool {
    guard canTrash, !busy else { return false }
    busy = true
    defer { busy = false }
    error = nil
    do {
      try await client.trash(id)
      return true
    } catch {
      self.error = "Couldn’t move to Trash. Try again."
      return false
    }
  }
}
