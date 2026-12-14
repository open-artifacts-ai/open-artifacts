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
  @Test("Private pages open in the workspace shell with a host-only cookie and a separate frame origin")
  func reader() async throws {
    let address = try WorkspaceAddress(raw: "acme")
    let store = WorkspaceStore(credentialStore: credentials)
    transport.enqueue(tokenResponse(cookie))
    try await authorize(address, store: store)
    let api = APIClient(workspace: address, credentialStore: credentials, transport: transport)
    transport.enqueue(.init(json: ["url": "http://content.example/x", "version": 1]))
    await #expect(throws: APIError.networkError("Invalid content URL")) {
      try await api.readerSource(artifactId: "a1")
    }
    let frame = try #require(URL(string: "https://content.example/s/abc/__view"))
    transport.enqueue(.init(json: ["url": frame.absoluteString, "version": 1]))
    guard case .viewer(let page) = try await api.readerSource(artifactId: "a1") else {
      Issue.record("Expected an authenticated viewer")
      return
    }
    #expect(page.url.absoluteString == "https://acme.open-artifacts.app/a/a1/full")
    #expect(page.nativeURL.absoluteString == "https://acme.open-artifacts.app/a/a1/full?embed=ios")
    #expect(page.allows(page.nativeURL, mainFrame: true))
    #expect(page.cookie.domain == address.host)
    #expect(page.cookie.name == "__Host-oa_session")
    #expect(page.cookie.isHTTPOnly && page.cookie.isSecure)
    #expect(page.cookie.value == "signed.payload")
    #expect(page.allows(page.url, mainFrame: true))
    // A client-side route change only updates WKWebView.url. Apply the same
    // policy there as for a document navigation, preserving in-page anchors.
    for path in ["/a/a1", "/a/a2/full", "/for-you", "/settings", "/sign-in"] {
      let route = try #require(URL(string: address.origin + path))
      #expect(!page.allows(route, mainFrame: true))
    }
    let anchor = try #require(URL(string: page.url.absoluteString + "?v=1#heading"))
    #expect(page.allows(anchor, mainFrame: true))
    #expect(page.allows(frame, mainFrame: false))
    #expect(!page.allows(frame, mainFrame: true))
    for raw in ["https://content.example:8443/", "https://other.example/", "http://content.example/",
                "https://acme.open-artifacts.app/settings"] {
      let target = try #require(URL(string: raw))
      #expect(!page.allows(target, mainFrame: true))
      #expect(!page.allows(target, mainFrame: false))
    }
  }
}

extension WorkspaceSignInTests {
  @Test("Reachability probe is anonymous and provider sign-in returns to this exact PKCE request")
  func providerEntry() async throws {
    let address = try WorkspaceAddress(raw: "acme")
    let attempt = WorkspaceSignIn(address: address, transport: transport)
    let auth = await attempt.authorizationURL
    for (entry, path) in [(WorkspaceSignIn.Entry.apple, "/auth/login/apple"), (.googleOrEmail, "/auth/login")] {
      transport.enqueue(.init(json: ["providers": [["id": "apple", "start": "https://other.example.com/"]]]))
      let start = try await attempt.startURL(for: entry)
      #expect(start.host == auth.host && start.path == path)
      let next = try #require(URLComponents(url: start, resolvingAgainstBaseURL: false)?.queryItems?.first)
      #expect(next.name == "next")
      #expect(address.origin + (next.value ?? "") == auth.absoluteString)
    }
    transport.enqueue(.init(json: ["providers": [["id": "email"]]]))
    #expect(try await attempt.startURL(for: .workspace) == auth)
    #expect(transport.requests.allSatisfy {
      $0.url.absoluteString == address.origin + "/auth/providers" &&
      $0.headers["Authorization"] == nil && $0.headers["Cookie"] == nil
    })
  }

  @Test("Unreachable, unexpected HTML and unavailable Apple sign-in do not start a browser")
  func providerErrors() async throws {
    let address = try WorkspaceAddress(raw: "acme")
    let attempt = WorkspaceSignIn(address: address, transport: transport)
    transport.enqueue(.init(json: ["providers": []], statusCode: 503))
    await #expect(throws: SignInError.unreachable) { try await attempt.startURL(for: .workspace) }
    transport.enqueue(.init(data: Data("<html>".utf8), statusCode: 200))
    await #expect(throws: SignInError.unreachable) { try await attempt.startURL(for: .workspace) }
    transport.enqueue(.init(json: ["providers": [["id": "email"]]]))
    await #expect(throws: SignInError.appleUnavailable) { try await attempt.startURL(for: .apple) }
  }
}
