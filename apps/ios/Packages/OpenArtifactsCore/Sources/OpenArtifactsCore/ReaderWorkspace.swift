import Foundation
import Observation

public struct PendingAction: Codable, Equatable, Sendable, Identifiable {
  public enum State: Codable, Equatable, Sendable {
    case waiting, failed, staleQuote, missingThread, conflict(String)
  }
  public enum Payload: Codable, Equatable, Sendable {
    case comment(CommentDraft, ReaderQuote?)
    case pick(Comment, String)
  }
  public let id: UUID
  public let pageID: String
  public let version: Int
  let currentAtCreation: Int
  public let threadID: String?
  public let payload: Payload
  public internal(set) var state: State = .waiting

  public var pickID: String? {
    if case .pick(let comment, _) = payload { return comment.id }
    return nil
  }
  public var card: ReaderModel.AskCard? {
    guard case .pick(let comment, _) = payload, comment.ask != nil, let threadID else { return nil }
    return ReaderModel.AskCard(threadId: threadID, comment: comment)
  }
}

extension Comment {
  // Action options, sign-offs and passkey approvals need their own live flow.
  var canQueue: Bool {
    guard let ask, ask.role == "decide", ask.isOpen, editedAt == nil, ask.irreversible != true,
          ask.confirm == nil, ask.shape == nil, !ask.options.contains(where: { $0.action != nil }) else { return false }
    return true
  }
}

extension APIClient {
  /// Ask whether the exact request committed before a lost response. This is
  /// independent of the current thread list, which can be truncated or edited.
  func checkReceipt(_ item: PendingAction) async throws -> (list: CommentList, received: Bool) {
    var query = [URLQueryItem(name: "status", value: "all")]
    if let target = item.threadID { query.append(URLQueryItem(name: "mobileThread", value: target)) }
    let (data, response) = try await authenticatedRequest(path: Self.pagePath(item.pageID) + "/comments",
      queryItems: query, method: "GET", mobileRequest: item.id)
    guard let receipt = response.value(forHTTPHeaderField: "X-OA-Mobile-Received"),
          receipt == "1" || receipt == "0" else { throw APIError.forbidden }
    return (try Self.decode(CommentList.self, data), receipt == "1")
  }

  func deliver(_ item: PendingAction) async throws -> PostedComment {
    switch item.payload {
    case .comment(let draft, let quote):
      return try await submit(artifactId: item.pageID, draft: draft, quote: quote,
                              thread: item.threadID, requestID: item.id)
    case .pick(let comment, let option):
      guard let thread = item.threadID, comment.canQueue,
            comment.ask?.options.contains(where: { $0.id == option }) == true else { throw APIError.forbidden }
      _ = try await authenticatedRequest(path: Self.answerPath(item.pageID, thread, comment.id),
        method: "POST", body: Self.json(["optionId": option]), mobileRequest: item.id)
      return .refresh
    }
  }
}

/// One interactive login. Reads can fall back to a previously enabled profile
/// only for a connectivity failure. A live refusal is always authoritative.
@Observable @MainActor
public final class ReaderWorkspace {
  public let client: APIClient
  public private(set) var me: MeResponse
  public var features: StudioFeatures { revoked ? StudioFeatures() : StudioFeatures(flags: me.flags) }
  public private(set) var revoked = false
  public private(set) var unavailable = Set<String>()

  public func blocks(_ page: String) -> Bool {
    revoked || unavailable.contains(page) || !session.isValid(for: client.workspace)
  }
  public private(set) var offline: Bool
  public private(set) var saved: [SavedReading]
  public private(set) var queue: [PendingAction]
  public private(set) var sending = Set<UUID>()
  public private(set) var revision = 0

  private let storage: ReaderStorage
  private let key: ReaderStorage.Key
  private let session: WorkspaceSession
  private var retrying = false

  public static func connect(_ client: APIClient) async throws -> ReaderWorkspace {
    try await connect(client, storage: .shared)
  }

  static func connect(_ client: APIClient, storage: ReaderStorage) async throws -> ReaderWorkspace {
    let session = try await client.interactiveSession()
    let key = await storage.key(for: session)
    let me: MeResponse
    let offline: Bool
    do {
      me = try await client.me()
      offline = false
    } catch {
      guard isDisconnected(error), let cached = await storage.profile(key),
            StudioFeatures(flags: cached.flags).readerActions else {
        if (error as? APIError) == .unauthorized || (error as? APIError) == .forbidden {
          await storage.revoke(key, user: nil)
        }
        throw error
      }
      me = cached
      offline = true
    }
    guard !me.user.id.isEmpty, try await client.interactiveSession() == session else { throw APIError.unauthorized }
    try Task.checkCancellation()
    if !offline { await storage.saveProfile(me, key: key) }
    let enabled = StudioFeatures(flags: me.flags).readerActions
    let pages = enabled ? await storage.pages(key, user: me.user.id) : []
    let queue = enabled ? await storage.pending(key, user: me.user.id) : []
    return ReaderWorkspace(client: client, session: session, storage: storage, key: key, me: me,
                           offline: offline, saved: pages, queue: queue)
  }

  private init(client: APIClient, session: WorkspaceSession, storage: ReaderStorage, key: ReaderStorage.Key,
               me: MeResponse, offline: Bool, saved: [SavedReading], queue: [PendingAction]) {
    self.client = client
    self.session = session
    self.storage = storage
    self.key = key
    self.me = me
    self.offline = offline
    self.saved = saved
    self.queue = queue
  }

  public var recent: [ArtifactSummary] {
    var seen = Set<String>()
    return saved.map(\.page).filter { seen.insert($0.id).inserted }
  }

  public func copy(of id: String, version: Int?) -> SavedReading? {
    guard features.readerActions, !blocks(id) else { return nil }
    return saved.first { $0.page.id == id && (version == nil || $0.page.currentVersion == version) }
  }

  func save(page: ArtifactSummary, version: Int, document: String) async {
    guard features.readerActions, !blocks(page.id), version > 0, version <= page.currentVersion, page.deletedAt == nil,
          (try? await client.interactiveSession()) == session else { return }
    let snapshot = SavedReading(page: page, version: version, document: document, now: Date())
    if let pages = try? await storage.save(snapshot, key: key, user: me.user.id), features.readerActions {
      saved = pages.filter { !blocks($0.page.id) }
    }
  }

  public func disconnected() { offline = true }

  func permitted(_ id: String) { unavailable.remove(id) }

  func accessLost(_ id: String) async {
    unavailable.insert(id)
    await forget(id)
  }

  public func forget(_ id: String) async {
    saved.removeAll { $0.page.id == id }
    await storage.forget(id, key: key, user: me.user.id)
  }

  public func pending(_ page: String) -> [PendingAction] {
    guard features.readerActions, !blocks(page) else { return [] }
    return queue.reversed().filter { $0.pageID == page }
  }

  public func discard(_ item: PendingAction) async -> Bool {
    guard !sending.contains(item.id), let position = queue.firstIndex(of: item) else { return false }
    queue.remove(at: position)
    do {
      try await storage.store(queue, key: key, user: me.user.id)
      return true
    } catch {
      queue.insert(item, at: min(position, queue.count))
      return false
    }
  }

  /// Persist before the very first send. A background termination, timeout or
  /// lost response must never produce a second request ID for this action.
  func submit(page: String, version: Int, current: Int, thread: String?,
              payload: PendingAction.Payload) async throws -> PostedComment? {
    guard features.readerActions, !blocks(page), version > 0, current >= version,
          try await client.interactiveSession() == session else { throw APIError.unauthorized }
    let item = PendingAction(id: UUID(), pageID: page, version: version,
                             currentAtCreation: current, threadID: thread, payload: payload)
    if let pick = item.pickID, pending(page).contains(where: { $0.pickID == pick }) {
      throw APIError.serverError(409)
    }
    sending.insert(item.id)
    defer { sending.remove(item.id) }
    queue.append(item)
    do { try await storage.store(queue, key: key, user: me.user.id) }
    catch {
      queue.removeAll { $0.id == item.id }
      throw error
    }
    return await send(item, retry: false)
  }

  private func finish(_ item: PendingAction, state: PendingAction.State?) async {
    guard let index = queue.firstIndex(where: { $0.id == item.id }) else { return }
    if let state { queue[index].state = state }
    else { queue.remove(at: index) }
    // A prior durable record is itself retry-safe even if storage is now full.
    try? await storage.store(queue, key: key, user: me.user.id)
  }

  private func revalidate(_ item: PendingAction) async throws -> (received: Bool, refusal: PendingAction.State?) {
    let page: ArtifactSummary
    do { page = try await client.readerDetails(item.pageID).page }
    catch {
      if Self.denied(error) { await accessLost(item.pageID) }
      throw error
    }
    permitted(item.pageID)
    let check = try await client.checkReceipt(item)
    if check.received { return (true, nil) }
    let thread = check.list.threads.first { $0.id == item.threadID }
    switch item.payload {
    case .comment(_, let quote):
      guard page.comments == true, page.can?.comment == true else { return (false, .failed) }
      if item.threadID != nil {
        guard thread?.status == "open" else { return (false, .missingThread) }
      } else if let quote, quote.version != item.version || page.currentVersion != item.currentAtCreation {
        return (false, .staleQuote)
      }
    case .pick(let old, let option):
      guard let thread, let live = thread.comments.first(where: { $0.id == old.id }), let ask = live.ask else {
        return (false, .conflict("Ask unavailable"))
      }
      if ask.answer != nil {
        return (false, .conflict("This ask was answered elsewhere. Your choice was not sent."))
      }
      guard ask.isOpen, thread.status == "open" else {
        return (false, .conflict("This ask is closed. Your choice was not sent."))
      }
      guard live.canQueue, old.ask == ask, live.body == old.body, live.createdAt == old.createdAt,
            ask.options.contains(where: { $0.id == option }), page.can?.edit == true else {
        return (false, .conflict("This ask changed. Your choice was not sent."))
      }
    }
    return (false, nil)
  }

  private func send(_ item: PendingAction, retry: Bool) async -> PostedComment? {
    do {
      if retry {
        let checked = try await revalidate(item)
        if checked.received {
          await finish(item, state: nil)
          return .refresh
        }
        if let refusal = checked.refusal {
          await finish(item, state: refusal)
          return nil
        }
      }
      try Task.checkCancellation()
      guard features.readerActions, !blocks(item.pageID), try await client.interactiveSession() == session else {
        throw APIError.unauthorized
      }
      let posted = try await client.deliver(item)
      await finish(item, state: nil)
      return posted
    } catch {
      let state: PendingAction.State
      if isDisconnected(error) || Task.isCancelled {
        state = .waiting
      } else if let api = error as? APIError, api == .serverError(409) || api == .notFound || api == .serverError(410) {
        if item.pickID != nil {
          state = .conflict(api == .notFound ? "Ask unavailable" : "This ask changed. Your choice was not sent.")
        } else if item.threadID != nil {
          state = .missingThread
        } else { state = .failed }
      } else { state = .failed }
      await finish(item, state: state)
      return nil
    }
  }

  static func denied(_ error: Error) -> Bool {
    guard let api = error as? APIError else { return false }
    return [.unauthorized, .forbidden, .notFound].contains(api)
  }

  /// A foreground activation or path recovery drains only waiting entries.
  /// A failed row requires its own Retry. A stale decision is never replayed.
  public func reconnect(retry item: PendingAction? = nil) async {
    guard !retrying, features.readerActions, item != nil || offline || !queue.isEmpty else { return }
    retrying = true
    defer { retrying = false }
    do {
      guard try await client.interactiveSession() == session else { throw APIError.unauthorized }
      let live = try await client.me()
      guard live.user.id == me.user.id, try await client.interactiveSession() == session else { throw APIError.unauthorized }
      me = live
      offline = false
      if !features.readerActions { saved = []; queue = [] }
      await storage.saveProfile(me, key: key)
      guard features.readerActions else { return }
    } catch {
      if Self.denied(error) {
        revoked = true
        saved = []
        queue = []
        offline = false
        await storage.revoke(key, user: me.user.id)
      }
      return
    }
    for next in queue {
      guard !Task.isCancelled else { return }
      guard next.state == .waiting || (item == next && next.state == .failed),
            item == nil || item == next, queue.contains(next), sending.insert(next.id).inserted else { continue }
      _ = await send(next, retry: true)
      sending.remove(next.id)
      revision += 1
    }
  }
}
