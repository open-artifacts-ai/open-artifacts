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
  private let workspace: WorkspaceAddress
  private let credentialStore: any CredentialStore
  private let transport: any HTTPTransport
  private let oauthClient: OAuthClient?
  private var isRefreshing = false

  public init(
    workspace: WorkspaceAddress,
    credentialStore: any CredentialStore,
    transport: any HTTPTransport = URLSessionTransport(),
    oauthClient: OAuthClient? = nil
  ) {
    self.workspace = workspace
    self.credentialStore = credentialStore
    self.transport = transport
    self.oauthClient = oauthClient
  }

  // MARK: - API Endpoints

  public func me() async throws -> MeResponse {
    try await get("/api/v1/me")
  }

  public func inbox(cursor: String? = nil) async throws -> InboxResponse {
    var path = "/api/v1/me/inbox"
    if let cursor {
      path += "?cursor=\(cursor.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? cursor)"
    }
    return try await get(path)
  }

  public func artifacts(cursor: String? = nil, limit: Int = 25) async throws -> ArtifactListPage {
    var path = "/api/v1/artifacts?limit=\(limit)"
    if let cursor {
      path += "&cursor=\(cursor.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? cursor)"
    }
    return try await get(path)
  }

  public func artifact(id: String) async throws -> ArtifactSummary {
    try await get("/api/v1/artifacts/\(id)")
  }

  public func folders(cursor: String? = nil) async throws -> FolderListPage {
    try await get("/api/v1/folders?limit=25\(cursor.map { "&cursor=\($0)" } ?? "")")
  }

  // MARK: - Internal

  private func get<T: Decodable & Sendable>(_ path: String) async throws -> T {
    let (data, _) = try await authenticatedRequest(path: path, method: "GET")
    do {
      return try JSONDecoder().decode(T.self, from: data)
    } catch {
      throw APIError.decodingError(error.localizedDescription)
    }
  }

  private func authenticatedRequest(
    path: String,
    method: String,
    body: Data? = nil
  ) async throws -> (Data, HTTPURLResponse) {
    guard let credential = try await credentialStore.load(for: workspace.origin) else {
      throw APIError.unauthorized
    }

    let (data, response) = try await sendRequest(
      path: path, method: method, body: body, token: credential.accessToken
    )

    if response.statusCode == 401 {
      let refreshed = try await attemptTokenRefresh(credential: credential)
      if let refreshed {
        let (retryData, retryResponse) = try await sendRequest(
          path: path, method: method, body: body, token: refreshed.accessToken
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
    method: String,
    body: Data?,
    token: String
  ) async throws -> (Data, HTTPURLResponse) {
    guard let url = URL(string: "\(workspace.origin)\(path)") else {
      throw APIError.networkError("Invalid URL: \(workspace.origin)\(path)")
    }

    var request = URLRequest(url: url)
    request.httpMethod = method
    request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    if let body {
      request.httpBody = body
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }

    return try await transport.send(request)
  }

  private func attemptTokenRefresh(credential: OAuthCredential) async throws -> OAuthCredential? {
    guard !isRefreshing, let refreshToken = credential.refreshToken, let oauthClient else {
      return nil
    }
    isRefreshing = true
    defer { isRefreshing = false }

    do {
      let tokenResponse = try await oauthClient.refreshToken(refreshToken)
      let newCredential = OAuthCredential(
        accessToken: tokenResponse.accessToken,
        refreshToken: tokenResponse.refreshToken ?? refreshToken,
        expiresAt: tokenResponse.expiresIn.map { Date().addingTimeInterval(TimeInterval($0)) }
      )
      try await credentialStore.save(newCredential, for: workspace.origin)
      return newCredential
    } catch {
      return nil
    }
  }

  private func mapStatusError(_ statusCode: Int) throws {
    switch statusCode {
    case 200...299: return
    case 401: throw APIError.unauthorized
    case 403: throw APIError.forbidden
    case 404: throw APIError.notFound
    default: throw APIError.serverError(statusCode)
    }
  }
}
