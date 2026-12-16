import Foundation
@testable import OpenArtifactsCore

// Route-shaped samples shared by the search, Library and Agents contract tests.
enum TriageFixtures {
  typealias Object = [String: Any]
  static let instant = "2026-03-28T15:40:00Z"
  static let flags = ["mobile.native_triage": true, "inbox.search_v2": true,
                      "folders.enabled": true, "folders.project_links": true]

  static func decode<T: Decodable>(_ type: T.Type, _ json: Any) throws -> T {
    try JSONDecoder().decode(type, from: JSONSerialization.data(withJSONObject: json))
  }

  static func item(_ id: String = "q", kind: String = "ask", name: String = "Design",
                   project: String = "acme/platform", own: Bool = false, snoozed: Bool = false) -> Object {
    let needs = ["ask", "role", "request"].contains(kind)
    var result: Object = [
      "id": kind + ":" + id, "kind": kind, "level": needs ? "needs_you" : "update",
      "scope": needs ? "needs_you" : "updates", "text": "Question or update", "readAt": NSNull(),
      "actor": ["kind": own ? "user" : "agent", "name": name, "me": own] as Object,
      "project": ["namespace": project, "label": String(project.split(separator: "/").last ?? "")],
      "artifact": ["id": "p-\(id)", "title": "Memo \(id)"],
      "href": "/a/p-\(id)?thread=t-\(id)&comment=\(id)", "createdAt": instant,
      "folder": ["id": "f", "name": "Board"], "agentState": "live", "agentHarness": "codex",
      "snoozed": snoozed,
    ]
    if !own { result["agentKey"] = "identity-\(id)" }
    if snoozed { result["snoozedUntil"] = "2026-03-29T07:00:00Z" }
    if kind == "ask" {
      result["decision"] = ["status": "open", "question": "Which option?", "answer": NSNull(),
                            "threadId": "t-\(id)", "commentId": id, "changed": false, "decidedByMe": false] as Object
      if own {
        result["canWithdraw"] = true
        result["withdrawTarget"] = ["threadId": "t-\(id)", "commentId": id]
      }
    }
    return result
  }

  static func page(_ items: [Object], number: Int = 1, total: Int? = nil, more: Bool = false) -> Object {
    ["items": items, "total": total ?? items.count, "page": number, "limit": 50, "hasMore": more, "groups": []]
  }

  static func artifact(_ id: String, _ format: String = "doc", title: String? = nil) -> Object {
    ["id": id, "title": title ?? id, "owner": ["id": "u"], "format": format, "currentVersion": 2,
     "visibility": "private", "createdAt": instant, "updatedAt": instant, "deletedAt": NSNull(),
     "lastAgent": NSNull(), "thumbnailUrl": NSNull()]
  }

  static func list(_ items: [Object], folders: [Object] = [], next: String? = nil) -> Object {
    var response: Object = ["items": items, "folders": folders]
    response["nextCursor"] = next
    return response
  }
}

extension MockHTTPTransport.RecordedRequest {
  var parameters: [String: String] {
    let pairs = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    return Dictionary(uniqueKeysWithValues: pairs.map { ($0.name, $0.value ?? "") })
  }
}

/// Block just one response after the request reaches the transport. Tests can
/// assert the in-flight UI state or release responses in reverse order.
final class HeldResponse: HTTPTransport, Sendable {
  let base = MockHTTPTransport()
  private let shouldHold: @Sendable (URLRequest) -> Bool
  private let requestNumber: Int?
  private let arrived = AsyncStream<Void>.makeStream()
  private let release = AsyncStream<Void>.makeStream()

  init(requestNumber: Int? = nil, when shouldHold: @escaping @Sendable (URLRequest) -> Bool) {
    self.requestNumber = requestNumber
    self.shouldHold = shouldHold
  }

  func client() async throws -> APIClient {
    let store = InMemoryCredentialStore()
    let workspace = try WorkspaceAddress(raw: "https://triage.example.com")
    try await store.save(interactiveCredential(for: workspace), for: workspace.origin)
    return APIClient(workspace: workspace, credentialStore: store, transport: self)
  }

  func waitForRequest() async { for await _ in arrived.stream { return } }

  func resume() { release.continuation.finish() }

  func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    let response = try await base.send(request)
    if shouldHold(request), requestNumber == nil || requestNumber == base.requests.count {
      arrived.continuation.yield()
      for await _ in release.stream { break }
    }
    return response
  }
}
