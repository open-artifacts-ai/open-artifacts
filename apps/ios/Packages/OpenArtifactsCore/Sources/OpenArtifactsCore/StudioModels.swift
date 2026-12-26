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
  public enum Segment: String, CaseIterable, Codable, Sendable { case needsYou, updates }

  public private(set) var state: LoadState = .idle
  public private(set) var needsYou: [InboxItem] = []
  public private(set) var later: [InboxItem] = []
  public private(set) var updates: [InboxItem] = []
  public private(set) var needsYouCount = 0
  public private(set) var unreadUpdatesCount = 0
  public private(set) var markingAllRead = false
  /// The open ask behind each ask item, keyed by inbox item id, for inline answering.
  public private(set) var asks: [String: AskRef] = [:]
  /// The option picked on each card, before Send answer.
  public var picked: [String: String] = [:]
  /// Asks answered from the feed this session: item id -> option label.
  public private(set) var answered: [String: String] = [:]
  public var segment: Segment = .needsYou
  /// A failed answer, snooze or done, shown as a dismissible banner over the list.
  public var actionError: String?
  /// The row whose swipe actions (Snooze, Done) are open, if any.
  public var revealedItemId: String?

  public struct AskRef: Sendable, Equatable {
    public let artifactId: String
    public let threadId: String
    public let commentId: String
    public let ask: CommentAsk

    public init(artifactId: String, threadId: String, commentId: String, ask: CommentAsk) {
      self.artifactId = artifactId
      self.threadId = threadId
      self.commentId = commentId
      self.ask = ask
    }
  }

  private var pendingAnswers = Set<String>()
  public private(set) var inboxRevision = 0
  private let source: any StudioDataSource

  public init(source: any StudioDataSource) {
    self.source = source
  }

  public var visibleItems: [InboxItem] {
    switch segment {
    case .needsYou: needsYou
    case .updates: updates
    }
  }

  /// Filter the loaded inbox items locally using the same preset semantics as
  /// `InboxQuery` / `InboxChip` (`agent:live`, `type:ask agent:live`,
  /// `is:approval is:unread`, `is:snoozed`, `is:unread`, `type:mention`, `type:reply`).
  public func filteredItems(chip: InboxChip, searchText: String = "") -> [InboxItem] {
    let base: [InboxItem]
    switch segment {
    case .needsYou:
      if chip == .snoozed {
        var seen = Set<String>()
        base = (later + needsYou.filter { $0.snoozed == true })
          .filter { seen.insert($0.id).inserted }
      } else {
        base = needsYou.filter { $0.snoozed != true }
      }
    case .updates:
      base = updates
    }

    let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return base.filter { item in
      let matchesChip: Bool = switch chip {
      case .all:
        true
      case .live:
        item.agentState == "live"
      case .blocking:
        item.kind == "ask" && item.agentState == "live"
      case .approvals:
        item.urgency == "approval" && item.readAt == nil && item.decision?.status != "decided"
      case .snoozed:
        true
      case .unread:
        item.readAt == nil && item.decision?.status != "decided"
      case .mentions:
        item.kind == "mention"
      case .replies:
        item.kind == "reply"
      }
      guard matchesChip else { return false }
      guard !query.isEmpty else { return true }
      let fields: [String] = [
        item.artifact?.title,
        item.text,
        item.excerpt,
        item.actor?.name,
        item.kind,
        asks[item.id]?.ask.question,
      ].compactMap { $0 }
      return fields.contains { $0.lowercased().contains(query) }
    }
  }

  /// The Needs you badge: open items still waiting on the person. Only
  /// answers for items the server still lists count against it.
  public var badgeCount: Int {
    let pending = needsYou.filter { answered[$0.id] != nil }.count
    return max(0, needsYouCount - pending)
  }

  public func load() async {
    if state == .idle { state = .loading }
    do {
      let inbox = try await source.inbox()
      needsYou = inbox.needsYou
      later = inbox.later
      // Older workspaces may still include read history after Done.
      updates = inbox.updates.filter { $0.readAt == nil }
      needsYouCount = inbox.counts.needsYou
      unreadUpdatesCount = max(0, inbox.counts.unreadUpdates)
      // Forget answers and picks for items the server no longer lists.
      let live = Set(needsYou.map(\.id))
      answered = answered.filter { live.contains($0.key) }
      picked = picked.filter { live.contains($0.key) }
      inboxRevision += 1
      asks.removeAll()
      state = .loaded
      await loadAsks()
    } catch {
      // With items on screen, a failed refresh is a banner, not a blank page.
      if state == .loaded, !(needsYou.isEmpty && updates.isEmpty) {
        actionError = "Couldn't refresh. \(Self.message(for: error))"
      } else {
        state = .failed(Self.message(for: error))
      }
    }
  }

  /// Prefetch the first screen. Later rows fetch when they scroll into view.
  public func loadVisibleAsk(_ item: InboxItem) async {
    guard item.kind == "ask", asks[item.id] == nil,
          !needsYou.prefix(12).contains(item) else { return }
    await loadAsks(items: [item])
  }

  private func loadAsks(items: [InboxItem]? = nil) async {
    let current = inboxRevision
    var byArtifact: [String: CommentList] = [:]
    for item in items ?? Array(needsYou.prefix(12)) where item.kind == "ask" {
      guard let artifactId = item.artifact?.id,
            let threadId = Presentation.threadId(fromHref: item.href) else { continue }
      if byArtifact[artifactId] == nil {
        byArtifact[artifactId] = try? await source.comments(artifactId: artifactId)
      }
      guard current == inboxRevision, !Task.isCancelled else { return }
      // A thread can contain several open asks. The inbox id names the
      // exact comment, even when another Ask was posted more recently.
      guard let thread = byArtifact[artifactId]?.threads.first(where: { $0.id == threadId && $0.status == "open" }),
            let comment = thread.comments.first(where: { "ask:" + $0.id == item.id }),
            let ask = comment.ask, ask.isOpen else { continue }
      if let option = picked[item.id], !ask.options.contains(where: { $0.id == option }) {
        picked[item.id] = nil
      }
      asks[item.id] = AskRef(artifactId: artifactId, threadId: threadId, commentId: comment.id, ask: ask)
    }
  }

  public func pick(itemId: String, optionId: String) {
    picked[itemId] = optionId
  }

  /// Only eligible asks decided by the viewer answer inline; sensitive/passkey/one-use
  /// asks and weigh-ins open in full page context (#2381, #5493).
  public func canAnswerInline(itemId: String) -> Bool {
    asks[itemId]?.ask.isEligibleForInlineChoice == true
  }

  @discardableResult
  public func sendAnswer(itemId: String) async -> Bool {
    guard let ref = asks[itemId], ref.ask.isEligibleForInlineChoice, let optionId = picked[itemId],
          ref.ask.options.contains(where: { $0.id == optionId }), answered[itemId] == nil,
          pendingAnswers.insert(itemId).inserted else { return false }
    defer { pendingAnswers.remove(itemId) }
    do {
      try await source.answerAsk(
        artifactId: ref.artifactId, threadId: ref.threadId, commentId: ref.commentId, optionId: optionId
      )
      answered[itemId] = ref.ask.options.first(where: { $0.id == optionId })?.label ?? optionId
      actionError = nil
      return true
    } catch {
      actionError = "Your answer wasn't sent. \(Self.message(for: error))"
      return false
    }
  }

  public func snooze(_ item: InboxItem) async {
    guard Presentation.allowsSwipeActions(item) else { return }
    let snapshot = remove(item.id)
    let snoozed = InboxItem(
      id: item.id, level: item.level, kind: item.kind, artifact: item.artifact,
      actor: item.actor, text: item.text, excerpt: item.excerpt, href: item.href,
      createdAt: item.createdAt, readAt: item.readAt, doneAt: item.doneAt,
      urgency: item.urgency, agentState: item.agentState, snoozed: true,
      snoozedUntil: item.snoozedUntil
    )
    later.removeAll { $0.id == item.id }
    later.insert(snoozed, at: 0)
    do {
      try await source.snoozeInboxItem(id: item.id)
    } catch {
      restore(snapshot)
      actionError = "Couldn't snooze that. \(Self.message(for: error))"
    }
  }

  public func markDone(_ item: InboxItem) async {
    guard Presentation.allowsSwipeActions(item) else { return }
    let snapshot = remove(item.id)
    do {
      try await source.markInboxDone(ids: [item.id])
    } catch {
      restore(snapshot)
      actionError = "Couldn't mark that done. \(Self.message(for: error))"
    }
  }

  /// Mark all unread Updates read. Never touches Needs you counts or pending asks.
  public func markAllUpdatesRead() async {
    guard !markingAllRead, unreadUpdatesCount > 0 || !updates.isEmpty else { return }
    markingAllRead = true
    defer { markingAllRead = false }
    let previousUpdates = updates
    let previousUnread = unreadUpdatesCount
    updates = []
    unreadUpdatesCount = 0
    do {
      try await source.markAllUpdatesRead()
      actionError = nil
    } catch {
      updates = previousUpdates
      unreadUpdatesCount = previousUnread
      actionError = "Couldn't mark updates read. \(Self.message(for: error))"
    }
  }

  private struct Snapshot {
    let needsYou: [InboxItem]
    let later: [InboxItem]
    let updates: [InboxItem]
    let needsYouCount: Int
    let unreadUpdatesCount: Int
  }

  private func remove(_ id: String) -> Snapshot {
    let snapshot = Snapshot(
      needsYou: needsYou, later: later, updates: updates,
      needsYouCount: needsYouCount, unreadUpdatesCount: unreadUpdatesCount
    )
    if needsYou.contains(where: { $0.id == id }) {
      needsYou.removeAll { $0.id == id }
      needsYouCount = max(0, needsYouCount - 1)
    }
    later.removeAll { $0.id == id }
    if updates.contains(where: { $0.id == id }) {
      updates.removeAll { $0.id == id }
      unreadUpdatesCount = max(0, unreadUpdatesCount - 1)
    }
    return snapshot
  }

  /// Put an optimistically removed item back where it was.
  private func restore(_ s: Snapshot) {
    needsYou = s.needsYou
    later = s.later
    updates = s.updates
    needsYouCount = s.needsYouCount
    unreadUpdatesCount = s.unreadUpdatesCount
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
  /// Retain the browsing position during this workspace session, without
  /// retaining page contents or reusing an old cursor on folder re-entry.
  public struct Location: Sendable {
    let query: String
    let filters: LibraryFilters
    let sort: ArtifactSort
    let row: Int?
    let unfilteredRow: Int?
  }

  public var row: Int?
  public var unfilteredRow: Int?
  public var location: Location {
    Location(query: query, filters: filters, sort: sort, row: row, unfilteredRow: unfilteredRow)
  }

  public private(set) var state: LoadState = .idle
  public private(set) var folders: [Folder] = []
  public private(set) var recent: [ArtifactSummary] = []
  public private(set) var pinned: [ArtifactSummary] = []
  public var query = ""
  public var filters = LibraryFilters()
  public let folder: Folder?
  public var loadError: String?
  // Single-select menu retained for pre-M2 workspaces.
  public var format: String? {
    get { filters.formats.first?.rawValue }
    set { filters.formats = newValue.flatMap(LibraryFormat.init(rawValue:)).map { [$0] } ?? [] }
  }
  public static let formatFilters: [String?] = [nil, "html", "doc", "slides", "pdf"]

  private let source: any StudioDataSource
  private var savedPages: [ArtifactSummary]?
  private var onlinePosition: Location?
  public var offline: Bool { savedPages != nil }
  public private(set) var disconnected = false
  public var retainFolderOnDisconnect = false
  private var resultRevision = UUID()
  private var folderRevision = UUID()
  private var submitted: LibraryRequest?
  private var paging = false
  private var visited = Set<String>()
  public private(set) var nextCursor: String?
  public private(set) var sort: ArtifactSort = .updated

  public var isFiltering: Bool { !request.query.isEmpty || filters.count != 0 }
  private var request: LibraryRequest {
    LibraryRequest(folderID: folder?.id, query: query.trimmingCharacters(in: .whitespacesAndNewlines),
                   filters: filters, sort: sort)
  }

  public init(source: any StudioDataSource, folder: Folder? = nil, restoring location: Location? = nil) {
    self.source = source
    self.folder = folder
    if let location {
      query = location.query
      filters = location.filters
      sort = location.sort
      row = location.row
      unfilteredRow = location.unfilteredRow
    }
  }

  public func sort(by order: ArtifactSort) async {
    guard sort != order else { return }
    sort = order
    recent = order.ordered(recent)
    await search()
  }

  public func clearFilters() {
    query = ""
    filters = LibraryFilters()
  }

  public func useSavedPages(_ pages: [ArtifactSummary]?) {
    guard folder == nil else { return }
    resultRevision = UUID()
    folderRevision = UUID()
    paging = false
    loadError = nil
    nextCursor = nil
    disconnected = false
    savedPages = pages
    if let pages {
      if onlinePosition == nil { onlinePosition = location }
      filters.scope = .all
      folders = []
      filterSaved(pages)
    } else if let onlinePosition {
      query = onlinePosition.query
      filters = onlinePosition.filters
      sort = onlinePosition.sort
      row = onlinePosition.row
      unfilteredRow = onlinePosition.unfilteredRow
      self.onlinePosition = nil
      recent = []
      state = .idle
    }
  }

  private func filterSaved(_ pages: [ArtifactSummary]) {
    let term = request.query
    recent = sort.ordered(pages.filter {
      filters.matches($0) && (term.isEmpty || $0.title.localizedCaseInsensitiveContains(term))
    })
    state = .loaded
  }

  /// Only a server-confirmed result can enter the grid. A suppressed result
  /// does not reset a search, filters, sort or the user's scroll position.
  public func recordUpload(_ page: ArtifactSummary, reveal: Bool = false) -> Bool {
    guard !offline, page.folder?.id == folder?.id, page.deletedAt == nil else { return false }
    if reveal {
      clearFilters()
      sort = .updated
      row = 0
      unfilteredRow = 0
    }
    guard filters.scope == .all, filters.matches(page),
          request.query.isEmpty || page.title.localizedCaseInsensitiveContains(request.query) else { return false }
    recent.removeAll { $0.id == page.id }
    recent.insert(page, at: 0)
    if sort != .updated { recent = sort.ordered(recent) }
    state = .loaded
    let index = recent.firstIndex { $0.id == page.id } ?? 0
    return (row ?? 0) <= index && index < (row ?? 0) + 4
  }

  public func load(debounce: Bool = false) async {
    if let savedPages { filterSaved(savedPages); return }
    disconnected = false
    if state == .idle { state = .loading }
    guard folder == nil else { await search(debounce: debounce, through: row); return }
    let revision = UUID()
    folderRevision = revision
    async let fetch = source.topFolders()
    await search(debounce: debounce, through: row)
    do {
      let page = try await fetch
      if revision == folderRevision, !Task.isCancelled { folders = page.items }
    } catch {
      if revision == folderRevision, !Task.isCancelled {
        if recent.isEmpty { state = .failed(InboxModel.message(for: error)) }
        else { loadError = InboxModel.message(for: error) }
      }
    }
  }

  /// Invalidate a previous search immediately, but keep the last grid
  /// during the debounce. SwiftUI cancels this task on the next keystroke.
  public func search(debounce: Bool = false, through row: Int? = nil) async {
    if let savedPages { filterSaved(savedPages); return }
    disconnected = false
    let revision = UUID()
    resultRevision = revision
    paging = false
    nextCursor = nil
    let snapshot = request
    if debounce, !snapshot.query.isEmpty {
      do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
    }
    guard revision == resultRevision, !Task.isCancelled else { return }
    visited.removeAll()
    submitted = snapshot
    loadError = nil
    await fetch(snapshot, cursor: nil, revision: revision, through: row)
  }

  public func loadMore() async {
    guard let submitted, let nextCursor, !paging else { return }
    let revision = resultRevision
    paging = true
    defer { if revision == resultRevision { paging = false } }
    loadError = nil
    await fetch(submitted, cursor: nextCursor, revision: revision)
  }

  private func fetch(_ snapshot: LibraryRequest, cursor: String?, revision: UUID, through row: Int? = nil) async {
    // Collect a complete visible batch first. Empty intermediate pages
    // must not flash "No matching files" or expose a second paging task.
    var pages = cursor == nil ? [] : recent
    var children = cursor == nil ? [] : folders
    var seen = Set(pages.map(\.id))
    var known = Set(children.map(\.id))
    var cursors = visited
    var current = cursor
    repeat {
      if let current, !cursors.insert(current).inserted { break }
      do {
        try Task.checkCancellation()
        let page = try await snapshot.page(from: source, cursor: current)
        guard revision == resultRevision else { return }
        try Task.checkCancellation()
        pages += page.items.filter { seen.insert($0.id).inserted }
        children += page.folders.filter { known.insert($0.id).inserted }
        current = page.nextCursor.flatMap { cursors.contains($0) ? nil : $0 }
        // A whole page can be filtered out or contain only subfolders.
        if !page.items.isEmpty && pages.count > (row ?? -1) { break }
      } catch {
        guard revision == resultRevision else { return }
        if Task.isCancelled {
          if state == .loading { state = .idle }
        } else if cursor == nil {
          disconnected = isDisconnected(error)
          if disconnected && retainFolderOnDisconnect && folder != nil && (!recent.isEmpty || !folders.isEmpty) {
            state = .loaded
          } else {
            state = .failed(InboxModel.message(for: error))
          }
        } else {
          loadError = InboxModel.message(for: error)
        }
        return
      }
    } while current != nil
    recent = pages
    if folder != nil { folders = children }
    visited = cursors
    nextCursor = current
    state = .loaded
  }

  public var visibleFolders: [Folder] {
    guard !request.query.isEmpty else { return folders }
    return folders.filter { $0.name.localizedCaseInsensitiveContains(request.query) }
  }

  /// Root pinned pages shown above Folders when browsing unfiltered online Library root.
  public var rootPinned: [ArtifactSummary] {
    guard folder == nil, !isFiltering, !offline else { return [] }
    if !pinned.isEmpty { return pinned }
    return recent.filter { $0.pinned == true && $0.deletedAt == nil && $0.archived != true }
  }

  /// Fetch caller's pinned root artifacts when `library.pins` is enabled on the workspace.
  public func loadPinned(enabled: Bool) async {
    guard enabled, folder == nil, !offline, let client = source as? APIClient else {
      pinned = []
      return
    }
    if let items = try? await client.pinnedArtifacts(), !Task.isCancelled {
      pinned = items
    }
  }
}

@MainActor
@Observable
public final class FolderModel {
  public let folder: Folder
  public private(set) var state: LoadState = .idle
  public private(set) var subfolders: [Folder] = []
  public private(set) var items: [ArtifactSummary] = []

  // The folder endpoint has no query or format parameters. Match direct
  // children only, and keep paging while there are no matching pages.
  public var query = ""
  public var format: String?
  public var searchTerm: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }
  public var isFiltering: Bool { !searchTerm.isEmpty || format != nil }

  public var visibleFolders: [Folder] {
    let term = searchTerm
    guard !term.isEmpty else { return subfolders }
    return subfolders.filter { $0.name.localizedCaseInsensitiveContains(term) }
  }

  public var visibleItems: [ArtifactSummary] {
    let term = searchTerm
    return items.filter { item in
      (format == nil || item.format.lowercased() == format) &&
        (term.isEmpty || item.title.localizedCaseInsensitiveContains(term))
    }
  }

  public func clearFilters() {
    query = ""
    format = nil
  }

  private let source: any StudioDataSource

  public init(folder: Folder, source: any StudioDataSource) {
    self.folder = folder
    self.source = source
  }

  private var revision = UUID()
  private var visited = Set<String>()
  public private(set) var nextCursor: String?
  public private(set) var sort: ArtifactSort = .updated

  public func sort(by order: ArtifactSort) async {
    guard sort != order else { return }
    sort = order
    items = order.ordered(items)
    await load()
  }

  public func load() async {
    if state != .loaded { state = .loading }
    revision = UUID()
    visited.removeAll()
    nextCursor = nil
    await fetch(cursor: nil)
  }

  public func loadMore() async {
    guard let cursor = nextCursor else { return }
    await fetch(cursor: cursor)
  }

  private func fetch(cursor: String?) async {
    let request = revision
    var current = cursor
    repeat {
      if let current, !visited.insert(current).inserted { return }
      do {
        let children = try await source.folderChildren(id: folder.id, cursor: current, sort: sort)
        guard request == revision else { return }
        if current == nil { subfolders = []; items = [] }
        var foldersSeen = Set(subfolders.map(\.id))
        var pagesSeen = Set(items.map(\.id))
        subfolders += children.folders.filter { foldersSeen.insert($0.id).inserted }
        items += children.items.filter { pagesSeen.insert($0.id).inserted }
        current = children.nextCursor.flatMap { visited.contains($0) ? nil : $0 }
        nextCursor = current
      } catch {
        guard request == revision else { return }
        if let current { visited.remove(current) }
        if Task.isCancelled {
          if state == .loading { state = .idle }
        } else {
          state = .failed(InboxModel.message(for: error))
        }
        return
      }
    } while current != nil && visibleItems.isEmpty
    state = .loaded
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
  public private(set) var workspace: ReaderWorkspace?
  public private(set) var actions: ReaderActions?
  public var accessLost: Bool { workspace?.blocks(artifactId) == true }
  public var saved: SavedReading? {
    guard offline, version > 0 else { return nil }
    return workspace?.copy(of: artifactId, version: version)
  }
  public private(set) var offline = false
  public private(set) var selecting = false
  public private(set) var versionError: String?
  private var failedTarget: Int?
  private var requestedVersion: Int?
  private var pageRevision = UUID()

  public var pending: [PendingAction] { workspace?.pending(artifactId) ?? [] }
  public var earlier: Bool { version > 0 && version < (actions?.current ?? 0) }

  public func attach(_ workspace: ReaderWorkspace) {
    guard let client = data as? APIClient, client === workspace.client,
          let actions = ReaderActions(client: client, features: workspace.features, id: artifactId) else { return }
    self.workspace = workspace
    actions.workspace = workspace
    self.actions = actions
  }
  public func detach() {
    pageRevision = UUID()
    commentsRevision = UUID()
    workspace = nil
    actions = nil
    version = 0
    source = nil
    sourceError = nil
    versionError = nil
    selecting = false
    offline = false
    threads = []
    summaryPageAgent = nil
  }

  public private(set) var threads: [CommentThread] = []
  public private(set) var commentsState: LoadState = .idle
  public var sheetTab: SheetTab = .comments
  public var draft = ""
  /// Whether a new note from `sendDraft()` notifies the page's default agent.
  /// Preserved while editing and reset to `true` after a successful post.
  public var notifyPageAgent = true
  private var summaryPageAgent: MentionTarget?
  /// Resolved default page agent (including hosted `@Assistant`) when page metadata is loaded.
  public var pageAgent: MentionTarget? { actions?.page?.pageAgent ?? summaryPageAgent }
  /// The page text a voice comment is anchored to ("Anchored to highlight"), if any.
  public var voiceAnchor: String?
  /// Initial thread or reply to reveal once this page's comments load.
  public var linkedComment: CommentLink?
  public private(set) var sending = false

  private let data: any StudioDataSource

  public init(artifactId: String, title: String, version: Int, source data: any StudioDataSource) {
    self.artifactId = artifactId
    self.title = title
    self.version = version
    self.data = data
  }

  public var discussion: (any ReaderCommentSource)? { data as? any ReaderCommentSource }
  public private(set) var actionError: String?
  private var commentsRevision = UUID()

  public func clearError() { actionError = nil }

  @discardableResult
  public func post(_ draft: CommentDraft, quote: ReaderQuote?, replyTo thread: String?) async -> Bool {
    guard !sending, let discussion, !draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
          draft.query == nil else { return false }
    guard draft.recipients.count <= 10 else {
      actionError = "Choose up to 10 people and agents."
      return false
    }
    sending = true
    actionError = nil
    defer { sending = false }
    do {
      let posted: PostedComment
      if let workspace, let actions {
        guard !offline, thread != nil || quote == nil || quote?.version == version else { return false }
        let result = try await workspace.submit(page: artifactId, version: version, current: actions.current,
          thread: thread, payload: .comment(draft, quote))
        guard let result else { return true } // Durable pending row takes over the draft.
        posted = result
      } else {
        posted = try await discussion.submit(artifactId: artifactId, draft: draft, quote: quote, thread: thread)
      }
      commentsRevision = UUID()
      switch posted {
      case .thread(let created):
        threads.removeAll { $0.id == created.id }
        threads.insert(created, at: 0)
      case .reply(let reply):
        if let i = threads.firstIndex(where: { $0.id == thread }) {
          if !threads[i].comments.contains(where: { $0.id == reply.id }) {
            threads[i].comments.append(reply)
          }
        } else {
          await loadComments()
        }
      case .refresh: await loadComments()
      }
      return true
    } catch {
      actionError = InboxModel.message(for: error)
      return false
    }
  }

  public func toggleResolved(_ thread: CommentThread) async {
    guard !sending, let discussion, let index = threads.firstIndex(of: thread) else { return }
    sending = true
    defer { sending = false }
    actionError = nil
    let resolved = thread.status == "open"
    commentsRevision = UUID()
    threads[index] = thread.withStatus(resolved ? "resolved" : "open")
    do {
      let updated = try await discussion.changeStatus(artifactId: artifactId, thread: thread.id, resolved: resolved)
      guard updated.id == thread.id else { throw APIError.decodingError("Unexpected thread") }
      if let i = threads.firstIndex(where: { $0.id == thread.id }) { threads[i] = updated }
    } catch {
      if let i = threads.firstIndex(where: { $0.id == thread.id }) { threads[i] = thread }
      actionError = InboxModel.message(for: error)
    }
  }

  /// Stop replies in `thread` reaching `agentKey` (`removed: true`) or restore it (`removed: false`),
  /// updating local thread state optimistically and rolling back on refusal or error.
  @discardableResult
  public func setThreadAgent(_ agentKey: String, in thread: CommentThread, removed: Bool) async -> Bool {
    guard !sending, let discussion, let index = threads.firstIndex(where: { $0.id == thread.id }) else { return false }
    sending = true
    defer { sending = false }
    actionError = nil
    let previous = threads[index]
    commentsRevision = UUID()
    threads[index] = previous.withAgent(agentKey, removed: removed)
    do {
      try await discussion.setThreadAgent(artifactId: artifactId, thread: thread.id,
                                          agentKey: agentKey, removed: removed)
      return true
    } catch {
      if let i = threads.firstIndex(where: { $0.id == thread.id }) { threads[i] = previous }
      actionError = InboxModel.message(for: error)
      return false
    }
  }

  public func load() async {
    if actions != nil {
      await display(requestedVersion)
      if !offline && source != nil { await loadComments() }
      return
    }
    async let s: Void = loadSource()
    async let c: Void = loadComments()
    async let m: Void = loadSummary()
    _ = await (s, c, m)
  }

  private func loadSummary() async {
    guard version == 0 || title.isEmpty || summaryPageAgent == nil,
          let summary = try? await data.artifact(id: artifactId) else { return }
    if title.isEmpty { title = summary.title }
    if version == 0 { version = summary.currentVersion }
    summaryPageAgent = summary.pageAgent
  }

  public func loadSource() async {
    if actions != nil { await load(); return }
    do {
      source = try await data.readerSource(artifactId: artifactId)
      sourceError = nil
    } catch {
      sourceError = InboxModel.message(for: error)
    }
  }

  /// Fetch the authoritative version before minting the exact layer that
  /// selection, offline reading and PDF export will use.
  public func display(_ requested: Int?) async {
    guard let actions, let workspace else { return }
    let revision = UUID()
    pageRevision = revision
    selecting = true
    defer { if revision == pageRevision { selecting = false } }
    versionError = nil
    sourceError = nil
    var expected = requested
    do {
      if workspace.offline { await workspace.reconnect() }
      guard workspace.features.readerActions else { throw APIError.forbidden }
      if workspace.offline { throw URLError(.notConnectedToInternet) }
      try await actions.refresh()
      guard revision == pageRevision, let page = actions.page else { return }
      title = page.title
      let target = requested ?? page.currentVersion
      expected = target
      guard target > 0 && target <= page.currentVersion else { throw APIError.notFound }
      let live = try await actions.client.readerSource(artifactId: artifactId, version: target)
      guard revision == pageRevision, !Task.isCancelled, !accessLost else { return }
      requestedVersion = requested
      version = target
      offline = false
      source = live
    } catch {
      guard revision == pageRevision, !Task.isCancelled else { return }
      if let api = error as? APIError, api == .forbidden || api == .unauthorized {
        await workspace.accessLost(artifactId)
      }
      if accessLost {
        source = nil
        title = ""
        version = 0
        offline = false
        threads = []
        commentsRevision = UUID()
        sourceError = InboxModel.message(for: error)
      } else if isDisconnected(error) {
        requestedVersion = requested
        useSaved(version: expected ?? (version > 0 ? version : nil))
      } else if source != nil || saved != nil {
        // Keep the permitted layer mounted, including its selection and scroll.
        // The check in Versions remains on the displayed layer until success.
        failedTarget = expected
        versionError = expected.map { "Couldn’t load v\($0). Still showing v\(version)." }
          ?? "Couldn’t load the latest version."
      } else {
        requestedVersion = requested
        sourceError = InboxModel.message(for: error)
      }
    }
  }

  public func retryVersion() async {
    guard versionError != nil, !selecting else { return }
    await display(failedTarget)
  }

  private func useSaved(version target: Int?) {
    guard let workspace else { return }
    workspace.disconnected()
    source = nil
    offline = true
    let copy = workspace.copy(of: artifactId, version: target)
    version = copy?.page.currentVersion ?? target ?? 0
    if let copy { title = copy.page.title }
    threads = []
    commentsRevision = UUID()
  }

  public func navigationFailed(_ error: Error, page: ReaderPage) {
    guard source == .viewer(page), actions != nil, isDisconnected(error) else { return }
    useSaved(version: version)
  }

  public func remember(document: String, displayed: Int) async {
    guard let page = actions?.page, source != nil, !offline, version == displayed else { return }
    await workspace?.save(page: page, version: displayed, document: document)
  }

  public func loadComments() async {
    guard !offline else { return }
    let revision = UUID()
    commentsRevision = revision
    if commentsState == .idle { commentsState = .loading }
    do {
      let list = try await data.comments(artifactId: artifactId)
      guard revision == commentsRevision else { return }
      threads = list.threads
      commentsState = .loaded
    } catch {
      guard revision == commentsRevision else { return }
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

  /// Authors and agents on this page's threads as mention targets, used as a
  /// fallback when the workspace mention directory is unavailable. Deduplicates
  /// by authoritative identity (`key` or `userID`), never by display name.
  public var mentionableTargets: [MentionTarget] {
    var seen = Set<String>()
    var seenAgentNames = Set<String>()
    var targets: [MentionTarget] = []
    for t in threads {
      if let threadAgents = t.agents {
        for agent in threadAgents where !agent.key.isEmpty {
          let target = MentionTarget(
            name: agent.name,
            key: agent.key,
            product: agent.product,
            machine: agent.machine,
            animal: agent.animal,
            hosted: agent.hosted,
            linked: agent.linked
          )
          if seen.insert(target.id).inserted {
            seenAgentNames.insert(agent.name.lowercased())
            targets.append(target)
          }
        }
      }
      for c in t.comments {
        let target: MentionTarget?
        if c.author.kind == .agent {
          let explicitKey = c.author.id.flatMap { $0.isEmpty ? nil : $0 }
          if explicitKey == nil && seenAgentNames.contains(c.author.name.lowercased()) {
            target = nil
          } else {
            let agentKey = explicitKey ?? "agent:\(c.author.name.lowercased())"
            target = MentionTarget(
              name: c.author.name,
              key: agentKey,
              handle: c.author.handle,
              product: c.author.product,
              animal: c.author.animal
            )
          }
        } else if c.author.me != true, let id = c.author.id, !id.isEmpty {
          target = MentionTarget(name: c.author.name, userID: id, handle: c.author.handle)
        } else {
          target = nil
        }
        if let target, seen.insert(target.id).inserted {
          if target.key != nil {
            seenAgentNames.insert(target.name.lowercased())
          }
          targets.append(target)
        }
      }
    }
    return Array(targets.prefix(4))
  }

  /// The count on "Comments (N)": open threads on the page.
  public var commentCount: Int { threads.filter { $0.status == "open" }.count }

  public var askPillLabel: String? { Presentation.asksForYouLabel(openAsksForYou.count) }

  @discardableResult
  public func answer(_ card: AskCard, optionId: String) async -> Bool {
    guard !sending else { return false }
    sending = true
    defer { sending = false }
    actionError = nil
    do {
      guard !offline, !pending.contains(where: { $0.pickID == card.id }) else { return false }
      if let workspace, let actions, card.comment.canQueue {
        guard try await workspace.submit(page: artifactId, version: version, current: actions.current,
          thread: card.threadId, payload: .pick(card.comment, optionId)) != nil else { return false }
      } else {
        try await data.answerAsk(
          artifactId: artifactId, threadId: card.threadId, commentId: card.comment.id, optionId: optionId
        )
      }
      await loadComments()
      return true
    } catch {
      actionError = InboxModel.message(for: error)
      return false
    }
  }

  /// Inbox voice replies stay in their thread, even if the request fails.
  @discardableResult
  public func sendDraft(replyTo threadId: String? = nil) async -> Bool {
    await sendDraft(CommentDraft(draft, notifyPageAgent: notifyPageAgent), replyTo: threadId)
  }

  /// Sends a legacy comment or reply while preserving any committed mention
  /// identities (`mentions` agent keys and `people` member IDs) via `discussion`.
  @discardableResult
  public func sendDraft(_ commentDraft: CommentDraft, replyTo threadId: String? = nil) async -> Bool {
    let body = commentDraft.text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !body.isEmpty, !sending else { return false }
    var outgoing = commentDraft
    if threadId == nil {
      outgoing.notifyPageAgent = notifyPageAgent
    }
    if outgoing.recipients.count > 10 {
      commentsState = .failed("Choose up to 10 people and agents.")
      return false
    }
    sending = true
    defer { sending = false }
    do {
      if !outgoing.recipients.isEmpty, let discussion {
        _ = try await discussion.submit(
          artifactId: artifactId,
          draft: outgoing,
          quote: nil,
          thread: threadId,
          notifyPageAgent: threadId == nil ? notifyPageAgent : nil
        )
      } else if let threadId {
        try await data.reply(artifactId: artifactId, threadId: threadId, body: body)
      } else {
        try await data.addNote(artifactId: artifactId, body: body, notifyPageAgent: notifyPageAgent ? nil : false)
      }
      draft = ""
      if threadId == nil { notifyPageAgent = true }
      await loadComments()
      return true
    } catch {
      commentsState = .failed(InboxModel.message(for: error))
      return false
    }
  }
}
