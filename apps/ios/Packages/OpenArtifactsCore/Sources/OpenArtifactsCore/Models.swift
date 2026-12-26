import Foundation

// Shapes mirror packages/shared/src (inbox.ts, comments.ts, schemas.ts).
// Fields the server may leave out are optional so an older or newer server
// never fails a whole page decode.

// MARK: - /api/v1/me

public struct MeUser: Sendable, Codable, Equatable {
  public let id: String
  public let email: String
  public let name: String?
  public let role: String

  public init(id: String, email: String, name: String?, role: String) {
    self.id = id
    self.email = email
    self.name = name
    self.role = role
  }
}

public struct MeInstance: Sendable, Codable, Equatable {
  public let name: String
  public let defaultVisibility: String
  public let appUrl: String
  public let mcpUrl: String
  public let emailEnabled: Bool
  public let plan: String

  public init(name: String, defaultVisibility: String, appUrl: String, mcpUrl: String, emailEnabled: Bool, plan: String) {
    self.name = name
    self.defaultVisibility = defaultVisibility
    self.appUrl = appUrl
    self.mcpUrl = mcpUrl
    self.emailEnabled = emailEnabled
    self.plan = plan
  }
}

public struct MeResponse: Sendable, Codable, Equatable {
  public let user: MeUser
  public let instance: MeInstance
  public let flags: [String: Bool]?
  public private(set) var inbox: InboxCounts?
  public private(set) var auth: Auth?
  public struct Auth: Codable, Sendable, Equatable {
    public let readOnly: Bool
  }

  public init(user: MeUser, instance: MeInstance) {
    self.user = user
    self.instance = instance
    self.flags = nil
  }
}

// MARK: - Authors (CommentAuthorSchema)

public struct Author: Sendable, Codable, Equatable, Hashable {
  public enum Kind: String, Sendable, Codable { case user, guest, agent }
  public let kind: Kind
  public let id: String?
  public let name: String
  public let handle: String?

  public let animal: MentionTarget.Animal?
  public let product: String?
  public let me: Bool?
  public private(set) var session: String?
  public private(set) var role: Role?

  public struct Role: Codable, Hashable, Sendable {
    public let name: String
    public let holder: String?
  }

  public init(kind: Kind, id: String? = nil, name: String, handle: String? = nil,
              animal: MentionTarget.Animal? = nil, product: String? = nil, me: Bool? = nil) {
    self.animal = animal
    self.product = product
    self.me = me
    self.kind = kind
    self.id = id
    self.name = name
    self.handle = handle
  }
}

// MARK: - /api/v1/me/inbox (InboxSchema)

public struct ArtifactRef: Sendable, Codable, Equatable, Hashable {
  public let id: String
  public let title: String

  public init(id: String, title: String) {
    self.id = id
    self.title = title
  }
}

public struct InboxItem: Sendable, Codable, Equatable, Identifiable {
  public enum Level: String, Sendable, Codable { case needsYou = "needs_you", update }

  public let id: String
  public let level: Level
  /** ask, mention, reply, comment, share, decision, away, machine_update, request, role. */
  public let kind: String
  public let artifact: ArtifactRef?
  public let actor: Author?
  public let text: String
  public let excerpt: String?
  public let href: String
  public let createdAt: String
  public let readAt: String?
  public private(set) var doneAt: String?
  public private(set) var urgency: String?
  public private(set) var machineLabel: String?
  public private(set) var agentKey: String?
  // GET /inbox/search extends the regular Inbox item on the wire.
  public private(set) var project: Project?
  public private(set) var folder: FolderRef?
  public private(set) var agentState: String?
  public private(set) var decision: Decision?
  public private(set) var canWithdraw: Bool?
  public private(set) var withdrawTarget: Target?
  public private(set) var snoozed: Bool?
  public private(set) var snoozedUntil: String?

  public struct Project: Codable, Equatable, Sendable {
    public let namespace: String
    public let label: String
  }

  public struct Target: Codable, Equatable, Sendable {
    public let threadId: String
    public let commentId: String
  }

  public struct Decision: Codable, Equatable, Sendable {
    public struct Previous: Codable, Equatable, Sendable {
      public let label: String
    }
    public let threadId: String
    public let commentId: String
    public let status: String
    public let question: String
    public let answer: String?
    public let decidedByMe: Bool?
    public let changed: Bool
    public let was: Previous?
  }

  public init(
    id: String, level: Level, kind: String, artifact: ArtifactRef?, actor: Author?,
    text: String, excerpt: String? = nil, href: String, createdAt: String, readAt: String? = nil,
    doneAt: String? = nil, urgency: String? = nil, agentState: String? = nil,
    snoozed: Bool? = nil, snoozedUntil: String? = nil
  ) {
    self.id = id
    self.level = level
    self.kind = kind
    self.artifact = artifact
    self.actor = actor
    self.text = text
    self.excerpt = excerpt
    self.href = href
    self.createdAt = createdAt
    self.readAt = readAt
    self.doneAt = doneAt
    self.urgency = urgency
    self.agentState = agentState
    self.snoozed = snoozed
    self.snoozedUntil = snoozedUntil
  }
}

public struct InboxCounts: Sendable, Codable, Equatable {
  public let needsYou: Int
  public let unreadUpdates: Int

  public init(needsYou: Int, unreadUpdates: Int) {
    self.needsYou = needsYou
    self.unreadUpdates = unreadUpdates
  }
}

public struct InboxResponse: Sendable, Codable, Equatable {
  public let needsYou: [InboxItem]
  public let later: [InboxItem]
  public let updates: [InboxItem]
  public let cursor: String?
  public let counts: InboxCounts

  public init(needsYou: [InboxItem], later: [InboxItem], updates: [InboxItem], cursor: String?, counts: InboxCounts) {
    self.needsYou = needsYou
    self.later = later
    self.updates = updates
    self.cursor = cursor
    self.counts = counts
  }
}

// MARK: - /api/v1/artifacts (ArtifactSummarySchema, Page)

public struct FolderRef: Codable, Hashable, Sendable {
  public let id: String
  public let name: String
}

public struct ArtifactOwner: Sendable, Codable, Equatable {
  public let id: String
  public let name: String?

  public init(id: String, name: String?) {
    self.id = id
    self.name = name
  }
}

public struct ArtifactSummary: Sendable, Codable, Equatable, Identifiable, Hashable {
  public let id: String
  public let title: String
  public let description: String?
  public internal(set) var format: String
  public let visibility: String
  public let owner: ArtifactOwner
  public let currentVersion: Int
  public let createdAt: String
  public let updatedAt: String
  public let deletedAt: String?
  public let thumbnailUrl: String?
  /** #3929: present while library.pins is on. */
  public let pinned: Bool?
  /** #1535: open asks addressed to the caller. Absent reads as 0. */
  public let asksForYou: Int?
  public private(set) var archived: Bool?
  public private(set) var folder: FolderRef?
  public private(set) var lastAgent: Publisher?
  public private(set) var access: String?
  public private(set) var can: Permissions?
  public private(set) var space: Space?
  public private(set) var folderBreadcrumb: [FolderRef]?
  public private(set) var folderSealed: Bool?
  public private(set) var comments: Bool?
  public private(set) var commenters: String?
  public private(set) var pageAgent: MentionTarget?
  public private(set) var linkedAgent: MentionTarget?
  public private(set) var warning: String?

  public struct Permissions: Codable, Sendable {
    public let share, setVisibility, delete, edit, move: Bool
    public let comment: Bool?
  }

  public struct Space: Codable, Sendable {
    public let id, name, kind: String
    public let publicLinks: Bool?
  }

  public struct Publisher: Codable, Hashable, Sendable {
    public let name: String
    public let masked: Bool?
    public let machine: String?
    public let linked: Bool?
    public let product: String?
    public let animal: MentionTarget.Animal?
  }

  public init(
    id: String, title: String, description: String? = nil, format: String, visibility: String = "private",
    owner: ArtifactOwner, currentVersion: Int, createdAt: String, updatedAt: String,
    deletedAt: String? = nil, thumbnailUrl: String? = nil, pinned: Bool? = nil, asksForYou: Int? = nil,
    pageAgent: MentionTarget? = nil
  ) {
    self.id = id
    self.title = title
    self.description = description
    self.format = format
    self.visibility = visibility
    self.owner = owner
    self.currentVersion = currentVersion
    self.createdAt = createdAt
    self.updatedAt = updatedAt
    self.deletedAt = deletedAt
    self.thumbnailUrl = thumbnailUrl
    self.pinned = pinned
    self.asksForYou = asksForYou
    self.pageAgent = pageAgent
  }

  public static func == (a: Self, b: Self) -> Bool {
    a.id == b.id && a.currentVersion == b.currentVersion && a.updatedAt == b.updatedAt
      && a.title == b.title && a.pinned == b.pinned && a.asksForYou == b.asksForYou
  }

  public func hash(into h: inout Hasher) { h.combine(id) }
}

public struct ArtifactListPage: Sendable, Codable, Equatable {
  public let items: [ArtifactSummary]
  public let nextCursor: String?

  public init(items: [ArtifactSummary], nextCursor: String?) {
    self.items = items
    self.nextCursor = nextCursor
  }
}

public struct ContentURL: Sendable, Codable, Equatable {
  public let url: String
  public let expiresAt: String?
  public let version: Int
}

// MARK: - /api/v1/folders (FolderSchema, FolderChildrenSchema)

public struct Folder: Sendable, Codable, Equatable, Identifiable, Hashable {
  public let id: String
  public let name: String
  public let parentId: String?
  public private(set) var kind: String?
  public private(set) var spaceId: String?
  public private(set) var breadcrumb: [FolderRef]?
  public private(set) var can: Permissions?
  public struct Permissions: Codable, Hashable, Sendable {
    public let createPage, createFolder: Bool
  }
  public let createdAt: String
  public let updatedAt: String
  /** Not sent by the server today; the folder chip shows a count only when present. */
  public let itemCount: Int?

  public init(
    id: String, name: String, parentId: String? = nil, createdAt: String, updatedAt: String,
    itemCount: Int? = nil
  ) {
    self.id = id
    self.name = name
    self.parentId = parentId
    self.createdAt = createdAt
    self.updatedAt = updatedAt
    self.itemCount = itemCount
  }
}

public struct FolderListPage: Sendable, Codable, Equatable {
  public let items: [Folder]
  public let nextCursor: String?

  public init(items: [Folder], nextCursor: String?) {
    self.items = items
    self.nextCursor = nextCursor
  }
}

public struct FolderChildren: Sendable, Codable, Equatable {
  public let folders: [Folder]
  public let items: [ArtifactSummary]
  public let nextCursor: String?

  public init(folders: [Folder], items: [ArtifactSummary], nextCursor: String?) {
    self.folders = folders
    self.items = items
    self.nextCursor = nextCursor
  }
}

// MARK: - /api/v1/artifacts/:id/comments (CommentListSchema)

public struct AskOption: Sendable, Codable, Equatable, Identifiable, Hashable {
  public let id: String
  public let label: String
  public let detail: String?
  public private(set) var action: String?

  public init(id: String, label: String, detail: String? = nil) {
    self.id = id
    self.label = label
    self.detail = detail
  }
}

public struct AskAnswer: Sendable, Codable, Equatable {
  public let optionId: String?
  public let by: Author
  public let at: String

  public init(optionId: String?, by: Author, at: String) {
    self.optionId = optionId
    self.by = by
    self.at = at
  }
}

public struct AskWithdrawn: Sendable, Codable, Equatable {
  public let at: String?
}

public struct AskRecommendation: Sendable, Codable, Equatable {
  public let optionId: String
  public let why: String?

  public init(optionId: String, why: String? = nil) {
    self.optionId = optionId
    self.why = why
  }
}

public struct CommentAsk: Sendable, Codable, Equatable {
  public let question: String
  public let options: [AskOption]
  /** The asker's recommended option, when it gave one. */
  public let recommended: AskRecommendation?
  /** "decide" or "weigh" when the viewer has a part. */
  public let role: String?
  public let answer: AskAnswer?
  public let withdrawn: AskWithdrawn?
  public private(set) var to: [Author]?
  public private(set) var decider: Author?
  public private(set) var closed: Bool?
  public private(set) var replacedBy: String?
  public private(set) var signoffState: String?
  public private(set) var confirm: String?
  public private(set) var shape: String?
  public private(set) var irreversible: Bool?
  public private(set) var hasConnectorApproval: Bool = false
  public private(set) var hasMemoryProposal: Bool = false

  public init(
    question: String, options: [AskOption], recommended: AskRecommendation? = nil, role: String? = nil,
    answer: AskAnswer? = nil, withdrawn: AskWithdrawn? = nil
  ) {
    self.question = question
    self.options = options
    self.recommended = recommended
    self.role = role
    self.answer = answer
    self.withdrawn = withdrawn
  }

  public var isOpen: Bool {
    answer == nil && withdrawn == nil && closed != true && replacedBy == nil && signoffState != "ready"
  }

  private static let reservedImmediateOptionPrefixes = [
    "send_signing_invites_",
    "confirm_folder_move_",
    "confirm_memory_always_on_",
  ]

  /// True when an open Ask can be answered inline in Inbox using the 5-second grace period.
  /// Passkey confirmations, one-use/irreversible actions, server-executed shapes/options,
  /// connector/memory proposals, and non-decider asks must open in full page context.
  public var isEligibleForInlineChoice: Bool {
    guard role == "decide", isOpen, !options.isEmpty else { return false }
    guard confirm == nil, shape == nil, irreversible != true,
          !hasConnectorApproval, !hasMemoryProposal else { return false }
    return !options.contains { option in
      option.action != nil || Self.reservedImmediateOptionPrefixes.contains { option.id.hasPrefix($0) }
    }
  }

  /// When another member decides, the server also includes the asker in
  /// "to" so they can take the decision back. Don't list them as waiting.
  public var waitingFor: [String] {
    if let decider, decider.me == false { return [decider.name] }
    return (to ?? []).filter { $0.me != true }.map(\.name)
  }

  enum CodingKeys: String, CodingKey {
    case question, options, recommended, role, answer, withdrawn, to, decider, closed, replacedBy, signoffState, confirm, shape, irreversible, hasConnectorApproval, hasMemoryProposal
  }

  private enum WireOnlyKeys: String, CodingKey {
    case connectorApproval, memoryProposal
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let wire = try decoder.container(keyedBy: WireOnlyKeys.self)
    confirm = try c.decodeIfPresent(String.self, forKey: .confirm)
    shape = try c.decodeIfPresent(String.self, forKey: .shape)
    irreversible = try c.decodeIfPresent(Bool.self, forKey: .irreversible)
    hasConnectorApproval = (try c.decodeIfPresent(Bool.self, forKey: .hasConnectorApproval) ?? false)
      || (wire.contains(.connectorApproval) && (try? wire.decodeNil(forKey: .connectorApproval)) != true)
    hasMemoryProposal = (try c.decodeIfPresent(Bool.self, forKey: .hasMemoryProposal) ?? false)
      || (wire.contains(.memoryProposal) && (try? wire.decodeNil(forKey: .memoryProposal)) != true)
    question = try c.decode(String.self, forKey: .question)
    options = try c.decodeIfPresent([AskOption].self, forKey: .options) ?? []
    recommended = try? c.decodeIfPresent(AskRecommendation.self, forKey: .recommended)
    role = try c.decodeIfPresent(String.self, forKey: .role)
    answer = try c.decodeIfPresent(AskAnswer.self, forKey: .answer)
    withdrawn = try? c.decodeIfPresent(AskWithdrawn.self, forKey: .withdrawn)
    to = try c.decodeIfPresent([Author].self, forKey: .to)
    decider = try c.decodeIfPresent(Author.self, forKey: .decider)
    closed = try c.decodeIfPresent(Bool.self, forKey: .closed)
    replacedBy = try c.decodeIfPresent(String.self, forKey: .replacedBy)
    signoffState = try c.decodeIfPresent(String.self, forKey: .signoffState)
  }
}

public struct Comment: Sendable, Codable, Equatable, Identifiable {
  public let id: String
  public let body: String
  public let author: Author
  public let createdAt: String
  public let ask: CommentAsk?
  public private(set) var editedAt: String?

  public init(id: String, body: String, author: Author, createdAt: String, ask: CommentAsk? = nil) {
    self.id = id
    self.body = body
    self.author = author
    self.createdAt = createdAt
    self.ask = ask
  }
}

public struct ThreadAgent: Sendable, Codable, Equatable, Identifiable {
  public let key: String
  public let name: String
  public let hosted: Bool?
  public let linked: Bool?
  public let product: String?
  public let appKind: String?
  public let animal: MentionTarget.Animal?
  public let owner: String?
  public let session: String?
  public let machine: String?
  public let canRemove: Bool
  public let canMute: Bool?
  public let muted: Bool?
  public internal(set) var removed: Bool?

  public var id: String { key }
  public var isHostedAssistant: Bool { hosted == true || key == MentionTarget.hostedAssistantKey }
  public var isNotified: Bool { removed != true }

  enum CodingKeys: String, CodingKey {
    case key, name, hosted, linked, product, appKind, animal
    case owner = "for"
    case session, machine, canRemove, canMute, muted, removed
  }

  public init(
    key: String, name: String, hosted: Bool? = nil, linked: Bool? = nil,
    product: String? = nil, appKind: String? = nil, animal: MentionTarget.Animal? = nil,
    owner: String? = nil, session: String? = nil, machine: String? = nil,
    canRemove: Bool = false, canMute: Bool? = nil, muted: Bool? = nil, removed: Bool? = nil
  ) {
    self.key = key
    self.name = name
    self.hosted = hosted
    self.linked = linked
    self.product = product
    self.appKind = appKind
    self.animal = animal
    self.owner = owner
    self.session = session
    self.machine = machine
    self.canRemove = canRemove
    self.canMute = canMute
    self.muted = muted
    self.removed = removed
  }
}

public struct CommentThread: Sendable, Codable, Equatable, Identifiable {
  public let id: String
  public let status: String
  public let createdAt: String
  public let anchor: ThreadAnchor?
  public let resolvedBy: Author?
  public let resolvedAt: String?
  /** The first comment is the root. */
  public internal(set) var comments: [Comment]
  /** #2035: participating agents that replies in this thread reach. */
  public internal(set) var agents: [ThreadAgent]?

  public init(id: String, status: String = "open", createdAt: String, comments: [Comment],
              quote: ReaderQuote? = nil, resolvedBy: Author? = nil, resolvedAt: String? = nil,
              agents: [ThreadAgent]? = nil) {
    anchor = quote.map(ThreadAnchor.init)
    self.resolvedBy = resolvedBy
    self.resolvedAt = resolvedAt
    self.id = id
    self.status = status
    self.createdAt = createdAt
    self.comments = comments
    self.agents = agents
  }
}

public struct CommentList: Sendable, Codable, Equatable {
  public let threads: [CommentThread]
  public let open: Int
  public let truncated: Bool

  public init(threads: [CommentThread], open: Int, truncated: Bool = false) {
    self.threads = threads
    self.open = open
    self.truncated = truncated
  }
}
