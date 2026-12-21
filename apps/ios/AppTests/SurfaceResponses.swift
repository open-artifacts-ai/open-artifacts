import Foundation
import OpenArtifactsCore
import XCTest

/// Read-only, test-bundle-only examples from Studio v4. Reject any unexpected
/// request so the simulator cannot silently fall back to another data source.
actor SurfaceResponses: HTTPTransport {
  private typealias Object = [String: Any]
  enum Roster: Sendable { case normal, offline, empty, long }
  private var roster = Roster.normal
  func setRoster(_ value: Roster) { roster = value }
  private var ownOnly = false
  func showOnlyOwn(_ value: Bool) { ownOnly = value }
  private var emptyBoard = false
  func showEmptyBoard() { emptyBoard = true }
  private var failInlineAnswer = false
  func setFailInlineAnswer(_ value: Bool) { failInlineAnswer = value }

  private var waiting = Set<String>()
  private var ready: XCTestExpectation?

  func expectRequests(_ paths: [String]) -> XCTestExpectation? {
    waiting = Set(paths)
    ready = paths.isEmpty ? nil : XCTestExpectation(description: paths.joined(separator: ", "))
    return ready
  }

  func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    guard let url = request.url, url.host == "studio.example.com",
          request.value(forHTTPHeaderField: "Cookie") == "__Host-oa_session=simulator"
    else { throw APIError.unauthorized }
    if request.httpMethod == "POST", failInlineAnswer, url.path.hasSuffix("/answer") {
      guard let failed = HTTPURLResponse(url: url, statusCode: 503, httpVersion: nil, headerFields: nil)
      else { throw APIError.unauthorized }
      return (Data("{}".utf8), failed)
    }
    guard request.httpMethod == "GET",
          let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)
    else { throw APIError.unauthorized }
    let params = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    func param(_ name: String) -> String? { params.first(where: { $0.name == name })?.value }
    let body: Object
    switch url.path {
    case "/api/v1/me":
      let instance: Object = ["name": "Acme", "defaultVisibility": "private", "appUrl": "https://studio.example.com",
                               "mcpUrl": "https://studio.example.com/mcp", "emailEnabled": true, "plan": "team"]
      body = ["user": ["id": "u", "email": "maya@example.com", "role": "member"], "instance": instance,
              "flags": ["mobile.native_triage": true, "inbox.search_v2": true, "folders.enabled": true,
                        "folders.project_links": true, "slides.enabled": true, "design.enabled": true],
              "inbox": ["needsYou": 2, "unreadUpdates": 2]]
    case "/api/v1/inbox/search":
      let rows = inbox(param("scope"), query: param("q") ?? "")
      body = ["items": rows, "page": 1, "hasMore": false, "total": rows.count]
    case "/api/v1/me/inbox/filters":
      body = ["filters": [
        ["id": "board", "name": "Board approvals", "query": "folder:board type:ask", "updatedAt": time(3)],
        ["id": "design", "name": "Design mentions", "query": "type:mention from:Design", "updatedAt": time(7)],
      ]]
    case "/api/v1/artifacts/memo/comments":
      let maya: Object = ["name": "Maya Chen", "kind": "user", "me": false]
      let ownAsk: Object = ["question": "Send the memo to Finance?", "decider": maya,
                            "to": [maya, ["name": "You", "kind": "user", "me": true] as Object]]
      let ownComment: Object = ["id": "own", "author": ["name": "You", "kind": "user", "me": true] as Object,
                                "ask": ownAsk, "body": "Send the memo to Finance?", "createdAt": time(8)]
      let ownThread: Object = ["id": "t-own", "status": "open", "createdAt": time(8), "comments": [ownComment]]
      let arrAsk: Object = [
        "question": "Use $4.2M as the headline ARR in the board deck?",
        "role": "decide",
        "options": [
          ["id": "use", "label": "Use $4.2M"],
          ["id": "hold", "label": "Hold for review"],
        ],
      ]
      let arrComment: Object = [
        "id": "arr", "author": ["name": "Product", "kind": "agent", "me": false] as Object,
        "ask": arrAsk, "body": "Use $4.2M as the headline ARR in the board deck?", "createdAt": time(2),
      ]
      let arrThread: Object = ["id": "t-arr", "status": "open", "createdAt": time(2), "comments": [arrComment]]
      body = ["open": 2, "truncated": false, "threads": [arrThread, ownThread]]
    case "/api/v1/artifacts/cover/comments":
      let coverAsk: Object = [
        "question": "Which cover should we use for the board deck?",
        "role": "decide",
        "confirm": "passkey",
        "options": [
          ["id": "blue", "label": "Blue cover"],
          ["id": "minimal", "label": "Minimal cover"],
        ],
      ]
      let coverComment: Object = [
        "id": "cover", "author": ["name": "Design", "kind": "agent", "me": false] as Object,
        "ask": coverAsk, "body": "Which cover should we use for the board deck?", "createdAt": time(41),
      ]
      let coverThread: Object = ["id": "t-cover", "status": "open", "createdAt": time(41), "comments": [coverComment]]
      body = ["open": 1, "truncated": false, "threads": [coverThread]]
    case "/api/v1/folders":
      body = ["items": [folder("board", "Q4 Board"), folder("design", "Design"), folder("finance", "Finance")]]
    case "/api/v1/folders/board/children" where !emptyBoard:
      body = ["folders": [folder("r", "Research"), folder("a", "Archive")], "items": Array(pages.prefix(5))]
    case "/api/v1/folders/design/children":
      body = ["folders": [], "items": Array(pages.prefix(9))]
    case "/api/v1/folders/finance/children":
      body = ["folders": [], "items": Array(pages.prefix(3))]
    case "/api/v1/folders/board/children", "/api/v1/folders/r/children", "/api/v1/folders/a/children":
      body = ["folders": [], "items": []]
    case "/api/v1/artifacts/forecast/versions", "/api/v1/artifacts/setup/versions", "/api/v1/artifacts/config/versions":
      let entries = ["forecast": "forecast.csv", "setup": "setup.ts", "config": "app.json"]
      guard let entry = entries[url.deletingLastPathComponent().lastPathComponent] else { throw APIError.notFound }
      let versions: [Object] = [["version": 2, "entry": entry]]
      return (try JSONSerialization.data(withJSONObject: versions), response)
    case "/api/v1/folder-project-links":
      let links: [Object] = [["namespace": "acme/platform", "folderId": "board", "folderName": "Q4 Board", "folderTrashed": false],
                             ["namespace": "acme/finance", "folderId": "finance", "folderName": "Finance", "folderTrashed": false]]
      body = ["items": links, "unfiledCounts": [:]]
    case "/api/v1/artifacts":
      body = ["items": param("q") == "Volcano" ? [] : pages]
    case "/api/v1/bus/agents":
      body = ["live": roster != .offline, "agents": roster == .normal || roster == .long ? agents : []]
    default: throw APIError.notFound
    }
    let data = try JSONSerialization.data(withJSONObject: body)
    if waiting.remove(url.path) != nil && waiting.isEmpty {
      ready?.fulfill()
      ready = nil
    }
    return (data, response)
  }

  private func time(_ minutes: Int) -> String {
    Date.now.addingTimeInterval(-Double(minutes * 60)).ISO8601Format()
  }

  private func inbox(_ scope: String?, query: String) -> [Object] {
    func item(_ id: String, _ kind: String, _ name: String, _ title: String, _ text: String, _ minutes: Int) -> Object {
      let own = id == "own"
      let ask = kind == "ask"
      let page = ["arr", "own"].contains(id) ? "memo" : id
      var result: Object = ["id": kind + ":" + id, "kind": kind, "level": ask ? "needs_you" : "update",
                            "actor": ["kind": own ? "user" : "agent", "name": name, "me": own] as Object,
                            "artifact": ["id": page, "title": title], "text": text, "createdAt": time(minutes),
                            "href": "/a/\(page)?thread=t-\(id)&comment=\(id)", "snoozed": false,
                            "folder": ["id": "board", "name": "Board"],
                            "project": ["namespace": "acme/platform", "label": "Acme Platform"]]
      if !own { result["agentKey"] = "identity-\(id)" }
      if ask {
        result["urgency"] = "approval"
        result["decision"] = ["threadId": "t-\(id)", "commentId": id, "status": "open",
                              "question": text, "changed": false] as Object
      }
      if own {
        result["canWithdraw"] = true
        result["withdrawTarget"] = ["threadId": "t-own", "commentId": id]
      }
      return result
    }
    if query == "from:Noah" { return [] }
    if query.contains("from:me") {
      return [item("own", "ask", "You", "Q4 Board Memo", "Send the memo to Finance?", 8)]
    }
    if scope == "updates" {
      if ownOnly { return [] }
      let mention = item("chart", "mention", "Design", "Renewal chart", "@Maya Can you check the new December labels?", 12)
      if query == "type:mention" { return [mention] }
      return [mention, item("reply", "reply", "Product", "Team offsite", "I added two venues to the shortlist.", 20),
              item("share", "share", "Analyst", "December forecast", "Shared a new draft with you.", 26)]
    }
    var ask = item("arr", "ask", "Product", "Q4 Board Memo", "Use $4.2M as the headline ARR in the board deck?", 2)
    if query == "is:snoozed" {
      ask["snoozed"] = true
      ask["snoozedUntil"] = SnoozePreset.tomorrow.date(from: .now)?.ISO8601Format()
      return [ask]
    }
    if query.contains("from:agent") { return [ask] }
    return [ask, item("cover", "ask", "Design", "Presentation cover", "Which cover should we use for the board deck?", 41)]
  }

  private func folder(_ id: String, _ name: String) -> Object {
    ["id": id, "name": name, "createdAt": time(100), "updatedAt": time(15)]
  }

  private var pages: [Object] {
    func page(_ id: String, _ title: String, _ format: String, _ minutes: Int, by name: String? = nil) -> Object {
      var row: Object = ["id": id, "title": title, "format": format, "createdAt": time(320), "updatedAt": time(minutes),
                         "owner": ["id": "u"], "visibility": "private", "currentVersion": 2, "pinned": id == "memo"]
      if id == "launch" { row["description"] = "☑ Final copy\n☑ Review pricing\n☐ Invite speakers" }
      if id == "forecast" { row["description"] = "Retention · 124%" }
      if ["memo", "deck", "design"].contains(id) { row["description"] = "Quarterly results · Acme" }
      if let name { row["lastAgent"] = ["name": name, "linked": true] as Object }
      return row
    }
    return [page("memo", "Q4 Board Memo", "doc", 12, by: roster == .long ? "InternationalResearchCoordinator" : "Design"),
            page("launch", "Launch Checklist", "html", 60), page("deck", "Q4 Review Deck", "slides", 180),
            page("forecast", "Renewal forecast", "code", 240, by: "Analyst"), page("packet", "Board packet", "pdf", 300),
            page("design", "Library redesign", "design", 360), page("palette", "Brand palette", "image", 420),
            page("changes", "Changelog", "markdown", 480), page("setup", "Setup example", "code", 540),
            page("config", "App config", "code", 1440)]
  }

  private var agents: [Object] {
    func agent(_ name: String, _ product: String, _ machine: String, _ status: String, _ animal: String, _ color: Int) -> Object {
      let online = name != "Analyst"
      return ["id": "session-\(name)", "namespace": online ? "acme/platform" : "acme/finance",
              "name": name, "product": product, "kind": product.lowercased(), "machineLabel": machine,
              "state": online ? "live" : "away", "running": online, "updatedAt": time(5), "statusLabel": status,
              "animal": ["id": animal, "color": color] as Object]
    }
    let long = roster == .long
    return [agent(long ? "InternationalResearchCoordinator" : "Design", "Codex",
                  long ? "acme-research-macbook-pro-14" : "studio-mac", "Checking the Q4 renewal chart", "rabbit", 0),
            agent("Product", "Claude Code", long ? "" : "acme-air", "Waiting for a decision on ARR", "panda", 1),
            agent("Analyst", "Cursor", long ? "" : "acme-14", "Last active yesterday at 4:32 PM", "bird", 2)]
  }
}
