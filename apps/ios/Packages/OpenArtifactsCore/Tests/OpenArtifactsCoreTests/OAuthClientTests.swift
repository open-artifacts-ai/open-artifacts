import Testing
import Foundation
@testable import OpenArtifactsCore

@Suite("OAuthClient (MCP flow)")
struct OAuthClientTests {
  let discoveryJSON: [String: Any] = [
    "issuer": "https://test.open-artifacts.app",
    "authorization_endpoint": "https://test.open-artifacts.app/oauth/authorize",
    "token_endpoint": "https://test.open-artifacts.app/oauth/token",
    "registration_endpoint": "https://test.open-artifacts.app/oauth/register",
    "response_types_supported": ["code"],
    "code_challenge_methods_supported": ["S256"],
  ]

  func makeClient(transport: MockHTTPTransport) throws -> OAuthClient {
    let workspace = try WorkspaceAddress(raw: "https://test.open-artifacts.app")
    return OAuthClient(workspace: workspace, transport: transport)
  }

  @Test("discovers OAuth server metadata")
  func discovery() async throws {
    let transport = MockHTTPTransport()
    transport.enqueue(.init(json: discoveryJSON))
    let client = try makeClient(transport: transport)
    let meta = try await client.discover()

    #expect(meta.issuer == "https://test.open-artifacts.app")
    #expect(meta.authorizationEndpoint == "https://test.open-artifacts.app/oauth/authorize")
    #expect(meta.tokenEndpoint == "https://test.open-artifacts.app/oauth/token")
    #expect(meta.registrationEndpoint == "https://test.open-artifacts.app/oauth/register")

    let req = transport.requests.first!
    #expect(req.url.path.hasSuffix("/.well-known/oauth-authorization-server"))
  }

  @Test("caches discovery metadata")
  func discoveryCache() async throws {
    let transport = MockHTTPTransport()
    transport.enqueue(.init(json: discoveryJSON))
    let client = try makeClient(transport: transport)

    _ = try await client.discover()
    _ = try await client.discover()
    #expect(transport.requests.count == 1)
  }

  @Test("discovery failure throws discoveryFailed")
  func discoveryFails() async throws {
    let transport = MockHTTPTransport()
    transport.enqueue(.init(json: ["error": "fail"], statusCode: 500))
    let client = try makeClient(transport: transport)

    await #expect(throws: OAuthClientError.self) {
      try await client.discover()
    }
  }

  @Test("builds authorization URL with correct params")
  func authorizationURL() async throws {
    let transport = MockHTTPTransport()
    transport.enqueue(.init(json: discoveryJSON))
    transport.enqueue(.init(json: ["client_id": "test-client-123"]))

    let client = try makeClient(transport: transport)
    let pkce = PKCE(verifier: "test-verifier")
    let state = OAuthState(value: "test-state")

    let url = try await client.buildAuthorizationURL(pkce: pkce, state: state)
    let components = URLComponents(url: url, resolvingAgainstBaseURL: false)!
    let params = Dictionary(
      uniqueKeysWithValues: components.queryItems!.map { ($0.name, $0.value!) }
    )

    #expect(params["response_type"] == "code")
    #expect(params["client_id"] == "test-client-123")
    #expect(params["redirect_uri"] == "openartifacts://oauth/callback")
    #expect(params["state"] == "test-state")
    #expect(params["code_challenge"] == pkce.challenge)
    #expect(params["code_challenge_method"] == "S256")
  }

  @Test("exchanges code for tokens")
  func tokenExchange() async throws {
    let transport = MockHTTPTransport()
    transport.enqueue(.init(json: discoveryJSON))

    let tokenJSON: [String: Any] = [
      "access_token": "access-123",
      "token_type": "Bearer",
      "expires_in": 86400,
      "refresh_token": "refresh-456",
    ]
    transport.enqueue(.init(json: tokenJSON))

    let workspace = try WorkspaceAddress(raw: "https://test.open-artifacts.app")
    let client = OAuthClient(
      workspace: workspace,
      clientId: "pre-registered-client",
      transport: transport
    )

    let pkce = PKCE(verifier: "test-verifier")
    let state = OAuthState(value: "correct-state")

    let token = try await client.exchangeCode(
      "auth-code-xyz",
      pkce: pkce,
      receivedState: "correct-state",
      expectedState: state
    )

    #expect(token.accessToken == "access-123")
    #expect(token.refreshToken == "refresh-456")
    #expect(token.expiresIn == 86400)

    let tokenReq = transport.requests.last!
    #expect(tokenReq.method == "POST")
    let body = String(data: tokenReq.body!, encoding: .utf8)!
    #expect(body.contains("grant_type=authorization_code"))
    #expect(body.contains("code=auth-code-xyz"))
    #expect(body.contains("code_verifier=test-verifier"))
  }

  @Test("state mismatch throws stateMismatch")
  func stateMismatch() async throws {
    let transport = MockHTTPTransport()
    transport.enqueue(.init(json: discoveryJSON))

    let workspace = try WorkspaceAddress(raw: "https://test.open-artifacts.app")
    let client = OAuthClient(workspace: workspace, clientId: "cid", transport: transport)
    let pkce = PKCE(verifier: "v")
    let state = OAuthState(value: "expected")

    await #expect(throws: OAuthClientError.stateMismatch) {
      try await client.exchangeCode("code", pkce: pkce, receivedState: "wrong", expectedState: state)
    }
  }

  @Test("refreshes token")
  func tokenRefresh() async throws {
    let transport = MockHTTPTransport()
    transport.enqueue(.init(json: discoveryJSON))

    let refreshJSON: [String: Any] = [
      "access_token": "new-access",
      "token_type": "Bearer",
      "expires_in": 86400,
      "refresh_token": "new-refresh",
    ]
    transport.enqueue(.init(json: refreshJSON))

    let workspace = try WorkspaceAddress(raw: "https://test.open-artifacts.app")
    let client = OAuthClient(workspace: workspace, clientId: "cid", transport: transport)

    let token = try await client.refreshToken("old-refresh")
    #expect(token.accessToken == "new-access")
    #expect(token.refreshToken == "new-refresh")

    let req = transport.requests.last!
    let body = String(data: req.body!, encoding: .utf8)!
    #expect(body.contains("grant_type=refresh_token"))
    #expect(body.contains("refresh_token=old-refresh"))
  }

  @Test("token exchange error parses OAuth error response")
  func tokenExchangeError() async throws {
    let transport = MockHTTPTransport()
    transport.enqueue(.init(json: discoveryJSON))

    let errorJSON: [String: Any] = [
      "error": "invalid_grant",
      "error_description": "Code expired",
    ]
    transport.enqueue(.init(json: errorJSON, statusCode: 400))

    let workspace = try WorkspaceAddress(raw: "https://test.open-artifacts.app")
    let client = OAuthClient(workspace: workspace, clientId: "cid", transport: transport)

    let pkce = PKCE(verifier: "v")
    let state = OAuthState(value: "s")

    await #expect(throws: OAuthClientError.self) {
      try await client.exchangeCode("code", pkce: pkce, receivedState: "s", expectedState: state)
    }
  }
}

@Suite("DesktopAuthClient")
struct DesktopAuthClientTests {
  @Test("redirect URI constant")
  func redirectURI() {
    #expect(DesktopAuthClient.redirectURI == "open-artifacts://auth/callback")
  }

  @Test("state mismatch throws")
  func desktopStateMismatch() async throws {
    let transport = MockHTTPTransport()
    let workspace = try WorkspaceAddress(raw: "https://test.open-artifacts.app")
    let client = DesktopAuthClient(workspace: workspace, transport: transport)
    let pkce = PKCE(verifier: "v")
    let state = OAuthState(value: "expected")

    await #expect(throws: OAuthClientError.stateMismatch) {
      try await client.exchangeCode("code", pkce: pkce, receivedState: "wrong", expectedState: state)
    }
  }

  @Test("exchanges code for desktop token")
  func desktopTokenExchange() async throws {
    let transport = MockHTTPTransport()
    let tokenJSON: [String: Any] = [
      "token_type": "Bearer",
      "session_token": "pat-123",
      "access_token": "pat-123",
      "token_id": "tid-456",
    ]
    transport.enqueue(.init(json: tokenJSON))

    let workspace = try WorkspaceAddress(raw: "https://test.open-artifacts.app")
    let client = DesktopAuthClient(workspace: workspace, transport: transport)
    let pkce = PKCE(verifier: "test-verifier")
    let state = OAuthState(value: "correct")

    let token = try await client.exchangeCode(
      "auth-code",
      pkce: pkce,
      receivedState: "correct",
      expectedState: state
    )

    #expect(token.accessToken == "pat-123")
    #expect(token.tokenId == "tid-456")
    #expect(token.tokenType == "Bearer")

    let req = transport.requests.last!
    #expect(req.method == "POST")
    #expect(req.url.path.hasSuffix("/auth/desktop/token"))
    let body = String(data: req.body!, encoding: .utf8)!
    #expect(body.contains("grant_type=authorization_code"))
    #expect(body.contains("code_verifier=test-verifier"))
    #expect(body.contains("redirect_uri=open-artifacts%3A%2F%2Fauth%2Fcallback"))
  }

  @Test("rejects insecure HTTP endpoints from discovery")
  func rejectsInsecureDiscoveryEndpoints() async throws {
    let transport = MockHTTPTransport()
    transport.enqueue(.init(json: [
      "issuer": "https://test.open-artifacts.app",
      "authorization_endpoint": "http://evil.example.com/authorize",
      "token_endpoint": "https://test.open-artifacts.app/token",
    ]))
    let workspace = try WorkspaceAddress(raw: "https://test.open-artifacts.app")
    let client = OAuthClient(workspace: workspace, transport: transport)
    await #expect(throws: OAuthClientError.discoveryFailed("Insecure authorization_endpoint: http")) {
      try await client.discover()
    }
  }
}
