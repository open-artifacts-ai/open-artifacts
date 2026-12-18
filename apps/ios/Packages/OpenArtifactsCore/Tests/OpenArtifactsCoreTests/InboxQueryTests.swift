import Foundation
import Testing
@testable import OpenArtifactsCore

@Suite("Inbox scope, qualifiers and quick views")
struct InboxQueryTests {
  @Test func noThirdTab() {
    #expect(InboxModel.Segment.allCases == [.needsYou, .updates])
    var view = InboxFilters()
    #expect(view.chips == [.all, .live, .blocking, .approvals, .snoozed])
    #expect(view.scope == "needs_you")
    view.select(.updates)
    #expect(view.chips == [.all, .unread, .mentions, .replies])
    #expect(view.scope == "updates")
    view.select(.blocking)
    #expect(view.chip == .all)
    view.select(.mentions)
    #expect(view.query == "type:mention")
  }

  @Test func allQualifiersAndQuotes() {
    var view = InboxFilters()
    view.search(#"project:oa from:"Team Lead" folder:'Q4 Board' type:ask is:approval agent:live page:"A \"quote\"" C++"#)
    let query = InboxQuery(view.text)
    #expect(query.tokens.count == 8)
    #expect(query.positive.isSuperset(of: ["project:oa", "from:team lead", "folder:q4 board", "type:ask", "is:approval", "agent:live"]))
    #expect(view.query == view.text)
    view.select(.approvals)
    #expect(view.query == view.text + " is:unread")
    view.select(.live)
    #expect(view.query == view.text)
  }

  @Test func quotedOrNegatedFiltersNeverSwitchScope() {
    var view = InboxFilters()
    view.search(#"  -type:mention   "type:reply"  page:"is:changed" -is:decided   "#)
    #expect(view.query == #"-type:mention "type:reply" page:"is:changed" -is:decided"#)
    #expect(view.segment == .needsYou)
    #expect(!view.history)
    view.search("note pages https://example.com/type:mention")
    #expect(view.scope == "needs_you")
  }

  @Test func mentionsAndDecisionHistory() {
    var view = InboxFilters()
    view.search("project:oa type:ask")
    view.select(.approvals)
    view.insert("type:mention")
    #expect(view.segment == .updates)
    #expect(view.chip == .all)
    #expect(view.query == "project:oa type:mention")
    view.insert("is:blocking")
    #expect(view.scope == "needs_you")
    #expect(view.query == "project:oa type:ask agent:live")
    view.search("ReAsOn:MENTION")
    #expect(view.scope == "updates")
    view.search("project:alpha is:changed")
    #expect(view.history && view.scope == "all")
    view.select(.needsYou)
    #expect(!view.history && view.query == "project:alpha")
    view.search("is:decided page:deck")
    #expect(view.scope == "all")
    view.select(.snoozed)
    #expect(view.query == "page:deck is:snoozed")
  }

  @Test func agentNameAndHarness() throws {
    let expression = InboxQuery(#"agent:"Design team" agent:Codex -agent:Analyst agent:away"#)
    #expect(expression.serverText == #"from:"Design team" agent:Codex -from:Analyst agent:away"#)
    var view = InboxFilters()
    view.search("agent:Design")
    let human = try TriageFixtures.decode(InboxItem.self, TriageFixtures.item(own: true))
    let agent = try TriageFixtures.decode(InboxItem.self, TriageFixtures.item())
    #expect(!view.accepts(human))
    #expect(view.accepts(agent))
    view.select(.blocking)
    #expect(view.query == "from:Design type:ask agent:live")
  }

  @Test func clearLeavesTheCurrentSegment() {
    var view = InboxFilters()
    view.select(.updates)
    view.group = .agent
    view.order = .oldest
    view.select(.unread)
    view.search("page:Q4")
    #expect(view.query == "page:Q4 is:unread")
    view.reset()
    #expect(view.segment == .updates && !view.hasFilters)
    #expect(view.group == .none && view.order == .newest)
    #expect(view.showsOwnAsks)
  }

  @Test func agentNameAndSenderMustBothMatch() throws {
    var filters = InboxFilters()
    let design = try TriageFixtures.decode(InboxItem.self, TriageFixtures.item(name: "Design"))
    let product = try TriageFixtures.decode(InboxItem.self, TriageFixtures.item(name: "Product"))
    filters.search("from:Product agent:Design")
    #expect(!filters.accepts(design) && !filters.accepts(product))
    filters.search("author:agent agent:des")
    #expect(filters.accepts(design) && !filters.accepts(product))
    filters.search(#"agent:"Design \"Lead\"""#)
    let lead = try TriageFixtures.decode(InboxItem.self, TriageFixtures.item(name: #"Design "Lead""#))
    #expect(filters.accepts(lead))
    filters.search("project:board -is:open")
    filters.select(.needsYou)
    #expect(filters.query == "project:board")
  }

  @Test func myDecisionsFromANamedAgent() throws {
    var filters = InboxFilters()
    filters.search("is:decided from:me agent:Design")
    var row = TriageFixtures.item()
    var decision = try #require(row["decision"] as? TriageFixtures.Object)
    decision["status"] = "decided"
    decision["answer"] = "Friday"
    for mine in [true, false] {
      decision["decidedByMe"] = mine
      row["decision"] = decision
      let item = try TriageFixtures.decode(InboxItem.self, row)
      #expect(filters.accepts(item) == mine)
      #expect(!item.isOwnOpenAsk)
    }
  }

  @Test func goldCountEligibility() throws {
    let rows = try ["ask", "request", "role", "mention", "comment", "reply", "share", "machine_update"].map {
      try TriageFixtures.decode(InboxItem.self, TriageFixtures.item(kind: $0))
    }
    let later = try TriageFixtures.decode(InboxItem.self, TriageFixtures.item(snoozed: true))
    var view = InboxFilters()
    #expect(rows.filter(view.accepts).map(\.kind) == ["ask", "request", "role"])
    #expect(!view.accepts(later))
    #expect(rows.filter(\.canSnooze).map(\.kind) == ["ask", "request"])
    #expect(rows.filter(\.canMarkDone).map(\.kind) == ["mention", "comment", "reply", "share"])
    view.select(.snoozed)
    #expect(view.accepts(later))
    #expect(!view.accepts(rows[0]))
    view.select(.updates)
    #expect(rows.filter(view.accepts).map(\.kind) == ["mention", "comment", "reply", "share", "machine_update"])
  }

  @Test func groupingPreservesServerOrderAndSeparatesDuplicateNames() throws {
    let rows = try [TriageFixtures.item("b"), TriageFixtures.item("a", project: "other/platform"),
                    TriageFixtures.item("c", name: "Product"), TriageFixtures.item("d")].map {
      try TriageFixtures.decode(InboxItem.self, $0)
    }
    var view = InboxFilters()
    #expect(view.sections(rows).first?.items == rows)
    view.group = .project
    #expect(view.sections(rows).map(\.id) == ["acme/platform", "other/platform"])
    #expect(view.sections(rows).first?.items.map(\.id) == ["ask:b", "ask:c", "ask:d"])
    view.group = .agent
    #expect(view.sections(rows).map(\.title) == ["Design", "Design", "Product"])
    #expect(view.sections(rows).first?.items.map(\.id) == ["ask:b", "ask:d"])
  }

  @Test func localPresetsAcrossDST() throws {
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = try #require(TimeZone(identifier: "Europe/Paris"))
    let saturday = try #require(Presentation.parseISO("2026-03-28T15:40:00Z"))
    #expect(SnoozePreset.hour.date(from: saturday, calendar: cal) == saturday.addingTimeInterval(3600))
    let later = try #require(SnoozePreset.laterToday.date(from: saturday, calendar: cal))
    #expect(later == Presentation.parseISO("2026-03-28T16:00:00Z"))
    #expect(SnoozePreset.laterToday.date(from: later, calendar: cal) == nil)
    #expect(SnoozePreset.tomorrow.date(from: saturday, calendar: cal) == Presentation.parseISO("2026-03-29T07:00:00Z"))
    let monday = try #require(SnoozePreset.nextWeek.date(from: saturday, calendar: cal))
    #expect(monday == Presentation.parseISO("2026-03-30T07:00:00Z"))
    #expect(SnoozePreset.nextWeek.date(from: monday, calendar: cal) == Presentation.parseISO("2026-04-06T07:00:00Z"))
  }
}
