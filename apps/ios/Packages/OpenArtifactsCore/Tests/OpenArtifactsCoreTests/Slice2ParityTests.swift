import Foundation
import Testing
@testable import OpenArtifactsCore

/// Deterministic gate for driving the 5-second grace period and 250ms debounce
/// without real timers or sleeps.
private actor TickGate {
  private var waiters: [CheckedContinuation<Void, Error>] = []
  private var recordedDurations: [Duration] = []

  func wait(_ duration: Duration) async throws {
    recordedDurations.append(duration)
    try await withTaskCancellationHandler {
      try await withCheckedThrowingContinuation { continuation in
        waiters.append(continuation)
      }
    } onCancel: {
      Task { await self.cancelAll() }
    }
  }

  func durations() -> [Duration] { recordedDurations }

  func waitUntilWaiting(count: Int = 1) async {
    while waiters.count < count {
      await Task.yield()
    }
  }

  func step() {
    guard !waiters.isEmpty else { return }
    let next = waiters.removeFirst()
    next.resume()
  }

  private func cancelAll() {
    let pending = waiters
    waiters.removeAll()
    for waiter in pending {
      waiter.resume(throwing: CancellationError())
    }
  }
}

@Suite("Slice 2 Inbox, Library & Agents Web UX parity")
@MainActor
struct Slice2ParityTests {
  typealias F = TriageFixtures
  let transport = MockHTTPTransport()

  private func eligibleAskRef(
    itemId: String = "ask:q",
    artifactId: String = "p-q",
    threadId: String = "t-q",
    commentId: String = "q"
  ) -> InboxModel.AskRef {
    let ask = CommentAsk(
      question: "Use $4.2M as the headline ARR?",
      options: [
        AskOption(id: "use", label: "Use $4.2M"),
        AskOption(id: "hold", label: "Hold for review"),
      ],
      role: "decide"
    )
    return InboxModel.AskRef(artifactId: artifactId, threadId: threadId, commentId: commentId, ask: ask)
  }

  // MARK: - 5-Second Grace Period

  @Test func inlineGraceUndoSendsNothingAndKeepsRowInPlace() async throws {
    let gate = TickGate()
    let model = InboxSearchModel(
      client: try await StudioAPITests().client(transport),
      account: "me",
      badge: 2,
      sleepTick: { try await gate.wait($0) }
    )
    transport.enqueue(.init(json: F.page([F.item("q"), F.item("other")], total: 2)))
    await model.load()
    model.registerInlineAsk(eligibleAskRef(), for: "ask:q")

    #expect(model.chooseInlineOption(itemId: "ask:q", optionId: "use"))
    await gate.waitUntilWaiting()

    guard case .grace(let opt, let label, let seconds, _) = model.inlinePhases["ask:q"] else {
      Issue.record("Expected grace phase")
      return
    }
    #expect(opt == "use" && label == "Use $4.2M" && seconds == 5)
    #expect(model.badge == 2)
    #expect(model.sections.flatMap(\.items).map(\.id) == ["ask:q", "ask:other"])
    #expect(transport.requests.count == 1) // Only the initial GET /inbox/search; no POST!

    // Step one second down: still in grace, still no POST
    await gate.step()
    await gate.waitUntilWaiting()
    if case .grace(_, _, let remaining, _) = model.inlinePhases["ask:q"] {
      #expect(remaining == 4)
    } else {
      Issue.record("Expected grace countdown at 4s")
    }
    #expect(transport.requests.count == 1)

    // Undo cancels locally and sends nothing
    model.undoInlineChoice(itemId: "ask:q")
    #expect(model.inlinePhases["ask:q"] == nil)
    #expect(model.badge == 2)
    #expect(model.sections.flatMap(\.items).map(\.id) == ["ask:q", "ask:other"])
    #expect(transport.requests.count == 1)
  }

  @Test func inlineGraceSendNowCommitsStrictlyOnceAndDecrementsBadgeOnlyOnConfirmation() async throws {
    let gate = TickGate()
    let held = HeldResponse { $0.httpMethod == "POST" }
    let model = InboxSearchModel(
      client: try await held.client(),
      account: "me",
      badge: 2,
      sleepTick: { try await gate.wait($0) }
    )
    held.base.enqueue(.init(json: F.page([F.item("q"), F.item("other")], total: 2)))
    held.base.enqueue(.init(json: ["ok": true]))
    await model.load()
    model.registerInlineAsk(eligibleAskRef(), for: "ask:q")

    #expect(model.chooseInlineOption(itemId: "ask:q", optionId: "use"))
    await gate.waitUntilWaiting()

    // Concurrent Send now calls must dispatch strictly one POST
    let firstCommit = Task { await model.sendInlineChoiceNow(itemId: "ask:q") }
    await held.waitForRequest()
    let secondCommit = await model.sendInlineChoiceNow(itemId: "ask:q")
    #expect(secondCommit == false)

    // While in flight: locked in .sending, Undo is ignored, row stays visible, badge unchanged
    #expect(model.inlinePhases["ask:q"]?.isSending == true)
    model.undoInlineChoice(itemId: "ask:q")
    #expect(model.inlinePhases["ask:q"]?.isSending == true)
    #expect(model.badge == 2)
    #expect(model.sections.flatMap(\.items).map(\.id) == ["ask:q", "ask:other"])

    held.resume()
    let committed = await firstCommit.value
    #expect(committed == true)
    #expect(model.inlinePhases["ask:q"] == nil)
    #expect(model.badge == 1)
    #expect(model.sections.flatMap(\.items).map(\.id) == ["ask:other"])
    #expect(model.notice == "Answer recorded")
    let posts = held.base.requests.filter { $0.method == "POST" }
    #expect(posts.count == 1)
    #expect(posts[0].url.path == "/api/v1/artifacts/p-q/comments/t-q/comments/q/answer")
  }

  @Test func inlineGraceUncertainNetworkFailureNeverRetriesAndHoldsRow() async throws {
    let gate = TickGate()
    let model = InboxSearchModel(
      client: try await StudioAPITests().client(transport),
      account: "me",
      badge: 1,
      sleepTick: { try await gate.wait($0) }
    )
    transport.enqueue(.init(json: F.page([F.item("q")], total: 1)))
    transport.enqueue(.init(json: [:], statusCode: 503))
    await model.load()
    model.registerInlineAsk(eligibleAskRef(), for: "ask:q")

    #expect(model.chooseInlineOption(itemId: "ask:q", optionId: "use"))
    await gate.waitUntilWaiting()
    let committed = await model.sendInlineChoiceNow(itemId: "ask:q")
    #expect(committed == false)

    // Uncertain write must NOT retry, must keep row held & locked, must NOT decrement badge
    #expect(model.inlinePhases["ask:q"]?.isUncertain == true)
    #expect(model.badge == 1)
    #expect(model.sections.flatMap(\.items).map(\.id) == ["ask:q"])
    #expect(model.error != nil)
    #expect(transport.requests.filter { $0.method == "POST" }.count == 1)
    // Subsequent choose/send attempts while uncertain are refused
    #expect(model.chooseInlineOption(itemId: "ask:q", optionId: "hold") == false)
    #expect(await model.sendInlineChoiceNow(itemId: "ask:q") == false)
    #expect(transport.requests.filter { $0.method == "POST" }.count == 1)
  }

  @Test func sensitivePasskeyOneUseAndActionAsksRouteToFullContext() throws {
    let base: F.Object = [
      "question": "Approve?",
      "role": "decide",
      "options": [["id": "yes", "label": "Approve"], ["id": "no", "label": "Decline"]],
    ]
    let normal = try F.decode(CommentAsk.self, base)
    #expect(normal.isEligibleForInlineChoice)

    // Passkey confirmation
    var passkey = base
    passkey["confirm"] = "passkey"
    #expect(!(try F.decode(CommentAsk.self, passkey)).isEligibleForInlineChoice)

    // Irreversible one-use choice
    var irreversible = base
    irreversible["irreversible"] = true
    #expect(!(try F.decode(CommentAsk.self, irreversible)).isEligibleForInlineChoice)

    // Special system shape
    var shaped = base
    shaped["shape"] = "memory_review"
    #expect(!(try F.decode(CommentAsk.self, shaped)).isEligibleForInlineChoice)

    // Option with server action
    var actionOption = base
    actionOption["options"] = [["id": "yes", "label": "Grant", "action": "grant_access"]]
    #expect(!(try F.decode(CommentAsk.self, actionOption)).isEligibleForInlineChoice)

    // Reserved immediate option ID
    var reserved = base
    reserved["options"] = [["id": "confirm_folder_move_123", "label": "Move"]]
    #expect(!(try F.decode(CommentAsk.self, reserved)).isEligibleForInlineChoice)

    // Connector approval / memory proposal
    var connector = base
    connector["connectorApproval"] = ["tool": "gmail"]
    #expect(!(try F.decode(CommentAsk.self, connector)).isEligibleForInlineChoice)

    var memory = base
    memory["memoryProposal"] = ["fact": "prefers dark"]
    #expect(!(try F.decode(CommentAsk.self, memory)).isEligibleForInlineChoice)

    // Non-decider (weigh-in only)
    var weigh = base
    weigh["role"] = "weigh"
    #expect(!(try F.decode(CommentAsk.self, weigh)).isEligibleForInlineChoice)
  }

  // MARK: - Needs you vs Updates Separation & Mark all read

  @Test func markAllReadAffectsUpdatesOnlyAndRollsBackOnFailure() async throws {
    let model = InboxSearchModel(
      client: try await StudioAPITests().client(transport),
      account: "me",
      badge: 3,
      unreadUpdates: 4
    )
    model.filters.select(.updates)
    transport.respond(
      to: "/api/v1/inbox/search",
      with: .init(json: F.page([F.item("m1", kind: "mention"), F.item("r1", kind: "reply")]))
    )
    await model.load()

    // Failed Mark all read rolls back unreadUpdates and surfaces visible error
    transport.respond(to: "/api/v1/me/inbox/read-all", with: .init(json: [:], statusCode: 500))
    await model.markAllUpdatesRead()
    #expect(model.unreadUpdates == 4)
    #expect(model.badge == 3)
    #expect(model.error != nil)

    // Successful Mark all read clears Updates unread ONLY; Needs you badge stays 3
    transport.respond(to: "/api/v1/me/inbox/read-all", with: .init(json: ["ok": true]))
    await model.markAllUpdatesRead()
    #expect(model.unreadUpdates == 0)
    #expect(model.badge == 3)
    #expect(model.notice == "Marked all read")
    #expect(transport.requests.last?.url.path == "/api/v1/me/inbox/read-all")
    #expect(transport.requests.last?.method == "POST")
  }

  // MARK: - Sorting, Page Grouping, Saved Search Rename & Delete

  @Test func sortOrdersAndPageGrouping() throws {
    #expect(InboxFilters.Order.allCases == [.newest, .oldest, .priority, .unread])
    #expect(InboxFilters.Group.allCases == [.none, .project, .agent, .page])

    func onPage(_ id: String, _ pageId: String, _ title: String) -> F.Object {
      var item = F.item(id)
      item["artifact"] = ["id": pageId, "title": title]
      return item
    }
    let rows = try [
      onPage("a", "memo", "Q4 Board Memo"),
      onPage("b", "deck", "Q4 Deck"),
      onPage("c", "memo", "Q4 Board Memo"),
    ].map { try F.decode(InboxItem.self, $0) }
    var filters = InboxFilters()
    filters.group = .page
    let sections = filters.sections(rows)
    #expect(sections.map(\.id) == ["memo", "deck"])
    #expect(sections.map(\.title) == ["Q4 Board Memo", "Q4 Deck"])
    #expect(sections[0].items.map(\.id) == ["ask:a", "ask:c"])
    #expect(sections[1].items.map(\.id) == ["ask:b"])
  }

  @Test func savedSearchRenameAndDeleteWithRollbackOnError() async throws {
    let suite = "slice2-saved-" + UUID().uuidString
    let prefs = try #require(UserDefaults(suiteName: suite))
    defer { prefs.removePersistentDomain(forName: suite) }
    let model = InboxSearchModel(
      client: try await StudioAPITests().client(transport),
      account: "me",
      preferences: prefs
    )
    let row: F.Object = [
      "id": "s1", "name": "Board approvals", "query": "folder:board type:ask",
      "updatedAt": F.instant,
    ]
    transport.enqueue(.init(json: ["filters": [row]]))
    await model.loadSaved()
    let target = try #require(model.saved.first)

    // Failed rename preserves original name and reports error
    transport.enqueue(.init(json: [:], statusCode: 500))
    #expect(await model.renameSaved(target, to: "Renamed") == false)
    #expect(model.saved.first?.name == "Board approvals")
    #expect(model.saveError != nil)

    // Successful rename updates name and preserves query
    let renamed: F.Object = [
      "id": "s1", "name": "Q4 approvals", "query": "folder:board type:ask",
      "updatedAt": "2026-12-21T12:00:00Z",
    ]
    transport.enqueue(.init(json: renamed))
    #expect(await model.renameSaved(target, to: "Q4 approvals") == true)
    #expect(model.saved.first?.name == "Q4 approvals")
    #expect(model.saved.first?.query == "folder:board type:ask")
    #expect(transport.requests.last?.method == "PATCH")
    #expect(transport.requests.last?.url.path == "/api/v1/me/inbox/filters/s1")

    let updated = try #require(model.saved.first)
    // Failed delete rolls back with error feedback
    transport.enqueue(.init(json: [:], statusCode: 403))
    #expect(await model.deleteSaved(updated) == false)
    #expect(model.saved.count == 1)
    #expect(model.saveError != nil)

    // Confirmed delete succeeds
    transport.enqueue(.init(json: [:], statusCode: 204))
    #expect(await model.deleteSaved(updated) == true)
    #expect(model.saved.isEmpty)
    #expect(transport.requests.last?.method == "DELETE")
    #expect(transport.requests.last?.url.path == "/api/v1/me/inbox/filters/s1")
  }

  // MARK: - is:decided / is:changed Search & 250ms Debounce

  @Test func decisionHistorySearchUses250msDebounceAndCancelsStaleWork() async throws {
    let gate = TickGate()
    let model = InboxSearchModel(
      client: try await StudioAPITests().client(transport),
      account: "me",
      sleepTick: { try await gate.wait($0) }
    )
    transport.enqueue(.init(json: F.page([F.item("open")])))
    await model.load()

    // Typing `is:decided` triggers a 250ms debounce tick
    model.filters.search("is:decided")
    let staleTask = Task { await model.load(debounce: true) }
    await gate.waitUntilWaiting()
    #expect(await gate.durations() == [.milliseconds(250)])

    // Cancel stale search before debounce completes and start `is:changed`
    staleTask.cancel()
    await staleTask.value
    #expect(transport.requests.count == 1)

    var changedRow = F.item("changed")
    changedRow["decision"] = [
      "threadId": "t-c", "commentId": "c", "status": "decided",
      "question": "When to ship?", "answer": "Friday", "decidedByMe": true,
      "changed": true, "was": ["label": "Thursday"],
    ] as F.Object
    transport.enqueue(.init(json: F.page([changedRow])))
    model.filters.search("is:changed")
    let liveTask = Task { await model.load(debounce: true) }
    await gate.waitUntilWaiting()
    await gate.step()
    await liveTask.value

    #expect(model.filters.history)
    #expect(transport.requests.last?.parameters["scope"] == "all")
    #expect(transport.requests.last?.parameters["q"] == "is:changed")
    #expect(model.sections.first?.title == "All Inbox")
    #expect(model.sections.first?.items.first?.decision?.changed == true)
  }

  // MARK: - Library Page Label, Mine Scope & Root Pinned

  @Test func libraryPageLabelMineScopeAndRootPinned() async throws {
    #expect(Presentation.formatLabel("html") == "Page")
    #expect(LibraryFormat.html.label == "Page")
    #expect(LibraryFilters.Scope.allCases.map(\.rawValue) == ["All", "Mine", "Shared with me", "Archived"])

    let client = try await StudioAPITests().client(transport)
    let model = LibraryModel(source: client)
    var pinnedMemo = F.artifact("memo", "html", title: "Board Memo")
    pinnedMemo["pinned"] = true
    var other = F.artifact("deck", "slides", title: "Deck")
    other["pinned"] = false
    transport.respond(to: "/api/v1/artifacts", with: .init(json: F.list([pinnedMemo, other])))
    transport.respond(to: "/api/v1/folders", with: .init(json: ["items": []]))
    await model.load()
    #expect(model.rootPinned.map(\.id) == ["memo"])

    // Filtering hides root Pinned; Mine scope sends owner=me
    model.filters.scope = .mine
    #expect(model.rootPinned.isEmpty)
    transport.respond(to: "/api/v1/artifacts", with: .init(json: F.list([pinnedMemo])))
    await model.search()
    #expect(transport.requests.last?.parameters["owner"] == "me")
    #expect(transport.requests.last?.parameters["audience"] == nil)

    // loadPinned fetches ?pinned=true when library.pins is enabled
    model.clearFilters()
    await model.loadPinned(enabled: true)
    #expect(transport.requests.last?.parameters["pinned"] == "true")
    #expect(model.rootPinned.map(\.id) == ["memo"])
  }

  // MARK: - Agents Search & Never Invent Online Status

  @Test func agentsSearchPreservesProjectGroupsAndNeverInventsOnlineStatus() async throws {
    let client = try await StudioAPITests().client(transport)
    let model = AgentsModel(client: client, features: StudioFeatures(flags: F.flags))
    let liveDesign: F.Object = [
      "id": "a1", "name": "session-1", "role": "Design", "namespace": "acme/platform",
      "kind": "codex", "product": "Codex", "machineLabel": "studio-mac",
      "state": "live", "running": true, "updatedAt": F.instant, "statusLabel": "Checking chart",
    ]
    let awayAnalyst: F.Object = [
      "id": "a2", "name": "Analyst", "namespace": "acme/finance",
      "kind": "cursor", "product": "Cursor", "machineLabel": "",
      "state": "away", "running": false, "updatedAt": F.instant, "statusLabel": "Idle",
    ]
    let queuedWorker: F.Object = [
      "id": "a3", "name": "Queued", "namespace": "acme/finance",
      "kind": "claude-code", "product": "Claude Code", "machineLabel": "fin-air",
      "state": "queued", "running": true, "updatedAt": F.instant,
    ]
    transport.respond(to: "/api/v1/bus/agents", with: .init(json: ["live": true, "agents": [liveDesign, awayAnalyst, queuedWorker]]))
    transport.respond(to: "/api/v1/folder-project-links", with: .init(json: ["items": []]))
    transport.respond(to: "/api/v1/inbox/search", with: .init(json: F.page([])))
    transport.respond(to: "/api/v1/artifacts", with: .init(json: F.list([])))

    await model.refresh()
    #expect(model.groups.count == 2)
    #expect(model.filteredGroups.count == 2)

    // Never invent online status for away or queued agents
    let financeCards = try #require(model.groups.last?.cards)
    #expect(financeCards.allSatisfy { !$0.agent.online })
    #expect(financeCards[0].agent.machine == nil) // Hidden/empty machine omitted cleanly

    // Search by machine matches only Design in acme/platform
    model.query = "studio-mac"
    #expect(model.filteredGroups.map(\.id) == ["acme/platform"])
    #expect(model.filteredGroups.first?.cards.map(\.id) == ["a1"])

    // Search by project namespace keeps the whole project group
    model.query = "finance"
    #expect(model.filteredGroups.map(\.id) == ["acme/finance"])
    #expect(model.filteredGroups.first?.cards.count == 2)

    // Search with no match returns empty; clearing restores all groups
    model.query = "Noah"
    #expect(model.filteredGroups.isEmpty)
    model.query = ""
    #expect(model.filteredGroups.count == 2)

    // Failed roster check marks unavailable, preserves last known groups, never claims online
    transport.respond(to: "/api/v1/bus/agents", with: .init(json: ["live": false, "agents": []]))
    await model.refresh()
    #expect(model.unavailable)
    #expect(model.lastSeen != nil)
    #expect(model.groups.count == 2)
  }

  // MARK: - Review Hardening Regression Tests

  /// Mirrors URLSession's cancellation sensitivity: throws CancellationError if the
  /// calling Task was cancelled before dispatching the request.
  private final class CancellationCheckingTransport: HTTPTransport, Sendable {
    let base = MockHTTPTransport()
    private let posted = AsyncStream<Void>.makeStream()

    func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
      try Task.checkCancellation()
      let result = try await base.send(request)
      if request.httpMethod == "POST" {
        posted.continuation.yield()
      }
      return result
    }

    func waitForPost() async {
      for await _ in posted.stream { return }
    }
  }

  @Test func inlineGraceNaturalExpiryCommitsWithoutSelfCancellation() async throws {
    let gate = TickGate()
    let checked = CancellationCheckingTransport()
    let store = InMemoryCredentialStore()
    let workspace = try WorkspaceAddress(raw: "https://triage.example.com")
    try await store.save(interactiveCredential(for: workspace), for: workspace.origin)
    let client = APIClient(workspace: workspace, credentialStore: store, transport: checked)
    let model = InboxSearchModel(
      client: client,
      account: "me",
      badge: 2,
      sleepTick: { try await gate.wait($0) }
    )
    checked.base.enqueue(.init(json: F.page([F.item("q"), F.item("other")], total: 2)))
    checked.base.enqueue(.init(json: ["ok": true]))
    await model.load()
    model.registerInlineAsk(eligibleAskRef(), for: "ask:q")

    #expect(model.chooseInlineOption(itemId: "ask:q", optionId: "use"))
    // Step all 5 seconds of the grace period to trigger natural timer expiry
    for _ in 0..<5 {
      await gate.waitUntilWaiting()
      await gate.step()
    }
    await checked.waitForPost()
    // Yield until MainActor finishes post-await state updates
    while model.inlinePhases["ask:q"] != nil {
      await Task.yield()
    }
    #expect(model.inlinePhases["ask:q"] == nil)
    #expect(model.badge == 1)
    #expect(model.notice == "Answer recorded")
    #expect(model.error == nil)
    #expect(model.sections.flatMap(\.items).map(\.id) == ["ask:other"])
    #expect(checked.base.requests.filter { $0.method == "POST" }.count == 1)
  }

  @Test func inlineGrace409ConflictPreservesErrorBannerAfterReload() async throws {
    let gate = TickGate()
    let model = InboxSearchModel(
      client: try await StudioAPITests().client(transport),
      account: "me",
      badge: 1,
      sleepTick: { try await gate.wait($0) }
    )
    transport.enqueue(.init(json: F.page([F.item("q")], total: 1)))
    transport.enqueue(.init(json: [:], statusCode: 409))
    transport.enqueue(.init(json: F.page([], total: 0)))
    await model.load()
    model.registerInlineAsk(eligibleAskRef(), for: "ask:q")

    #expect(model.chooseInlineOption(itemId: "ask:q", optionId: "use"))
    await gate.waitUntilWaiting()
    let committed = await model.sendInlineChoiceNow(itemId: "ask:q")
    #expect(committed == false)
    #expect(model.inlinePhases["ask:q"] == nil)
    #expect(model.sections.isEmpty)
    #expect(model.error == "This ask was answered elsewhere. Your choice was not sent.")
  }

  @Test func performDoneDecrementsUnreadUpdatesWithoutTouchingNeedsYouBadge() async throws {
    let model = InboxSearchModel(
      client: try await StudioAPITests().client(transport),
      account: "me",
      badge: 2,
      unreadUpdates: 3
    )
    model.filters.select(.updates)
    transport.respond(to: "/api/v1/inbox/search", with: .init(json: F.page([F.item("m1", kind: "mention")])))
    transport.respond(to: "/api/v1/me/inbox/bulk", with: .init(json: ["ok": true, "action": "done", "updated": 1, "skipped": 0]))
    await model.load()
    let mention = try #require(model.sections.flatMap(\.items).first)

    await model.perform(.done, on: mention)
    #expect(model.unreadUpdates == 2)
    #expect(model.badge == 2)
    #expect(model.notice == "Marked done")
  }

  @Test func folderScopedMineRoutesToArtifactsEndpointNotStrictChildren() async throws {
    let folder = Folder(id: "f-board", name: "Q4 Board", createdAt: F.instant, updatedAt: F.instant)
    let model = LibraryModel(source: try await StudioAPITests().client(transport), folder: folder)
    model.filters.scope = .mine
    transport.enqueue(.init(json: F.list([F.artifact("mine-doc", "doc", title: "My Memo")])))
    await model.load()
    let req = try #require(transport.requests.first)
    #expect(req.url.path == "/api/v1/artifacts")
    #expect(req.parameters["folderId"] == "f-board")
    #expect(req.parameters["owner"] == "me")
    #expect(model.recent.map(\.id) == ["mine-doc"])
  }

  @Test func nullWireApprovalFieldsStayEligibleWhilePrimitiveAndObjectFieldsBlockInline() throws {
    let base: F.Object = [
      "question": "Ship now?",
      "role": "decide",
      "options": [["id": "yes", "label": "Yes"]],
    ]
    var withNulls = base
    withNulls["connectorApproval"] = NSNull()
    withNulls["memoryProposal"] = NSNull()
    #expect((try F.decode(CommentAsk.self, withNulls)).isEligibleForInlineChoice)

    var withBool = base
    withBool["connectorApproval"] = true
    #expect(!(try F.decode(CommentAsk.self, withBool)).isEligibleForInlineChoice)

    var withString = base
    withString["memoryProposal"] = "proposal-id"
    #expect(!(try F.decode(CommentAsk.self, withString)).isEligibleForInlineChoice)
  }

  @Test func legacyInboxModelGatesInlineAnswerOnEligibility() async throws {
    let client = try await StudioAPITests().client(transport)
    let model = InboxModel(source: client)
    let passkeyItem: F.Object = [
      "id": "ask:pk", "level": "needs_you", "kind": "ask",
      "artifact": ["id": "memo", "title": "Memo"],
      "actor": ["kind": "agent", "name": "Product"],
      "text": "Confirm passkey?", "href": "/a/memo?thread=t-pk",
      "createdAt": F.instant, "readAt": NSNull(),
    ]
    let inboxPayload: F.Object = [
      "needsYou": [passkeyItem], "later": [], "updates": [], "cursor": NSNull(),
      "counts": ["needsYou": 1, "unreadUpdates": 0],
    ]
    let commentsPayload: F.Object = [
      "open": 1, "truncated": false,
      "threads": [[
        "id": "t-pk", "status": "open", "createdAt": F.instant,
        "comments": [[
          "id": "pk", "body": "Confirm passkey?", "createdAt": F.instant,
          "author": ["kind": "agent", "name": "Product"],
          "ask": [
            "question": "Confirm passkey?", "role": "decide", "confirm": "passkey",
            "options": [["id": "yes", "label": "Approve"]],
          ],
        ]],
      ]],
    ]
    transport.respond(to: "/api/v1/me/inbox", with: .init(json: inboxPayload))
    transport.respond(to: "/api/v1/artifacts/memo/comments", with: .init(json: commentsPayload))

    await model.load()
    #expect(!model.canAnswerInline(itemId: "ask:pk"))
    model.pick(itemId: "ask:pk", optionId: "yes")
    #expect(await model.sendAnswer(itemId: "ask:pk") == false)
    #expect(transport.requests.filter { $0.method == "POST" }.isEmpty)
  }

  @Test func refreshIncrementsLoadedRevisionOnlyAfterSuccessAndRehydrates() async throws {
    let gate = TickGate()
    let model = InboxSearchModel(
      client: try await StudioAPITests().client(transport),
      account: "me",
      badge: 2,
      sleepTick: { try await gate.wait($0) }
    )
    transport.enqueue(.init(json: F.page([F.item("q"), F.item("old")], total: 2)))
    await model.load()
    #expect(model.loadedRevision == 1)

    let openCommentsQ: F.Object = [
      "open": 1, "truncated": false,
      "threads": [[
        "id": "t-q", "status": "open", "createdAt": F.instant,
        "comments": [[
          "id": "q", "body": "Ship?", "createdAt": F.instant,
          "author": ["kind": "agent", "name": "Design"],
          "ask": ["question": "Ship?", "role": "decide", "options": [["id": "yes", "label": "Yes"]]],
        ]],
      ]],
    ]
    let openCommentsOld: F.Object = [
      "open": 1, "truncated": false,
      "threads": [[
        "id": "t-old", "status": "open", "createdAt": F.instant,
        "comments": [[
          "id": "old", "body": "Old?", "createdAt": F.instant,
          "author": ["kind": "agent", "name": "Design"],
          "ask": ["question": "Old?", "role": "decide", "options": [["id": "yes", "label": "Yes"]]],
        ]],
      ]],
    ]
    transport.respond(to: "/api/v1/artifacts/p-q/comments", with: .init(json: openCommentsQ))
    transport.respond(to: "/api/v1/artifacts/p-old/comments", with: .init(json: openCommentsOld))

    for item in model.sections.flatMap(\.items) {
      await model.loadInlineAsk(for: item)
    }
    #expect(model.inlineAsks["ask:q"] != nil)
    #expect(model.inlineAsks["ask:old"] != nil)
    let commentCallsAfterInitialHydration = transport.requests.filter { $0.url.path.hasSuffix("/comments") }.count

    // Typing a debounced search query that cancels before firing must NOT bump loadedRevision
    // or trigger comment refetches for currently visible rows.
    model.filters.search("ship")
    let debounced = Task { await model.load(debounce: true) }
    await gate.waitUntilWaiting()
    #expect(model.loadedRevision == 1)
    debounced.cancel()
    await debounced.value
    #expect(model.loadedRevision == 1)
    model.filters.search("")

    // A failed refresh must NOT bump loadedRevision either.
    transport.enqueue(.init(json: [:], statusCode: 503))
    await model.load()
    #expect(model.loadedRevision == 1)
    let cachedQ = try #require(model.sections.flatMap(\.items).first { $0.id == "ask:q" })
    await model.loadInlineAsk(for: cachedQ)
    #expect(transport.requests.filter { $0.url.path.hasSuffix("/comments") }.count == commentCallsAfterInitialHydration)

    // Pull-to-refresh removes ask:old and updates ask:q to answered on the server.
    let answeredCommentsQ: F.Object = [
      "open": 1, "truncated": false,
      "threads": [[
        "id": "t-q", "status": "open", "createdAt": F.instant,
        "comments": [[
          "id": "q", "body": "Ship?", "createdAt": F.instant,
          "author": ["kind": "agent", "name": "Design"],
          "ask": [
            "question": "Ship?", "role": "decide", "options": [["id": "yes", "label": "Yes"]],
            "answer": ["optionId": "yes", "by": ["kind": "user", "name": "Leo"], "at": F.instant],
          ],
        ]],
      ]],
    ]
    transport.respond(to: "/api/v1/artifacts/p-q/comments", with: .init(json: answeredCommentsQ))
    transport.enqueue(.init(json: F.page([F.item("q")], total: 1)))
    await model.load()

    #expect(model.loadedRevision == 2)
    #expect(model.inlineAsks["ask:old"] == nil)

    // Re-hydrating after loadedRevision bump fetches fresh state and clears the answered ask.
    let refreshedQ = try #require(model.sections.flatMap(\.items).first)
    await model.loadInlineAsk(for: refreshedQ)
    #expect(model.inlineAsks["ask:q"] == nil)
  }

  @Test func cancelPendingGraceChoicesCancelsGraceWithoutClearingUncertain() async throws {
    let gate = TickGate()
    let model = InboxSearchModel(
      client: try await StudioAPITests().client(transport),
      account: "me",
      badge: 2,
      sleepTick: { try await gate.wait($0) }
    )
    transport.enqueue(.init(json: F.page([F.item("q"), F.item("u")], total: 2)))
    transport.enqueue(.init(json: [:], statusCode: 503))
    await model.load()
    model.registerInlineAsk(eligibleAskRef(itemId: "ask:q", artifactId: "p-q", threadId: "t-q", commentId: "q"), for: "ask:q")
    model.registerInlineAsk(eligibleAskRef(itemId: "ask:u", artifactId: "p-u", threadId: "t-u", commentId: "u"), for: "ask:u")

    // Put ask:u into .uncertain via failed send
    #expect(model.chooseInlineOption(itemId: "ask:u", optionId: "use"))
    await gate.waitUntilWaiting()
    _ = await model.sendInlineChoiceNow(itemId: "ask:u")
    #expect(model.inlinePhases["ask:u"]?.isUncertain == true)

    // Put ask:q into .grace
    #expect(model.chooseInlineOption(itemId: "ask:q", optionId: "use"))
    await gate.waitUntilWaiting()
    #expect(model.inlinePhases["ask:q"]?.isGrace == true)

    model.cancelPendingGraceChoices()
    #expect(model.inlinePhases["ask:q"] == nil)
    #expect(model.inlinePhases["ask:u"]?.isUncertain == true)
  }
}
