import Foundation
import Testing
@testable import OpenArtifactsCore

@Suite("Native workspace sign-in")
struct WorkspaceSignInTests {
  let transport = MockHTTPTransport()
  let credentials = InMemoryCredentialStore()
  let persistence = InMemoryWorkspaceListPersistence()
  let cookie = "__Host-oa_session=signed.payload; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=3600"

  private func tokenResponse(_ cookie: String?) -> MockHTTPTransport.MockResponse {
    .init(json: [
      "token_type": "Bearer", "session_token": "personal", "access_token": "personal", "token_id": "id"
    ], headers: cookie.map { ["Set-Cookie": $0] } ?? [:])
  }

  private func authorize(_ address: WorkspaceAddress, store: WorkspaceStore) async throws {
    let attempt = WorkspaceSignIn(address: address, transport: transport)
    let url = await attempt.authorizationURL
    #expect(url.host == address.host)
    #expect(url.path == "/auth/desktop/authorize")
    let query = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
    let state = try #require(query.first { $0.name == "state" }?.value)
    #expect(query.contains(URLQueryItem(name: "client", value: "ios")))
    let challenge = try #require(query.first { $0.name == "code_challenge" }?.value)
    #expect(query.contains(URLQueryItem(name: "code_challenge_method", value: "S256")))
    let callback = try #require(URL(string: "\(DesktopAuthClient.redirectURI)?code=abc&state=\(state)"))
    try await attempt.complete(callback: callback, store: store)
    let request = try #require(transport.requests.last)
    let body = try #require(String(data: request.body ?? Data(), encoding: .utf8))
    let verifier = try #require(URLComponents(string: "?\(body)")?.queryItems?.first { $0.name == "code_verifier" }?.value)
    #expect(PKCE.s256Challenge(from: verifier) == challenge)
    #expect(request.url.absoluteString == "\(address.origin)/auth/desktop/token")
    #expect(request.headers["Authorization"] == nil)
  }

  @Test("Hosted slugs, custom domains and service root")
  func address() throws {
    #expect(try WorkspaceAddress(raw: " ACME ").origin == "https://acme.open-artifacts.app")
    #expect(try WorkspaceAddress(raw: "artifacts.example.com:8443").origin == "https://artifacts.example.com:8443")
    for raw in ["open-artifacts.app", "https://open-artifacts.app/", "-acme", "acme-", "http://acme"] {
      #expect(throws: WorkspaceAddressError.self) { try WorkspaceAddress(raw: raw) }
    }
  }

  @Test("Restore, add and reconnect use one workspace per origin")
  func coldRestore() async throws {
    let a = try WorkspaceAddress(raw: "acme")
    let b = try WorkspaceAddress(raw: "artifacts.example.com")
    let store = WorkspaceStore(credentialStore: credentials, persistence: persistence)
    for address in [a, b, a] {
      transport.enqueue(tokenResponse(cookie))
      try await authorize(address, store: store)
      #expect(await store.active?.address == address)
    }
    let restored = WorkspaceStore(credentialStore: credentials, persistence: persistence)
    await restored.load()
    #expect(await restored.all.count == 2)
    #expect(await restored.active?.id == (await store.all).first?.id)
    let saved = try #require(try await credentials.load(for: a.origin))
    let decoded = try JSONDecoder().decode(OAuthCredential.self, from: JSONEncoder().encode(saved))
    #expect(decoded.tokenId == "id")
    #expect(decoded.webSession?.isValid(for: a) == true)
    #expect(decoded.webSession?.isValid(for: b) == false)
  }

  @Test("Malformed, declined and mismatched callbacks never reach the token endpoint")
  func callback() async throws {
    let address = try WorkspaceAddress(raw: "acme")
    let store = WorkspaceStore(credentialStore: credentials)
    let attempt = WorkspaceSignIn(address: address, transport: transport)
    let url = await attempt.authorizationURL
    let query = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
    let state = try #require(query.first { $0.name == "state" }?.value)
    for suffix in [
      "callback?code=x&state=wrong", "other?code=x&state=\(state)", "callback?state=\(state)",
      "callback?state=\(state)&code=x&code=y", "callback?code=x&state=\(state)&state=x",
      "callback?code=x&state=\(state)#extra", "callback?state=\(state)&error=access_denied"
    ] {
      let callback = try #require(URL(string: "open-artifacts://auth/" + suffix))
      await #expect(throws: SignInError.self) { try await attempt.complete(callback: callback, store: store) }
    }
    #expect(transport.requests.isEmpty)
    #expect(await store.active == nil)
  }

  @Test("Missing, expired and non-host-only cookies cannot establish a person")
  func rejectCookie() async throws {
    let address = try WorkspaceAddress(raw: "acme")
    let store = WorkspaceStore(credentialStore: credentials)
    let invalid: [String?] = [
      nil, cookie + "; Domain=open-artifacts.app", cookie.replacingOccurrences(of: "3600", with: "0"),
      cookie.replacingOccurrences(of: "Secure", with: ""), cookie.replacingOccurrences(of: "HttpOnly", with: ""),
      cookie.replacingOccurrences(of: "Path=/", with: "Path=/api"), cookie.replacingOccurrences(of: "__Host-", with: "")
    ]
    for header in invalid {
      transport.enqueue(tokenResponse(header))
      await #expect(throws: SignInError.missingSession) { try await authorize(address, store: store) }
    }
    #expect(await store.active == nil)
    #expect(try await credentials.load(for: address.origin) == nil)
  }

  @Test("Human writes carry the isolated cookie and CSRF header. APNs keeps the PAT.")
  func humanActions() async throws {
    let address = try WorkspaceAddress(raw: "acme")
    let store = WorkspaceStore(credentialStore: credentials)
    transport.enqueue(tokenResponse(cookie))
    try await authorize(address, store: store)
    let api = APIClient(workspace: address, credentialStore: credentials, transport: transport)
    for _ in 0..<5 { transport.enqueue(.init(data: Data(), statusCode: 204)) }
    try await api.markInboxRead(ids: ["one"])
    try await api.snoozeInboxItem(id: "two")
    try await api.answerAsk(artifactId: "a", threadId: "t", commentId: "c", optionId: "yes")
    try await api.addNote(artifactId: "a", body: "note")
    _ = try await api.updateNotificationPrefs(.init())
    for request in transport.requests.dropFirst() {
      #expect(request.headers["Cookie"] == "__Host-oa_session=signed.payload")
      #expect(request.headers["Authorization"] == nil)
      #expect(request.headers.first { $0.key.lowercased() == "x-oa-request" }?.value == "1")
    }
    transport.enqueue(.init(json: ["items": [] as [Any]]))
    _ = try await api.apnsDevices()
    #expect(transport.requests.last?.headers["Authorization"] == "Bearer personal")
    #expect(transport.requests.last?.headers["Cookie"] == nil)
    transport.enqueue(.init(data: Data(), statusCode: 401))
    await #expect(throws: APIError.unauthorized) { try await api.addNote(artifactId: "a", body: "note") }
    #expect(transport.requests.count == 8)
  }
}

extension WorkspaceSignInTests {
  @Test("Sign-out unregisters only the current phone and then retires its PAT even if APNs is off")
  func unregisterOnSignOut() async throws {
    let address = try WorkspaceAddress(raw: "acme")
    let store = WorkspaceStore(credentialStore: credentials, persistence: persistence)
    let tokenId = UUID().uuidString
    var credential = OAuthCredential(accessToken: "test-pat")
    credential.tokenId = tokenId
    try await store.signIn(address: address, credential: credential)
    let workspace = try #require(await store.active)
    let registration = PushRegistration(origin: address.origin, tokenId: tokenId)
    defer { registration.clear() }
    let api = APIClient(workspace: address, credentialStore: credentials, transport: transport)
    transport.enqueue(.init(json: ["id": "this-device"], statusCode: 201))
    _ = try await api.registerApnsDevice(.init(
      deviceToken: String(repeating: "a", count: 64), environment: .sandbox,
      bundleId: "app.openartifacts.ios", label: nil, installationId: nil
    ))
    #expect(registration.id == "this-device")
    #expect(await api.hasPushRegistration())
    transport.enqueue(.init(data: Data(), statusCode: 404))
    transport.enqueue(.init(data: Data(), statusCode: 204))
    let cleanup = try await store.signOut(id: workspace.id, transport: transport)
    await cleanup?.value
    #expect(registration.id == nil)
    #expect(await api.hasPushRegistration() == false)
    #expect(try await credentials.load(for: address.origin) == nil)
    #expect(await store.active == nil)
    let deletes = transport.requests.filter { $0.method == "DELETE" }
    #expect(deletes.map(\.url.path) == ["/api/v1/me/push/apns/this-device", "/api/v1/tokens/\(tokenId)"])
    #expect(deletes.allSatisfy { $0.headers["Authorization"] == "Bearer test-pat" && $0.headers["Cookie"] == nil })
  }

  @MainActor
  @Test("A different iPhone on the same account cannot light up APNs Active")
  func differentPhone() async {
    let source = DemoDataSource()
    let first = SettingsModel(source: source)
    await first.register(token: Data(repeating: 1, count: 32), bundleId: "app.openartifacts.ios",
                         label: nil, installationId: nil, isDebug: true)
    let second = SettingsModel(source: source)
    await second.load(systemAuthorized: true)
    #expect(second.deviceCount == 1)
    #expect(second.push == .notDetermined)
    #expect(second.headerPill == nil)
  }
}
