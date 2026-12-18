import Foundation
import Testing
@testable import OpenArtifactsCore

@Suite("Native Inbox contracts")
struct InboxAPITests {
  typealias F = TriageFixtures
  let transport = MockHTTPTransport()

  @Test func meAndFlagCombinations() async throws {
    let client = try await StudioAPITests().client(transport)
    transport.enqueue(.init(json: [
      "user": ["id": "u", "email": "me@example.com", "role": "member"],
      "instance": ["name": "Acme", "defaultVisibility": "private", "appUrl": "https://example.com",
                   "mcpUrl": "https://example.com/mcp", "emailEnabled": true, "plan": "team"] as F.Object,
      "flags": F.flags, "inbox": ["needsYou": 5, "unreadUpdates": 4],
    ]))
    let me = try await client.me()
    #expect(me.inbox == InboxCounts(needsYou: 5, unreadUpdates: 4))
    let on = StudioFeatures(flags: me.flags)
    #expect(on.nativeTriage && on.inboxSearch && on.folderLinks)
    #expect(!StudioFeatures().nativeTriage)
    let off = StudioFeatures(flags: ["inbox.search_v2": true, "folders.enabled": true, "folders.project_links": true])
    #expect(!off.nativeTriage && !off.inboxSearch && !off.folderLinks)
    let limited = StudioFeatures(flags: ["mobile.native_triage": true, "folders.project_links": true])
    #expect(limited.nativeTriage && !limited.inboxSearch && !limited.folderLinks)
  }

  @Test func queryAndExtendedItem() async throws {
    let client = try await StudioAPITests().client(transport)
    var ask = F.item(snoozed: true)
    ask["actor"] = ["kind": "agent", "name": "Product", "session": "agent-2", "me": false,
                    "role": ["name": "Product", "holder": "agent-3"]] as F.Object
    transport.enqueue(.init(json: F.page([ask], number: 2, total: 115, more: true)))
    let query = #"project:acme page:"C++ & Math" folder:Board is:snoozed"#
    let response = try await client.searchInbox(query: query, scope: "needs_you", order: .oldest, page: 2)
    let request = try #require(transport.requests.first)
    #expect(request.url.path == "/api/v1/inbox/search")
    #expect(request.url.absoluteString.contains("C%2B%2B"))
    #expect(request.parameters == ["q": query, "scope": "needs_you", "sort": "oldest", "splitLiveAway": "false",
                                    "page": "2", "limit": "50", "group": "date"])
    #expect(request.headers["Cookie"] == "__Host-oa_session=test")
    #expect(response.hasMore && response.total == 115)
    let item = try #require(response.items.first)
    #expect(item.actor?.role?.holder == "agent-3")
    #expect(item.actor?.session == "agent-2")
    #expect(item.folder?.name == "Board" && item.project?.namespace == "acme/platform")
    #expect(item.agentState == "live" && item.snoozedUntil == "2026-03-29T07:00:00Z")
    #expect(item.commentLink?.threadId == "t-q" && item.commentLink?.commentId == "q")
    #expect(!item.canSnooze && !item.canMarkDone && !item.isOwnOpenAsk)
  }

  @Test func changedHistoryKeepsItsPreviousLabel() throws {
    var raw = F.item()
    raw["level"] = "update"
    raw["scope"] = "decisions"
    raw["decision"] = ["status": "decided", "threadId": "t-q", "commentId": "q", "question": "When?",
                       "answer": "Friday", "changed": true, "was": ["label": "Thursday"]] as F.Object
    let row = try F.decode(InboxItem.self, raw)
    #expect(!row.canSnooze && !row.canMarkDone && !row.isPending)
    var view = InboxFilters()
    view.search("is:changed")
    #expect(view.accepts(row))
    #expect(view.sections([row]).first?.title == "All Inbox")
    #expect(row.decision?.was?.label == "Thursday")
    raw["href"] = "https://unrelated.example/a/p-q?thread=t-q"
    let foreign = try F.decode(InboxItem.self, raw)
    #expect(foreign.commentLink == nil)
  }

  @Test func skipInvalidLinksWithoutLosingTheRow() throws {
    var raw = F.item(kind: "mention")
    for href in ["/a/wrong?thread=t", "/a/p-q?thread=../t", "/a/p-q?comment=a/b", "//evil.example/a/p-q?thread=x"] {
      raw["href"] = href
      let row = try F.decode(InboxItem.self, raw)
      #expect(row.commentLink == nil)
    }
  }

  @Test func snoozeSendsWallClockInstantAndWakeUsesUnsnooze() async throws {
    let client = try await StudioAPITests().client(transport)
    let item = try F.decode(InboxItem.self, F.item())
    let later = try F.decode(InboxItem.self, F.item(snoozed: true))
    let now = try #require(Presentation.parseISO(F.instant))
    let returnTime = try #require(Presentation.parseISO("2026-03-29T07:00:00Z"))
    let zone = try #require(TimeZone(identifier: "Europe/Paris"))
    for name in ["snooze", "unsnooze"] {
      transport.enqueue(.init(json: ["ok": true, "action": name, "updated": 1, "skipped": 0, "updatedIds": [item.id]]))
    }
    try await client.triage(item, action: .snooze(returnTime), now: now, timeZone: zone)
    try await client.triage(later, action: .wake)
    let first = try #require(transport.requests.first)
    #expect(first.url.path == "/api/v1/me/inbox/bulk" && first.method == "POST")
    #expect(first.headers["X-OA-Request"] == "1" || first.headers["X-Oa-Request"] == "1")
    let body = StudioAPITests().body(first)
    #expect(body["itemIds"] as? [String] == ["ask:q"])
    #expect(body["action"] as? String == "snooze")
    #expect(body["timeZone"] as? String == "Europe/Paris")
    #expect(body["until"] as? String == "2026-03-29T07:00:00Z")
    let wake = StudioAPITests().body(transport.requests[1])
    #expect(wake["action"] as? String == "unsnooze")
    #expect(wake["until"] == nil && wake["timeZone"] == nil)
  }

  @Test func invalidMutationsNeverReachTheNetwork() async throws {
    let client = try await StudioAPITests().client(transport)
    let item = try F.decode(InboxItem.self, F.item())
    let now = try #require(Presentation.parseISO(F.instant))
    for action: InboxAction in [.withdraw, .done, .wake, .snooze(now), .snooze(now.addingTimeInterval(-5)),
                                 .snooze(SnoozePreset.latest(from: now).addingTimeInterval(1))] {
      await #expect(throws: APIError.forbidden) { try await client.triage(item, action: action, now: now) }
    }
    #expect(transport.requests.isEmpty)
  }

  @Test func withdrawalMustBelongToAnOpenQuestionAndExactTarget() throws {
    var raw = F.item(own: true)
    let own = try F.decode(InboxItem.self, raw)
    #expect(own.isOwnOpenAsk)
    var delegated = raw
    delegated["actor"] = ["name": "Design", "kind": "agent", "me": true] as F.Object
    let authorized = try F.decode(InboxItem.self, delegated)
    #expect(authorized.isOwnOpenAsk && authorized.canSnooze)
    delegated["canWithdraw"] = nil
    let missingPermission = try F.decode(InboxItem.self, delegated)
    #expect(!missingPermission.isOwnOpenAsk)
    for (field, invalid): (String, Any) in [
      ("withdrawTarget", ["threadId": "other", "commentId": "q"]),
      ("canWithdraw", false), ("actor", ["name": "Ann", "kind": "user", "me": false] as F.Object),
      ("id", "ask:wrong"), ("artifact", NSNull()), ("decision", NSNull()),
    ] {
      var candidate = raw
      candidate[field] = invalid
      let row = try F.decode(InboxItem.self, candidate)
      #expect(!row.isOwnOpenAsk)
    }
    raw["decision"] = ["status": "decided", "answer": "Yes", "changed": false, "threadId": "t-q",
                       "commentId": "q", "question": "Continue?"] as F.Object
    let answered = try F.decode(InboxItem.self, raw)
    #expect(!answered.isOwnOpenAsk)
  }

  @Test func confirmFromLiveThreadAndCheckTheWithdrawResponse() async throws {
    let client = try await StudioAPITests().client(transport)
    let row = try F.decode(InboxItem.self, F.item(own: true))
    let question = String(repeating: "Sign off on a long question? ", count: 15)
    var ask: F.Object = ["question": question, "closed": false,
                         "to": [["name": "Maya", "kind": "user", "me": false] as F.Object]]
    var comment: F.Object = ["id": "q", "body": "See ask", "createdAt": F.instant, "ask": ask,
                             "author": ["name": "Me", "kind": "user", "me": true] as F.Object]
    let thread: F.Object = ["id": "t-q", "status": "open", "createdAt": F.instant, "comments": [comment]]
    transport.enqueue(.init(json: ["threads": [thread], "open": 1, "truncated": false]))
    let details = try await client.ownAsk(row)
    #expect(details.question == question && details.to?.first?.name == "Maya")
    #expect(transport.requests[0].parameters["status"] == "all")
    ask["withdrawn"] = ["at": F.instant]
    comment["ask"] = ask
    transport.enqueue(.init(json: comment))
    try await client.triage(row, action: .withdraw)
    #expect(transport.requests[1].method == "POST")
    #expect(transport.requests[1].url.path == "/api/v1/artifacts/p-q/comments/t-q/comments/q/withdraw")
    transport.enqueue(.init(json: ["threads": [], "open": 0, "truncated": false]))
    await #expect(throws: APIError.serverError(409)) { try await client.ownAsk(row) }
    #expect(transport.requests.count == 3)
  }

  @Test func waitingForDeciderDoesNotListTheAsker() throws {
    let me: F.Object = ["name": "Asker", "kind": "user", "me": true]
    let maya: F.Object = ["name": "Maya Chen", "kind": "user", "me": false]
    let tim: F.Object = ["name": "Tim", "kind": "user", "me": false]
    var delegated: F.Object = ["question": "Approve?", "to": [maya, tim, me], "decider": maya]
    #expect(try F.decode(CommentAsk.self, delegated).waitingFor == ["Maya Chen"])
    delegated["decider"] = nil
    #expect(try F.decode(CommentAsk.self, delegated).waitingFor == ["Maya Chen", "Tim"])
    delegated["to"] = [me]
    #expect(try F.decode(CommentAsk.self, delegated).waitingFor.isEmpty)
  }

  @Test func closedOrReplacedQuestionsNeverOfferWithdraw() throws {
    for values: F.Object in [["closed": true], ["withdrawn": ["at": F.instant]],
                              ["replacedBy": "other"], ["signoffState": "ready"]] {
      let ask = try F.decode(CommentAsk.self, values.merging(["question": "Proceed?"]) { first, _ in first })
      #expect(!ask.isOpen)
    }
  }
}
