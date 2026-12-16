import Foundation

/// Pure display rules shared by the SwiftUI views, kept here so `swift test`
/// covers them without a simulator.
public enum Presentation {
  // MARK: Time

  public static func parseISO(_ raw: String) -> Date? {
    let withFraction = ISO8601DateFormatter()
    withFraction.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = withFraction.date(from: raw) { return d }
    let plain = ISO8601DateFormatter()
    plain.formatOptions = [.withInternetDateTime]
    return plain.date(from: raw)
  }

  /// "now", "2m ago", "3h ago", "4d ago", "5w ago".
  public static func relativeTime(_ iso: String, now: Date = Date()) -> String {
    guard let date = parseISO(iso) else { return "" }
    let secs = max(0, Int(now.timeIntervalSince(date)))
    if secs < 60 { return "now" }
    let mins = secs / 60
    if mins < 60 { return "\(mins)m ago" }
    let hours = mins / 60
    if hours < 24 { return "\(hours)h ago" }
    let days = hours / 24
    if days < 7 { return "\(days)d ago" }
    return "\(days / 7)w ago"
  }

  // MARK: Inbox

  public enum PillTone: Sendable, Equatable { case neutral, amber, accent, success, danger }

  public struct Pill: Sendable, Equatable {
    public let text: String
    public let tone: PillTone
  }

  /// The pill at the top of an inbox card: amber only for what needs an answer.
  public static func inboxPill(for item: InboxItem) -> Pill {
    let who = item.actor?.name
    let base: String
    let tone: PillTone
    switch item.kind {
    case "ask":
      base = "Needs your answer"
      tone = .amber
    case "request":
      base = "Request"
      tone = .amber
    case "role":
      base = "Role handover"
      tone = .amber
    case "mention": base = "Mention"; tone = .neutral
    case "reply": base = "Reply"; tone = .neutral
    case "comment": base = "Comment"; tone = .neutral
    case "share": base = "Shared"; tone = .neutral
    case "decision": base = "Decision"; tone = .success
    case "away": base = "While you were away"; tone = .neutral
    case "machine_update": base = "Update"; tone = .neutral
    default: base = "Update"; tone = .neutral
    }
    if let who, !who.isEmpty { return Pill(text: "\(base) · \(who)", tone: tone) }
    return Pill(text: base, tone: tone)
  }

  /// Swipe actions are honest (#4433): an open ask never clears by swipe.
  public static func allowsSwipeActions(_ item: InboxItem) -> Bool {
    !["ask", "request", "role"].contains(item.kind)
  }

  /// The thread id an inbox href points at (`/a/<id>?thread=<tid>`).
  public static func threadId(fromHref href: String) -> String? {
    guard let comps = URLComponents(string: href) else { return nil }
    return comps.queryItems?.first(where: { $0.name == "thread" })?.value
  }

  /// The card body: an ask's question, else a quoted excerpt, else the item text.
  public static func inboxBody(for item: InboxItem, ask: CommentAsk?) -> String {
    if let ask { return ask.question }
    if let excerpt = item.excerpt, !excerpt.isEmpty { return "\u{201C}\(excerpt)\u{201D}" }
    return item.text
  }

  // MARK: Library

  public static func formatLabel(_ format: String) -> String {
    switch format.lowercased() {
    case "html": return "HTML"
    case "doc": return "Doc"
    case "slides": return "Slides"
    case "markdown", "md": return "Markdown"
    case "pdf": return "PDF"
    case "image": return "Image"
    case "code": return "Code"
    case "csv": return "CSV"
    case "json": return "JSON"
    case "design": return "Design"
    default: return format.prefix(1).uppercased() + format.dropFirst()
    }
  }

  /// "Doc · 12m ago" under a library card. A deck shows its version in
  /// place of the time ("Slides · v4"): the DoR draws exactly that for its
  /// one deck and states no rule, so this is the narrowest rule that
  /// reproduces the drawing.
  public static func artifactMeta(_ a: ArtifactSummary, now: Date = Date()) -> String {
    if a.format.lowercased() == "slides", a.currentVersion > 0 {
      return "\(formatLabel(a.format)) · v\(a.currentVersion)"
    }
    let time = relativeTime(a.updatedAt, now: now)
    return time.isEmpty ? formatLabel(a.format) : "\(formatLabel(a.format)) · \(time)"
  }

  // MARK: Reader

  /// "v4 · Current" under the reader title.
  public static func versionLabel(_ version: Int) -> String { "v\(version) · Current" }

  /// "1 ask for you", "2 asks for you"; nil hides the pill.
  public static func asksForYouLabel(_ count: Int) -> String? {
    guard count > 0 else { return nil }
    return count == 1 ? "1 ask for you" : "\(count) asks for you"
  }

  public static func commentsLabel(_ count: Int) -> String { "Comments (\(count))" }

  /// The option shown as the primary (accent) button: the recommended one, else the first.
  public static func primaryOptionId(_ ask: CommentAsk) -> String? {
    ask.recommended?.optionId ?? ask.options.first?.id
  }

  /// "✓ Answered: <label>" for a decided ask.
  public static func answeredLabel(_ ask: CommentAsk) -> String? {
    guard let answer = ask.answer else { return nil }
    let label = ask.options.first(where: { $0.id == answer.optionId })?.label ?? "Answered in own words"
    return "Answered: \(label)"
  }
}
