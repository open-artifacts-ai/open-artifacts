import Foundation

public enum APIError: Error, Equatable {
  case unauthorized
  case forbidden
  case notFound
  case serverError(Int)
  case decodingError(String)
  case networkError(String)
  case tokenRefreshFailed
}

public actor APIClient {
  let workspace: WorkspaceAddress
  private let boundSession: WorkspaceSession?
  private let credentialStore: any CredentialStore
  let transport: any HTTPTransport
  private let oauthClient: OAuthClient?
  private var refreshTask: Task<OAuthCredential?, Never>?
  /// Workspace-local, version-specific display metadata only. Discarded
  /// with this client when the account changes.
  var codeFormats: [String: (version: Int, format: LibraryFormat)] = [:]

  public init(
    workspace: WorkspaceAddress,
    credentialStore: any CredentialStore,
    transport: any HTTPTransport = URLSessionTransport(),
    oauthClient: OAuthClient? = nil,
    boundSession: WorkspaceSession? = nil
  ) {
    self.workspace = workspace
    self.boundSession = boundSession
    self.credentialStore = credentialStore
    self.transport = transport
    self.oauthClient = oauthClient
  }

  // MARK: - API Endpoints

  public func me() async throws -> MeResponse {
    try await get("/api/v1/me")
  }

  public func inbox(cursor: String? = nil, unreadOnly: Bool = false) async throws -> InboxResponse {
    var queryItems: [URLQueryItem] = []
    if unreadOnly { queryItems.append(URLQueryItem(name: "unread", value: "1")) }
    if let cursor {
      queryItems.append(URLQueryItem(name: "cursor", value: cursor))
    }
    return try await get("/api/v1/me/inbox", queryItems: queryItems)
  }

  /// Snooze an inbox item ("hour" or "morning"); asks stay open on the page (#4433).
  public func snoozeInboxItem(id: String, until: String = "hour") async throws {
    let path = "/api/v1/me/inbox/\(try Self.pathSegment(id))/later"
    _ = try await authenticatedRequest(
      path: path, method: "POST", body: try Self.json(["until": until])
    )
  }

  /// Mark inbox items read (Done on a mention or update; never clears an open ask).
  public func markInboxRead(ids: [String]) async throws {
    _ = try await authenticatedRequest(
      path: "/api/v1/me/inbox/read", method: "POST", body: try Self.json(["ids": ids])
    )
  }

  /// Mark all unread Updates read (never affects Needs you asks, requests, or role handovers).
  public func markAllUpdatesRead() async throws {
    _ = try await authenticatedRequest(
      path: "/api/v1/me/inbox/read-all", method: "POST"
    )
  }

  /// Caller's pinned pages at the Library root (404 while `library.pins` is off).
  public func pinnedArtifacts() async throws -> [ArtifactSummary] {
    let page: ArtifactListPage = try await get(
      "/api/v1/artifacts",
      queryItems: [URLQueryItem(name: "pinned", value: "true")]
    )
    return page.items.filter { $0.pinned != false && $0.deletedAt == nil && $0.archived != true }
  }

  public func artifacts(
    cursor: String? = nil,
    limit: Int = 25,
    query: String? = nil,
    format: String? = nil,
    unfiled: Bool = false,
    sort: ArtifactSort = .updated
  ) async throws -> ArtifactListPage {
    var queryItems = [URLQueryItem(name: "limit", value: String(limit))]
    queryItems.append(URLQueryItem(name: "sort", value: sort.rawValue))
    if let cursor { queryItems.append(URLQueryItem(name: "cursor", value: cursor)) }
    if let query, !query.isEmpty { queryItems.append(URLQueryItem(name: "q", value: query)) }
    if let format { queryItems.append(URLQueryItem(name: "format", value: format)) }
    if unfiled { queryItems.append(URLQueryItem(name: "unfiled", value: "true")) }
    return try await get("/api/v1/artifacts", queryItems: queryItems)
  }

  public func artifact(id: String) async throws -> ArtifactSummary {
    try await get("/api/v1/artifacts/\(try Self.pathSegment(id))")
  }

  /// Use the canonical workspace route, never a URL supplied by a card.
  /// The server serves the current thumbnail; its version is a cache key.
  public func thumbnail(artifactId: String) async throws -> Data {
    let path = "/api/v1/artifacts/\(try Self.pathSegment(artifactId))/thumbnail"
    let (data, _) = try await authenticatedRequest(path: path, method: "GET")
    return data
  }

  /// A short-lived URL on the content origin for the artifact's rendered page.
  public func contentURL(artifactId: String, version: Int? = nil) async throws -> ContentURL {
    var queryItems: [URLQueryItem] = []
    if let version { queryItems.append(URLQueryItem(name: "v", value: String(version))) }
    return try await get(
      "/api/v1/artifacts/\(try Self.pathSegment(artifactId))/content-url", queryItems: queryItems
    )
  }

  func interactiveSession() async throws -> WorkspaceSession {
    guard let session = try await credentialStore.load(for: workspace.origin)?.webSession,
          session.isValid(for: workspace), boundSession == nil || session == boundSession
    else { throw APIError.unauthorized }
    return session
  }

  public func readerSource(artifactId: String) async throws -> ReaderSource {
    try await readerSource(artifactId: artifactId, version: nil)
  }

  func readerSource(artifactId: String, version: Int?) async throws -> ReaderSource {
    let session = try await interactiveSession()
    // /content-url mints a frame URL. Its origin is the only external frame
    // we allow. Loading __view as a top-level document redirects to /a/:id.
    let minted = try await contentURL(artifactId: artifactId, version: version)
    guard version == nil || minted.version == version else { throw APIError.notFound }
    guard let content = URL(string: minted.url), content.scheme == "https",
          let host = content.host, !host.isEmpty, content.user == nil, content.password == nil,
          let viewer = URL(string: "\(workspace.origin)/a/\(try Self.pathSegment(artifactId))/full")
    else { throw APIError.networkError("Invalid content URL") }
    let url = version.map { viewer.appending(queryItems: [URLQueryItem(name: "v", value: String($0))]) } ?? viewer
    return .viewer(try ReaderPage(url: url, content: content, session: session))
  }

  public func folders(cursor: String? = nil) async throws -> FolderListPage {
    var queryItems = [URLQueryItem(name: "limit", value: "25")]
    if let cursor {
      queryItems.append(URLQueryItem(name: "cursor", value: cursor))
    }
    return try await get("/api/v1/folders", queryItems: queryItems)
  }

  public func folderChildren(id: String, cursor: String? = nil, sort: ArtifactSort = .updated) async throws -> FolderChildren {
    var queryItems = [URLQueryItem(name: "limit", value: "50")]
    queryItems.append(URLQueryItem(name: "sort", value: sort.rawValue))
    if let cursor { queryItems.append(URLQueryItem(name: "cursor", value: cursor)) }
    return try await get(
      "/api/v1/folders/\(try Self.pathSegment(id))/children", queryItems: queryItems
    )
  }

  public func comments(artifactId: String) async throws -> CommentList {
    try await get("/api/v1/artifacts/\(try Self.pathSegment(artifactId))/comments",
                  queryItems: [URLQueryItem(name: "status", value: "all")])
  }

  /// Answer an ask with one of its options.
  public func answerAsk(
    artifactId: String, threadId: String, commentId: String, optionId: String
  ) async throws {
    try await answerAsk(
      artifactId: artifactId, threadId: threadId, commentId: commentId, optionId: optionId, requestID: nil
    )
  }

  /// Answer an ask with an explicit mobile deduplication request ID.
  public func answerAsk(
    artifactId: String, threadId: String, commentId: String, optionId: String, requestID: UUID?
  ) async throws {
    let path = try Self.answerPath(artifactId, threadId, commentId)
    _ = try await authenticatedRequest(
      path: path, method: "POST", body: try Self.json(["optionId": optionId]), mobileRequest: requestID
    )
  }

  static func answerPath(_ artifactId: String, _ threadId: String, _ commentId: String) throws -> String {
    "/api/v1/artifacts/\(try Self.pathSegment(artifactId))/comments/"
      + "\(try Self.pathSegment(threadId))/comments/\(try Self.pathSegment(commentId))/answer"
  }

  /// A default tap only opens a readable page. The separate Approve action
  /// requires a live enrollment and an unchanged interactive session and Ask.
  public func handlePush(_ push: PushNotification) async throws -> ArtifactSummary? {
    guard push.origin == workspace.origin,
          let credential = try await credentialStore.load(for: workspace.origin),
          let tokenId = credential.tokenId,
          let session = credential.webSession, session.isValid(for: workspace) else { throw APIError.unauthorized }
    let enrollment = PushRegistration(origin: workspace.origin, tokenId: tokenId)
    guard enrollment.id == push.deviceId,
          try await apnsDevices()?.items.contains(where: { $0.id == push.deviceId }) == true,
          try await credentialStore.load(for: workspace.origin) == credential else { throw APIError.unauthorized }

    guard let approval = push.approval, let thread = push.threadId else {
      let page = try await artifact(id: push.artifactId)
      guard page.id == push.artifactId, page.deletedAt == nil, enrollment.id == push.deviceId,
            try await credentialStore.load(for: workspace.origin) == credential else { throw APIError.unauthorized }
      return page
    }
    let (data, _) = try await authenticatedRequest(
      path: "/api/v1/artifacts/\(try Self.pathSegment(push.artifactId))/comments", method: "GET"
    )
    guard try approval.matches(data, threadId: thread),
          try await credentialStore.load(for: workspace.origin) == credential,
          session.isValid(for: workspace), enrollment.id == push.deviceId else { throw APIError.unauthorized }
    // Pin the original session across the read/write boundary. The server
    // repeats eligibility checks atomically with the answer.
    let (_, response) = try await sendRequest(
      path: Self.answerPath(push.artifactId, thread, approval.comment), queryItems: [],
      method: "POST", body: Self.json(["optionId": approval.option]),
      token: credential.accessToken, session: session, notificationApproval: true
    )
    try mapStatusError(response.statusCode)
    return nil
  }

  /// Reply in an existing thread.
  public func reply(artifactId: String, threadId: String, body: String) async throws {
    let path = "/api/v1/artifacts/\(try Self.pathSegment(artifactId))/comments/"
      + "\(try Self.pathSegment(threadId))/replies"
    _ = try await authenticatedRequest(path: path, method: "POST", body: try Self.json(["body": body]))
  }

  /// Start a page-level note thread.
  public func addNote(artifactId: String, body: String) async throws {
    try await addNote(artifactId: artifactId, body: body, notifyPageAgent: nil)
  }

  /// Start a page-level note thread, optionally opting out of notifying the page agent (`notifyPageAgent: false`).
  public func addNote(artifactId: String, body: String, notifyPageAgent: Bool?) async throws {
    let path = "/api/v1/artifacts/\(try Self.pathSegment(artifactId))/comments"
    var payload: [String: Any] = ["anchor": ["kind": "note"], "body": body]
    if notifyPageAgent == false { payload["notifyPageAgent"] = false }
    _ = try await authenticatedRequest(path: path, method: "POST", body: try Self.json(payload))
  }

  // MARK: Slice 4: publish, uploads, APNs, notification prefs

  /// Create an artifact (or publish into an id reserved by an upload).
  public func publish(_ request: PublishRequest) async throws -> PublishResult {
    let body = try JSONEncoder().encode(request)
    let (data, _) = try await authenticatedRequest(path: "/api/v1/artifacts", method: "POST", body: body)
    return try Self.decode(PublishResult.self, data)
  }

  /// PUT bytes to a signed upload URL (authorized by its signature, no token).
  public func putUpload(url: String, data: Data, contentType: String) async throws {
    guard let target = URL(string: url), target.scheme == "https" else {
      throw APIError.networkError("Invalid upload URL")
    }
    var request = URLRequest(url: target)
    request.httpMethod = "PUT"
    request.httpBody = data
    request.setValue(contentType, forHTTPHeaderField: "Content-Type")
    let (_, response) = try await transport.send(request)
    try mapStatusError(response.statusCode)
  }

  /// Register this iPhone for push. 404 means `mobile.apns_push` is off.
  public func registerApnsDevice(_ body: ApnsRegisterBody) async throws -> ApnsRegistrationResult {
    guard let credential = try await credentialStore.load(for: workspace.origin) else {
      throw APIError.unauthorized
    }
    let result = try await enroll(body, credential: credential)
    if case .registered = result, let tokenId = credential.tokenId {
      let optIn = PushOptIn(origin: workspace.origin)
      optIn.clear()
      if let userId = try? await me().user.id, !userId.isEmpty,
         let current = try? await credentialStore.load(for: workspace.origin),
         current.tokenId == tokenId {
        optIn.remember(userId)
      }
    }
    return result
  }

  /// A new PAT has no device binding yet. Confirm the same workspace member
  /// opted in before sending this phone's token to the workspace again.
  public func refreshApnsDevice(_ body: ApnsRegisterBody) async throws {
    guard let credential = try await credentialStore.load(for: workspace.origin),
          let tokenId = credential.tokenId,
          credential.webSession?.isValid(for: workspace) == true else { return }
    if PushRegistration(origin: workspace.origin, tokenId: tokenId).id == nil {
      let optIn = PushOptIn(origin: workspace.origin)
      guard optIn.exists else { return }
      let userId = try await me().user.id
      guard optIn.matches(userId),
            try await credentialStore.load(for: workspace.origin)?.tokenId == tokenId else { return }
    }
    _ = try await enroll(body, credential: credential)
  }

  private func enroll(
    _ body: ApnsRegisterBody, credential: OAuthCredential
  ) async throws -> ApnsRegistrationResult {
    do {
      let (data, response) = try await sendRequest(
        path: "/api/v1/me/push/apns", queryItems: [], method: "POST",
        body: try JSONEncoder().encode(body), token: credential.accessToken
      )
      try mapStatusError(response.statusCode)
      struct Created: Decodable { let id: String }
      let id = try Self.decode(Created.self, data).id
      if let tokenId = credential.tokenId {
        let registration = PushRegistration(origin: workspace.origin, tokenId: tokenId)
        registration.save(id)
        // Sign-out could have won the race while the registration was in flight.
        if try await credentialStore.load(for: workspace.origin)?.tokenId != tokenId {
          registration.clear()
          try await unregisterDevice(id, token: credential.accessToken)
          throw APIError.unauthorized
        }
      }
      return .registered(id: id)
    } catch APIError.notFound {
      return .unavailable
    }
  }

  public func hasPushRegistration() async -> Bool {
    await registeredApnsDeviceId() != nil
  }

  public func hasPushOptIn() async -> Bool {
    await hasPushRegistration() || PushOptIn(origin: workspace.origin).exists
  }

  public func registeredApnsDeviceId() async -> String? {
    guard let tokenId = try? await credentialStore.load(for: workspace.origin)?.tokenId else { return nil }
    return PushRegistration(origin: workspace.origin, tokenId: tokenId).id
  }

  private func unregisterDevice(_ id: String, token: String) async throws {
    let (_, response) = try await sendRequest(
      path: "/api/v1/me/push/apns/\(try Self.pathSegment(id))", queryItems: [],
      method: "DELETE", body: nil, token: token
    )
    if response.statusCode != 404 { try mapStatusError(response.statusCode) }
  }

  /// Local sign-out already completed. Never load a later login's credentials.
  func endRegistration(_ credential: OAuthCredential) async {
    if let session = credential.webSession, session.isValid(for: workspace) {
      _ = try? await sendRequest(
        path: "/auth/logout", queryItems: [], method: "POST",
        body: nil, token: credential.accessToken, session: session
      )
    }
    guard let tokenId = credential.tokenId, let segment = try? Self.pathSegment(tokenId) else { return }
    let registration = PushRegistration(origin: workspace.origin, tokenId: tokenId)
    if let id = registration.id {
      registration.clear()
      try? await unregisterDevice(id, token: credential.accessToken)
    }
    // A disabled APNs endpoint must not prevent revocation of this install's PAT.
    _ = try? await sendRequest(
      path: "/api/v1/tokens/\(segment)", queryItems: [], method: "DELETE",
      body: nil, token: credential.accessToken
    )
  }

  /// This account's registered iPhones; nil when push for iPhone is off (404).
  public func apnsDevices() async throws -> ApnsDeviceList? {
    do {
      return try await get("/api/v1/me/push/apns")
    } catch APIError.notFound {
      return nil
    }
  }

  public func notificationPrefs() async throws -> NotificationPrefs {
    try await get("/api/v1/me/notification-prefs")
  }

  public func updateNotificationPrefs(_ prefs: NotificationPrefs) async throws -> NotificationPrefs {
    let (data, _) = try await authenticatedRequest(
      path: "/api/v1/me/notification-prefs", method: "PUT", body: try JSONEncoder().encode(prefs)
    )
    if data.isEmpty { return prefs }
    return (try? JSONDecoder().decode(NotificationPrefs.self, from: data)) ?? prefs
  }

  static func decode<T: Decodable>(_ type: T.Type, _ data: Data) throws -> T {
    do {
      return try JSONDecoder().decode(T.self, from: data)
    } catch {
      throw APIError.decodingError(error.localizedDescription)
    }
  }

  static func pathSegment(_ raw: String) throws -> String {
    guard !raw.isEmpty, !raw.contains("/"), !raw.contains(".."),
          let encoded = raw.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) else {
      throw APIError.networkError("Invalid id")
    }
    return encoded
  }

  static func json(_ object: Any) throws -> Data {
    try JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])
  }

  // MARK: - Internal

  func get<T: Decodable & Sendable>(
    _ path: String,
    queryItems: [URLQueryItem] = []
  ) async throws -> T {
    let (data, _) = try await authenticatedRequest(
      path: path, queryItems: queryItems, method: "GET"
    )
    do {
      return try JSONDecoder().decode(T.self, from: data)
    } catch {
      throw APIError.decodingError(error.localizedDescription)
    }
  }

  func authenticatedRequest(
    path: String,
    queryItems: [URLQueryItem] = [],
    method: String,
    body: Data? = nil, mobileRequest: UUID? = nil
  ) async throws -> (Data, HTTPURLResponse) {
    guard let credential = try await credentialStore.load(for: workspace.origin) else {
      throw APIError.unauthorized
    }

    // APNs enrollment is tied to this installation's personal token. For
    // everything else keep browser attribution, including comments and picks.
    let session: WorkspaceSession?
    if path == "/api/v1/me/push/apns" {
      session = nil
    } else {
      guard let cookie = credential.webSession, cookie.isValid(for: workspace),
            boundSession == nil || cookie == boundSession else {
        throw APIError.unauthorized
      }
      session = cookie
    }
    let (data, response) = try await sendRequest(
      path: path, queryItems: queryItems, method: method, body: body, token: credential.accessToken,
      session: session, mobileRequest: mobileRequest
    )

    if session != nil {
      try mapStatusError(response.statusCode)
      return (data, response)
    }
    if response.statusCode == 401 {
      let refreshed = try await attemptTokenRefresh(credential: credential)
      if let refreshed {
        let (retryData, retryResponse) = try await sendRequest(
          path: path, queryItems: queryItems, method: method, body: body, token: refreshed.accessToken
        )
        if retryResponse.statusCode == 401 {
          throw APIError.unauthorized
        }
        try mapStatusError(retryResponse.statusCode)
        return (retryData, retryResponse)
      }
      throw APIError.unauthorized
    }

    try mapStatusError(response.statusCode)
    return (data, response)
  }

  private func sendRequest(
    path: String,
    queryItems: [URLQueryItem],
    method: String,
    body: Data?,
    token: String, session: WorkspaceSession? = nil, notificationApproval: Bool = false, mobileRequest: UUID? = nil
  ) async throws -> (Data, HTTPURLResponse) {
    guard var components = URLComponents(string: "\(workspace.origin)\(path)") else {
      throw APIError.networkError("Invalid URL: \(workspace.origin)\(path)")
    }
    if !queryItems.isEmpty {
      components.queryItems = queryItems
      // URLSearchParams treats "+" as a space (e.g. C++ and opaque cursors).
      components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
    }
    guard let url = components.url else {
      throw APIError.networkError("Invalid URL components: \(workspace.origin)\(path)")
    }

    var request = URLRequest(url: url)
    request.httpMethod = method
    if let session {
      request.setValue(session.header, forHTTPHeaderField: "Cookie")
      if let mobileRequest { request.setValue(mobileRequest.uuidString, forHTTPHeaderField: "X-OA-Mobile-Request") }
      if notificationApproval { request.setValue("approve", forHTTPHeaderField: "X-OA-Push-Action") }
      if method != "GET" { request.setValue("1", forHTTPHeaderField: "X-OA-Request") }
    } else {
      request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    }
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    if let body {
      request.httpBody = body
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }

    return try await transport.send(request)
  }

  private func attemptTokenRefresh(credential: OAuthCredential) async throws -> OAuthCredential? {
    if let existing = refreshTask {
      return await existing.value
    }
    if let current = try? await credentialStore.load(for: workspace.origin),
       current.accessToken != credential.accessToken, !current.accessToken.isEmpty {
      return current
    }
    if let existing = refreshTask {
      return await existing.value
    }
    guard let refreshToken = credential.refreshToken, let oauthClient else {
      return nil
    }
    let store = credentialStore
    let origin = workspace.origin
    let task = Task<OAuthCredential?, Never> {
      do {
        let tokenResponse = try await oauthClient.refreshToken(refreshToken)
        var newCredential = OAuthCredential(
          accessToken: tokenResponse.accessToken,
          refreshToken: tokenResponse.refreshToken ?? refreshToken,
          expiresAt: tokenResponse.expiresIn.map { Date().addingTimeInterval(TimeInterval($0)) }
        )
        newCredential.tokenId = credential.tokenId
        newCredential.webSession = credential.webSession
        try await store.save(newCredential, for: origin)
        return newCredential
      } catch {
        return nil
      }
    }
    refreshTask = task
    let result = await task.value
    if refreshTask == task { refreshTask = nil }
    return result
  }

  func mapStatusError(_ statusCode: Int) throws {
    switch statusCode {
    case 200...299: return
    case 401: throw APIError.unauthorized
    case 403: throw APIError.forbidden
    case 404: throw APIError.notFound
    default: throw APIError.serverError(statusCode)
    }
  }
}
