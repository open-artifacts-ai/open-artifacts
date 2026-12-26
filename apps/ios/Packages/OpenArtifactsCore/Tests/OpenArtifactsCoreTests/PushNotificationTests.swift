import Foundation
import Testing
@testable import OpenArtifactsCore

@Suite("Tenant-bound push")
struct PushNotificationTests {
  let origin = "https://team.example.com"
  let question = "Ship the draft?"
  var info: [AnyHashable: Any] {
    ["workspace": origin, "deviceId": "phone", "url": "/a/art-1?thread=t1",
     "aps": ["category": "OA_ASK_APPROVAL", "alert": ["body": "Scout asks: " + question]] as [String: Any],
     "approval": ["commentId": "c1", "optionId": "ship", "question": question]]
  }

  func comments(_ changes: [String: Any] = [:]) -> [String: Any] {
    var ask: [String: Any] = [
      "role": "decide", "closed": false, "question": question,
      "options": [["id": "hold", "label": "Hold"], ["id": "ship", "label": "Approve"]]
    ]
    ask.merge(changes) { _, value in value }
    return ["threads": [["id": "t1", "status": "open", "comments": [
      ["id": "unrelated", "ask": ask], ["id": "c1", "editedAt": NSNull(), "ask": ask]
    ]] as [String: Any]]]
  }

  @Test func rejectsUnboundOrMalformedActions() {
    for link in ["https://evil.test/a/a", "//evil.test", "/a/..", "/a/a?thread=x&thread=y",
                 "/a/a#x", "/a/a%2Fb", "/a/a?thread=%2E", "/a/a?thread="] {
      var input = info
      input["url"] = link
      #expect(PushNotification(userInfo: input, approve: false) == nil)
    }
    for key in ["workspace", "deviceId", "aps", "approval", "url"] {
      var input = info
      input[key] = nil
      #expect(PushNotification(userInfo: input, approve: true) == nil)
    }
    var input = info
    input["url"] = "/a/art-1"
    #expect(PushNotification(userInfo: input, approve: true) == nil)
    #expect(PushNotification(userInfo: input, approve: false) != nil)
  }

  @Test func routingAndApproval() async throws {
    let store = InMemoryCredentialStore()
    let ws = try WorkspaceAddress(raw: origin)
    let transport = MockHTTPTransport()
    let client = APIClient(workspace: ws, credentialStore: store, transport: transport)
    let approve = try #require(PushNotification(userInfo: info, approve: true))
    await #expect(throws: APIError.unauthorized) { try await client.handlePush(approve) }
    var credential = try interactiveCredential(for: ws)
    let token = UUID().uuidString
    credential.tokenId = token
    try await store.save(credential, for: origin)
    let registration = PushRegistration(origin: origin, tokenId: token)
    defer { registration.clear() }
    registration.save("previous")
    await #expect(throws: APIError.unauthorized) { try await client.handlePush(approve) }
    registration.save("phone")
    var other = info
    other["workspace"] = origin + ".evil.test"
    let foreign = try #require(PushNotification(userInfo: other, approve: true))
    await #expect(throws: APIError.unauthorized) { try await client.handlePush(foreign) }
    #expect(transport.requests.isEmpty)

    transport.enqueue(.init(json: [:], statusCode: 404))
    await #expect(throws: APIError.unauthorized) { try await client.handlePush(approve) }
    transport.respond(to: "/api/v1/me/push/apns", with: .init(json: [
      "items": [["id": "phone", "environment": "production", "createdAt": "today"]]
    ]))
    let open = try #require(PushNotification(userInfo: info, approve: false))
    let pages = try #require(APIClientTests().artifactsJSON["items"] as? [[String: Any]])
    transport.enqueue(.init(json: pages[0]))
    let page = try await client.handlePush(open)
    #expect(page?.id == "art-1")
    let stale: [[String: Any]] = [
      ["answer": ["optionId": "hold"]], ["role": "weigh"], ["closed": true], ["withdrawn": [:]],
      ["shape": "signoff"], ["question": "Other?"], ["replacedBy": "c2"], ["confirm": "passkey"],
      ["options": [["id": "hold", "label": "Approve"], ["id": "ship", "label": "Hold"]]],
      ["options": [["id": "hold", "label": "Hold"], ["id": "ship", "label": "Approve", "action": "invite"]]]
    ]
    for change in stale {
      transport.enqueue(.init(json: comments(change)))
      await #expect(throws: APIError.unauthorized) { try await client.handlePush(approve) }
    }
    #expect(transport.requests.allSatisfy { $0.method == "GET" })
    transport.enqueue(.init(json: comments()))
    transport.enqueue(.init(json: [:]))
    let result = try await client.handlePush(approve)
    #expect(result == nil)
    let post = try #require(transport.requests.last)
    #expect(post.method == "POST")
    #expect(post.url.absoluteString == origin + "/api/v1/artifacts/art-1/comments/t1/comments/c1/answer")
    #expect(post.headers["Cookie"] == "__Host-oa_session=test")
    #expect(post.headers["Authorization"] == nil)
    #expect(post.headers.contains { $0.key.lowercased() == "x-oa-push-action" && $0.value == "approve" })
    #expect(post.body == Data(#"{"optionId":"ship"}"#.utf8))
  }

  @Test func commentLinkPublicInitializerMatchesTargetThread() {
    let author = Author(kind: .agent, name: "Product")
    let t1 = CommentThread(
      id: "t-1",
      createdAt: "2026-12-21T08:00:00Z",
      comments: [Comment(id: "c-1", body: "First", author: author, createdAt: "2026-12-21T08:00:00Z")]
    )
    let t2 = CommentThread(
      id: "t-42",
      createdAt: "2026-12-21T08:10:00Z",
      comments: [Comment(id: "c-42", body: "Target", author: author, createdAt: "2026-12-21T08:10:00Z")]
    )
    let link = CommentLink(threadId: "t-42")
    #expect(link.threadId == "t-42")
    #expect(link.commentId == nil)
    #expect(link.thread(in: [t1, t2])?.id == "t-42")
  }

  @Test func openPushCarriesValidatedCommentIdWhenThreadPresent() throws {
    let open = try #require(PushNotification(userInfo: info, approve: false))
    #expect(open.threadId == "t1")
    #expect(open.commentId == "c1")

    var malformed = info
    malformed["approval"] = ["commentId": "../bad", "optionId": "ship", "question": question]
    let openMalformed = try #require(PushNotification(userInfo: malformed, approve: false))
    #expect(openMalformed.threadId == "t1")
    #expect(openMalformed.commentId == nil)

    var pageOnly = info
    pageOnly["url"] = "/a/art-1"
    let openPageOnly = try #require(PushNotification(userInfo: pageOnly, approve: false))
    #expect(openPageOnly.threadId == nil)
    #expect(openPageOnly.commentId == nil)
  }
}
