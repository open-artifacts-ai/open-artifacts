import Foundation

/// Only parse the parts the phone needs for scope, suggestions and chip changes.
/// The server still owns matching, ACLs, quoting, limits, and decision history.
public struct InboxQuery: Equatable, Sendable {
  struct Token: Equatable, Sendable {
    let raw: String
    let qualifier: String?
    let value: String
    let negated: Bool

    init(_ raw: String) {
      self.raw = raw
      negated = raw.hasPrefix("-")
      let word = raw.dropFirst(negated ? 1 : 0)
      guard let colon = word.firstIndex(of: ":"), word.first != "\"", word.first != "'",
            !word[colon...].hasPrefix("://") else {
        qualifier = nil
        value = String(word)
        return
      }
      let key = word[..<colon].lowercased()
      qualifier = key == "reason" ? "type" : key == "author" ? "from" : key
      var rest = word[word.index(after: colon)...]
      if let quote = rest.first, quote == "\"" || quote == "'", rest.count >= 2, rest.last == quote {
        rest = rest.dropFirst().dropLast()
        value = String(rest).replacingOccurrences(of: "\\\(quote)", with: String(quote))
          .replacingOccurrences(of: "\\\\", with: "\\").lowercased()
      } else {
        value = String(rest).lowercased()
      }
    }

    var positive: String? {
      guard !negated, let qualifier, !value.isEmpty else { return nil }
      return qualifier + ":" + value
    }

    // The Studio mock uses agent:Design for an agent name. The API uses
    // "agent" for presence and harnesses, and "from" for names and roles.
    var namesAgent: Bool {
      guard qualifier == "agent", !value.isEmpty else { return false }
      return !["live", "away", "claude-code", "claude code", "claude", "antigravity", "agy",
               "codex", "codex cli", "t3code", "t3-code", "t3 code", "freehand", "pi",
               "opencode", "open code", "omp", "oh-my-pi", "hermes", "openclaw", "cyberstrike",
               "cursor", "gemini"].contains(value)
    }

    var serverText: String {
      if positive == "is:blocking" { return InboxChip.blocking.query }
      if namesAgent, let colon = raw.firstIndex(of: ":") {
        return (negated ? "-from" : "from") + raw[colon...]
      }
      return raw
    }
  }

  let tokens: [Token]

  public init(_ text: String) {
    var words = [Token]()
    var word = ""
    var quote: Character?
    var escaped = false
    for character in text {
      if escaped {
        escaped = false
      } else if character == "\\", quote != nil {
        escaped = true
      } else if let opened = quote {
        if character == opened { quote = nil }
      } else if (character == "\"" || character == "'") && (word.isEmpty || word == "-" || word.last == ":") {
        quote = character
      } else if character.isWhitespace {
        if !word.isEmpty { words.append(Token(word)) }
        word = ""
        continue
      }
      word.append(character)
    }
    if !word.isEmpty { words.append(Token(word)) }
    tokens = words
  }

  var positive: Set<String> { Set(tokens.compactMap(\.positive)) }
  public var history: Bool { !positive.isDisjoint(with: ["is:decided", "is:changed"]) }
  var serverText: String { tokens.map(\.serverText).joined(separator: " ") }

  var segment: InboxModel.Segment? {
    guard !history else { return nil }
    if tokens.contains(where: { $0.negated && $0.qualifier == "is" && $0.value == "open" }) { return .updates }
    if !positive.isDisjoint(with: ["type:mention", "type:reply", "type:share", "type:comment", "is:done", "is:read"]) {
      return .updates
    }
    if !positive.isDisjoint(with: ["type:ask", "type:request", "type:role", "is:open", "is:approval",
                                   "is:waiting", "is:blocking", "is:snoozed"]) { return .needsYou }
    return nil
  }

  func removing(_ terms: Set<String>) -> String {
    tokens.filter { token in
      if token.negated && token.qualifier == "is" && token.value == "open" && terms.contains("is:open") {
        return false // Drop the saved Updates scope marker when switching tabs.
      }
      return !terms.contains(token.positive ?? "")
    }.map(\.raw).joined(separator: " ")
  }
}

public enum InboxChip: String, Sendable, Codable, CaseIterable {
  case all = "All", live = "Live agents", blocking = "Blocking now", approvals = "Approvals", snoozed = "Snoozed"
  case unread = "Unread", mentions = "Mentions", replies = "Replies"

  /// Same presets as dashboard/src/inbox/searchModel.ts.
  var query: String {
    switch self {
    case .all: ""
    case .live: "agent:live"
    case .blocking: "type:ask agent:live"
    case .approvals: "is:approval is:unread"
    case .snoozed: "is:snoozed"
    case .unread: "is:unread"
    case .mentions: "type:mention"
    case .replies: "type:reply"
    }
  }
}

public struct InboxFilters: Codable, Equatable, Sendable {
  public enum Order: String, Codable, CaseIterable, Sendable {
    case newest = "Newest", oldest = "Oldest", priority = "Priority", unread = "Unread"
  }
  public enum Group: String, Codable, CaseIterable, Sendable {
    case none = "None", project = "Project", agent = "Agent", page = "Page"
  }

  public private(set) var segment: InboxModel.Segment = .needsYou
  public private(set) var text = ""
  public private(set) var chip: InboxChip = .all
  public var order: Order = .newest
  public var group: Group = .none

  public init() {}

  public var history: Bool { InboxQuery(text).history }
  public var chips: [InboxChip] {
    segment == .needsYou ? [.all, .live, .blocking, .approvals, .snoozed] : [.all, .unread, .mentions, .replies]
  }
  public var hasFilters: Bool { chip != .all || !InboxQuery(text).tokens.isEmpty }
  var scope: String { history ? "all" : (segment == .needsYou ? "needs_you" : "updates") }
  var query: String {
    let parsed = InboxQuery(text)
    let server = parsed.serverText
    let extra = InboxQuery(chip.query).removing(InboxQuery(server).positive)
    return [server, extra].filter { !$0.isEmpty }.joined(separator: " ")
  }
  // Saved filters have no separate scope. Keep the segment portable by
  // applying the server's structural scope predicate to ambiguous queries.
  var savedQuery: String {
    let expression = query
    let parsed = InboxQuery(expression)
    if parsed.history || parsed.segment != nil { return expression }
    let marker = segment == .needsYou ? "is:open" : "-is:open"
    return expression.isEmpty ? marker : expression + " " + marker
  }
  var showsOwnAsks: Bool { segment == .updates && !hasFilters }
  var countsAll: Bool { segment == .needsYou && !hasFilters }

  private static let scopeTerms: Set<String> = [
    "type:mention", "type:reply", "type:ask", "type:share", "type:comment", "type:request", "type:role",
    "is:decided", "is:changed", "is:blocking", "is:waiting", "is:open", "is:snoozed",
    "is:approval", "is:unread", "is:read", "is:done",
  ]

  public mutating func select(_ tab: InboxModel.Segment) {
    text = InboxQuery(text).removing(Self.scopeTerms)
    segment = tab
    chip = .all
  }

  public mutating func select(_ view: InboxChip) {
    guard chips.contains(view) else { return }
    if view != .all {
      text = InboxQuery(text).removing(["is:decided", "is:changed", "is:snoozed"])
    }
    chip = view
  }

  public mutating func search(_ value: String) {
    text = value
    let query = InboxQuery(value)
    if query.history { chip = .all }
    if let target = query.segment, target != segment {
      segment = target
      chip = .all
    }
  }

  public mutating func insert(_ suggestion: String) {
    let term = InboxQuery(suggestion)
    if term.segment != nil || term.history {
      text = InboxQuery(text).removing(Self.scopeTerms)
      chip = .all
    }
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    search(trimmed.isEmpty ? suggestion : trimmed + " " + suggestion)
  }

  public mutating func reset() {
    let tab = segment
    self = Self()
    segment = tab
  }
}

/// Presets are local wall-clock times. The server's "tomorrow" and "next_week"
/// both mean 08:00, so the iPhone submits the exact instant displayed instead.
public enum SnoozePreset: String, CaseIterable, Sendable {
  case hour = "1h", laterToday = "Later today", tomorrow = "Tomorrow 9 AM", nextWeek = "Next week"

  public func date(from now: Date, calendar: Calendar = .current) -> Date? {
    if self == .hour { return now.addingTimeInterval(3600) }
    let days: Int
    switch self {
    case .nextWeek: days = (2 - calendar.component(.weekday, from: now) + 6) % 7 + 1
    case .tomorrow: days = 1
    default: days = 0
    }
    guard let day = calendar.date(byAdding: .day, value: days, to: now),
          let time = calendar.date(bySettingHour: self == .laterToday ? 17 : 9, minute: 0, second: 0, of: day),
          time > now else { return nil }
    return time
  }

  public static func latest(from now: Date) -> Date { now.addingTimeInterval(365 * 86400) }
}
