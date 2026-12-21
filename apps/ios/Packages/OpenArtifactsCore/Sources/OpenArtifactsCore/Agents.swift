import Foundation
import Observation

/// GET /bus/agents. A bus session id is not an Inbox agentKey (identity id).
/// The address, animal tile and project are the public join information.
struct BusRoster: Decodable, Sendable {
  let live: Bool
  let agents: [BusAgent]
}

public struct BusAgent: Decodable, Identifiable, Sendable, Equatable {
  enum State: String, Decodable, Sendable { case live, queued, away }
  struct Waiting: Decodable, Equatable, Sendable { let kind: String }

  public let id: String
  public let namespace: String
  let name: String
  let role: String?
  let sessionName: String?
  let privateSessionName: Bool?
  let pendingRole: String?
  let product: String?
  let kind: String
  let machineLabel: String
  let state: State
  let running: Bool
  let since: String?
  let updatedAt: String
  let status: String?
  let statusLabel: String?
  let waiting: Waiting?
  public let animal: MentionTarget.Animal?

  public var displayName: String { role ?? name }
  public var roleName: String? { role }
  public var harness: String { product ?? kind }
  public var machine: String? {
    let label = machineLabel.trimmingCharacters(in: .whitespacesAndNewlines)
    return label.isEmpty ? nil : label
  }
  public var online: Bool { state == .live && running }
  public var lastActive: Date? { Presentation.parseISO(since ?? updatedAt) }
  public var activity: String? {
    if online && waiting?.kind == "permission" { return "Waiting for permission" }
    if let statusLabel, !statusLabel.isEmpty { return statusLabel }
    guard online else { return nil }
    switch status {
    case "working": return "Working"
    case "idle": return "Idle"
    case "blocked": return "Blocked"
    case "waiting_on_owner": return "Waiting for you"
    default: return nil
    }
  }

  fileprivate var addresses: [String] {
    [name, role, privateSessionName == true || pendingRole != nil ? nil : sessionName].compactMap { $0 }
  }
}

struct FolderProjectLink: Decodable, Equatable, Sendable {
  let namespace: String
  let folderId: String
  let folderName: String
  let folderTrashed: Bool
  var folder: FolderRef { FolderRef(id: folderId, name: folderName) }
}

public struct AgentCard: Identifiable, Equatable, Sendable {
  public let agent: BusAgent
  public var id: String { agent.id }
  public let folder: FolderRef?
  public let artifact: ArtifactRef?
  public let pending: [InboxItem]
}

public struct AgentGroup: Identifiable, Equatable, Sendable {
  public let id: String
  public let title: String
  public let cards: [AgentCard]

  /// Refuse ambiguous names, even between two of the caller's own projects.
  /// Never attribute a masked publisher or somebody else's ask to this bus.
  static func group(_ agents: [BusAgent], links: [FolderProjectLink], asks: [InboxItem],
                    recent: [ArtifactSummary]) -> [Self] {
    var folders = [String: FolderRef]()
    for link in links where !link.folderTrashed { folders[link.namespace] = link.folder }
    var byAddress = [String: [BusAgent]]()
    var namespaces = [String]()
    var byProject = [String: [BusAgent]]()
    var seen = Set<String>()
    for agent in agents where seen.insert(agent.id).inserted {
      if byProject[agent.namespace] == nil { namespaces.append(agent.namespace) }
      byProject[agent.namespace, default: []].append(agent)
      for address in Set(agent.addresses) { byAddress[address, default: []].append(agent) }
    }
    func match(_ names: [String?], project: String? = nil, folder: FolderRef? = nil,
               product: String?, animal: MentionTarget.Animal?) -> BusAgent? {
      for name in names.compactMap({ $0 }) {
        var candidates = (byAddress[name] ?? []).filter {
          (project == nil || $0.namespace == project) &&
          (product == nil || $0.product == nil || $0.product == product) &&
          (animal == nil || $0.animal == nil || $0.animal == animal)
        }
        if candidates.count > 1, let folder {
          candidates = candidates.filter { folders[$0.namespace]?.id == folder.id }
        }
        if candidates.count == 1 { return candidates.first }
      }
      return nil
    }
    var questions = [String: [InboxItem]]()
    var labels = [String: String]()
    for item in asks where item.kind == "ask" && item.isPending && item.snoozed != true {
      guard let who = item.actor, who.kind == .agent, who.me == true || item.agentKey != nil,
            item.artifact != nil, item.commentLink != nil,
            let agent = match([who.session, who.role?.holder, who.role?.name, who.name],
                              project: item.project?.namespace, folder: item.folder,
                              product: who.product, animal: who.animal) else { continue }
      questions[agent.id, default: []].append(item)
      if let project = item.project { labels[project.namespace] = project.label }
    }
    // /artifacts is sorted by updated. Only a verified linked publish can
    // stand in for activity when the agent has no outstanding question.
    var latest = [String: ArtifactRef]()
    for page in recent where page.deletedAt == nil && page.archived != true {
      guard let who = page.lastAgent, who.masked != true, who.linked == true,
            let agent = match([who.name], folder: page.folder, product: who.product, animal: who.animal),
            latest[agent.id] == nil else { continue }
      latest[agent.id] = ArtifactRef(id: page.id, title: page.title)
    }
    return namespaces.map { namespace in
      let cards = (byProject[namespace] ?? []).map { agent in
        let pending = questions[agent.id] ?? []
        return AgentCard(agent: agent, folder: folders[namespace],
                         artifact: latest[agent.id] ?? pending.first?.artifact, pending: pending)
      }
      let leaf = namespace.split(separator: "/").last.map(String.init)
      // When the project and its folder share a name, preserve the
      // folder's display casing. An unrelated folder is never the project.
      let folderName = folders[namespace]?.name
      let label = labels[namespace] ?? (folderName?.lowercased() == leaf?.lowercased() ? folderName : leaf)
      let title = [label == namespace ? nil : label, namespace].compactMap { $0 }
        .filter { !$0.isEmpty }.joined(separator: " · ")
      return AgentGroup(id: namespace, title: title, cards: cards)
    }
  }
}

extension APIClient {
  func busRoster() async throws -> BusRoster {
    try await get("/api/v1/bus/agents", queryItems: [URLQueryItem(name: "away", value: "true")])
  }

  func projectLinks() async throws -> [FolderProjectLink] {
    struct Response: Decodable { let items: [FolderProjectLink] }
    let response: Response = try await get("/api/v1/folder-project-links")
    return response.items
  }

  func recentlyPublished() async throws -> [ArtifactSummary] {
    let list: ArtifactListPage = try await get("/api/v1/artifacts", queryItems: [
      URLQueryItem(name: "owner", value: "me"), URLQueryItem(name: "madeByAgent", value: "true"),
      URLQueryItem(name: "sort", value: "updated"), URLQueryItem(name: "limit", value: "100"),
    ])
    return list.items
  }

  public func linkedFolder(_ ref: FolderRef) async throws -> Folder {
    let folder: Folder = try await get("/api/v1/folders/\(try Self.pathSegment(ref.id))")
    guard folder.id == ref.id else { throw APIError.notFound }
    return folder
  }
}

@MainActor
@Observable
public final class AgentsModel {
  public private(set) var groups: [AgentGroup] = []
  public private(set) var lastSeen: Date?
  public private(set) var unavailable = false
  public private(set) var incomplete = false
  public var query = ""
  private let client: APIClient
  private let features: StudioFeatures
  private var revision = 0
  private var links: [FolderProjectLink] = []
  private var asks: [InboxItem] = []
  private var recent: [ArtifactSummary] = []

  public init(client: APIClient, features: StudioFeatures) {
    self.client = client
    self.features = features
  }

  /// Filter agents by name, role, machine, harness, project/namespace, folder, or artifact
  /// while preserving the project group hierarchy.
  public var filteredGroups: [AgentGroup] {
    let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !needle.isEmpty else { return groups }
    return groups.compactMap { group in
      if group.title.localizedCaseInsensitiveContains(needle)
        || group.id.localizedCaseInsensitiveContains(needle) {
        return group
      }
      let cards = group.cards.filter { card in
        let fields = [
          card.agent.displayName,
          card.agent.name,
          card.agent.roleName,
          card.agent.harness,
          card.agent.machine,
          card.agent.namespace,
          card.agent.activity,
          card.folder?.name,
          card.artifact?.title,
        ].compactMap { $0 }
        return fields.contains { $0.localizedCaseInsensitiveContains(needle) }
      }
      return cards.isEmpty ? nil : AgentGroup(id: group.id, title: group.title, cards: cards)
    }
  }

  /// A failed presence check is different from a live, empty roster. Keep
  /// last-known cards and stop claiming that any agent is online.
  public func refresh(details: Bool = true) async {
    guard features.nativeTriage else { return }
    revision += 1
    let token = revision
    let roster = try? await client.busRoster()
    guard revision == token, !Task.isCancelled else { return }
    guard let roster, roster.live else { unavailable = true; return }
    let changed = Set(groups.flatMap { $0.cards.map(\.id) }) != Set(roster.agents.map(\.id))
    unavailable = false
    lastSeen = .now
    if roster.agents.isEmpty {
      groups = []
      links = []
      asks = []
      recent = []
      incomplete = false
      return
    }
    groups = AgentGroup.group(roster.agents, links: links, asks: asks, recent: recent)
    guard details || changed else { return }
    async let folders = features.folderLinks ? try? client.projectLinks() : []
    async let questions = features.inboxSearch ? try? client.openAsks(own: false) : []
    async let pages = try? client.recentlyPublished()
    let results = await (folders, questions, pages)
    guard revision == token, !Task.isCancelled else { return }
    incomplete = results.0 == nil || results.1 == nil || results.2 == nil
    links = results.0 ?? []
    asks = results.1 ?? []
    recent = results.2 ?? []
    groups = AgentGroup.group(roster.agents, links: links, asks: asks, recent: recent)
  }
}
