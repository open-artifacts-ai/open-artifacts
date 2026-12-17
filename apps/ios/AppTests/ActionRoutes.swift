import Foundation
import OpenArtifactsCore

/// Test-only Studio responses. Every mutation is local to this test. Never
/// forward a live request, even when the expected routes change.
@MainActor
final class ActionRoutes: HTTPTransport {
  private typealias Object = [String: Any]
  let triage = SurfaceResponses()
  private let user = UUID().uuidString
  private let now = Date.now
  private let origin = "https://studio.example.com"
  enum Feed { case loading, empty, failed, ready }
  var feed: Feed = .ready
  var viewer = false
  var linkedToDesign = false
  var emptyWorkspace = false
  private(set) var folderReads = 0
  var revoked = false
  var currentVersion = 4
  var failingVersion: Int?
  var missingReplyTarget = false
  var pinned = false
  var answered = false
  var disconnected = false
  private(set) var published = false
  private(set) var transfers = 0
  var pdf = Data()
  var held: AsyncStream<Void>?

  private func stamp(_ minutes: Int) -> String {
    now.addingTimeInterval(-Double(minutes * 60)).ISO8601Format()
  }

  private var me: Object {
    let instance: Object = ["name": "Acme", "defaultVisibility": "private", "appUrl": origin,
                            "mcpUrl": origin + "/mcp", "emailEnabled": true, "plan": "team"]
    return ["user": ["id": user, "email": "maya@example.com", "name": "Maya Chen", "role": "member"], "instance": instance,
            "flags": ["mobile.native_actions": true, "mobile.native_comments": true, "mobile.native_triage": true,
                      "inbox.search_v2": true, "folders.enabled": true, "library.pins": true, "slides.enabled": true,
                      "design.enabled": true, "artifacts.pdf_export": true, "artifacts.relink_agent": true],
            "inbox": ["needsYou": 2, "unreadUpdates": 2]]
  }

  private var roster: [Object] {
    func agent(_ name: String, _ product: String, _ machine: String, _ animal: String, _ color: Int) -> Object {
      ["key": name.lowercased(), "kind": "agent", "name": name, "product": product, "machine": machine,
       "online": color < 2, "animal": ["id": animal, "color": color] as Object]
    }
    return [agent("Design", "Codex", "studio-mac", "rabbit", 0), agent("Product", "Claude Code", "acme-air", "panda", 1),
            agent("Analyst", "Cursor", "acme-14", "bird", 2)]
  }

  private var page: Object {
    let can = ["share": !viewer, "setVisibility": !viewer, "delete": !viewer, "edit": !viewer, "comment": !viewer, "move": false]
    var item: Object = ["id": "memo", "title": "Q4 Board Memo", "format": "html", "currentVersion": currentVersion,
            "visibility": "team", "access": viewer ? "viewer" : "owner", "owner": ["id": user],
            "folder": ["id": "board", "name": "Q4 Board"], "pinned": pinned, "comments": true, "commenters": "signed-in",
            "createdAt": stamp(4000), "updatedAt": stamp(12), "can": can, "linkedAgent": roster[linkedToDesign ? 0 : 1],
            "pageAgent": roster[1]]
    if emptyWorkspace {
      item["title"] = "Board review and expansion forecasts for the executive committee"
      item["folder"] = nil
      item["linkedAgent"] = NSNull()
      item["pageAgent"] = nil
    }
    return item
  }

  private var file: Object {
    ["id": "notes", "title": "Board notes.pdf", "format": "pdf", "visibility": "private", "currentVersion": 1,
     "owner": ["id": user], "createdAt": stamp(0), "updatedAt": stamp(0)]
  }

  private var comments: Object {
    let question = "Use $4.2M as the headline ARR in the board deck?"
    let options = [["id": "use", "label": "Use $4.2M"], ["id": "hold", "label": "Hold for review"]]
    var ask: Object = ["question": question, "options": options, "role": "decide"]
    if answered {
      ask["answer"] = ["optionId": "hold", "by": ["kind": "user", "name": "Maya"], "at": stamp(0)] as Object
    }
    func entry(_ id: String, _ from: Int, _ text: String, _ minutes: Int) -> Object {
      ["id": id, "author": roster[from], "body": text, "createdAt": stamp(minutes)]
    }
    var decision = entry("arr", 1, question, 2)
    decision["ask"] = ask
    let quote: Object = ["exact": "Net retention reached 124%.", "prefix": "", "suffix": "", "kind": "text", "version": 4]
    let replies = [entry("root", 1, "Can you add a source for the renewal rate?", 24),
                   entry("a", 0, "The December cohort is in the appendix.", 22),
                   entry("b", 1, "Let’s link it from this paragraph.", 20)]
    let threads: [Object] = [
      ["id": "renewal", "anchor": quote, "createdAt": stamp(24), "status": "open", "comments": replies],
      ["id": "choice", "createdAt": stamp(2), "status": "open", "comments": [decision]],
      ["id": "page", "createdAt": stamp(8), "status": "open", "comments": [entry("c", 1, "Ready for review.", 8)]],
    ]
    let visible = missingReplyTarget ? Array(threads.dropFirst()) : threads
    return ["threads": visible, "open": visible.count, "truncated": false]
  }

  private func folder(_ id: String, _ name: String, parent: String? = nil) -> Object {
    var row: Object = ["id": id, "name": name, "kind": "normal", "createdAt": stamp(300), "updatedAt": stamp(1),
                       "can": ["createPage": true, "createFolder": true]]
    row["parentId"] = parent
    return row
  }

  private var preview: Object {
    let none = ["people": 0, "pages": 0]
    let gain: Object = ["people": 2, "pages": 1, "role": "viewer"]
    return ["preview": true, "confirmToken": "local", "expiresAt": stamp(-5), "gains": [gain], "losses": none,
            "trashedOpens": none, "roleChanges": [], "publicLinksLost": ["lost": false, "pages": 0] as Object]
  }

  func upload(_ request: URLRequest, bytes: Data, progress: @escaping @Sendable (Int64) -> Void) async throws -> HTTPURLResponse {
    guard request.url?.absoluteString == origin + "/api/v1/uploads/slot", request.httpMethod == "PUT",
          request.value(forHTTPHeaderField: "Cookie") == nil, !bytes.isEmpty else { throw APIError.unauthorized }
    transfers += 1
    progress(Int64((Double(bytes.count) * 0.64).rounded(.up)))
    if let held {
      for await _ in held { break }
      throw URLError(.networkConnectionLost)
    }
    guard transfers == 2, let url = request.url,
          let response = HTTPURLResponse(url: url, statusCode: 204, httpVersion: nil, headerFields: nil)
    else { throw APIError.forbidden }
    return response
  }

  func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    guard let url = request.url, url.host == "studio.example.com", let method = request.httpMethod else {
      throw APIError.unauthorized
    }
    if disconnected { throw URLError(.notConnectedToInternet) }
    let path = url.path
    func reply(_ value: Any, _ status: Int = 200) throws -> (Data, HTTPURLResponse) {
      let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil,
                                     headerFields: ["X-OA-Mobile-Received": "0"])!
      if let data = value as? Data { return (data, response) }
      return (try JSONSerialization.data(withJSONObject: value), response)
    }
    if path == "/api/v1/artifacts/memo/pdf/download", request.value(forHTTPHeaderField: "Cookie") == nil {
      return try reply(pdf)
    }
    guard request.value(forHTTPHeaderField: "Cookie") == "__Host-oa_session=simulator" else { throw APIError.unauthorized }
    let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    func param(_ name: String) -> String? { query.first { $0.name == name }?.value }
    if path == "/api/v1/inbox/search" || path == "/api/v1/artifacts" {
      switch feed {
      case .loading:
        if let held { for await _ in held { break } }
        throw CancellationError()
      case .failed: return try reply([:], 503)
      case .empty: return try reply(["items": [], "page": 1, "hasMore": false, "total": 0] as Object)
      case .ready: break
      }
    }
    switch (method, path) {
    case ("GET", "/api/v1/me"): return try reply(me)
    case ("GET", "/api/v1/artifacts/memo"):
      if revoked { return try reply([:], 403) }
      return try reply(page)
    case ("GET", "/api/v1/artifacts/memo/agents"): return try reply(emptyWorkspace ? [roster[2]] : roster)
    case ("POST", "/api/v1/artifacts/memo/mention-candidates"): return try reply(["items": []])
    case ("GET", "/api/v1/artifacts/memo/comments"): return try reply(comments)
    case ("POST", _) where path.hasPrefix("/api/v1/artifacts/memo/comments"):
      throw URLError(.notConnectedToInternet)
    case ("GET", "/api/v1/artifacts/memo/content-url"):
      let version = Int(param("v") ?? "") ?? currentVersion
      if version == failingVersion { return try reply([:], 503) }
      return try reply(["url": "https://content.example.com/__view/x", "version": version] as Object)
    case ("GET", "/api/v1/artifacts/memo/versions"):
      let rows: [Object] = [4, 3, 2, 1].map { n in
        ["version": n, "format": "html", "createdBy": ["id": user, "name": "Maya"],
         "createdAt": stamp([0, 4320, 2880, 60, 12][n]), "agent": n == 1 || emptyWorkspace ? NSNull() : roster[n == 3 ? 0 : 1] as Any]
      }
      return try reply(rows)
    case ("GET", "/api/v1/artifacts/memo/shares"):
      if param("inherited") != nil { return try reply(["inherited": []]) }
      if emptyWorkspace { return try reply([]) }
      return try reply([["name": "Maya Chen", "email": "maya@example.com", "role": "editor"]])
    case ("PUT", "/api/v1/artifacts/memo/shares"):
      guard let body = request.httpBody, let grant = try JSONSerialization.jsonObject(with: body) as? Object,
            grant["email"] as? String == "alex@example.com" else { return try reply([:], 403) }
      return try reply(grant)
    case ("PATCH", "/api/v1/artifacts/memo"): return try reply([:], 403)
    case ("POST", "/api/v1/artifacts/memo/pdf"):
      return try reply(["url": origin + path + "/download", "version": 4, "artifactId": "memo"] as Object)
    case ("POST", "/api/v1/artifacts/memo/pin"):
      pinned = true
      return try reply(["id": "memo", "pinned": true] as Object)
    case ("POST", "/api/v1/artifacts/memo/folder"): return try reply(preview)
    case ("GET", "/api/v1/folders") where param("limit") == "100":
      if emptyWorkspace { return try reply(["items": []]) }
      return try reply(["items": [folder("board", "Q4 Board"), folder("finance", "Finance"), folder("design", "Design")]])
    case ("GET", _) where path.hasSuffix("/children") && param("limit") == "100":
      let folders = path.contains("/finance/") ? [folder("forecast", "Forecasts", parent: "finance")] : []
      return try reply(["folders": folders, "items": []])
    case ("GET", "/api/v1/folders/board"):
      folderReads += 1
      return try reply(folder("board", "Q4 Board"))
    case ("POST", "/api/v1/folders"): return try reply([:], 409)
    case ("POST", "/api/v1/uploads"):
      return try reply(["artifactId": "notes", "uploadId": "slot", "url": origin + "/api/v1/uploads/slot",
                        "expiresAt": stamp(-10)])
    case ("POST", "/api/v1/artifacts") where transfers == 2 && !published:
      guard let body = request.httpBody, let page = try JSONSerialization.jsonObject(with: body) as? Object,
            page["id"] as? String == "notes", page["title"] as? String == "Board notes.pdf",
            page["visibility"] as? String == "private" else { throw APIError.forbidden }
      published = true
      return try reply(["id": "notes", "version": 1, "url": origin + "/a/notes"] as Object, 201)
    case ("GET", "/api/v1/artifacts/notes") where published: return try reply(file)
    case ("GET", "/api/v1/artifacts") where published:
      let (data, _) = try await triage.send(request)
      let items = (try JSONSerialization.jsonObject(with: data) as? Object)?["items"] as? [Object] ?? []
      return try reply(["items": [file] + items])
    default: return try await triage.send(request)
    }
  }
}
