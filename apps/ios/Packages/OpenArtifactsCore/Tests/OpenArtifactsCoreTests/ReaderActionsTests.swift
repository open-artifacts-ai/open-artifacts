import Foundation
import Testing
@testable import OpenArtifactsCore

@MainActor
final class ActionFixture: HTTPTransport {
  private var replies: [Result<MockHTTPTransport.MockResponse, URLError>] = []
  var requests: [URLRequest] = []
  let credentials = InMemoryCredentialStore()
  let address = try! WorkspaceAddress(raw: "https://studio.example.com")
  let directory = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
  lazy var storage = ReaderStorage(directory: directory)
  let flags = ["mobile.native_actions": true, "mobile.native_comments": true, "mobile.native_triage": true,
               "inbox.search_v2": true, "library.pins": true, "artifacts.pdf_export": true,
               "folders.enabled": true, "artifacts.relink_agent": true]
  var me: [String: Any] {
    var profile = APIClientTests().meJSON
    profile["flags"] = flags
    profile["auth"] = ["readOnly": false]
    return profile
  }
  var page: [String: Any] {
    let owner = ["id": "u-123", "name": "Member"]
    return ["id": "memo", "title": "Q4 Board Memo", "format": "html", "visibility": "private",
            "access": "owner", "owner": owner, "currentVersion": 4, "pinned": false,
            "createdAt": "2026-03-01T10:11:12Z", "updatedAt": "2026-04-04T10:11:12Z",
            "comments": true, "commenters": "signed-in",
            "can": ["edit": true, "delete": true, "setVisibility": true, "share": true, "comment": true, "move": false],
            "pageAgent": ["key": "design", "name": "Design"]]
  }
  func folder(_ id: String, _ parent: String? = nil, kind: String = "normal") -> [String: Any] {
    var result: [String: Any] = ["id": id, "name": id.capitalized, "kind": kind, "createdAt": "A", "updatedAt": "B"]
    result["parentId"] = parent
    return result
  }
  func response(_ value: Any, status: Int = 200, receipt: Bool? = nil) {
    replies.append(.success(.init(json: value, statusCode: status,
      headers: receipt.map { ["X-OA-Mobile-Received": $0 ? "1" : "0"] } ?? [:])))
  }
  func bytes(_ data: Data) { replies.append(.success(.init(data: data))) }
  func drop(_ code: URLError.Code = .notConnectedToInternet) { replies.append(.failure(URLError(code))) }
  func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    requests.append(request)
    guard !replies.isEmpty else {
      Issue.record("Unexpected \(request.httpMethod ?? "") \(request.url?.path ?? "")")
      throw URLError(.badServerResponse)
    }
    let reply = try replies.removeFirst().get()
    return (reply.data, HTTPURLResponse(url: request.url!, statusCode: reply.statusCode, httpVersion: nil,
                                       headerFields: reply.headers)!)
  }
  func client() async throws -> APIClient {
    let credential = try interactiveCredential(for: address)
    try await credentials.save(credential, for: address.origin)
    return APIClient(workspace: address, credentialStore: credentials, transport: self, boundSession: credential.webSession)
  }
  func workspace(_ client: APIClient) async throws -> ReaderWorkspace {
    response(me)
    return try await ReaderWorkspace.connect(client, storage: storage)
  }
  func actions(_ summary: [String: Any]? = nil) async throws -> ReaderActions {
    let api = try await client()
    let actions = try #require(ReaderActions(client: api, features: StudioFeatures(flags: flags), id: "memo"))
    response(summary ?? page)
    try await actions.refresh()
    return actions
  }
  func body(_ index: Int = -1) -> [String: Any] {
    let request = requests[index < 0 ? requests.count + index : index]
    return (try? JSONSerialization.jsonObject(with: request.httpBody ?? Data()) as? [String: Any]) ?? [:]
  }
  func clean() { try? FileManager.default.removeItem(at: directory) }
}

@Suite("Wave M3 Reader actions")
@MainActor
struct ReaderActionsTests {
  let fx = ActionFixture()

  @Test func gateCombinations() async throws {
    let client = try await fx.client()
    for bits in 0..<16 {
      let m3 = bits & 1 != 0, m1 = bits & 2 != 0, m2 = bits & 4 != 0, search = bits & 8 != 0
      var flags = fx.flags
      flags["mobile.native_actions"] = m3
      flags["mobile.native_comments"] = m1
      flags["mobile.native_triage"] = m2
      flags["inbox.search_v2"] = search
      let features = StudioFeatures(flags: flags)
      #expect(features.readerActions == (m3 && m1))
      #expect(features.libraryActions == (m3 && m2))
      #expect(features.inboxSkeleton == (m3 && m2 && search))
      #expect(features.pins == (m3 && m1))
      #expect(features.pdfExport == features.readerActions)
      #expect(features.relink == features.readerActions)
      let actions = ReaderActions(client: client, features: features, id: "a")
      #expect((actions != nil) == features.readerActions)
      var profile = fx.me
      profile["flags"] = flags
      let me = try JSONDecoder().decode(MeResponse.self, from: APIClient.json(profile))
      let capture = LibraryCapture(client: client, me: me, parent: nil)
      #expect((capture != nil) == features.libraryActions)
    }
    #expect(!StudioFeatures().readerActions)
    #expect(!StudioFeatures().libraryActions)
    #expect(fx.requests.isEmpty)
  }

  @Test func actionsDescribeTheCurrentPage() async throws {
    let actions = try await fx.actions()
    let access = ReaderAccess(actions: actions)
    #expect(actions.pageNoun == "memo" && access.pageNoun == "memo")
    for title in ["Board notes.pdf", "Memory report"] {
      var page = fx.page
      page["title"] = title
      fx.response(page)
      try await actions.refresh()
      #expect(actions.pageNoun == "page" && access.pageNoun == "page")
    }
  }

  @Test func viewerAndUnknownPolicy() async throws {
    var page = fx.page
    page["access"] = "viewer"
    page["can"] = nil
    page["linkedAgent"] = NSNull()
    let actions = try await fx.actions(page)
    #expect(!actions.canMove && !actions.canPin && !actions.canTrash && !actions.canShare && !actions.canRelink)
    #expect(actions.linked == nil)
    #expect(actions.publisher(4)?.name == "Design")
    #expect(!actions.canExport(3))
    #expect(await actions.moveToTrash() == false)
    #expect(await actions.togglePin() == false)
    #expect(fx.requests.count == 1)
  }

  @Test func displayedVersionIsNeverRestored() async throws {
    defer { fx.clean() }
    let client = try await fx.client()
    let workspace = try await fx.workspace(client)
    let model = ReaderModel(artifactId: "memo", title: "", version: 0, source: client)
    model.attach(workspace)
    let actions = try #require(model.actions)
    for n in [4, 3, 4] {
      fx.response(fx.page)
      fx.response(["url": "https://content.example.com/__view/x", "version": n])
      await model.display(n == 4 ? nil : n)
      #expect(model.earlier == (n == 3))
      #expect(model.version == n)
      #expect(fx.requests.last?.url?.query == "v=\(n)")
      guard case .viewer(let page) = model.source else { Issue.record("Missing viewer"); return }
      #expect(page.nativeURL.query == "v=\(n)&embed=ios")
      #expect(page.url.path == "/a/memo/full")
      #expect(page.allows(page.nativeURL, mainFrame: true))
      #expect(!page.allows(page.nativeURL.appending(queryItems: [.init(name: "v", value: "2")]), mainFrame: true))
      #expect(!page.allows(page.url, mainFrame: true))
    }
    let row: (Int) -> [String: Any] = { n in
      ["version": n, "createdBy": ["id": "user"], "agent": ["name": "Product"],
       "format": "html", "createdAt": "2026-12-13T04:05:06Z"]
    }
    fx.response([row(4), row(3)])
    await actions.loadHistory(restart: true)
    #expect(actions.moreHistory)
    fx.response([row(2), row(1)])
    await actions.loadHistory()
    #expect(fx.requests.last?.url?.query == "before=3")
    #expect(!actions.moreHistory)
    #expect(actions.versions.map(\.id) == [4, 3, 2, 1])
    #expect(actions.publisher(3)?.name == "Product")
    #expect(fx.requests.allSatisfy { $0.httpMethod == "GET" })
  }

  @Test func pinConfirmationAndRollback() async throws {
    let actions = try await fx.actions()
    fx.response(["id": "memo", "pinned": true])
    #expect(await actions.togglePin())
    #expect(actions.pinned)
    fx.response([:], status: 500)
    #expect(await actions.togglePin() == false)
    #expect(fx.requests.last?.httpMethod == "DELETE")
    #expect(actions.pinned && actions.error != nil)
    fx.response(["id": "memo", "pinned": false])
    #expect(await actions.togglePin())
    #expect(!actions.pinned)
    fx.response([:], status: 409)
    #expect(await actions.togglePin() == false)
    #expect(actions.error?.contains("10") == true)
    #expect(fx.requests.allSatisfy { $0.value(forHTTPHeaderField: "Authorization") == nil })
  }

  @Test func choicesRespectLivenessAndPreservePublisher() async throws {
    let actions = try await fx.actions()
    let roster: [[String: Any]] = [
      ["key": "p", "name": "Product", "online": true],
      ["key": "b", "name": "Build", "online": false],
      ["key": "o", "name": "Other", "owner": "Maya", "online": true]
    ]
    fx.response(roster)
    await actions.loadAgents(version: 4)
    #expect(actions.agents.map(\.name) == ["Product", "Build"])
    #expect(await actions.changeAgent(to: "b") == false)
    fx.response(roster)
    fx.response([:])
    var page = fx.page
    page["linkedAgent"] = ["name": "Product", "key": "p"]
    fx.response(page)
    #expect(await actions.changeAgent(to: "p"))
    #expect(fx.body(-2)["agentKey"] as? String == "p")
    #expect(actions.linked?.name == "Product")
    #expect(actions.publisher(4)?.name == "Design")
  }

  @Test func sharesOnlyPDFBytesFromMatchingVersionAndWorkspace() async throws {
    let actions = try await fx.actions()
    let url = fx.address.origin + "/api/v1/artifacts/memo/pdf/download?sig=example"
    let pdf = Data("%PDF-1.6".utf8)
    fx.response(["url": url, "artifactId": "memo", "version": 4])
    fx.bytes(pdf)
    #expect(try await actions.export(version: 4) == pdf)
    #expect(fx.body(-2)["version"] as? Int == 4)
    #expect(fx.requests.last?.value(forHTTPHeaderField: "Cookie") == nil)
    #expect(fx.requests.last?.value(forHTTPHeaderField: "Authorization") == nil)
    for invalid in [url.replacingOccurrences(of: fx.address.host, with: "other.example.com"),
                    url.replacingOccurrences(of: "https", with: "http"), url + "#secret"] {
      fx.response(["url": invalid, "artifactId": "memo", "version": 4])
      await #expect(throws: APIError.forbidden) { try await actions.export(version: 4) }
    }
    fx.response(["url": url, "artifactId": "memo", "version": 3])
    await #expect(throws: APIError.forbidden) { try await actions.export(version: 4) }
    fx.response(["url": url, "artifactId": "memo", "version": 4])
    fx.bytes(Data("html".utf8))
    await #expect(throws: APIError.self) { try await actions.export(version: 4) }
  }

  @Test func permissionRefusalAndUncertainResponse() async throws {
    let actions = try await fx.actions()
    let access = ReaderAccess(actions: actions)
    fx.response(fx.page)
    fx.response([])
    await access.load()
    access.visibility = .workspace
    fx.response([:], status: 403)
    #expect(await access.save() == false)
    #expect(access.canSave)
    #expect(access.error == "Couldn’t save access. No permissions changed. Try again.")
    fx.response(fx.page)
    fx.drop(.networkConnectionLost)
    #expect(await access.save() == false)
    #expect(access.error == "Couldn’t save access. Try again.")
    #expect(access.canSave)
    var confirmed = fx.page
    confirmed["visibility"] = "team"
    fx.response(confirmed)
    #expect(await access.save())
    #expect(fx.requests.filter { $0.httpMethod == "PATCH" }.count == 2)
  }

  @Test func grantPolicyAndRetryOnlyUnsaved() async throws {
    let actions = try await fx.actions()
    let access = ReaderAccess(actions: actions)
    fx.response(fx.page)
    let existing: [[String: Any]] = [["email": "locked@example.com", "role": "viewer", "guest": true]]
    fx.response(existing)
    await access.load()
    #expect(!access.canSave)
    access.email = "xyz@"
    #expect(access.address == nil)
    access.email = "  ALEx@Example.com "
    #expect(access.address == "alex@example.com")
    access.stage("locked@example.com", role: .editor)
    #expect(access.pending.isEmpty)
    access.stage("alex@example.com", role: .commenter)
    access.stage("sue@example.com", role: .viewer)
    access.comments = .off
    access.visibility = .workspace
    #expect(access.canSave)
    let receipt = ["email": "alex@example.com", "role": "commenter"]
    fx.response(receipt)
    fx.drop(.networkConnectionLost)
    #expect(await access.save() == false)
    #expect(access.pending == ["sue@example.com": .viewer])
    #expect(access.error == "Some changes weren’t saved.")
    fx.response(fx.page)
    fx.response(existing + [receipt, ["email": "sue@example.com", "role": "viewer"]])
    var confirmed = fx.page
    confirmed["comments"] = false
    confirmed["visibility"] = "team"
    fx.response(confirmed)
    #expect(await access.save())
    #expect(fx.requests.filter { $0.httpMethod == "PUT" }.count == 2)
    #expect(fx.body() as? [String: String] == ["visibility": "team", "comments": "off"])
    #expect(!access.canSave)
  }
}
