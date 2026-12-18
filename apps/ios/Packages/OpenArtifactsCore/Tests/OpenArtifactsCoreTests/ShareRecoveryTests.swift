import Foundation
import Testing
@testable import OpenArtifactsCore

@Suite("Share extension recovery")
struct ShareRecoveryTests {
  @Test("An unavailable list is distinct from an empty list and cannot reuse a stale selection")
  func destinations() async throws {
    let source = DemoDataSource()
    let folder = try #require(try await source.topFolders().items.first)
    let page = try #require(try await source.recentArtifacts(query: nil, format: nil).items.first)
    let workspace = Workspace(address: try WorkspaceAddress(raw: "acme"))
    var choices = ShareDestinations()
    let first = choices.begin(workspace)
    #expect(choices.newArtifact == nil && choices.attachment == nil)
    choices.finish(first, folders: [folder], pages: nil)
    choices.select(folder: folder, revision: first)
    #expect(!choices.foldersFailed && choices.pagesFailed)
    #expect(choices.newArtifact?.mode == .newArtifact(folderId: folder.id))
    #expect(choices.attachment == nil)

    let retry = choices.begin(workspace)
    choices.finish(retry, folders: nil, pages: [page])
    choices.select(folder: folder, revision: first)
    #expect(choices.foldersFailed && !choices.pagesFailed)
    #expect(choices.newArtifact?.mode == .newArtifact(folderId: nil))
    #expect(choices.attachment == nil)
    choices.select(page: page, revision: retry)
    #expect(choices.attachment?.mode == .attach(toArtifactId: page.id))

    let failed = choices.begin(workspace)
    choices.finish(failed, folders: nil, pages: nil)
    #expect(choices.foldersFailed && choices.pagesFailed)
    #expect(choices.newArtifact?.mode == .newArtifact(folderId: nil))
    #expect(choices.attachment == nil)
    let empty = choices.begin(workspace)
    choices.finish(empty, folders: [], pages: [])
    #expect(choices.loaded && !choices.foldersFailed && !choices.pagesFailed)
    #expect(choices.attachment == nil)
  }

  @Test("After publish, retries only post the preserved note to the original page", arguments: [false, true])
  func retryNote(attach: Bool) async throws {
    let credentials = InMemoryCredentialStore()
    let ws = try WorkspaceAddress(raw: "acme")
    try await credentials.save(interactiveCredential(for: ws), for: ws.origin)
    let t = MockHTTPTransport()
    let api = APIClient(workspace: ws, credentialStore: credentials, transport: t)
    let destination = ShareDestination(mode: attach ? .attach(toArtifactId: "parent") : .newArtifact(folderId: nil))
    let text = "  @Product review\nthese terms.  "
    let target = attach ? "parent" : "child"
    t.enqueue(.init(json: [
      "uploadId": "upload", "artifactId": "child", "url": "https://acme.example.com/put", "expiresAt": "x"
    ], statusCode: 201))
    t.enqueue(.init(data: Data(), statusCode: 204))
    t.enqueue(.init(json: ["id": "child", "version": 1, "url": "https://acme.example.com/a/child"], statusCode: 201))
    t.enqueue(.init(data: Data(), statusCode: 503))
    let result = try await ShareService.save(
      .file(data: Data([1]), filename: "terms.pdf", contentType: "application/pdf"),
      to: destination, note: text, using: api
    )
    #expect(result.artifactId == "child")
    #expect(result.pendingNote?.targetId == target)
    #expect(result.pendingNote?.text == text)
    #expect(t.requests.count == 4)

    t.enqueue(.init(data: Data(), statusCode: 503))
    await #expect(throws: APIError.self) { try await result.retryNote(using: api) }
    t.enqueue(.init(json: ["id": "thread"], statusCode: 201))
    let posted = try await result.retryNote(using: api)
    #expect(posted.pendingNote == nil && posted.artifactId == "child")
    #expect(try await posted.retryNote(using: api) == posted)
    #expect(t.requests.count == 6)
    for request in t.requests.dropFirst(3) {
      #expect(request.method == "POST")
      #expect(request.url.path == "/api/v1/artifacts/\(target)/comments")
      let json = try JSONSerialization.jsonObject(with: #require(request.body)) as? [String: Any]
      #expect(json?["body"] as? String == text)
    }
  }
}
