import Testing
import Foundation
@testable import OpenArtifactsCore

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
      OAuthCredential(accessToken: "valid-token", refreshToken: "refresh-token"),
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

  @Test("sends Bearer authorization header")
  func bearerHeader() async throws {
    let transport = MockHTTPTransport()
    transport.enqueue(.init(json: meJSON))
    let (client, _) = try await makeClient(transport: transport)

    _ = try await client.me()

    let req = transport.requests[0]
    #expect(req.headers["Authorization"] == "Bearer valid-token")
  }

  @Test("401 triggers token refresh and retry")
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

    transport.enqueue(.init(json: meJSON))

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

    let me = try await client.me()
    #expect(me.user.id == "u-123")

    let stored = try await creds.load(for: workspace.origin)
    #expect(stored?.accessToken == "new-access")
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
    #expect(req.headers["Authorization"] == "Bearer valid-token")
  }
}
