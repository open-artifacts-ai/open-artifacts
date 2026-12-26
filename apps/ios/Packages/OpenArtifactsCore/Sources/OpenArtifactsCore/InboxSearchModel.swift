import Foundation
import Observation

public struct InboxSection: Identifiable, Equatable, Sendable {
  public let id: String
  public let title: String?
  public var items: [InboxItem]
}

/// Lifecycle for an eligible inline Ask pick in TriageInbox.
/// Mirrors the web 5-second grace period: Undo sends nothing, Send now commits
/// strictly once, pending rows stay visible without a success mark or amber warning,
/// and uncertain network failures never blindly retry.
public enum InlineAskPhase: Equatable, Sendable {
  case grace(optionId: String, optionLabel: String, secondsRemaining: Int, requestId: UUID)
  case sending(optionId: String, optionLabel: String, requestId: UUID)
  case uncertain(optionId: String, optionLabel: String, requestId: UUID, message: String)

  public var selectedOptionId: String {
    switch self {
    case .grace(let optionId, _, _, _),
         .sending(let optionId, _, _),
         .uncertain(let optionId, _, _, _):
      return optionId
    }
  }

  public var isGrace: Bool {
    if case .grace = self { return true }
    return false
  }

  public var isSending: Bool {
    if case .sending = self { return true }
    return false
  }

  public var isUncertain: Bool {
    if case .uncertain = self { return true }
    return false
  }
}

extension InboxFilters {
  /// Preserve the order returned by the search API within and between groups.
  func sections(_ items: [InboxItem]) -> [InboxSection] {
    var indices = [String: Int]()
    var result = [InboxSection]()
    for item in items {
      let key: String
      let title: String?
      switch group {
      case .none:
        key = "all"
        title = history ? "All Inbox" : nil
      case .project:
        key = item.project?.namespace ?? ""
        title = item.project?.label ?? "No project"
      case .agent:
        let name = item.actor?.role?.name ?? item.actor?.name
        key = [item.project?.namespace, item.actor?.id, name].compactMap { $0 }.joined(separator: "\u{0}")
        title = name ?? item.machineLabel ?? "Updates"
      case .page:
        key = item.artifact?.id ?? ("page:" + (item.machineLabel ?? item.id))
        title = item.artifact?.title ?? item.machineLabel ?? "Updates"
      }
      if let index = indices[key] {
        result[index].items.append(item)
      } else {
        indices[key] = result.count
        result.append(InboxSection(id: key, title: title, items: [item]))
      }
    }
    return result
  }

  /// Compile once per result page. The API ORs multiple from: terms, so a
  /// translated agent name must still intersect any explicit sender filter.
  var accepts: (InboxItem) -> Bool {
    let parsed = InboxQuery(text)
    let names = parsed.tokens.filter { $0.namesAgent && !$0.negated }.map(\.value)
    let senders = parsed.tokens.filter { $0.qualifier == "from" && $0.positive != nil }.map(\.value)
    let later = chip == .snoozed || parsed.positive.contains("is:snoozed")
    let decisions = parsed.history
    return { item in
      if !names.isEmpty {
        guard let actor = item.actor, actor.kind == .agent else { return false }
        let fields = [actor.name, actor.handle, actor.role?.name, actor.session].compactMap { $0?.lowercased() }
        func matches(_ name: String) -> Bool { fields.contains { $0.contains(name) } }
        guard names.contains(where: matches) else { return false }
        if !senders.isEmpty && !senders.contains(where: { sender in
          switch sender {
          case "agent": true
          case "human": false
          case "me": actor.me == true || item.decision?.decidedByMe == true
          default: matches(sender)
          }
        }) { return false }
      }
      if decisions { return item.decision?.status == "decided" || item.kind == "decision" }
      if segment == .updates { return !item.isPending }
      // Older workspaces can still label mentions as Needs you.
      return item.isPending && (item.snoozed == true) == later
    }
  }
}

@MainActor
@Observable
public final class InboxSearchModel {
  public static let defaultGraceSeconds = 5

  public var filters = InboxFilters()
  public private(set) var state = LoadState.idle
  public private(set) var nextPage: Int?
  public private(set) var saved: [SavedSearch] = []
  public private(set) var saving = false
  public private(set) var unreadUpdates: Int
  public private(set) var markingAllRead = false
  /// Hydrated open asks keyed by inbox item id (`ask:<commentId>`), for inline choices.
  public private(set) var inlineAsks: [String: InboxModel.AskRef] = [:]
  /// Active 5-second grace / in-flight / uncertain inline choice state per inbox item id.
  public private(set) var inlinePhases: [String: InlineAskPhase] = [:]
  /// Increments after each successful server load so views can re-hydrate inline ask
  /// metadata after pull-to-refresh without refetching on every debounced keystroke.
  public private(set) var loadedRevision = 0
  public var error: String?
  public var saveError: String?
  public var notice: String?
  public var revealedID: String?

  private let client: APIClient
  private let preferences: UserDefaults
  private let account: String
  private let graceSeconds: Int
  private let sleepTick: @Sendable (Duration) async throws -> Void
  private var result: InboxFilters?
  private var rows = [InboxItem]()
  private var total: Int
  private var revision = 0
  private var refreshing = false
  private var loadingPage = false
  private var pending = [String: Int]()
  private var locallyReadIDs = Set<String>()
  private var hydratedCommentsRevision = -1
  private var hydratedComments: [String: CommentList] = [:]
  private var graceTasks: [String: Task<Void, Never>] = [:]

  public init(
    client: APIClient,
    account: String,
    badge: Int = 0,
    unreadUpdates: Int = 0,
    preferences: UserDefaults = .standard,
    graceSeconds: Int = InboxSearchModel.defaultGraceSeconds,
    sleepTick: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
  ) {
    self.client = client
    self.account = account
    self.preferences = preferences
    self.graceSeconds = max(1, graceSeconds)
    self.sleepTick = sleepTick
    total = badge
    self.unreadUpdates = max(0, unreadUpdates)
  }

  public var badge: Int { max(0, total + pending.values.reduce(0, +)) }

  public func isUnread(_ item: InboxItem) -> Bool {
    item.level == .update && item.readAt == nil && !locallyReadIDs.contains(item.id)
  }

  public var sections: [InboxSection] {
    guard result == filters else { return [] }
    let hidesReadUpdates = filters.segment == .updates
      && (filters.chip == .unread || InboxQuery(filters.text).positive.contains("is:unread"))
    let visible = rows.filter { item in
      guard pending[item.id] == nil else { return false }
      if hidesReadUpdates && locallyReadIDs.contains(item.id) { return false }
      return true
    }
    return filters.sections(visible)
  }

  public var suggestions: [String] {
    let agents = rows.filter { $0.actor?.kind == .agent }
    let sample = agents.first ?? rows.first
    func term(_ key: String, _ value: String?) -> String {
      guard let value, !value.isEmpty else { return key + ":" }
      let word = (key == "from" || key == "agent") ? value :
        (value.split(whereSeparator: \.isWhitespace).first.map(String.init) ?? value)
      guard word.count <= 30 else { return key + ":" }
      let escaped = word.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"")
      let quoted = word != escaped || word.contains(where: \.isWhitespace) || word.contains("'")
      return key + ":" + (quoted ? "\"\(escaped)\"" : word)
    }
    return [term("project", sample?.project?.label.lowercased()), term("from", sample?.actor?.name),
            term("folder", sample?.folder?.name.lowercased()), "type:ask", "is:blocking",
            term("agent", agents.last?.actor?.name), term("page", sample?.artifact?.title),
            "is:decided", "is:changed", "type:mention"]
  }

  public func load(debounce: Bool = false) async {
    let selection = filters
    revision += 1
    let token = revision
    refreshing = true
    defer { if token == revision { refreshing = false } }
    error = nil
    loadingPage = false
    nextPage = nil
    if result != selection {
      revealedID = nil
      state = .loading
    }
    do {
      if debounce, let result, selection.text != result.text, !selection.text.isEmpty {
        try await sleepTick(.milliseconds(250))
      }
      try Task.checkCancellation()
      async let search = client.searchInbox(query: selection.query, scope: selection.scope, order: selection.order)
      let own = selection.showsOwnAsks ? try? await client.openAsks(own: true) : []
      let page = try await search
      guard token == revision, filters == selection, !Task.isCancelled else { return }
      // Hold any rows that have an active grace countdown, in-flight send, or uncertain state
      // so a background refresh never drops a pending decision before confirmation.
      let heldRows = rows.filter { inlinePhases[$0.id] != nil && selection.accepts($0) }
      rows = (own ?? []) + heldRows
      if own == nil { error = "Couldn’t load your open asks. Pull to retry." }
      append(page, selection: selection)
      if let revealedID, !rows.contains(where: { $0.id == revealedID && ($0.canSnooze || $0.canMarkDone) }) {
        self.revealedID = nil
      }
      if selection.countsAll { total = page.total }
      if selection.segment == .updates {
        // Reconcile locally read ids once the server page reflects them.
        let stillUnreadOnServer = Set(page.items.filter { $0.readAt == nil }.map(\.id))
        locallyReadIDs.formIntersection(stillUnreadOnServer)
      }
      let liveIds = Set(rows.map(\.id))
      inlineAsks = inlineAsks.filter { liveIds.contains($0.key) || inlinePhases[$0.key] != nil }
      result = selection
      loadedRevision += 1
      state = .loaded
    } catch {
      guard token == revision, filters == selection, !Task.isCancelled else { return }
      let message = InboxModel.message(for: error)
      if result == selection, !rows.isEmpty {
        self.error = "Couldn’t refresh. \(message)"
      } else {
        state = .failed(message)
      }
    }
  }

  public func loadMore() async {
    guard let page = nextPage, !loadingPage, let result, result == filters else { return }
    let token = revision
    loadingPage = true
    defer { if token == revision { loadingPage = false } }
    do {
      let more = try await client.searchInbox(query: result.query, scope: result.scope, order: result.order, page: page)
      guard token == revision, result == filters, !Task.isCancelled else { return }
      append(more, selection: result)
    } catch {
      guard token == revision, !Task.isCancelled else { return }
      self.error = InboxModel.message(for: error)
    }
  }

  private func append(_ page: InboxSearchPage, selection: InboxFilters) {
    var ids = Set(rows.map(\.id))
    let include = selection.accepts
    rows += page.items.filter { include($0) && ids.insert($0.id).inserted }
    if selection.showsOwnAsks {
      rows.sort { a, b in
        switch selection.order {
        case .newest:
          if a.createdAt == b.createdAt { return a.id < b.id }
          return a.createdAt > b.createdAt
        case .oldest:
          if a.createdAt == b.createdAt { return a.id < b.id }
          return a.createdAt < b.createdAt
        case .unread:
          let aUnread = isUnread(a) ? 0 : 1
          let bUnread = isUnread(b) ? 0 : 1
          if aUnread != bUnread { return aUnread < bUnread }
          if a.createdAt == b.createdAt { return a.id < b.id }
          return a.createdAt > b.createdAt
        case .priority:
          let aRank = a.isOwnOpenAsk || a.kind == "mention" ? 0 : 1
          let bRank = b.isOwnOpenAsk || b.kind == "mention" ? 0 : 1
          if aRank != bRank { return aRank < bRank }
          if a.createdAt == b.createdAt { return a.id < b.id }
          return a.createdAt > b.createdAt
        }
      }
    }
    nextPage = page.hasMore && page.page < 100 && !page.items.isEmpty ? page.page + 1 : nil
  }

  public func opened(_ item: InboxItem) async {
    guard item.canMarkDone, isUnread(item) else { return }
    let previousUnread = unreadUpdates
    locallyReadIDs.insert(item.id)
    unreadUpdates = max(0, unreadUpdates - 1)
    do {
      try await client.markInboxRead(ids: [item.id])
    } catch {
      locallyReadIDs.remove(item.id)
      unreadUpdates = previousUnread
      self.error = "Couldn’t mark this update as read. " + InboxModel.message(for: error)
    }
  }

  /// Mark all unread Updates read. Never touches Needs you counts or pending asks.
  public func markAllUpdatesRead() async {
    guard !markingAllRead, unreadUpdates > 0 else { return }
    markingAllRead = true
    defer { markingAllRead = false }
    let previousUnread = unreadUpdates
    let previousReadIDs = locallyReadIDs
    error = nil
    notice = nil
    unreadUpdates = 0
    for item in rows where item.level == .update && item.readAt == nil {
      locallyReadIDs.insert(item.id)
    }
    do {
      try await client.markAllUpdatesRead()
      notice = "Marked all read"
    } catch {
      unreadUpdates = previousUnread
      locallyReadIDs = previousReadIDs
      self.error = "Couldn’t mark updates read. " + InboxModel.message(for: error)
    }
  }

  public func refreshBadge() async {
    let token = revision
    guard let counts = try? await client.me().inbox, !Task.isCancelled, revision == token else { return }
    if !filters.countsAll && pending.isEmpty && inlinePhases.isEmpty {
      total = counts.needsYou
    }
    if !markingAllRead {
      unreadUpdates = max(0, counts.unreadUpdates)
    }
  }

  // MARK: - Inline Ask Choices with 5-Second Grace Period

  /// Hydrate the open CommentAsk for an Inbox ask item so eligible asks can render inline choices.
  public func loadInlineAsk(for item: InboxItem) async {
    guard item.kind == "ask", item.isPending, item.snoozed != true, !item.isOwnOpenAsk,
          let artifactId = item.artifact?.id,
          let link = item.commentLink,
          let threadId = link.threadId,
          let commentId = link.commentId else { return }
    if inlineAsks[item.id] != nil && hydratedCommentsRevision == loadedRevision { return }
    let current = loadedRevision
    if hydratedCommentsRevision != current {
      hydratedCommentsRevision = current
      hydratedComments.removeAll()
    }
    let list: CommentList
    if let cached = hydratedComments[artifactId] {
      list = cached
    } else {
      guard let fetched = try? await client.comments(artifactId: artifactId),
            !Task.isCancelled, loadedRevision == current else { return }
      hydratedComments[artifactId] = fetched
      list = fetched
    }
    guard let thread = list.threads.first(where: { $0.id == threadId && $0.status == "open" }),
          let comment = thread.comments.first(where: { $0.id == commentId }),
          let ask = comment.ask, ask.isOpen else {
      if inlinePhases[item.id] == nil {
        inlineAsks[item.id] = nil
      }
      return
    }
    inlineAsks[item.id] = InboxModel.AskRef(
      artifactId: artifactId, threadId: threadId, commentId: comment.id, ask: ask
    )
  }

  /// Test & runtime helper: registers a known AskRef for an item (e.g., when already hydrated).
  public func registerInlineAsk(_ ref: InboxModel.AskRef, for itemId: String) {
    inlineAsks[itemId] = ref
  }

  /// Start the 5-second local grace period for an eligible inline Ask option.
  /// Nothing is sent to the server until "Send now" is tapped or the countdown expires.
  @discardableResult
  public func chooseInlineOption(itemId: String, optionId: String) -> Bool {
    guard let ref = inlineAsks[itemId],
          ref.ask.isEligibleForInlineChoice,
          let option = ref.ask.options.first(where: { $0.id == optionId }),
          inlinePhases[itemId] == nil else { return false }
    error = nil
    notice = nil
    revealedID = nil
    let requestId = UUID()
    let initialSeconds = graceSeconds
    inlinePhases[itemId] = .grace(
      optionId: optionId, optionLabel: option.label, secondsRemaining: initialSeconds, requestId: requestId
    )
    let sleepTick = self.sleepTick
    graceTasks[itemId]?.cancel()
    graceTasks[itemId] = Task { [weak self] in
      var remaining = initialSeconds
      while remaining > 0 {
        do {
          try await sleepTick(.seconds(1))
        } catch {
          return
        }
        guard let self, !Task.isCancelled else { return }
        guard case .grace(let currentOption, let label, _, let currentRequest) = self.inlinePhases[itemId],
              currentRequest == requestId else { return }
        remaining -= 1
        if remaining > 0 {
          self.inlinePhases[itemId] = .grace(
            optionId: currentOption, optionLabel: label, secondsRemaining: remaining, requestId: requestId
          )
        }
      }
      guard let self, !Task.isCancelled else { return }
      guard case .grace(_, _, _, let currentRequest) = self.inlinePhases[itemId],
            currentRequest == requestId else { return }
      self.graceTasks[itemId] = nil
      await self.commitInlineChoice(itemId: itemId, fromTimer: true)
    }
    return true
  }

  /// Cancel an active grace countdown locally. Sends nothing to the server and keeps the row in place.
  public func undoInlineChoice(itemId: String) {
    guard case .grace = inlinePhases[itemId] else { return }
    graceTasks[itemId]?.cancel()
    graceTasks[itemId] = nil
    inlinePhases[itemId] = nil
  }

  /// Cancel all active grace countdowns locally (e.g., on workspace switch or view teardown).
  /// Never cancels in-flight `.sending` writes or clears `.uncertain` locks.
  public func cancelPendingGraceChoices() {
    for (itemId, phase) in inlinePhases where phase.isGrace {
      graceTasks[itemId]?.cancel()
      graceTasks[itemId] = nil
      inlinePhases[itemId] = nil
    }
  }

  /// Commit an active grace choice immediately. Guaranteed to dispatch strictly once per selection.
  @discardableResult
  public func sendInlineChoiceNow(itemId: String) async -> Bool {
    await commitInlineChoice(itemId: itemId, fromTimer: false)
  }

  @discardableResult
  private func commitInlineChoice(itemId: String, fromTimer: Bool) async -> Bool {
    guard case .grace(let optionId, let optionLabel, _, let requestId) = inlinePhases[itemId],
          let ref = inlineAsks[itemId],
          ref.ask.isEligibleForInlineChoice else { return false }
    // Transition synchronously BEFORE any await so concurrent timer expiry or double-tap cannot replay.
    // Never cancel the running grace task when invoked by that timer itself.
    if !fromTimer {
      graceTasks[itemId]?.cancel()
    }
    graceTasks[itemId] = nil
    inlinePhases[itemId] = .sending(optionId: optionId, optionLabel: optionLabel, requestId: requestId)
    error = nil
    notice = nil
    do {
      try await client.answerAsk(
        artifactId: ref.artifactId, threadId: ref.threadId, commentId: ref.commentId,
        optionId: optionId, requestID: requestId
      )
      inlinePhases[itemId] = nil
      inlineAsks[itemId] = nil
      total = max(0, total - 1)
      rows.removeAll { $0.id == itemId }
      notice = "Answer recorded"
      return true
    } catch {
      if Self.isDefiniteRefusal(error) {
        inlinePhases[itemId] = nil
        if case APIError.serverError(409) = error {
          await load()
          self.error = "This ask was answered elsewhere. Your choice was not sent."
        } else {
          self.error = "Your answer wasn’t sent. " + InboxModel.message(for: error)
        }
      } else {
        // Never retry an uncertain write! Lock the row and direct the user to full context to verify.
        inlinePhases[itemId] = .uncertain(
          optionId: optionId,
          optionLabel: optionLabel,
          requestId: requestId,
          message: "Couldn’t confirm whether your answer was sent. Open the page to check before choosing again."
        )
        self.error = "Couldn’t confirm whether your answer was sent. Open the page to check."
      }
      return false
    }
  }

  private static func isDefiniteRefusal(_ error: Error) -> Bool {
    switch error as? APIError {
    case .unauthorized?, .forbidden?, .notFound?:
      return true
    case .serverError(let code)?:
      return (400..<500).contains(code)
    default:
      return false
    }
  }

  public func ownQuestion(_ item: InboxItem) async -> CommentAsk? {
    try? await client.ownAsk(item)
  }

  public func withdrawalDetails(_ item: InboxItem) async -> CommentAsk? {
    guard item.isOwnOpenAsk else { return nil }
    do {
      return try await client.ownAsk(item)
    } catch APIError.serverError(409) {
      await load()
      self.error = "This ask has changed. Its current status is in the conversation."
      return nil
    } catch {
      self.error = "Couldn’t check this ask. " + InboxModel.message(for: error)
      return nil
    }
  }

  /// In-flight rows are hidden independently. A failed operation cannot
  /// restore another row that was successfully moved in the meantime.
  public func perform(_ action: InboxAction, on item: InboxItem) async {
    guard result == filters, rows.contains(item), pending[item.id] == nil, inlinePhases[item.id] == nil else { return }
    let selection = filters
    let delta = action == .wake ? 1 : (item.isPending && item.snoozed != true ? -1 : 0)
    let wasUnreadUpdate = action == .done && isUnread(item)
    pending[item.id] = delta
    error = nil
    notice = nil
    revealedID = nil
    do {
      try await client.triage(item, action: action)
      pending[item.id] = nil
      total = max(0, total + delta)
      if wasUnreadUpdate {
        locallyReadIDs.insert(item.id)
        unreadUpdates = max(0, unreadUpdates - 1)
      }
      rows.removeAll { $0.id == item.id }
      guard selection == filters else { await load(); return }
      switch action {
      case .snooze:
        filters.select(.snoozed)
      case .wake:
        filters = InboxFilters()
        notice = "Returned to Needs you"
      case .withdraw:
        filters = InboxFilters()
        notice = "Ask withdrawn"
      case .done:
        notice = "Marked done"
      }
      // Rebase pagination and discard any pre-write response still in
      // flight. A filter change already triggers a new task in the view.
      if filters == selection, refreshing || nextPage != nil { await load() }
    } catch {
      pending[item.id] = nil
      if case APIError.serverError(409) = error { await load() }
      self.error = "Couldn’t \(action.name == "unsnooze" ? "wake" : action.name == "done" ? "mark done" : action.name). "
        + InboxModel.message(for: error)
    }
  }

  public func loadSaved() async {
    saveError = nil
    do { saved = try await client.savedSearches() }
    catch { if !Task.isCancelled { saveError = InboxModel.message(for: error) } }
  }

  // The synced schema stores name and query only. Scope presentation state
  // to the signed-in workspace, user and revision of this exact server row.
  private func key(_ search: SavedSearch) -> String {
    "oa.inbox.view.\(account).\(search.id).\(search.updatedAt)"
  }

  public func save(name: String) async -> Bool {
    let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
    let view = filters
    guard !saving, !name.isEmpty, name.utf16.count <= 64 else { return false }
    guard view.savedQuery.utf16.count <= 500, InboxQuery(view.savedQuery).tokens.count <= 20 else {
      saveError = "Use up to 500 characters and 20 search terms, including the quick view."
      return false
    }
    saving = true
    defer { saving = false }
    saveError = nil
    do {
      let filter = try await client.saveSearch(name: name, query: view.savedQuery)
      preferences.set(try JSONEncoder().encode(view), forKey: key(filter))
      saved.append(filter)
      notice = "Search saved"
      return true
    } catch {
      saveError = "Couldn’t save search. Check its name and qualifiers and try again."
      return false
    }
  }

  /// Rename an existing saved search. Preserves the original saved query and rolls back cleanly on failure.
  public func renameSaved(_ search: SavedSearch, to rawName: String) async -> Bool {
    let name = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !saving, !name.isEmpty, name.utf16.count <= 64 else { return false }
    saving = true
    defer { saving = false }
    saveError = nil
    let previous = saved
    let oldKey = key(search)
    let preservedData = preferences.data(forKey: oldKey)
    do {
      let updated = try await client.renameSearch(id: search.id, name: name)
      if let index = saved.firstIndex(where: { $0.id == search.id }) {
        saved[index] = updated
      }
      if let preservedData {
        preferences.set(preservedData, forKey: key(updated))
        if oldKey != key(updated) { preferences.removeObject(forKey: oldKey) }
      }
      notice = "Search renamed"
      return true
    } catch {
      saved = previous
      saveError = "Couldn’t rename search. " + InboxModel.message(for: error)
      return false
    }
  }

  /// Delete a saved search after user confirmation. Rolls back with visible feedback if the server refuses.
  public func deleteSaved(_ search: SavedSearch) async -> Bool {
    guard !saving else { return false }
    saving = true
    defer { saving = false }
    saveError = nil
    let previous = saved
    saved.removeAll { $0.id == search.id }
    do {
      try await client.deleteSearch(id: search.id)
      preferences.removeObject(forKey: key(search))
      notice = "Search deleted"
      return true
    } catch {
      saved = previous
      saveError = "Couldn’t delete search. " + InboxModel.message(for: error)
      return false
    }
  }

  public func restore(_ search: SavedSearch) {
    if let data = preferences.data(forKey: key(search)),
       let view = try? JSONDecoder().decode(InboxFilters.self, from: data), view.savedQuery == search.query {
      filters = view
    } else {
      var view = InboxFilters()
      if search.query == "-is:open" { view.select(.updates) }
      else if search.query != "is:open" { view.search(search.query) }
      filters = view
    }
  }
}
