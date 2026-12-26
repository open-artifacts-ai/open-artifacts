import Foundation

/// A text quote always names the version displayed when it was selected.
/// Other server anchors (notes, pins, design targets) have no text quote.
public struct ReaderQuote: Codable, Equatable, Sendable {
  public let exact: String
  public let prefix: String
  public let suffix: String
  public let version: Int

  public init?(exact: String, prefix: String, suffix: String, version: Int) {
    guard version > 0, !exact.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          exact.utf16.count <= 1000, prefix.utf16.count <= 64, suffix.utf16.count <= 64,
          ![exact, prefix, suffix].contains(where: { $0.contains("\0") }) else { return nil }
    self.exact = exact
    self.prefix = prefix
    self.suffix = suffix
    self.version = version
  }
}

public struct ThreadAnchor: Codable, Equatable, Sendable {
  let kind: String
  let exact: String?
  let prefix: String?
  let suffix: String?
  let version: Int?

  init(_ quote: ReaderQuote) {
    kind = "text"
    exact = quote.exact
    prefix = quote.prefix
    suffix = quote.suffix
    version = quote.version
  }

  public var quote: ReaderQuote? {
    guard kind == "text", let exact, let prefix, let suffix, let version else { return nil }
    return ReaderQuote(exact: exact, prefix: prefix, suffix: suffix, version: version)
  }
}

/// The agent key (including role keys) or member id is authoritative. Never
/// reconstruct a recipient from display text, which need not be unique.
public struct MentionTarget: Codable, Equatable, Sendable, Identifiable {
  public struct Animal: Codable, Hashable, Sendable {
    public let id: String
    public let color: Int
  }
  public let key: String?
  public let name: String
  public let handle: String?
  public let userID: String?
  public let product: String?
  public let appKind: String?
  public let machine: String?
  public let animal: Animal?
  public let online: Bool?
  let canRead: Bool?
  let invited: Bool?
  let askState: String?
  public static let hostedAssistantKey = "hosted:assistant"
  public private(set) var owner: String?
  public private(set) var vacant: Bool?
  public private(set) var hosted: Bool?
  public private(set) var linked: Bool?
  public var isHostedAssistant: Bool { hosted == true || key == Self.hostedAssistantKey }
  public var reachable: Bool { key != nil && owner == nil && online == true && vacant != true && askState != "off" }
  public var id: String { key ?? "person:" + (userID ?? "") }
  public var token: String { "@" + (handle ?? name) }

  enum CodingKeys: String, CodingKey {
    case key, name, handle, userID = "id", product, appKind, machine, animal, online, canRead, invited, askState, owner, vacant, hosted, linked
  }

  init(name: String, key: String? = nil, userID: String? = nil, handle: String? = nil,
       product: String? = nil, machine: String? = nil, animal: Animal? = nil, online: Bool? = nil,
       hosted: Bool? = nil, linked: Bool? = nil) {
    self.name = name
    self.key = key
    self.userID = userID
    self.handle = handle
    self.product = product
    self.machine = machine
    self.animal = animal
    self.online = online
    self.hosted = hosted
    self.linked = linked
    appKind = nil
    canRead = nil
    invited = nil
    askState = nil
  }
}

public struct CommentDraft: Codable, Equatable, Sendable {
  public struct Token: Codable, Equatable, Sendable {
    public var range: NSRange
    public let target: MentionTarget
  }

  public private(set) var text = ""
  public private(set) var tokens: [Token] = []
  public var selection = NSRange(location: 0, length: 0)
  /// When `false`, starting a new thread opts out of notifying the page's default agent
  /// (encoded as `"notifyPageAgent": false` when no agent is explicitly `@`-mentioned).
  /// Preserved while editing the draft and reset when starting a fresh draft after posting.
  public var notifyPageAgent = true
  /// Optional per-reply recipient override for Assistant (matching server `ReplyBody.notify`).
  /// When non-nil on a reply, encoded as `"notify": [{"key": ...}]`; `[]` opts out of Assistant.
  public var replyNotifyKeys: [String]?

  public init(_ text: String = "", notifyPageAgent: Bool = true, replyNotifyKeys: [String]? = nil) {
    self.text = text
    self.notifyPageAgent = notifyPageAgent
    self.replyNotifyKeys = replyNotifyKeys
    selection.location = text.utf16.count
  }

  enum CodingKeys: String, CodingKey {
    case text, tokens, selection, notifyPageAgent, replyNotifyKeys
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    text = try c.decode(String.self, forKey: .text)
    tokens = try c.decode([Token].self, forKey: .tokens)
    selection = try c.decode(NSRange.self, forKey: .selection)
    notifyPageAgent = try c.decodeIfPresent(Bool.self, forKey: .notifyPageAgent) ?? true
    replyNotifyKeys = try c.decodeIfPresent([String].self, forKey: .replyNotifyKeys)
  }

  /// Explicit agent keys `@`-mentioned in this draft (excludes people).
  public var mentionedAgentKeys: [String] {
    recipients.compactMap(\.key)
  }

  /// Wire value for `notifyPageAgent` on a new thread: `false` only when explicitly
  /// unticked and no agent is `@`-mentioned (matching web `notifyChip.tsx`).
  public var resolvedNotifyPageAgent: Bool? {
    (!notifyPageAgent && mentionedAgentKeys.isEmpty) ? false : nil
  }

  /// Reset draft text, mentions, and notification opt-out state after a successful post.
  public mutating func reset() {
    self = CommentDraft()
  }

  public var query: String? {
    guard selection.length == 0, Range(selection, in: text) != nil,
          !tokens.contains(where: {
            selection.location > $0.range.location && selection.location <= NSMaxRange($0.range)
          }) else { return nil }
    let before = (text as NSString).substring(to: selection.location)
    guard let at = before.lastIndex(of: "@"),
          at == before.startIndex || before[before.index(before: at)].isWhitespace else { return nil }
    let query = before[before.index(after: at)...]
    guard !query.contains(where: \.isWhitespace), query.utf16.count <= 40 else { return nil }
    return String(query)
  }

  public var recipients: [MentionTarget] {
    var seen = Set<String>()
    return tokens.map(\.target).filter { seen.insert($0.id).inserted }
  }

  public mutating func insert(_ target: MentionTarget) {
    guard Range(selection, in: text) != nil else { return }
    let count = query.map { $0.utf16.count + 1 } ?? 0
    let range = NSRange(location: selection.location - count, length: count + selection.length)
    let before = (text as NSString).substring(to: range.location)
    let space = before.last?.isWhitespace == false ? " " : ""
    replace(range, with: space + target.token + " ")
    let start = range.location + space.utf16.count
    tokens.append(Token(range: NSRange(location: start, length: target.token.utf16.count), target: target))
  }

  /// UITextView uses UTF-16 offsets. Editing a token invalidates that recipient.
  public mutating func replace(_ range: NSRange, with replacement: String) {
    guard Range(range, in: text) != nil else { return }
    let delta = replacement.utf16.count - range.length
    tokens = tokens.compactMap { token in
      var token = token
      if NSMaxRange(range) <= token.range.location { token.range.location += delta }
      else if range.location < NSMaxRange(token.range) { return nil }
      return token
    }
    text = (text as NSString).replacingCharacters(in: range, with: replacement)
    selection = NSRange(location: range.location + replacement.utf16.count, length: 0)
  }

  /// Speech and marked-text input replace a span without a delegate edit range.
  public mutating func update(_ value: String) {
    guard value != text else { return }
    let prefix = zip(text, value).prefix { $0 == $1 }.count
    let a = text.dropFirst(prefix), b = value.dropFirst(prefix)
    let suffix = zip(a.reversed(), b.reversed()).prefix { $0 == $1 }.count
    replace(NSRange(location: text.prefix(prefix).utf16.count, length: a.dropLast(suffix).utf16.count),
            with: String(b.dropLast(suffix)))
  }
}

/// Separate from basic page reading so flag-off and older workspaces retain
/// their original reader and do not install a script handler.
public protocol ReaderCommentSource: Sendable {
  func nativeCommentsEnabled() async -> Bool
  func directory(artifactId: String, query: String, thread: String?) async throws -> [MentionTarget]
  @discardableResult
  func submit(artifactId: String, draft: CommentDraft, quote: ReaderQuote?, thread: String?) async throws -> PostedComment
  func changeStatus(artifactId: String, thread: String, resolved: Bool) async throws -> CommentThread
  func setThreadAgent(artifactId: String, thread: String, agentKey: String, removed: Bool) async throws
}

public extension ReaderCommentSource {
  @discardableResult
  func submit(artifactId: String, draft: CommentDraft, quote: ReaderQuote?, thread: String?,
              notifyPageAgent: Bool?) async throws -> PostedComment {
    var adjusted = draft
    if let notifyPageAgent { adjusted.notifyPageAgent = notifyPageAgent }
    return try await submit(artifactId: artifactId, draft: adjusted, quote: quote, thread: thread)
  }

  func setThreadAgent(artifactId: String, thread: String, agentKey: String, removed: Bool) async throws {
    throw APIError.notFound
  }
}

public enum PostedComment: Sendable {
  case thread(CommentThread)
  case reply(Comment)
  case refresh
}

extension APIClient: ReaderCommentSource {
  public func nativeCommentsEnabled() async -> Bool {
    (try? await me().flags?["mobile.native_comments"]) == true
  }

  func agents(_ path: String) async throws -> [MentionTarget] {
    let (data, _) = try await authenticatedRequest(path: path + "/agents", method: "GET")
    return try Self.decode([MentionTarget].self, data)
  }

  public func directory(artifactId: String, query: String, thread: String?) async throws -> [MentionTarget] {
    struct People: Decodable { let items: [MentionTarget] }
    let path = "/api/v1/artifacts/\(try Self.pathSegment(artifactId))"
    async let roster = agents(path)
    var search = ["q": query]
    if query.isEmpty { search["threadId"] = thread }
    let (data, _) = try await authenticatedRequest(path: path + "/mention-candidates", method: "POST",
                                                   body: try Self.json(search))
    let people = try Self.decode(People.self, data).items.filter {
      $0.key == nil && $0.userID?.isEmpty == false && $0.canRead != false && $0.invited != true
    }
    let matches = try await roster.filter {
      $0.key?.isEmpty == false && $0.askState != "off" &&
        (query.isEmpty || $0.name.localizedCaseInsensitiveContains(query))
    }
    var seen = Set<String>()
    return (matches + people).filter { seen.insert($0.id).inserted }
  }

  @discardableResult
  public func submit(artifactId: String, draft: CommentDraft, quote: ReaderQuote?, thread: String?) async throws -> PostedComment {
    try await submit(artifactId: artifactId, draft: draft, quote: quote, thread: thread,
                     notifyPageAgent: nil, requestID: nil)
  }

  @discardableResult
  public func submit(artifactId: String, draft: CommentDraft, quote: ReaderQuote?, thread: String?,
                     notifyPageAgent: Bool?) async throws -> PostedComment {
    try await submit(artifactId: artifactId, draft: draft, quote: quote, thread: thread,
                     notifyPageAgent: notifyPageAgent, requestID: nil)
  }

  func submit(artifactId: String, draft: CommentDraft, quote: ReaderQuote?, thread: String?,
              notifyPageAgent: Bool? = nil, requestID: UUID?) async throws -> PostedComment {
    var path = "/api/v1/artifacts/\(try Self.pathSegment(artifactId))/comments"
    var payload: [String: Any] = ["body": draft.text.trimmingCharacters(in: .whitespacesAndNewlines)]
    if let thread {
      path += "/\(try Self.pathSegment(thread))/replies"
    } else if let quote {
      payload["anchor"] = ["kind": "text", "exact": quote.exact, "prefix": quote.prefix,
                           "suffix": quote.suffix, "version": quote.version] as [String: Any]
    } else {
      payload["anchor"] = ["kind": "note"]
    }
    let agents = draft.recipients.compactMap(\.key)
    let people = draft.recipients.filter { $0.key == nil }.compactMap(\.userID)
    if !agents.isEmpty { payload["mentions"] = agents.map { ["key": $0] } }
    if !people.isEmpty { payload["people"] = people }
    let effectiveNotifyPageAgent = notifyPageAgent ?? draft.notifyPageAgent
    if thread == nil, effectiveNotifyPageAgent == false, agents.isEmpty {
      payload["notifyPageAgent"] = false
    }
    if thread != nil, let replyNotify = draft.replyNotifyKeys {
      payload["notify"] = replyNotify.map { ["key": $0] }
    }
    let (data, _) = try await authenticatedRequest(path: path, method: "POST", body: try Self.json(payload),
                                                    mobileRequest: requestID)
    // A successful POST is committed. Never offer to send it again just
    // because an older workspace returned an unfamiliar response shape.
    if thread != nil {
      if let reply = try? Self.decode(Comment.self, data) { return .reply(reply) }
    } else if let created = try? Self.decode(CommentThread.self, data) {
      return .thread(created)
    }
    return .refresh
  }

  public func changeStatus(artifactId: String, thread: String, resolved: Bool) async throws -> CommentThread {
    let path = "/api/v1/artifacts/\(try Self.pathSegment(artifactId))/comments/\(try Self.pathSegment(thread))"
    let (data, _) = try await authenticatedRequest(path: path, method: "PATCH",
                                                   body: try Self.json(["status": resolved ? "resolved" : "open"]))
    return try Self.decode(CommentThread.self, data)
  }

  /// Stop replies in a thread reaching an agent (`removed: true`, DELETE) or undo (`removed: false`, PUT).
  /// Matches `R.commentThreadAgent` (`DELETE`/`PUT /api/v1/artifacts/:id/comments/:threadId/agents/:key`).
  public func setThreadAgent(artifactId: String, thread: String, agentKey: String, removed: Bool) async throws {
    let path = "/api/v1/artifacts/\(try Self.pathSegment(artifactId))/comments/"
      + "\(try Self.pathSegment(thread))/agents/\(try Self.pathSegment(agentKey))"
    _ = try await authenticatedRequest(path: path, method: removed ? "DELETE" : "PUT")
  }
}

extension CommentThread {
  func withStatus(_ status: String, by author: Author? = nil, at date: String? = nil) -> Self {
    Self(id: id, status: status, createdAt: createdAt, comments: comments,
         quote: anchor?.quote, resolvedBy: author, resolvedAt: date, agents: agents)
  }

  func withAgent(_ key: String, removed: Bool) -> Self {
    let updated = agents?.map { agent -> ThreadAgent in
      guard agent.key == key else { return agent }
      var copy = agent
      copy.removed = removed ? true : nil
      return copy
    }
    return Self(id: id, status: status, createdAt: createdAt, comments: comments,
                quote: anchor?.quote, resolvedBy: resolvedBy, resolvedAt: resolvedAt, agents: updated)
  }
}
