import Foundation
import Testing
@testable import OpenArtifactsCore

@Suite("Workspace Universal Links and browser handoff")
struct WorkspaceLinkTests {
  let first = Workspace(id: "one", address: try! WorkspaceAddress(raw: "team.open-artifacts.app"))
  let second = Workspace(id: "two", address: try! WorkspaceAddress(raw: "workspace.example.org:8443"))
  let credentials = InMemoryCredentialStore()
  let persistence = InMemoryWorkspaceListPersistence()
  let transport = MockHTTPTransport()

  func savedWorkspaces() async throws -> WorkspaceStore {
    let store = WorkspaceStore(credentialStore: credentials, persistence: persistence)
    for ws in [first, second] {
      try await credentials.save(interactiveCredential(for: ws.address), for: ws.address.origin)
      await store.add(ws)
    }
    return store
  }

  func handoff(_ target: String) throws -> String {
    let encoded = try #require(target.addingPercentEncoding(withAllowedCharacters: .alphanumerics))
    return "open-artifacts://open?url=" + encoded
  }

  @Test func sameWorkspaceReader() async throws {
    let store = try await savedWorkspaces()
    let url = try #require(URL(string: "https://TEAM.open-artifacts.app:443/a/art-1?thread=t1&comment=c2#section"))
    let pages = try #require(APIClientTests().artifactsJSON["items"] as? [[String: Any]])
    transport.enqueue(.init(json: pages[0]))
    let result = try await store.openLink(url, transport: transport)
    #expect(result.workspace == first)
    #expect(await store.active == first)
    guard case .reader(let page, let link) = result.destination else {
      Issue.record("Expected a Reader destination")
      return
    }
    #expect(page.id == "art-1")
    #expect(page.title == "My Artifact")
    #expect(link == CommentLink(threadId: "t1", commentId: "c2"))
    #expect(transport.requests.map(\.url.absoluteString) == [first.address.origin + "/api/v1/artifacts/art-1"])
    #expect(transport.requests.first?.headers["Cookie"] == "__Host-oa_session=test")
    #expect(transport.requests.first?.headers["Authorization"] == nil)
  }

  @Test func customSchemeFolderSwitchAndColdRestore() async throws {
    let store = try await savedWorkspaces()
    let path = "/folders/f-1/?next=https://elsewhere.example/"
    let url = try #require(URL(string: handoff(second.address.origin + path)))
    let folder = Folder(id: "f-1", name: "Planning", parentId: "parent", createdAt: "then", updatedAt: "now")
    transport.enqueue(.init(data: try JSONEncoder().encode(folder)))
    let result = try await store.openLink(url, transport: transport)
    #expect(result.destination == .folder(folder))
    #expect(result.workspace == second)
    #expect(await store.active == second)
    #expect(transport.requests.map(\.url.absoluteString) == [second.address.origin + "/api/v1/folders/f-1"])
    let restored = WorkspaceStore(credentialStore: credentials, persistence: persistence)
    await restored.load()
    #expect(await restored.active == second)
    let inbox = try #require(URL(string: first.address.origin + "/inbox?tab=updates"))
    let opened = try await restored.openLink(inbox, transport: transport)
    #expect(opened.destination == .inbox)
    #expect(await restored.active == first)
    #expect(transport.requests.count == 1)
  }

  @Test func slugResolutionUsesOnlyTheSavedOriginAndReturnedID() async throws {
    let store = try await savedWorkspaces()
    let target = second.address.origin + "/@lee.s/old-name?thread=t1&comment=c1&next=https://elsewhere.example/#anchor"
    let url = try #require(URL(string: handoff(target)))
    transport.enqueue(.init(json: [
      "id": "art-1", "redirect": true, "canonicalPath": "https://elsewhere.example/a/another"
    ] as [String: Any]))
    let pages = try #require(APIClientTests().artifactsJSON["items"] as? [[String: Any]])
    transport.enqueue(.init(json: pages[0]))
    let result = try await store.openLink(url, transport: transport)
    guard case .reader(let page, let comment) = result.destination else {
      Issue.record("Expected a resolved page")
      return
    }
    #expect(page.id == "art-1")
    #expect(comment == CommentLink(threadId: "t1", commentId: "c1"))
    #expect(await store.active == second)
    #expect(transport.requests.map(\.url.absoluteString) == [
      second.address.origin + "/api/v1/resolve-slug/lee.s/old-name",
      second.address.origin + "/api/v1/artifacts/art-1",
    ])
    #expect(transport.requests.allSatisfy { $0.method == "GET" && $0.headers["Authorization"] == nil })
  }

  @Test func unknownOrSignedOutNeverSwitchesOrMakesARequest() async throws {
    let store = try await savedWorkspaces()
    for raw in [
      "https://team.open-artifacts.app.evil.test/a/art-1",
      "https://other.open-artifacts.app/inbox",
      "https://team.open-artifacts.app:8443/f/f-1",
      try handoff("https://workspace.example.org/folders/f-1"),
    ] {
      let url = try #require(URL(string: raw))
      await #expect(throws: WorkspaceLinkError.unknownWorkspace) {
        try await store.openLink(url, transport: transport)
      }
    }
    try await credentials.save(interactiveCredential(for: first.address), for: second.address.origin)
    let saved = try #require(URL(string: second.address.origin + "/a/art-1"))
    await #expect(throws: WorkspaceLinkError.signedOut) { try await store.openLink(saved, transport: transport) }
    #expect(await store.active == first)
    #expect(try await persistence.loadActiveId() == first.id)
    #expect(transport.requests.isEmpty)
  }

  @Test func rejectedLookupsDoNotSwitch() async throws {
    let store = try await savedWorkspaces()
    let url = try #require(URL(string: second.address.origin + "/@lee/my-page"))
    transport.enqueue(.init(json: ["id": "../../auth/logout"]))
    await #expect(throws: APIError.notFound) { try await store.openLink(url, transport: transport) }
    transport.enqueue(.init(json: [:], statusCode: 404))
    await #expect(throws: APIError.notFound) { try await store.openLink(url, transport: transport) }
    let folder = try #require(URL(string: second.address.origin + "/f/one"))
    transport.enqueue(.init(json: ["id": "two", "name": "Other", "createdAt": "", "updatedAt": ""]))
    await #expect(throws: APIError.notFound) { try await store.openLink(folder, transport: transport) }
    #expect(transport.requests.count == 3)
    #expect(await store.active == first)
  }

  @Test func signOutDuringLookupDiscardsTheResult() async throws {
    struct SignOut: HTTPTransport {
      let store: WorkspaceStore
      let target: Workspace
      let transport: MockHTTPTransport

      func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let response = try await transport.send(request)
        try await store.remove(id: target.id)
        return response
      }
    }

    let store = try await savedWorkspaces()
    let pending = SignOut(store: store, target: second, transport: transport)
    transport.enqueue(.init(json: ["id": "one", "name": "Planning", "createdAt": "", "updatedAt": ""]))
    let folder = try #require(URL(string: second.address.origin + "/f/one"))
    await #expect(throws: CancellationError.self) { try await store.openLink(folder, transport: pending) }
    #expect(await store.active == first)
    #expect(await store.all == [first])
  }

  @Test func invalidSavedOriginTargetNeverSwitchesOrMakesARequest() async throws {
    let store = try await savedWorkspaces()
    for path in ["/auth/logout", "/a/%2e%2e/inbox", "/a/art-1?thread=t1&thread=t2"] {
      let url = try #require(URL(string: handoff(second.address.origin + path)))
      await #expect(throws: WorkspaceLinkError.invalid) { try await store.openLink(url, transport: transport) }
    }
    #expect(transport.requests.isEmpty)
    #expect(await store.active == first)
  }

  @Test func routesAndDevLoopback() throws {
    let origin = first.address.origin
    #expect(try WorkspaceLink(origin + "/inbox/updates").path == .inbox)
    #expect(try WorkspaceLink(origin + "/a/art-1/full").path == .artifact("art-1"))
    #expect(try WorkspaceLink(origin + "/f/f_1/").path == .folder("f_1"))
    #expect(try WorkspaceLink(origin + "/%40lee/road-map").path == .slug(handle: "lee", slug: "road-map"))
    for host in ["localhost", "127.0.0.1"] {
      let raw = "http://\(host):8787/inbox"
      #expect(throws: WorkspaceLinkError.invalid) { try WorkspaceLink(raw) }
      #expect(try WorkspaceLink(raw, allowDevHTTP: true).path == .inbox)
    }
    #expect(throws: WorkspaceLinkError.invalid) {
      try WorkspaceLink("http://localhost.example.com/inbox", allowDevHTTP: true)
    }
  }

  @Test func invalidTargetsAndEnvelopes() throws {
    let origin = first.address.origin
    let link = try handoff(origin + "/inbox")
    let paths = [
      "/", "/inboxevil", "/api/v1/me", "/auth/login", "/settings", "/agents", "/a", "/a/", "/a//page",
      "/a/..", "/a/./page", "/a/%2e%2E", "/a/%2e%2e/inbox", "/a/%252e%252e", "/a/a%2Fb", "/a/a%5Cb",
      "/a/a%3Fb", "/a/a%23b", "/a/a%00", "/a/a%0d", "/a/a%ZZ", "/a/a\\b", "/a/a\nb", "/a/a/b",
      "/a/id?thread=", "/a/id?comment=..", "/a/id?thread=t&thread=x", "/a/id?comment=x&comment=y",
      "/folders/", "/f", "/f/a/b", "/@/a", "/@@lee/page", "/@lee/../login", "/@lee/name/extra", "/@lee/%252F",
    ]
    for raw in paths.map({ origin + $0 }) + [
      "team.open-artifacts.app/a/id", "//team.open-artifacts.app/a/id", "file:///a/id", "javascript:alert(1)",
      "https://user:pass@team.open-artifacts.app/inbox", "https://@team.open-artifacts.app/inbox",
      "https://%74eam.open-artifacts.app/inbox", "https://team.open-artifacts.app:/inbox",
      "https://team.open-artifacts.app:65536/inbox", "http://team.open-artifacts.app/a/id", " \(origin)/inbox",
    ] {
      #expect(throws: WorkspaceLinkError.invalid, "\(raw)") { try WorkspaceLink(raw) }
      let wrapped = try handoff(raw)
      #expect(throws: WorkspaceLinkError.invalid, "\(wrapped)") { try WorkspaceLink(wrapped) }
    }
    for raw in [
      "open-artifacts://auth/callback?code=x", "open-artifacts://open?url=", "open-artifacts://open?url=%",
      link + "&url=again", link + "&extra=1", link + "#fragment", try handoff(link),
      link.replacingOccurrences(of: "//open", with: "//user@open"),
      link.replacingOccurrences(of: "//open", with: "//open:443"),
      link.replacingOccurrences(of: "//open", with: "//open/extra"),
    ] {
      #expect(throws: WorkspaceLinkError.invalid, "\(raw)") { try WorkspaceLink(raw) }
    }
  }

  @Test func threadsAndRepliesAreScopedToTheLoadedPage() throws {
    let reply = Comment(id: "reply", body: "Hi", author: .init(kind: .user, name: "Pat"), createdAt: "")
    let threads = [CommentThread(id: "t1", createdAt: "", comments: [reply])]
    let page = first.address.origin + "/a/art-1?"
    #expect(try WorkspaceLink(page + "thread=t1").comment?.thread(in: threads)?.id == "t1")
    #expect(try WorkspaceLink(page + "comment=reply").comment?.thread(in: threads)?.id == "t1")
    #expect(try WorkspaceLink(page + "thread=t2&comment=reply").comment?.thread(in: threads) == nil)
    #expect(try WorkspaceLink(page + "comment=missing").comment?.thread(in: threads) == nil)
  }
}
