import Foundation
import Observation

public struct InboxSection: Identifiable, Equatable, Sendable {
  public let id: String
  public let title: String?
  public var items: [InboxItem]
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
  public var filters = InboxFilters()
  public private(set) var state = LoadState.idle
  public private(set) var nextPage: Int?
  public private(set) var saved: [SavedSearch] = []
  public private(set) var saving = false
  public var error: String?
  public var saveError: String?
  public var notice: String?
  public var revealedID: String?

  private let client: APIClient
  private let preferences: UserDefaults
  private let account: String
  private var result: InboxFilters?
  private var rows = [InboxItem]()
  private var total: Int
  private var revision = 0
  private var refreshing = false
  private var loadingPage = false
  private var pending = [String: Int]()

  public init(client: APIClient, account: String, badge: Int = 0, preferences: UserDefaults = .standard) {
    self.client = client
    self.account = account
    self.preferences = preferences
    total = badge
  }

  public var badge: Int { max(0, total + pending.values.reduce(0, +)) }
  public var sections: [InboxSection] {
    guard result == filters else { return [] }
    return filters.sections(rows.filter { pending[$0.id] == nil })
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
        try await Task.sleep(for: .milliseconds(250))
      }
      try Task.checkCancellation()
      async let search = client.searchInbox(query: selection.query, scope: selection.scope, order: selection.order)
      let own = selection.showsOwnAsks ? try? await client.openAsks(own: true) : []
      let page = try await search
      guard token == revision, filters == selection, !Task.isCancelled else { return }
      rows = own ?? []
      if own == nil { error = "Couldn’t load your open asks. Pull to retry." }
      append(page, selection: selection)
      if let revealedID, !rows.contains(where: { $0.id == revealedID && ($0.canSnooze || $0.canMarkDone) }) {
        self.revealedID = nil
      }
      if selection.countsAll { total = page.total }
      result = selection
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
        if a.createdAt == b.createdAt { return a.id < b.id }
        return selection.order == .newest ? a.createdAt > b.createdAt : a.createdAt < b.createdAt
      }
    }
    nextPage = page.hasMore && page.page < 100 && !page.items.isEmpty ? page.page + 1 : nil
  }

  public func opened(_ item: InboxItem) async {
    guard item.canMarkDone, item.readAt == nil else { return }
    do { try await client.markInboxRead(ids: [item.id]) }
    catch { self.error = "Couldn’t mark this update as read. " + InboxModel.message(for: error) }
  }

  public func refreshBadge() async {
    guard !filters.countsAll, pending.isEmpty else { return }
    let token = revision
    if let counts = try? await client.me().inbox, !Task.isCancelled,
       revision == token, pending.isEmpty { total = counts.needsYou }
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
    guard result == filters, rows.contains(item), pending[item.id] == nil else { return }
    let selection = filters
    let delta = action == .wake ? 1 : (item.isPending && item.snoozed != true ? -1 : 0)
    pending[item.id] = delta
    error = nil
    notice = nil
    revealedID = nil
    do {
      try await client.triage(item, action: action)
      pending[item.id] = nil
      total = max(0, total + delta)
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
