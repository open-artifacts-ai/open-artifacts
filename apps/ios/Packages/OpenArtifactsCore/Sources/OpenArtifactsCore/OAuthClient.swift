import Foundation

// MARK: - Response types

public struct OAuthServerMetadata: Sendable, Codable {
  public let issuer: String
  public let authorizationEndpoint: String
  public let tokenEndpoint: String
  public let registrationEndpoint: String?
  public let responseTypesSupported: [String]?
  public let codeChallengeMethodsSupported: [String]?

  enum CodingKeys: String, CodingKey {
    case issuer
    case authorizationEndpoint = "authorization_endpoint"
    case tokenEndpoint = "token_endpoint"
    case registrationEndpoint = "registration_endpoint"
    case responseTypesSupported = "response_types_supported"
    case codeChallengeMethodsSupported = "code_challenge_methods_supported"
  }
}

public struct DesktopTokenResponse: Sendable, Codable {
  public let tokenType: String
  public let sessionToken: String
  public let accessToken: String
  public let tokenId: String
  var webSession: WorkspaceSession?

  enum CodingKeys: String, CodingKey {
    case tokenType = "token_type"
    case sessionToken = "session_token"
    case accessToken = "access_token"
    case tokenId = "token_id"
  }
}

public struct OAuthTokenResponse: Sendable, Codable {
  public let accessToken: String
  public let tokenType: String
  public let expiresIn: Int?
  public let refreshToken: String?
  public let scope: String?

  enum CodingKeys: String, CodingKey {
    case accessToken = "access_token"
    case tokenType = "token_type"
    case expiresIn = "expires_in"
    case refreshToken = "refresh_token"
    case scope
  }
}

public struct OAuthErrorResponse: Sendable, Codable, Error {
  public let error: String
  public let errorDescription: String?

  enum CodingKeys: String, CodingKey {
    case error
    case errorDescription = "error_description"
  }
}

public struct ClientRegistrationResponse: Sendable, Codable {
  public let clientId: String
  public let clientSecret: String?

  enum CodingKeys: String, CodingKey {
    case clientId = "client_id"
    case clientSecret = "client_secret"
  }
}

// MARK: - Transport

public protocol HTTPTransport: Sendable {
  func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse)
  func upload(_ request: URLRequest, bytes: Data, progress: @escaping @Sendable (Int64) -> Void) async throws -> HTTPURLResponse
}

extension HTTPTransport {
  public func upload(_ request: URLRequest, bytes: Data,
                     progress: @escaping @Sendable (Int64) -> Void) async throws -> HTTPURLResponse {
    var put = request
    put.httpBody = bytes
    let (_, response) = try await send(put)
    progress(Int64(bytes.count))
    return response
  }
}

private final class SameOriginAuthRedirectDelegate: NSObject, URLSessionTaskDelegate, Sendable {
  private let progress: (@Sendable (Int64) -> Void)?

  init(progress: (@Sendable (Int64) -> Void)? = nil) {
    self.progress = progress
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64,
                  totalBytesSent: Int64, totalBytesExpectedToSend: Int64) {
    progress?(totalBytesSent)
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest
  ) async -> URLRequest? {
    // Never replay a code, verifier, session or upload across redirects.
    guard task.originalRequest?.httpMethod == "GET",
          task.originalRequest?.value(forHTTPHeaderField: "Cookie") == nil else { return nil }
    var next = request
    let origURL = task.originalRequest?.url
    let nextURL = request.url
    let sameOrigin =
      origURL?.scheme?.lowercased() == nextURL?.scheme?.lowercased() &&
      origURL?.host?.lowercased() == nextURL?.host?.lowercased() &&
      origURL?.port == nextURL?.port
    if !sameOrigin {
      next.setValue(nil, forHTTPHeaderField: "Authorization")
    }
    return next
  }
}

public struct URLSessionTransport: HTTPTransport, Sendable {
  private static let session: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpCookieStorage = nil
    configuration.urlCache = nil
    configuration.urlCredentialStorage = nil
    return URLSession(configuration: configuration)
  }()
  private let delegate = SameOriginAuthRedirectDelegate()

  public init() {}

  public func upload(_ request: URLRequest, bytes: Data,
                     progress: @escaping @Sendable (Int64) -> Void) async throws -> HTTPURLResponse {
    var isolated = request
    isolated.httpShouldHandleCookies = false
    isolated.cachePolicy = .reloadIgnoringLocalCacheData
    let (_, response) = try await Self.session.upload(for: isolated, from: bytes,
                                                      delegate: SameOriginAuthRedirectDelegate(progress: progress))
    guard let http = response as? HTTPURLResponse else { throw OAuthClientError.invalidResponse }
    return http
  }

  public func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    var isolated = request
    isolated.httpShouldHandleCookies = false
    isolated.cachePolicy = .reloadIgnoringLocalCacheData
    let (data, response) = try await Self.session.data(for: isolated, delegate: delegate)
    guard let httpResponse = response as? HTTPURLResponse else {
      throw OAuthClientError.invalidResponse
    }
    return (data, httpResponse)
  }
}

// MARK: - Errors

public enum OAuthClientError: Error, Equatable {
  case discoveryFailed(String)
  case s256NotSupported
  case registrationFailed(String)
  case tokenExchangeFailed(String)
  case tokenRefreshFailed(String)
  case invalidResponse
  case stateMismatch
}

// MARK: - Desktop Auth (native app PKCE flow, PAT tokens)

public actor DesktopAuthClient {
  private let workspace: WorkspaceAddress
  private let transport: any HTTPTransport
  public static let redirectURI = "open-artifacts://auth/callback"

  public init(
    workspace: WorkspaceAddress,
    transport: any HTTPTransport = URLSessionTransport()
  ) {
    self.workspace = workspace
    self.transport = transport
  }

  public func buildAuthorizationURL(pkce: PKCE, state: OAuthState) -> URL {
    var components = URLComponents(string: "\(workspace.origin)/auth/desktop/authorize")!
    components.queryItems = [
      URLQueryItem(name: "client", value: "ios"),
      URLQueryItem(name: "response_type", value: "code"),
      URLQueryItem(name: "code_challenge_method", value: "S256"),
      URLQueryItem(name: "code_challenge", value: pkce.challenge),
      URLQueryItem(name: "state", value: state.value),
      URLQueryItem(name: "redirect_uri", value: Self.redirectURI),
    ]
    return components.url!
  }

  public func exchangeCode(
    _ code: String,
    pkce: PKCE,
    receivedState: String,
    expectedState: OAuthState
  ) async throws -> DesktopTokenResponse {
    guard expectedState.verify(receivedState) else {
      throw OAuthClientError.stateMismatch
    }

    let url = URL(string: "\(workspace.origin)/auth/desktop/token")!
    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")

    let params = [
      "grant_type=authorization_code",
      "code=\(urlEncode(code))",
      "code_verifier=\(urlEncode(pkce.verifier))",
      "redirect_uri=\(urlEncode(Self.redirectURI))",
    ]
    request.httpBody = params.joined(separator: "&").data(using: .utf8)

    let (data, response) = try await transport.send(request)
    guard (200...299).contains(response.statusCode) else {
      if let err = try? JSONDecoder().decode(OAuthErrorResponse.self, from: data) {
        throw OAuthClientError.tokenExchangeFailed(
          "\(err.error): \(err.errorDescription ?? "")")
      }
      throw OAuthClientError.tokenExchangeFailed("HTTP \(response.statusCode)")
    }

    var token = try JSONDecoder().decode(DesktopTokenResponse.self, from: data)
    token.webSession = WorkspaceSession(response: response, workspace: workspace)
    return token
  }
}

// MARK: - MCP OAuth (agent flow, with discovery + dynamic registration + refresh)

public actor OAuthClient {
  private let workspace: WorkspaceAddress
  private let transport: any HTTPTransport
  private let redirectURI: String
  private var metadata: OAuthServerMetadata?
  private var clientId: String?

  public init(
    workspace: WorkspaceAddress,
    redirectURI: String = "openartifacts://oauth/callback",
    clientId: String? = nil,
    transport: any HTTPTransport = URLSessionTransport()
  ) {
    self.workspace = workspace
    self.redirectURI = redirectURI
    self.clientId = clientId
    self.transport = transport
  }

  public func discover() async throws -> OAuthServerMetadata {
    if let cached = metadata { return cached }

    let url = URL(string: "\(workspace.origin)/.well-known/oauth-authorization-server")!
    var request = URLRequest(url: url)
    request.httpMethod = "GET"
    request.setValue("application/json", forHTTPHeaderField: "Accept")

    let (data, response) = try await transport.send(request)
    guard response.statusCode == 200 else {
      throw OAuthClientError.discoveryFailed("HTTP \(response.statusCode)")
    }
    let meta = try JSONDecoder().decode(OAuthServerMetadata.self, from: data)
    try validateEndpoint(meta.authorizationEndpoint, label: "authorization_endpoint")
    try validateEndpoint(meta.tokenEndpoint, label: "token_endpoint")
    if let reg = meta.registrationEndpoint {
      try validateEndpoint(reg, label: "registration_endpoint")
    }
    metadata = meta
    return meta
  }

  private func validateEndpoint(_ raw: String, label: String) throws {
    let allowHTTP = workspace.origin.hasPrefix("http://")
    guard let url = URL(string: raw),
          let scheme = url.scheme?.lowercased(),
          let host = url.host?.lowercased() else {
      throw OAuthClientError.discoveryFailed("Invalid \(label)")
    }
    let isLocal = host == "localhost" || host == "127.0.0.1"
    guard scheme == "https" || (scheme == "http" && allowHTTP && isLocal) else {
      throw OAuthClientError.discoveryFailed("Insecure \(label): \(scheme)")
    }
  }

  public func registerClient(name: String = "Open Artifacts iOS") async throws -> String {
    if let existing = clientId { return existing }

    let meta = try await discover()
    guard let regEndpoint = meta.registrationEndpoint,
          let url = URL(string: regEndpoint) else {
      throw OAuthClientError.registrationFailed("No registration endpoint")
    }

    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")

    let body: [String: Any] = [
      "client_name": name,
      "redirect_uris": [redirectURI],
      "grant_types": ["authorization_code", "refresh_token"],
      "response_types": ["code"],
      "token_endpoint_auth_method": "none",
    ]
    request.httpBody = try JSONSerialization.data(withJSONObject: body)

    let (data, response) = try await transport.send(request)
    guard (200...299).contains(response.statusCode) else {
      let errorBody = String(data: data, encoding: .utf8) ?? "unknown"
      throw OAuthClientError.registrationFailed("HTTP \(response.statusCode): \(errorBody)")
    }

    let reg = try JSONDecoder().decode(ClientRegistrationResponse.self, from: data)
    clientId = reg.clientId
    return reg.clientId
  }

  public func buildAuthorizationURL(
    pkce: PKCE,
    state: OAuthState
  ) async throws -> URL {
    let meta = try await discover()
    let cid = try await registerClient()

    guard var components = URLComponents(string: meta.authorizationEndpoint) else {
      throw OAuthClientError.discoveryFailed("Invalid authorization endpoint")
    }
    components.queryItems = [
      URLQueryItem(name: "response_type", value: "code"),
      URLQueryItem(name: "client_id", value: cid),
      URLQueryItem(name: "redirect_uri", value: redirectURI),
      URLQueryItem(name: "state", value: state.value),
      URLQueryItem(name: "code_challenge", value: pkce.challenge),
      URLQueryItem(name: "code_challenge_method", value: "S256"),
    ]
    guard let url = components.url else {
      throw OAuthClientError.discoveryFailed("Failed to build authorization URL")
    }
    return url
  }

  public func exchangeCode(
    _ code: String,
    pkce: PKCE,
    receivedState: String,
    expectedState: OAuthState
  ) async throws -> OAuthTokenResponse {
    guard expectedState.verify(receivedState) else {
      throw OAuthClientError.stateMismatch
    }
    let meta = try await discover()
    guard let url = URL(string: meta.tokenEndpoint) else {
      throw OAuthClientError.tokenExchangeFailed("Invalid token endpoint")
    }

    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")

    let cid = clientId ?? ""
    let params = [
      "grant_type=authorization_code",
      "code=\(urlEncode(code))",
      "redirect_uri=\(urlEncode(redirectURI))",
      "code_verifier=\(urlEncode(pkce.verifier))",
      "client_id=\(urlEncode(cid))",
    ]
    request.httpBody = params.joined(separator: "&").data(using: .utf8)

    let (data, response) = try await transport.send(request)
    guard (200...299).contains(response.statusCode) else {
      if let err = try? JSONDecoder().decode(OAuthErrorResponse.self, from: data) {
        throw OAuthClientError.tokenExchangeFailed(
          "\(err.error): \(err.errorDescription ?? "")")
      }
      throw OAuthClientError.tokenExchangeFailed("HTTP \(response.statusCode)")
    }

    return try JSONDecoder().decode(OAuthTokenResponse.self, from: data)
  }

  public func refreshToken(_ refreshToken: String) async throws -> OAuthTokenResponse {
    let meta = try await discover()
    guard let url = URL(string: meta.tokenEndpoint) else {
      throw OAuthClientError.tokenRefreshFailed("Invalid token endpoint")
    }

    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")

    let cid = clientId ?? ""
    let params = [
      "grant_type=refresh_token",
      "refresh_token=\(urlEncode(refreshToken))",
      "client_id=\(urlEncode(cid))",
    ]
    request.httpBody = params.joined(separator: "&").data(using: .utf8)

    let (data, response) = try await transport.send(request)
    guard (200...299).contains(response.statusCode) else {
      if let err = try? JSONDecoder().decode(OAuthErrorResponse.self, from: data) {
        throw OAuthClientError.tokenRefreshFailed(
          "\(err.error): \(err.errorDescription ?? "")")
      }
      throw OAuthClientError.tokenRefreshFailed("HTTP \(response.statusCode)")
    }

    return try JSONDecoder().decode(OAuthTokenResponse.self, from: data)
  }
}

// MARK: - Helpers

private let formURLEncodeAllowed: CharacterSet = {
  var set = CharacterSet.alphanumerics
  set.insert(charactersIn: "-._~")
  return set
}()

private func urlEncode(_ s: String) -> String {
  s.addingPercentEncoding(withAllowedCharacters: formURLEncodeAllowed) ?? s
}
