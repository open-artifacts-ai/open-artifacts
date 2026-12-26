import Testing
import Foundation
@testable import OpenArtifactsCore

@Suite("WorkspaceStore")
struct WorkspaceStoreTests {
  func makeStore() -> (WorkspaceStore, InMemoryCredentialStore) {
    let creds = InMemoryCredentialStore()
    let persistence = InMemoryWorkspaceListPersistence()
    let store = WorkspaceStore(credentialStore: creds, persistence: persistence)
    return (store, creds)
  }

  @Test("add and retrieve workspace")
  func addAndRetrieve() async throws {
    let (store, _) = makeStore()
    let addr = try WorkspaceAddress(raw: "https://test.open-artifacts.app")
    let ws = Workspace(address: addr, displayName: "Test")

    await store.add(ws)
    let active = await store.active
    #expect(active?.id == ws.id)
    #expect(active?.address == addr)
    #expect(await store.all.count == 1)
  }

  @Test("first added workspace becomes active")
  func firstIsActive() async throws {
    let (store, _) = makeStore()
    let addr = try WorkspaceAddress(raw: "https://first.open-artifacts.app")
    let ws = Workspace(address: addr)

    await store.add(ws)
    #expect(await store.activeWorkspaceId == ws.id)
  }

  @Test("switch workspace")
  func switchWorkspace() async throws {
    let (store, _) = makeStore()
    let ws1 = Workspace(address: try WorkspaceAddress(raw: "https://a.open-artifacts.app"))
    let ws2 = Workspace(address: try WorkspaceAddress(raw: "https://b.open-artifacts.app"))

    await store.add(ws1)
    await store.add(ws2)

    #expect(await store.activeWorkspaceId == ws1.id)
    await store.switchTo(id: ws2.id)
    #expect(await store.activeWorkspaceId == ws2.id)
  }

  @Test("remove workspace clears credentials")
  func removeWorkspace() async throws {
    let (store, creds) = makeStore()
    let addr = try WorkspaceAddress(raw: "https://remove-me.open-artifacts.app")
    let ws = Workspace(address: addr)

    await store.add(ws)
    try await creds.save(OAuthCredential(accessToken: "tok"), for: addr.origin)

    try await store.remove(id: ws.id)
    let loaded = try await creds.load(for: addr.origin)
    #expect(loaded == nil)
    #expect(await store.all.isEmpty)
    #expect(await store.active == nil)
  }

  @Test("remove active switches to next")
  func removeActiveSwitch() async throws {
    let (store, _) = makeStore()
    let ws1 = Workspace(address: try WorkspaceAddress(raw: "https://a.open-artifacts.app"))
    let ws2 = Workspace(address: try WorkspaceAddress(raw: "https://b.open-artifacts.app"))

    await store.add(ws1)
    await store.add(ws2)

    try await store.remove(id: ws1.id)
    #expect(await store.activeWorkspaceId == ws2.id)
    #expect(await store.all.count == 1)
  }

  @Test("no duplicates by origin")
  func noDuplicates() async throws {
    let (store, _) = makeStore()
    let ws1 = Workspace(address: try WorkspaceAddress(raw: "https://test.open-artifacts.app"))
    let ws2 = Workspace(address: try WorkspaceAddress(raw: "https://test.open-artifacts.app"))

    await store.add(ws1)
    await store.add(ws2)
    #expect(await store.all.count == 1)
  }

  @Test("credential isolation per origin")
  func credentialIsolation() async throws {
    let creds = InMemoryCredentialStore()
    let originA = "https://a.open-artifacts.app"
    let originB = "https://b.open-artifacts.app"

    try await creds.save(OAuthCredential(accessToken: "token-a"), for: originA)
    try await creds.save(OAuthCredential(accessToken: "token-b"), for: originB)

    let loadedA = try await creds.load(for: originA)
    let loadedB = try await creds.load(for: originB)
    #expect(loadedA?.accessToken == "token-a")
    #expect(loadedB?.accessToken == "token-b")

    try await creds.delete(for: originA)
    #expect(try await creds.load(for: originA) == nil)
    #expect(try await creds.load(for: originB)?.accessToken == "token-b")
  }

  @Test("switch to nonexistent is noop")
  func switchNonexistent() async throws {
    let (store, _) = makeStore()
    let ws = Workspace(address: try WorkspaceAddress(raw: "https://test.open-artifacts.app"))
    await store.add(ws)

    await store.switchTo(id: "nonexistent")
    #expect(await store.activeWorkspaceId == ws.id)
  }

  @Test("a seeded store starts with its workspaces, the first active")
  func seeded() async throws {
    let a = Workspace(id: "a", address: try WorkspaceAddress(raw: "artifacts.leourbina.com"), displayName: "Leo's Artifacts")
    let b = Workspace(id: "b", address: try WorkspaceAddress(raw: "hq.open-artifacts.app"), displayName: "Open Artifacts HQ")
    let store = WorkspaceStore(credentialStore: InMemoryCredentialStore(), workspaces: [a, b])
    #expect(await store.all == [a, b])
    #expect(await store.active == a)
    #expect(await store.activeWorkspaceId == "a")
    await store.switchTo(id: "b")
    #expect(await store.active == b)
    // No persistence: load() leaves the seeded list alone.
    await store.load()
    #expect(await store.all == [a, b])
  }

  @Test("removing last workspace clears stale persisted activeId on reload and next add")
  func staleActiveIdRecoveredOnReloadAndAdd() async throws {
    let creds = InMemoryCredentialStore()
    let persistence = InMemoryWorkspaceListPersistence()
    let store1 = WorkspaceStore(credentialStore: creds, persistence: persistence)
    let ws1 = Workspace(id: "ws-old", address: try WorkspaceAddress(raw: "https://old.open-artifacts.app"))

    await store1.add(ws1)
    #expect(await store1.activeWorkspaceId == "ws-old")
    try await store1.remove(id: "ws-old")

    // Simulate app relaunch with stale activeId still stored in persistence.
    let store2 = WorkspaceStore(credentialStore: creds, persistence: persistence)
    await store2.load()
    #expect(await store2.all.isEmpty)
    #expect(await store2.active == nil)
    #expect(await store2.activeWorkspaceId == nil)

    // Adding a new workspace must become active instead of retaining the deleted ID.
    let ws2 = Workspace(id: "ws-new", address: try WorkspaceAddress(raw: "https://new.open-artifacts.app"))
    await store2.add(ws2)
    #expect(await store2.active == ws2)
    #expect(await store2.activeWorkspaceId == "ws-new")
  }
}
