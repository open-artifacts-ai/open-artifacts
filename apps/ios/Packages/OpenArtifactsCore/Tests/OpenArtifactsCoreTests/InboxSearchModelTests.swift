import Foundation
import Testing
@testable import OpenArtifactsCore

@Suite("Search Inbox state and feedback")
@MainActor
struct InboxSearchModelTests {
  typealias F = TriageFixtures
  let transport = MockHTTPTransport()

  @Test func paginationAndCounts() async throws {
    let model = InboxSearchModel(client: try await StudioAPITests().client(transport), account: "test")
    transport.enqueue(.init(json: F.page([F.item("a")], total: 3, more: true)))
    transport.enqueue(.init(json: F.page([F.item("a"), F.item("b")], number: 2, total: 3)))
    await model.load()
    #expect(model.badge == 3 && model.nextPage == 2)
    await model.loadMore()
    #expect(model.sections.first?.items.map(\.id) == ["ask:a", "ask:b"])
    #expect(model.nextPage == nil)
    #expect(transport.requests.last?.parameters["page"] == "2")
    model.filters.select(.mentions)
    #expect(model.filters.segment == .needsYou)
    model.filters.search("type:mention")
    #expect(model.sections.isEmpty)
    transport.enqueue(.init(json: F.page([F.item("msg", kind: "mention")])))
    await model.load()
    #expect(transport.requests.last?.parameters["scope"] == "updates")
    #expect(model.badge == 3)
    #expect(model.sections.first?.items.first?.kind == "mention")
  }

  @Test func sameResultsKeepRevealedActionUntilRowDisappearsOrFiltersChange() async throws {
    let model = InboxSearchModel(client: try await StudioAPITests().client(transport), account: "test")
    let first = F.page([F.item("a")])
    let other = F.page([F.item("b")])
    for page in [first, first, other, other] { transport.enqueue(.init(json: page)) }
    await model.load()
    model.revealedID = "ask:a"
    await model.load()
    #expect(model.revealedID == "ask:a")
    await model.load()
    #expect(model.revealedID == nil)
    model.revealedID = "ask:b"
    model.filters.search("type:ask")
    await model.load()
    #expect(model.revealedID == nil)
  }

  @Test func ownerAndUpdatesStayDistinct() async throws {
    let model = InboxSearchModel(client: try await StudioAPITests().client(transport), account: "me", badge: 1)
    let rows = [F.item("your", own: true), F.item("reply", kind: "reply"), F.item("their")]
    transport.respond(to: "/api/v1/inbox/search", with: .init(json: F.page(rows)))
    model.filters.select(.updates)
    await model.load()
    let items = model.sections.flatMap(\.items)
    #expect(items.map(\.id) == ["ask:your", "reply:reply"])
    #expect(items.filter(\.isOwnOpenAsk).count == 1)
    #expect(transport.requests.count == 2)
    #expect(transport.requests.contains { $0.parameters["q"] == "type:ask from:me" })
    model.filters.select(.replies)
    await model.load()
    #expect(transport.requests.count == 3)
    #expect(model.sections.flatMap(\.items).map(\.kind) == ["reply"])
    #expect(model.badge == 1)
  }

  @Test func staleQueryCannotOverwriteANewerSelection() async throws {
    let held = HeldResponse { $0.url?.query?.contains("q=first") == true }
    let model = InboxSearchModel(client: try await held.client(), account: "test")
    held.base.enqueue(.init(json: F.page([F.item("old")])))
    held.base.enqueue(.init(json: F.page([F.item("new")])))
    model.filters.search("first")
    let first = Task { await model.load() }
    await held.waitForRequest()
    model.filters.search("second")
    await model.load()
    held.resume()
    await first.value
    #expect(model.sections.flatMap(\.items).map(\.id) == ["ask:new"])
  }

  @Test func failedWriteRollsBackOnlyItsRow() async throws {
    let held = HeldResponse { $0.httpMethod == "POST" }
    let model = InboxSearchModel(client: try await held.client(), account: "test")
    held.base.enqueue(.init(json: F.page([F.item("a"), F.item("b")])))
    held.base.enqueue(.init(json: [:], statusCode: 403))
    await model.load()
    let ask = try #require(model.sections.first?.items.first)
    let write = Task { await model.perform(.snooze(.now.addingTimeInterval(3600)), on: ask) }
    await held.waitForRequest()
    #expect(model.badge == 1)
    #expect(model.sections.flatMap(\.items).map(\.id) == ["ask:b"])
    await model.perform(.snooze(.now.addingTimeInterval(3600)), on: ask)
    #expect(held.base.requests.count == 2)
    held.resume()
    await write.value
    #expect(model.sections.flatMap(\.items).map(\.id) == ["ask:a", "ask:b"])
    #expect(model.error != nil && model.badge == 2)
  }

  @Test func refreshStartedBeforeDoneCannotResurrectTheUpdate() async throws {
    let held = HeldResponse(requestNumber: 2) { $0.httpMethod == "GET" }
    let model = InboxSearchModel(client: try await held.client(), account: "test")
    model.filters.search("type:reply")
    let stale = F.page([F.item("r", kind: "reply")])
    held.base.enqueue(.init(json: stale))
    held.base.enqueue(.init(json: stale))
    held.base.enqueue(.init(json: ["ok": true, "updated": 1, "skipped": 0, "action": "done"]))
    held.base.enqueue(.init(json: F.page([])))
    await model.load()
    let reply = try #require(model.sections.first?.items.first)
    let refresh = Task { await model.load() }
    await held.waitForRequest()
    await model.perform(.done, on: reply)
    held.resume()
    await refresh.value
    #expect(model.sections.isEmpty && model.notice == "Marked done")
    #expect(held.base.requests.map(\.method) == ["GET", "GET", "POST", "GET"])
  }

  @Test func snoozeThenWake() async throws {
    let model = InboxSearchModel(client: try await StudioAPITests().client(transport), account: "test")
    transport.enqueue(.init(json: F.page([F.item()])))
    transport.enqueue(.init(json: ["ok": true, "updated": 1, "skipped": 0, "action": "snooze"]))
    transport.enqueue(.init(json: F.page([F.item(snoozed: true)])))
    transport.enqueue(.init(json: ["ok": true, "updated": 1, "skipped": 0, "action": "unsnooze"]))
    await model.load()
    let ask = try #require(model.sections.first?.items.first)
    await model.perform(.snooze(.now.addingTimeInterval(3600)), on: ask)
    #expect(model.filters.chip == .snoozed && model.badge == 0)
    await model.load()
    #expect(transport.requests[2].parameters["q"] == "is:snoozed")
    let later = try #require(model.sections.first?.items.first)
    await model.perform(.wake, on: later)
    #expect(model.filters == InboxFilters())
    #expect(model.badge == 1 && model.notice == "Returned to Needs you")
  }

  @Test func skipAndMismatchedSuccessAreConflicts() async throws {
    let model = InboxSearchModel(client: try await StudioAPITests().client(transport), account: "test", badge: 3)
    model.filters.search("type:reply")
    let page = F.page([F.item("r", kind: "reply")])
    transport.enqueue(.init(json: page))
    await model.load()
    let update = try #require(model.sections.first?.items.first)
    for result: F.Object in [
      ["ok": true, "action": "done", "updated": 0, "skipped": 1],
      ["ok": true, "action": "done", "updated": 1, "skipped": 0, "updatedIds": ["different"]],
    ] {
      transport.enqueue(.init(json: result))
      transport.enqueue(.init(json: page))
      await model.perform(.done, on: update)
      #expect(model.error != nil && model.notice == nil)
      #expect(model.sections.first?.items == [update])
    }
    transport.enqueue(.init(json: ["ok": true, "action": "done", "updated": 1, "skipped": 0]))
    await model.perform(.done, on: update)
    #expect(model.sections.isEmpty && model.badge == 3)
    #expect(model.notice == "Marked done")
  }

  @Test func savedViewScopedToAccountAndServerRevision() async throws {
    let suite = "inbox-tests-" + UUID().uuidString
    let prefs = try #require(UserDefaults(suiteName: suite))
    defer { prefs.removePersistentDomain(forName: suite) }
    let client = try await StudioAPITests().client(transport)
    let model = InboxSearchModel(client: client, account: "me", preferences: prefs)
    model.filters.select(.updates)
    model.filters.search("agent:Design")
    model.filters.select(.mentions)
    model.filters.order = .oldest
    model.filters.group = .project
    let saved = model.filters
    var row: F.Object = ["id": "id", "name": "Design mentions", "query": "from:Design type:mention",
                         "position": 0, "createdAt": F.instant, "updatedAt": F.instant]
    transport.enqueue(.init(json: row, statusCode: 201))
    #expect(await model.save(name: "  Design mentions  "))
    #expect(transport.requests[0].url.path == "/api/v1/me/inbox/filters")
    let body = StudioAPITests().body(transport.requests[0])
    #expect(body["query"] as? String == "from:Design type:mention" && body["name"] as? String == "Design mentions")
    transport.enqueue(.init(json: ["filters": [row]]))
    let next = InboxSearchModel(client: client, account: "me", preferences: prefs)
    await next.loadSaved()
    let search = try #require(next.saved.first)
    next.restore(search)
    #expect(next.filters == saved)
    let other = InboxSearchModel(client: client, account: "other", preferences: prefs)
    other.restore(search)
    #expect(other.filters.order == .newest && other.filters.segment == .updates)
    row["updatedAt"] = "2026-03-29T11:00:00Z"
    next.restore(try F.decode(SavedSearch.self, row))
    #expect(next.filters.group == .none)
  }

  @Test func invalidSavedSearchFailsBeforePosting() async throws {
    let model = InboxSearchModel(client: try await StudioAPITests().client(transport), account: "a")
    #expect(await model.save(name: "   ") == false)
    #expect(await model.save(name: String(repeating: "x", count: 65)) == false)
    model.filters.search(String(repeating: "foo ", count: 21))
    #expect(await model.save(name: "Too many") == false)
    #expect(model.saveError != nil && transport.requests.isEmpty)
    model.filters.select(.updates)
    model.filters.search("project:board")
    #expect(model.filters.savedQuery == "project:board -is:open")
    #expect(InboxQuery(model.filters.savedQuery).segment == .updates)
    transport.enqueue(.init(json: [:], statusCode: 400))
    #expect(await model.save(name: "Server refused") == false)
    #expect(model.saved.isEmpty && model.saveError != nil && !model.saving)
  }
}
