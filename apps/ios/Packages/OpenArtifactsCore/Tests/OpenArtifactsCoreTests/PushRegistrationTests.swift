import Foundation
import Testing
@testable import OpenArtifactsCore

@Suite("iPhone registration lifecycle")
struct PushRegistrationTests {
  let transport = MockHTTPTransport()
  let credentials = InMemoryCredentialStore()
  let persistence = InMemoryWorkspaceListPersistence()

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

  @Test("A returning member rebinds push to the new PAT without enrolling a different account")
  func rebindAfterLogin() async throws {
    let address = try WorkspaceAddress(raw: "https://\(UUID().uuidString.lowercased()).example.com")
    let api = APIClient(workspace: address, credentialStore: credentials, transport: transport)
    let optIn = PushOptIn(origin: address.origin)
    let first = PushRegistration(origin: address.origin, tokenId: UUID().uuidString)
    let second = PushRegistration(origin: address.origin, tokenId: UUID().uuidString)
    defer {
      first.clear()
      second.clear()
      optIn.clear()
    }
    let body = ApnsRegisterBody(
      deviceToken: String(repeating: "a", count: 64), environment: .sandbox,
      bundleId: "app.openartifacts.ios", label: nil, installationId: nil
    )
    var credential = try interactiveCredential(for: address)
    credential.tokenId = first.tokenId
    try await credentials.save(credential, for: address.origin)
    try await api.refreshApnsDevice(body)
    #expect(transport.requests.isEmpty)

    transport.enqueue(.init(json: ["id": "device"], statusCode: 201))
    transport.enqueue(.init(json: APIClientTests().meJSON))
    _ = try await api.registerApnsDevice(body)
    #expect(optIn.matches("u-123"))
    transport.enqueue(.init(data: Data(), statusCode: 204))
    transport.enqueue(.init(data: Data(), statusCode: 204))
    transport.enqueue(.init(data: Data(), statusCode: 204))
    try await credentials.delete(for: address.origin)
    await api.endRegistration(credential)
    #expect(first.id == nil)

    credential.tokenId = second.tokenId
    credential.accessToken = "new-pat"
    try await credentials.save(credential, for: address.origin)
    #expect(await api.hasPushOptIn())
    #expect(await api.registeredApnsDeviceId() == nil)
    var other = APIClientTests().meJSON
    other["user"] = ["id": "different", "email": "other@example.com", "role": "member"]
    transport.enqueue(.init(json: other))
    try await api.refreshApnsDevice(body)
    #expect(transport.requests.last?.url.path == "/api/v1/me")
    #expect(second.id == nil)

    transport.enqueue(.init(json: APIClientTests().meJSON))
    transport.enqueue(.init(json: ["id": "rebound"], statusCode: 201))
    try await api.refreshApnsDevice(body)
    #expect(second.id == "rebound")
    let request = try #require(transport.requests.last)
    #expect(request.url.path == "/api/v1/me/push/apns")
    #expect(request.headers["Authorization"] == "Bearer new-pat")
    #expect(request.headers["Cookie"] == nil)
  }

  @MainActor
  @Test("Cold launch recognizes the saved device only for the matching workspace login")
  func coldLaunch() async throws {
    let address = try WorkspaceAddress(raw: "acme")
    var credential = try interactiveCredential(for: address)
    let tokenId = UUID().uuidString
    credential.tokenId = tokenId
    try await credentials.save(credential, for: address.origin)
    let registration = PushRegistration(origin: address.origin, tokenId: tokenId)
    registration.save("mine")
    defer { registration.clear() }

    for expected in [SettingsModel.PushStatus.on, .notDetermined] {
      let api = APIClient(workspace: address, credentialStore: credentials, transport: transport)
      let model = SettingsModel(source: api)
      transport.enqueue(.init(json: PrefsTests().prefsJSON))
      transport.enqueue(.init(json: ["items": [
        ["id": "mine", "environment": "sandbox", "createdAt": "2026-01-01T00:00:00Z"]
      ]]))
      await model.load(systemAuthorized: true)
      #expect(model.deviceCount == 1)
      #expect(model.push == expected)
      credential.tokenId = UUID().uuidString
      try await credentials.save(credential, for: address.origin)
    }
  }

  @Test("Sign-out revokes the captured cookie and still retires the PAT if logout fails")
  func logout() async throws {
    let address = try WorkspaceAddress(raw: "acme")
    var credential = try interactiveCredential(for: address)
    credential.tokenId = UUID().uuidString
    let store = WorkspaceStore(credentialStore: credentials, persistence: persistence)
    try await store.signIn(address: address, credential: credential)
    let workspace = try #require(await store.active)
    transport.enqueue(.init(data: Data(), statusCode: 503))
    transport.enqueue(.init(data: Data(), statusCode: 204))
    let cleanup = try await store.signOut(id: workspace.id, transport: transport)
    await cleanup?.value
    let request = try #require(transport.requests.first)
    #expect(request.url.absoluteString == address.origin + "/auth/logout")
    #expect(request.method == "POST")
    #expect(request.headers["Cookie"] == "__Host-oa_session=test")
    #expect(request.headers["Authorization"] == nil)
    #expect(request.headers.first { $0.key.lowercased() == "x-oa-request" }?.value == "1")
    #expect(transport.requests.last?.method == "DELETE")
    #expect(transport.requests.last?.headers["Cookie"] == nil)
    #expect(transport.requests.last?.headers["Authorization"] == "Bearer valid-token")
    #expect(await store.active == nil)
  }

  @MainActor
  @Test("A different iPhone on the same account cannot mark push as On")
  func differentPhone() async {
    let source = DemoDataSource()
    let first = SettingsModel(source: source)
    await first.register(token: Data(repeating: 1, count: 32), bundleId: "app.openartifacts.ios",
                         label: nil, installationId: nil, isDebug: true)
    let second = SettingsModel(source: source)
    await second.load(systemAuthorized: true)
    #expect(second.deviceCount == 1)
    #expect(second.push == .notDetermined)
    #expect(second.pushPill.text == "Off")
  }
}
