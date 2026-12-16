import Foundation
import Testing
@testable import OpenArtifactsCore

@Suite("Agent roster and exact workspace links")
struct AgentsTests {
  typealias F = TriageFixtures
  let transport = MockHTTPTransport()

  private func agent(_ id: String, name: String = "Design", project: String = "acme/platform",
                     state: String = "live", machine: String = "studio-mac") -> F.Object {
    ["id": id, "name": name, "namespace": project, "kind": "codex", "product": "Codex", "linked": true,
     "machineId": "private-machine-id", "machineLabel": machine, "global": false, "state": state,
     "running": state != "away", "since": NSNull(), "updatedAt": F.instant,
     "status": "working", "statusLabel": "Checking the chart", "animal": ["id": "rabbit", "color": 0] as F.Object]
  }

  private func link(_ namespace: String = "acme/platform", _ id: String = "f", trashed: Bool = false) -> F.Object {
    ["namespace": namespace, "folderId": id, "folderName": "Board", "folderTrashed": trashed,
     "folderParents": ["Planning"], "createdAt": F.instant, "unfiledCount": 0]
  }

  @Test func statusAndPrivacy() throws {
    let name = "InternationalResearchCoordinator"
    var live = agent("id", name: name)
    live["waiting"] = ["kind": "permission", "since": F.instant]
    live["role"] = "Design"
    let waiting = try F.decode(BusAgent.self, live)
    #expect(waiting.displayName == "Design" && waiting.harness == "Codex")
    #expect(waiting.online && waiting.activity == "Waiting for permission")
    #expect(waiting.animal?.id == "rabbit")
    let away = try F.decode(BusAgent.self, agent("id2", name: name, state: "away", machine: "   "))
    #expect(!away.online && away.machine == nil)
    #expect(away.displayName == name && away.activity == "Checking the chart")
    #expect(away.lastActive == Presentation.parseISO(F.instant))
    let queued = try F.decode(BusAgent.self, agent("id3", state: "queued"))
    #expect(!queued.online)
    var unknown = agent("id4")
    unknown["machineLabel"] = ""
    unknown["statusLabel"] = nil
    unknown["product"] = nil
    unknown["kind"] = "custom"
    let fallback = try F.decode(BusAgent.self, unknown)
    #expect(fallback.harness == "custom" && fallback.machine == nil && fallback.activity == "Working")
  }

  @Test func groupingAndRouting() throws {
    let roster = try F.decode([BusAgent].self, [
      agent("a"), agent("b", project: "acme/finance"), agent("c", name: "Product"), agent("a"),
    ])
    let links = try F.decode([FolderProjectLink].self, [link(), link("acme/finance", "deleted", trashed: true)])
    var stranger = F.item("s")
    stranger["agentKey"] = nil
    let asks = try F.decode([InboxItem].self, [
      F.item("q1"), stranger, F.item("q2", name: "Product"), F.item("away", snoozed: true),
      F.item("q3", project: "acme/finance"), F.item("foreign", project: "other/finance"), F.item("human", own: true),
    ])
    let groups = AgentGroup.group(roster, links: links, asks: asks, recent: [])
    #expect(groups.map(\.id) == ["acme/platform", "acme/finance"])
    #expect(groups[0].title == "platform · acme/platform")
    #expect(groups[0].cards.map(\.id) == ["a", "c"])
    #expect(groups[0].cards.map(\.folder?.id) == ["f", "f"])
    #expect(groups[1].cards[0].folder == nil)
    let cards = groups.flatMap(\.cards)
    #expect(cards.map(\.pending.count) == [1, 1, 1])
    #expect(cards.map(\.artifact?.id) == ["p-q1", "p-q2", "p-q3"])
    #expect(cards.first?.pending.first?.commentLink?.commentId == "q1")
  }

  @Test func noCrossProjectGuessesOrMaskedLinks() throws {
    let roster = try F.decode([BusAgent].self, [agent("a"), agent("b", project: "work/platform")])
    let links = try F.decode([FolderProjectLink].self, [link(), link("work/platform", "g")])
    var ambiguous = F.item("unassigned")
    ambiguous["project"] = nil
    ambiguous["folder"] = nil
    var raw = F.artifact("page")
    raw["lastAgent"] = ["name": "Design", "linked": true, "product": "Codex"] as F.Object
    let asks = try F.decode([InboxItem].self, [ambiguous])
    var pages = [raw]
    raw["folder"] = ["id": "g", "name": "Launch"]
    for change: F.Object in [["masked": true], ["linked": false], ["product": "Cursor"],
                             ["animal": ["id": "bird", "color": 2] as F.Object]] {
      var candidate = raw
      let publisher: F.Object = ["name": "Design", "linked": true]
      candidate["lastAgent"] = publisher.merging(change) { _, value in value }
      pages.append(candidate)
    }
    let hidden = AgentGroup.group(roster, links: links, asks: asks, recent: try F.decode([ArtifactSummary].self, pages))
    #expect(hidden.flatMap(\.cards).allSatisfy { $0.artifact == nil && $0.pending.isEmpty })
    let visible = AgentGroup.group(roster, links: links, asks: [], recent: try F.decode([ArtifactSummary].self, [raw]))
    #expect(visible.flatMap(\.cards).map(\.artifact?.id) == [nil, "page"])
  }

  @Test func newestLinkedPublishAndPendingCanBeDifferentPages() throws {
    var raw = agent("agent", name: "session")
    raw["role"] = "Design"
    let roster = try F.decode([BusAgent].self, [raw])
    let pages = try ["latest", "older"].map { id in
      var page = F.artifact(id)
      page["lastAgent"] = ["name": "Design", "linked": true] as F.Object
      return try F.decode(ArtifactSummary.self, page)
    }
    let asks = try F.decode([InboxItem].self, [F.item("q")])
    let card = try #require(AgentGroup.group(roster, links: [], asks: asks, recent: pages).first?.cards.first)
    #expect(card.artifact?.id == "latest")
    #expect(card.pending.first?.artifact?.id == "p-q")
  }

  @MainActor
  @Test func joinsOnlyEnabledAPIsAndRechecksPresence() async throws {
    let client = try await StudioAPITests().client(transport)
    let app = AgentsModel(client: client, features: StudioFeatures(flags: F.flags))
    let bus = "/api/v1/bus/agents"
    transport.respond(to: bus, with: .init(json: ["agents": [agent("aa")], "live": true]))
    transport.respond(to: "/api/v1/folder-project-links", with: .init(json: ["items": [link()], "unfiledCounts": [:]]))
    transport.respond(to: "/api/v1/inbox/search", with: .init(json: F.page([F.item()])))
    transport.respond(to: "/api/v1/artifacts", with: .init(json: F.list([])))
    await app.refresh()
    #expect(app.groups.first?.cards.first?.folder?.name == "Board")
    #expect(app.groups.first?.cards.first?.pending.first?.id == "ask:q")
    #expect(app.lastSeen != nil && !app.unavailable && !app.incomplete)
    let requests = transport.requests
    #expect(requests.count == 4 && requests.allSatisfy { $0.method == "GET" })
    #expect(requests.first?.parameters["away"] == "true")
    let search = try #require(requests.first { $0.url.path == "/api/v1/inbox/search" })
    #expect(search.parameters["scope"] == "needs_you" && search.parameters["q"] == "type:ask from:agent")
    let list = try #require(requests.first { $0.url.path == "/api/v1/artifacts" })
    #expect(list.parameters["madeByAgent"] == "true" && list.parameters["owner"] == "me")
    transport.respond(to: bus, with: .init(json: ["agents": [agent("aa", state: "away")], "live": true]))
    await app.refresh(details: false)
    #expect(transport.requests.count == 5 && app.groups.first?.cards.first?.agent.online == false)
    #expect(transport.requests.last?.parameters["away"] == "true")
    let known = app.groups
    let seen = app.lastSeen
    transport.respond(to: bus, with: .init(json: ["agents": [], "live": false]))
    await app.refresh()
    #expect(app.unavailable && app.groups == known && app.lastSeen == seen)
    transport.respond(to: bus, with: .init(json: [:], statusCode: 503))
    await app.refresh()
    #expect(app.unavailable && app.groups == known)
    transport.respond(to: bus, with: .init(json: ["agents": [], "live": true]))
    await app.refresh()
    #expect(!app.unavailable && app.groups.isEmpty)
  }

  @MainActor
  @Test func flagsAndAuxiliaryFailure() async throws {
    let client = try await StudioAPITests().client(transport)
    let off = AgentsModel(client: client, features: StudioFeatures())
    await off.refresh()
    #expect(transport.requests.isEmpty)
    let basic = AgentsModel(client: client, features: StudioFeatures(flags: ["mobile.native_triage": true]))
    transport.enqueue(.init(json: ["agents": [agent("a")], "live": true]))
    transport.enqueue(.init(json: [:], statusCode: 503))
    await basic.refresh()
    #expect(transport.requests.map(\.url.path) == ["/api/v1/bus/agents", "/api/v1/artifacts"])
    #expect(basic.incomplete && !basic.unavailable && basic.groups.count == 1)
  }

  @Test func folderTargetMustStillMatch() async throws {
    let client = try await StudioAPITests().client(transport)
    let ref = try F.decode(FolderProjectLink.self, link()).folder
    for id in ["f", "other"] {
      transport.enqueue(.init(json: ["id": id, "name": "Board", "createdAt": F.instant, "updatedAt": F.instant]))
    }
    #expect(try await client.linkedFolder(ref).id == "f")
    #expect(transport.requests.first?.url.path == "/api/v1/folders/f")
    await #expect(throws: APIError.notFound) { try await client.linkedFolder(ref) }
  }
}
