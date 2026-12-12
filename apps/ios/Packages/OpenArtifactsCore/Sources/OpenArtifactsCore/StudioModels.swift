import Foundation
import Observation

public enum LoadState: Sendable, Equatable {
  case idle, loading, loaded
  case failed(String)
}

// MARK: - Inbox

@MainActor
@Observable
public final class InboxModel {
  public enum Segment: String, CaseIterable, Sendable { case needsYou, updates, decisions }

  public private(set) var state: LoadState = .idle
  public private(set) var needsYou: [InboxItem] = []
  public private(set) var updates: [InboxItem] = []
  public private(set) var decisions: [InboxItem] = []
  public private(set) var needsYouCount = 0
  /// The open ask behind each ask item, keyed by inbox item id, for inline answering.
  public private(set) var asks: [String: AskRef] = [:]
  /// The option picked on each card, before Send answer.
  public var picked: [String: String] = [:]
  /// Asks answered from the feed this session: item id -> option label.
  public private(set) var answered: [String: String] = [:]
  public var segment: Segment = .needsYou

  public struct AskRef: Sendable, Equatable {
    public let artifactId: String
    public let threadId: String
    public let commentId: String
    public let ask: CommentAsk
  }

  private let source: any StudioDataSource

  public init(source: any StudioDataSource) {
    self.source = source
  }

  public var visibleItems: [InboxItem] {
    switch segment {
    case .needsYou: needsYou
    case .updates: updates
    case .decisions: decisions
    }
  }

  /// The Needs you badge: open items still waiting on the person.
  public var badgeCount: Int { max(0, needsYouCount - answered.count) }

  public func load() async {
    if state == .idle { state = .loading }
    do {
      let inbox = try await source.inbox()
      needsYou = inbox.needsYou
      updates = inbox.updates.filter { $0.kind != "decision" }
      decisions = inbox.updates.filter { $0.kind == "decision" }
      needsYouCount = inbox.counts.needsYou
      state = .loaded
      await loadAsks()
    } catch {
      state = .failed(Self.message(for: error))
    }
  }

  /// Fetch the open ask for each ask item (bounded) so it can be answered inline.
  private func loadAsks() async {
    var byArtifact: [String: CommentList] = [:]
    for item in needsYou.prefix(12) where item.kind == "ask" {
      guard let artifactId = item.artifact?.id,
            let threadId = Presentation.threadId(fromHref: item.href) else { continue }
      if byArtifact[artifactId] == nil {
        byArtifact[artifactId] = try? await source.comments(artifactId: artifactId)
      }
      guard let thread = byArtifact[artifactId]?.threads.first(where: { $0.id == threadId }),
            let comment = thread.comments.last(where: { $0.ask?.isOpen == true }),
            let ask = comment.ask else { continue }
      asks[item.id] = AskRef(artifactId: artifactId, threadId: threadId, commentId: comment.id, ask: ask)
    }
  }

  public func pick(itemId: String, optionId: String) {
    picked[itemId] = optionId
  }

  @discardableResult
  public func sendAnswer(itemId: String) async -> Bool {
    guard let ref = asks[itemId], let optionId = picked[itemId] else { return false }
    do {
      try await source.answerAsk(
        artifactId: ref.artifactId, threadId: ref.threadId, commentId: ref.commentId, optionId: optionId
      )
      answered[itemId] = ref.ask.options.first(where: { $0.id == optionId })?.label ?? optionId
      return true
    } catch {
      state = .failed(Self.message(for: error))
      return false
    }
  }

  public func snooze(_ item: InboxItem) async {
    guard Presentation.allowsSwipeActions(item) else { return }
    remove(item.id)
    try? await source.snoozeInboxItem(id: item.id)
  }

  public func markDone(_ item: InboxItem) async {
    guard Presentation.allowsSwipeActions(item) else { return }
    remove(item.id)
    try? await source.markInboxDone(ids: [item.id])
  }

  private func remove(_ id: String) {
    if needsYou.contains(where: { $0.id == id }) {
      needsYou.removeAll { $0.id == id }
      needsYouCount = max(0, needsYouCount - 1)
    }
    updates.removeAll { $0.id == id }
    decisions.removeAll { $0.id == id }
  }

  static func message(for error: Error) -> String {
    switch error as? APIError {
    case .unauthorized?: "Your session ended. Sign in again."
    case .forbidden?: "You don't have access to this."
    case .notFound?: "Not found."
    case .networkError?: "Can't reach your workspace. Check your connection."
    default: "Something went wrong. Pull to retry."
    }
  }
}

// MARK: - Library

@MainActor
@Observable
public final class LibraryModel {
  public private(set) var state: LoadState = .idle
  public private(set) var folders: [Folder] = []
  public private(set) var recent: [ArtifactSummary] = []
  public var query = ""
  /// nil is every format.
  public var format: String?

  public static let formatFilters: [String?] = [nil, "html", "doc", "slides", "pdf"]

  private let source: any StudioDataSource

  public init(source: any StudioDataSource) {
    self.source = source
  }

  public func load() async {
    if state == .idle { state = .loading }
    do {
      async let f = source.topFolders()
      async let r = source.recentArtifacts(query: nil, format: format)
      let (fp, rp) = try await (f, r)
      folders = fp.items
      recent = rp.items
      state = .loaded
    } catch {
      state = .failed(InboxModel.message(for: error))
    }
  }

  public func search() async {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    do {
      recent = try await source.recentArtifacts(query: q.isEmpty ? nil : q, format: format).items
      state = .loaded
    } catch {
      state = .failed(InboxModel.message(for: error))
    }
  }

  /// Folders whose name matches the search (client side; the strip is short).
  public var visibleFolders: [Folder] {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !q.isEmpty else { return folders }
    return folders.filter { $0.name.localizedCaseInsensitiveContains(q) }
  }
}

@MainActor
@Observable
public final class FolderModel {
  public let folder: Folder
  public private(set) var state: LoadState = .idle
  public private(set) var subfolders: [Folder] = []
  public private(set) var items: [ArtifactSummary] = []

  private let source: any StudioDataSource

  public init(folder: Folder, source: any StudioDataSource) {
    self.folder = folder
    self.source = source
  }

  public func load() async {
    if state == .idle { state = .loading }
    do {
      let children = try await source.folderChildren(id: folder.id)
      subfolders = children.folders
      items = children.items
      state = .loaded
    } catch {
      state = .failed(InboxModel.message(for: error))
    }
  }
}

// MARK: - Reader

@MainActor
@Observable
public final class ReaderModel {
  public enum SheetTab: String, CaseIterable, Sendable { case comments, decisions }

  public let artifactId: String
  public private(set) var title: String
  /// 0 until known (an inbox link carries no version).
  public private(set) var version: Int
  public private(set) var source: ReaderSource?
  public private(set) var sourceError: String?
  public private(set) var threads: [CommentThread] = []
  public private(set) var commentsState: LoadState = .idle
  public var sheetTab: SheetTab = .comments
  public var draft = ""
  public private(set) var sending = false

  private let data: any StudioDataSource

  public init(artifactId: String, title: String, version: Int, source data: any StudioDataSource) {
    self.artifactId = artifactId
    self.title = title
    self.version = version
    self.data = data
  }

  public func load() async {
    async let s: Void = loadSource()
    async let c: Void = loadComments()
    async let m: Void = loadSummary()
    _ = await (s, c, m)
  }

  private func loadSummary() async {
    guard version == 0 || title.isEmpty,
          let summary = try? await data.artifact(id: artifactId) else { return }
    title = summary.title
    version = summary.currentVersion
  }

  public func loadSource() async {
    do {
      source = try await data.readerSource(artifactId: artifactId)
      sourceError = nil
    } catch {
      sourceError = InboxModel.message(for: error)
    }
  }

  public func loadComments() async {
    if commentsState == .idle { commentsState = .loading }
    do {
      threads = try await data.comments(artifactId: artifactId).threads
      commentsState = .loaded
    } catch {
      commentsState = .failed(InboxModel.message(for: error))
    }
  }

  public struct AskCard: Sendable, Equatable, Identifiable {
    public let threadId: String
    public let comment: Comment
    public var id: String { comment.id }
    public var ask: CommentAsk { comment.ask! }
  }

  /// Open asks the viewer decides or weighs in on.
  public var openAsksForYou: [AskCard] {
    threads.filter { $0.status == "open" }.flatMap { t in
      t.comments.filter { $0.ask?.isOpen == true && $0.ask?.role != nil }
        .map { AskCard(threadId: t.id, comment: $0) }
    }
  }

  /// Every open ask on the page (shown in the Comments tab, asks first).
  public var openAsks: [AskCard] {
    threads.filter { $0.status == "open" }.flatMap { t in
      t.comments.filter { $0.ask?.isOpen == true }.map { AskCard(threadId: t.id, comment: $0) }
    }
  }

  /// Decided or withdrawn asks (the Decisions tab), newest first.
  public var decidedAsks: [AskCard] {
    threads.flatMap { t in
      t.comments.filter { $0.ask != nil && $0.ask?.isOpen == false }.map { AskCard(threadId: t.id, comment: $0) }
    }.reversed()
  }

  /// Open threads whose root is a plain comment.
  public var commentThreads: [CommentThread] {
    threads.filter { $0.status == "open" && $0.comments.first?.ask == nil }
  }

  /// Agents on this page's threads, for the 1-tap @mention chips (at most 4).
  public var mentionableAgents: [String] {
    var seen: [String] = []
    for t in threads {
      for c in t.comments where c.author.kind == .agent && !seen.contains(c.author.name) {
        seen.append(c.author.name)
      }
    }
    return Array(seen.prefix(4))
  }

  /// The count on "Comments (N)": open threads on the page.
  public var commentCount: Int { threads.filter { $0.status == "open" }.count }

  public var askPillLabel: String? { Presentation.asksForYouLabel(openAsksForYou.count) }

  @discardableResult
  public func answer(_ card: AskCard, optionId: String) async -> Bool {
    do {
      try await data.answerAsk(
        artifactId: artifactId, threadId: card.threadId, commentId: card.comment.id, optionId: optionId
      )
      await loadComments()
      return true
    } catch {
      commentsState = .failed(InboxModel.message(for: error))
      return false
    }
  }

  /// Post the draft as a page note.
  @discardableResult
  public func sendDraft() async -> Bool {
    let body = draft.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !body.isEmpty, !sending else { return false }
    sending = true
    defer { sending = false }
    do {
      try await data.addNote(artifactId: artifactId, body: body)
      draft = ""
      await loadComments()
      return true
    } catch {
      commentsState = .failed(InboxModel.message(for: error))
      return false
    }
  }
}
