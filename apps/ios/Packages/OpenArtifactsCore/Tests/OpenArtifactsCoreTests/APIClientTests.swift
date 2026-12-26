import Testing
import Foundation
@testable import OpenArtifactsCore

func interactiveCredential(for workspace: WorkspaceAddress) throws -> OAuthCredential {
  let url = try #require(URL(string: workspace.origin))
  let response = try #require(HTTPURLResponse(
    url: url, statusCode: 200, httpVersion: nil,
    headerFields: ["Set-Cookie": "__Host-oa_session=test; Secure; HttpOnly; Path=/; Max-Age=3600"]
  ))
  var credential = OAuthCredential(accessToken: "valid-token")
  credential.webSession = WorkspaceSession(response: response, workspace: workspace)
  return credential
}

@Suite("APIClient")
struct APIClientTests {
  let meJSON: [String: Any] = [
    "user": [
      "id": "u-123",
      "email": "test@example.com",
      "name": "Test User",
      "role": "member",
    ],
    "instance": [
      "name": "My Workspace",
      "defaultVisibility": "private",
      "appUrl": "https://test.open-artifacts.app",
      "mcpUrl": "https://test.open-artifacts.app/mcp",
      "emailEnabled": true,
      "plan": "paid",
    ],
  ]

  let inboxJSON: [String: Any] = [
    "needsYou": [
      [
        "id": "inbox-1",
        "level": "needs_you",
        "kind": "ask",
        "artifact": ["id": "art-1", "title": "My Page"],
        "actor": ["kind": "agent", "name": "Design"],
        "text": "Design asked you a question",
        "href": "/a/art-1",
        "createdAt": "2024-01-01T00:00:00Z",
        "readAt": NSNull(),
      ] as [String: Any]
    ],
    "later": [] as [Any],
    "updates": [] as [Any],
    "cursor": NSNull(),
    "counts": [
      "needsYou": 1,
      "unreadUpdates": 0,
    ],
  ]

  let artifactsJSON: [String: Any] = [
    "items": [
      [
        "id": "art-1",
        "title": "My Artifact",
        "description": NSNull(),
        "format": "html",
        "visibility": "private",
        "owner": ["id": "u-123", "name": "Test User"],
        "currentVersion": 3,
        "createdAt": "2024-01-01T00:00:00Z",
        "updatedAt": "2024-06-01T00:00:00Z",
        "deletedAt": NSNull(),
        "thumbnailUrl": NSNull(),
      ] as [String: Any]
    ],
    "nextCursor": NSNull(),
  ]

  func makeClient(
    transport: MockHTTPTransport,
    credentialStore: InMemoryCredentialStore? = nil,
    oauthClient: OAuthClient? = nil
  ) async throws -> (APIClient, InMemoryCredentialStore) {
    let creds = credentialStore ?? InMemoryCredentialStore()
    let workspace = try WorkspaceAddress(raw: "https://test.open-artifacts.app")
    try await creds.save(
      interactiveCredential(for: workspace),
      for: workspace.origin
    )
    let client = APIClient(
      workspace: workspace,
      credentialStore: creds,
      transport: transport,
      oauthClient: oauthClient
    )
    return (client, creds)
  }

  @Test("decodes /me response")
  func decodesMe() async throws {
    let transport = MockHTTPTransport()
    transport.enqueue(.init(json: meJSON))
    let (client, _) = try await makeClient(transport: transport)

    let me = try await client.me()
    #expect(me.user.id == "u-123")
    #expect(me.user.email == "test@example.com")
    #expect(me.user.name == "Test User")
    #expect(me.user.role == "member")
    #expect(me.instance.name == "My Workspace")
    #expect(me.instance.plan == "paid")
  }

  @Test("decodes /inbox response")
  func decodesInbox() async throws {
    let transport = MockHTTPTransport()
    transport.enqueue(.init(json: inboxJSON))
    let (client, _) = try await makeClient(transport: transport)

    let inbox = try await client.inbox()
    #expect(transport.requests.first?.url.query == "unread=1")
    #expect(inbox.needsYou.count == 1)
    #expect(inbox.needsYou[0].id == "inbox-1")
    #expect(inbox.needsYou[0].kind == "ask")
    #expect(inbox.needsYou[0].level == .needsYou)
    #expect(inbox.needsYou[0].artifact?.title == "My Page")
    #expect(inbox.needsYou[0].actor?.kind == .agent)
    #expect(inbox.counts.needsYou == 1)
  }

  @Test("decodes /artifacts response")
  func decodesArtifacts() async throws {
    let transport = MockHTTPTransport()
    transport.enqueue(.init(json: artifactsJSON))
    let (client, _) = try await makeClient(transport: transport)

    let page = try await client.artifacts()
    #expect(page.items.count == 1)
    #expect(page.items[0].id == "art-1")
    #expect(page.items[0].title == "My Artifact")
    #expect(page.items[0].format == "html")
    #expect(page.items[0].currentVersion == 3)
  }

  @Test("private thumbnails use the workspace session and never fall back to a PAT")
  func thumbnailSession() async throws {
    let transport = MockHTTPTransport()
    let bytes = Data([1, 2, 3])
    transport.enqueue(.init(data: bytes))
    transport.enqueue(.init(data: Data(), statusCode: 401))
    let (client, _) = try await makeClient(transport: transport)
    #expect(try await client.thumbnail(artifactId: "art-1") == bytes)
    await #expect(throws: APIError.unauthorized) { try await client.thumbnail(artifactId: "art-1") }
    await #expect(throws: APIError.self) { try await client.thumbnail(artifactId: "../other") }
    #expect(transport.requests.count == 2)
    for request in transport.requests {
      #expect(request.url.absoluteString == "https://test.open-artifacts.app/api/v1/artifacts/art-1/thumbnail")
      #expect(request.headers["Authorization"] == nil)
      #expect(request.headers["Cookie"] == "__Host-oa_session=test")
    }
  }

  @Test("reads use the interactive session without a bearer token")
  func sessionHeader() async throws {
    let transport = MockHTTPTransport()
    transport.enqueue(.init(json: meJSON))
    let (client, _) = try await makeClient(transport: transport)

    _ = try await client.me()

    let req = transport.requests[0]
    #expect(req.headers["Authorization"] == nil)
    #expect(req.headers["Cookie"] == "__Host-oa_session=test")
  }

  @Test("APNs 401 triggers token refresh and retry")
  func tokenRefreshRetry() async throws {
    let transport = MockHTTPTransport()
    transport.enqueue(.init(json: ["error": "unauthorized"], statusCode: 401))

    let discoveryJSON: [String: Any] = [
      "issuer": "https://test.open-artifacts.app",
      "authorization_endpoint": "https://test.open-artifacts.app/oauth/authorize",
      "token_endpoint": "https://test.open-artifacts.app/oauth/token",
      "registration_endpoint": "https://test.open-artifacts.app/oauth/register",
    ]

    let oauthTransport = MockHTTPTransport()
    oauthTransport.respond(to: "/.well-known/oauth-authorization-server", with: .init(json: discoveryJSON))

    let refreshJSON: [String: Any] = [
      "access_token": "new-access",
      "token_type": "Bearer",
      "expires_in": 86400,
      "refresh_token": "new-refresh",
    ]
    oauthTransport.respond(to: "/oauth/token", with: .init(json: refreshJSON))

    let workspace = try WorkspaceAddress(raw: "https://test.open-artifacts.app")
    let oauthClient = OAuthClient(
      workspace: workspace,
      clientId: "cid",
      transport: oauthTransport
    )

    transport.enqueue(.init(json: ["items": [] as [Any]]))

    let creds = InMemoryCredentialStore()
    try await creds.save(
      OAuthCredential(accessToken: "expired-token", refreshToken: "refresh-token"),
      for: workspace.origin
    )

    let client = APIClient(
      workspace: workspace,
      credentialStore: creds,
      transport: transport,
      oauthClient: oauthClient
    )

    let devices = try await client.apnsDevices()
    #expect(devices?.items.isEmpty == true)
    #expect(transport.requests.last?.headers["Authorization"] == "Bearer new-access")

    let stored = try await creds.load(for: workspace.origin)
    #expect(stored?.accessToken == "new-access")
  }

  @Test("concurrent APNs 401s coalesce into one token refresh and preserve tokenId and webSession")
  func concurrentTokenRefreshCoalescesAndPreservesSession() async throws {
    final class AuthGatedTransport: HTTPTransport, @unchecked Sendable {
      private let lock = NSLock()
      private let unauthorizedStream = AsyncStream<Void>.makeStream()
      private var _unauthorizedCount = 0
      private var _authorizedCount = 0

      var unauthorizedCount: Int { lock.withLock { _unauthorizedCount } }
      var authorizedCount: Int { lock.withLock { _authorizedCount } }

      func waitForUnauthorized(count: Int) async {
        var seen = 0
        for await _ in unauthorizedStream.stream {
          seen += 1
          if seen >= count { return }
        }
      }

      func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let auth = request.value(forHTTPHeaderField: "Authorization")
        if auth == "Bearer new-access" {
          lock.withLock { _authorizedCount += 1 }
          let data = try JSONSerialization.data(withJSONObject: ["items": [] as [Any]])
          let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
          return (data, response)
        }
        lock.withLock { _unauthorizedCount += 1 }
        unauthorizedStream.continuation.yield()
        let data = try JSONSerialization.data(withJSONObject: ["error": "unauthorized"])
        let response = HTTPURLResponse(url: request.url!, statusCode: 401, httpVersion: "HTTP/1.1", headerFields: nil)!
        return (data, response)
      }
    }

    let apiTransport = AuthGatedTransport()
    let oauthTransport = HeldResponse { $0.url?.path == "/oauth/token" }
    oauthTransport.base.respond(to: "/.well-known/oauth-authorization-server", with: .init(json: [
      "issuer": "https://test.open-artifacts.app",
      "authorization_endpoint": "https://test.open-artifacts.app/oauth/authorize",
      "token_endpoint": "https://test.open-artifacts.app/oauth/token",
      "registration_endpoint": "https://test.open-artifacts.app/oauth/register",
    ]))
    oauthTransport.base.respond(to: "/oauth/token", with: .init(json: [
      "access_token": "new-access",
      "token_type": "Bearer",
      "expires_in": 86400,
      "refresh_token": "new-refresh",
    ]))

    let workspace = try WorkspaceAddress(raw: "https://test.open-artifacts.app")
    let originalSession = try #require(interactiveCredential(for: workspace).webSession)
    var initial = OAuthCredential(accessToken: "expired-token", refreshToken: "refresh-token")
    initial.tokenId = "tok-42"
    initial.webSession = originalSession

    let creds = InMemoryCredentialStore()
    try await creds.save(initial, for: workspace.origin)

    let oauthClient = OAuthClient(workspace: workspace, clientId: "cid", transport: oauthTransport)
    let client = APIClient(workspace: workspace, credentialStore: creds, transport: apiTransport, oauthClient: oauthClient)

    let first = Task { try await client.apnsDevices() }
    let second = Task { try await client.apnsDevices() }

    await apiTransport.waitForUnauthorized(count: 2)
    await oauthTransport.waitForRequest()
    oauthTransport.resume()

    let r1 = try await first.value
    let r2 = try await second.value
    #expect(r1?.items.isEmpty == true)
    #expect(r2?.items.isEmpty == true)
    #expect(apiTransport.authorizedCount == 2)
    #expect(oauthTransport.base.requests.filter { $0.url.path == "/oauth/token" }.count == 1)

    let stored = try await creds.load(for: workspace.origin)
    #expect(stored?.accessToken == "new-access")
    #expect(stored?.refreshToken == "new-refresh")
    #expect(stored?.tokenId == "tok-42")
    #expect(stored?.webSession == originalSession)
  }

  @Test("A PAT alone cannot read or write as a person, even with a refresh token")
  func rejectTokenOnly() async throws {
    let transport = MockHTTPTransport()
    let creds = InMemoryCredentialStore()
    let workspace = try WorkspaceAddress(raw: "acme")
    try await creds.save(OAuthCredential(accessToken: "pat", refreshToken: "refresh"), for: workspace.origin)
    let client = APIClient(workspace: workspace, credentialStore: creds, transport: transport)
    await #expect(throws: APIError.unauthorized) { try await client.me() }
    await #expect(throws: APIError.unauthorized) { try await client.markInboxRead(ids: ["one"]) }
    #expect(transport.requests.isEmpty)
  }

  @Test("no credentials throws unauthorized")
  func noCredentials() async throws {
    let transport = MockHTTPTransport()
    let creds = InMemoryCredentialStore()
    let workspace = try WorkspaceAddress(raw: "https://test.open-artifacts.app")
    let client = APIClient(workspace: workspace, credentialStore: creds, transport: transport)

    await #expect(throws: APIError.unauthorized) {
      try await client.me()
    }
  }

  @Test("requests target workspace origin")
  func requestTargetsWorkspaceOrigin() async throws {
    let transport = MockHTTPTransport()
    transport.enqueue(.init(json: meJSON))
    let (client, _) = try await makeClient(transport: transport)

    _ = try await client.me()

    let req = transport.requests[0]
    #expect(req.url.host == "test.open-artifacts.app")
    #expect(req.headers["Authorization"] == nil)
    #expect(req.headers["Cookie"] == "__Host-oa_session=test")
  }
}
