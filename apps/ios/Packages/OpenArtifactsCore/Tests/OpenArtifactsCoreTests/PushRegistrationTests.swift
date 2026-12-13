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
