import OpenArtifactsCore
import PDFKit
import SwiftUI
import WebKit
import XCTest
@testable import OpenArtifacts

@MainActor
final class ActionSurfaceTests: XCTestCase {
  private struct Session {
    let routes: ActionRoutes
    let client: APIClient
    let workspace: ReaderWorkspace
    let env: StudioEnvironment
    let model: ReaderModel
  }

  private func session(_ tab: OATab = .library) async throws -> Session {
    let address = try WorkspaceAddress(raw: "https://studio.example.com")
    let store = InMemoryCredentialStore()
    let routes = ActionRoutes()
    var credential = OAuthCredential(accessToken: "simulator")
    let cookie = try JSONSerialization.data(withJSONObject: [
      "origin": address.origin, "value": "simulator",
      "expiresAt": Date.now.addingTimeInterval(3600).timeIntervalSinceReferenceDate,
    ])
    credential.webSession = try JSONDecoder().decode(WorkspaceSession.self, from: cookie)
    try await store.save(credential, for: address.origin)
    let client = APIClient(workspace: address, credentialStore: store, transport: routes, boundSession: credential.webSession)
    let workspace = try await ReaderWorkspace.connect(client)
    let env = StudioEnvironment(source: client, workspaceLabel: "Acme", workspaceOrigin: address.origin,
                                thumbnailLoader: ThumbnailLoader(client: client))
    env.workspace = workspace
    env.triage = try XCTUnwrap(NativeTriage(client: client, origin: address.origin, me: workspace.me))
    env.tab = tab
    env.inboxBadge = workspace.me.inbox?.needsYou ?? 0
    let model = ReaderModel(artifactId: "memo", title: "", version: 0, source: client)
    model.attach(workspace)
    await model.load()
    XCTAssertNotNil(model.source, model.sourceError ?? "")
    XCTAssertEqual(model.version, 4)
    XCTAssertEqual(model.commentCount, 3)
    return Session(routes: routes, client: client, workspace: workspace, env: env, model: model)
  }

  private func reader(_ s: Session, flow: ReaderActionSession? = nil,
                      conversation: ReaderConversation? = nil) -> some View {
    NavigationStack {
      ReaderSurface(session: conversation ?? ReaderConversation(s.model), selection: ReaderSelection(),
                    backTitle: "Library", flow: flow) { _ in
        ArtifactWebView(source: .html(ReaderExample.html(ReaderExample.document, inset: s.model.earlier ? 16 : 20)),
                        workspaceOrigin: s.env.workspaceOrigin).ignoresSafeArea(edges: .bottom)
      }
    }
  }

  private func capture(_ state: String, _ s: Session, _ flow: ReaderActionSession? = nil,
                       conversation: ReaderConversation? = nil) async throws {
    try await studioCapture("m3-" + state, env: s.env, view: reader(s, flow: flow, conversation: conversation),
                            ready: { window in state == "uncached" || ReaderExample.ready(window) })
  }

  func testActionsAndVersions() async throws {
    let s = try await session()
    let actions = try XCTUnwrap(s.model.actions)
    XCTAssertTrue(actions.canShare && actions.canPin && actions.canMove && actions.canTrash && actions.canExport(4))
    let flow = ReaderActionSession(actions: actions, step: .menu)
    try await capture("actions", s, flow)
    await actions.togglePin()
    XCTAssertTrue(actions.pinned)
    try await capture("pinned", s, flow)
    s.routes.viewer = true
    try await actions.refresh()
    XCTAssertFalse(actions.canShare || actions.canPin || actions.canMove || actions.canTrash || actions.canRelink)
    try await capture("limited", s, flow)
    s.routes.viewer = false
    try await actions.refresh()
    flow.step = .versions
    await actions.loadHistory(restart: true)
    XCTAssertEqual(actions.versions.map(\.version), [4, 3, 2, 1])
    try await capture("versions", s, flow)
    await s.model.display(3)
    XCTAssertTrue(s.model.earlier)
    try await capture("older", s)
    try await capture("history-earlier", s, flow)
    await s.model.display(nil)
    XCTAssertEqual(s.model.version, 4)
    flow.step = .trash
    try await capture("trash", s, flow)
  }

  func testLongTitleAndEmptyDestinations() async throws {
    let s = try await session()
    s.routes.emptyWorkspace = true
    await s.model.load()
    let actions = try XCTUnwrap(s.model.actions)
    XCTAssertEqual(actions.pageNoun, "page")
    XCTAssertEqual(s.model.title, actions.page?.title)
    let flow = ReaderActionSession(actions: actions, step: .menu)
    try await capture("long-title", s, flow)

    flow.step = .access
    await flow.access.load()
    XCTAssertTrue(flow.access.canInvite && flow.access.grants.isEmpty)
    try await capture("access-empty", s, flow)
    flow.step = .move
    await flow.move.load()
    XCTAssertTrue(flow.move.options.isEmpty)
    XCTAssertFalse(flow.move.canMove(at: Date()))
    try await capture("move-empty", s, flow)

    flow.step = .agent
    await actions.loadAgents(version: 4)
    XCTAssertNil(actions.linked)
    XCTAssertNil(actions.publisher(4))
    try await capture("unlinked", s, flow)
    flow.relinking = true
    XCTAssertEqual(actions.agents.count, 1)
    XCTAssertFalse(actions.agents.contains(where: \.reachable))
    try await capture("no-agents", s, flow)
  }

  func testFailedSwitchAndLossOfAccess() async throws {
    let s = try await session()
    let previous = s.model.source
    await s.model.remember(document: "<h2>Q4 Board Memo</h2>", displayed: 4)
    XCTAssertEqual(s.workspace.saved.count, 1)
    s.routes.currentVersion = 5
    s.routes.failingVersion = 5
    await s.model.display(nil)
    XCTAssertEqual(s.model.versionError, "Couldn’t load v5. Still showing v4.")
    XCTAssertEqual(s.model.source, previous)
    XCTAssertEqual(s.model.version, 4)
    try await capture("switch-failure", s)
    s.routes.failingVersion = nil
    await s.model.retryVersion()
    XCTAssertEqual(s.model.version, 5)
    XCTAssertNil(s.model.versionError)
    s.routes.revoked = true
    await s.model.load()
    XCTAssertTrue(s.model.accessLost)
    XCTAssertNil(s.model.source)
    XCTAssertTrue(s.model.title.isEmpty)
    XCTAssertTrue(s.workspace.saved.isEmpty)
    try await studioCapture("m3-revoked", env: s.env, view: reader(s))
  }

  func testPartialAccessConfirmation() async throws {
    let s = try await session()
    let flow = ReaderActionSession(actions: try XCTUnwrap(s.model.actions), step: .access)
    let access = flow.access
    await access.load()
    access.stage("alex@example.com", role: .commenter)
    access.stage("sam@example.com", role: .viewer)
    let saved = await access.save()
    XCTAssertFalse(saved)
    XCTAssertEqual(access.pending, ["sam@example.com": .viewer])
    XCTAssertEqual(access.failed, ["sam@example.com"])
    XCTAssertEqual(access.error, "Some changes weren’t saved.")
    try await capture("partial", s, flow)
  }

  func testAccessFilingAndAgent() async throws {
    let s = try await session()
    let actions = try XCTUnwrap(s.model.actions)
    let flow = ReaderActionSession(actions: actions, step: .access)
    let access = flow.access
    await access.load()
    XCTAssertEqual(access.grants.first?.name, "Maya Chen")
    access.visibility = .restricted
    try await capture("access", s, flow)
    access.email = "alex@example.com"
    try await studioCapture("m3-invite", env: s.env, view: reader(s).oaSheet(isPresented: .constant(true), triage: true) {
      ReaderAccessSheet(access: access, copy: {}, cancel: {}, saved: {}, inviting: true)
    }, ready: ReaderExample.ready)
    let success = await access.save()
    XCTAssertFalse(success)
    XCTAssertTrue(access.canSave)
    XCTAssertEqual(access.error, "Couldn’t save access. No permissions changed. Try again.")
    try await capture("accesserr", s, flow)
    flow.step = .move
    await flow.move.load()
    let finance = try XCTUnwrap(flow.move.options.first { $0.id == "finance" })
    await flow.move.select(finance)
    XCTAssertTrue(flow.move.canMove(at: Date()))
    XCTAssertEqual(flow.move.lines.count, 1)
    try await capture("move", s, flow)
    flow.step = .agent
    await actions.loadAgents(version: 4)
    XCTAssertEqual(actions.linked?.name, "Product")
    XCTAssertEqual(actions.publisher(4)?.name, "Product")
    XCTAssertEqual(actions.agents.filter(\.reachable).count, 2)
    try await capture("linked", s, flow)
    s.routes.linkedToDesign = true
    try await actions.refresh()
    XCTAssertEqual(actions.linked?.name, "Design")
    XCTAssertEqual(actions.publisher(4)?.name, "Product")
    try await studioCapture("m3-relink", env: s.env, view: reader(s).oaSheet(isPresented: .constant(true), triage: true) {
      ReaderAgentSheet(actions: actions, displayed: 4, choosing: .constant(true), close: {}, key: "product")
    }, ready: ReaderExample.ready)
  }

  func testLocalPDFAndSystemHandoff() async throws {
    let s = try await session()
    let page = try await ReaderExample.load(ReaderExample.document)
    let picture = try await page.takeSnapshot(configuration: nil)
    s.routes.pdf = try CaptureMedia.scan(pages: 3) { _ in picture }.data
    let actions = try XCTUnwrap(s.model.actions)
    let bytes = try await actions.export(version: 4)
    XCTAssertThrowsError(try ExportedDocument(Data(), name: "broken.pdf"))
    let file = try ExportedDocument(bytes, name: "Q4 Board Memo.pdf")
    XCTAssertEqual(file.pages, 3)
    XCTAssertTrue(file.url.isFileURL)
    XCTAssertEqual(try Data(contentsOf: file.url), bytes)
    let flow = ReaderActionSession(actions: actions, step: .pdf)
    try await capture("pdf", s, flow)
    // The remote activity service draws in its own window. PreviewTests
    // captures it through XCUIScreen, including the actual share destinations.
  }

  func testQueueAndConflict() async throws {
    let s = try await session()
    let conversation = ReaderConversation(s.model)
    conversation.begin(thread: "renewal")
    conversation.draft = CommentDraft("@Design Please update the chart.")
    await conversation.send()
    let reply = try XCTUnwrap(s.model.pending.first)
    XCTAssertEqual(reply.state, .waiting)
    XCTAssertEqual(reply.threadID, "renewal")
    try await capture("queued", s, conversation: conversation)
    await conversation.edit(reply)
    XCTAssertTrue(s.model.pending.isEmpty)
    XCTAssertEqual(conversation.draft.text, "@Design Please update the chart.")
    let question = try XCTUnwrap(s.model.openAsksForYou.first)
    let answered = await s.model.answer(question, optionId: "use")
    XCTAssertFalse(answered)
    XCTAssertEqual(s.model.pending.first?.state, .waiting)
    let decision = ReaderConversation(s.model)
    await decision.loadDirectory("")
    decision.sheet = .decision(question.id)
    try await capture("pickqueued", s, conversation: decision)
    s.routes.answered = true
    await s.workspace.reconnect()
    await s.model.loadComments()
    let conflict = try XCTUnwrap(s.model.pending.first)
    XCTAssertEqual(conflict.state, .conflict("This ask was answered elsewhere. Your choice was not sent."))
    try await capture("conflict", s, conversation: decision)
    _ = await decision.discard(conflict)
    XCTAssertTrue(s.model.pending.isEmpty)
  }

  func testReviewStaleAnchorAndMissingThread() async throws {
    let s = try await session()
    let conversation = ReaderConversation(s.model)
    let quote = try XCTUnwrap(ReaderQuote(exact: "Net retention reached 124%.", prefix: "", suffix: "", version: 4))
    conversation.begin(quote)
    conversation.draft = CommentDraft("Can we link to the source?")
    await conversation.send()
    let draft = try XCTUnwrap(s.model.pending.first)
    XCTAssertEqual(draft.state, .waiting)
    XCTAssertNil(draft.threadID)
    try await capture("pending-note", s, conversation: conversation)
    s.routes.currentVersion = 5
    await s.workspace.reconnect()
    let stale = try XCTUnwrap(s.model.pending.first)
    XCTAssertEqual(stale.state, .staleQuote)
    await conversation.edit(stale)
    XCTAssertEqual(conversation.review, .staleQuote)
    XCTAssertEqual(conversation.quote, quote)
    XCTAssertEqual(conversation.draft.text, "Can we link to the source?")
    try await capture("stale-quote", s, conversation: conversation)
    conversation.finishReselect(nil)
    XCTAssertEqual(conversation.quote, quote)
    conversation.cancel()
    conversation.begin(thread: "renewal")
    conversation.draft = CommentDraft("Please cite the appendix.")
    await conversation.send()
    s.routes.missingReplyTarget = true
    await s.workspace.reconnect()
    await s.model.loadComments()
    conversation.sheet = .comments
    let reply = try XCTUnwrap(conversation.unfiled.first)
    XCTAssertEqual(reply.state, .missingThread)
    XCTAssertEqual(conversation.unfiled.count, 1)
    try await capture("orphan", s, conversation: conversation)
    await conversation.edit(reply)
    XCTAssertEqual(conversation.review, .missingThread)
    XCTAssertTrue(s.model.pending.isEmpty)
  }

  func testSavedVersionAndIsolation() async throws {
    let s = try await session()
    let interactive = """
      <script>window.token="private-token"</script>
      <form><input value="private-field"></form>
      <a href="https://example.com/hidden-url">Link text</a>
      <aside hidden>private-panel</aside><button>private-button</button>
      <span onclick="private-handler()">Readable text</span><iframe srcdoc="private-embed"></iframe>
      <section contenteditable>private-edit</section><span style="opacity:0">private-hidden</span>
      <div style="background-image:url('data:text/plain,private-url')">Keep me</div>
      """
    let web = try await ReaderExample.load(ReaderExample.document + interactive)
    let result = try await web.evaluateJavaScript(ReadingSnapshot.body, in: nil, contentWorld: ReaderSelection.world)
    let document = try XCTUnwrap(result as? String)
    for value in ["private-", "hidden-url", "onclick", "<script", "<iframe", "<button", "<form"] {
      XCTAssertFalse(document.contains(value))
    }
    XCTAssertTrue(document.contains("Net retention reached 124%."))
    XCTAssertTrue(document.contains("Link text"))
    XCTAssertTrue(document.contains("Readable text"))
    XCTAssertTrue(document.contains("Keep me"))
    let original = try await ReaderExample.load(ReaderExample.document, inset: 16)
    let clean = try await original.evaluateJavaScript(ReadingSnapshot.body, in: nil, contentWorld: ReaderSelection.world)
    let snapshot = try XCTUnwrap(clean as? String)
    let cached = WKWebView(frame: original.frame)
    let measure = """
      Array.from(document.querySelectorAll('h2,i:last-child,h3')).flatMap(el => {
        const {x,y,width,height} = el.getBoundingClientRect();
        return [x,y,width,height].map(Math.round);
      })
      """
    let before = try await original.evaluateJavaScript(measure)
    try await ReaderExample.loadHTML(SavedReader.html(snapshot), in: cached)
    let after = try await cached.evaluateJavaScript(measure)
    let liveBounds = try XCTUnwrap(before as? [Int])
    let savedBounds = try XCTUnwrap(after as? [Int])
    XCTAssertEqual(liveBounds.count, 12)
    XCTAssertEqual(liveBounds.count, savedBounds.count)
    for (live, saved) in zip(liveBounds, savedBounds) { XCTAssertLessThanOrEqual(abs(live - saved), 1) }
    await s.model.remember(document: snapshot, displayed: 4)
    s.routes.disconnected = true
    await s.model.load()
    XCTAssertNotNil(s.model.saved)
    XCTAssertNil(s.model.source)
    try await capture("offline", s)
    await s.model.display(3)
    XCTAssertNil(s.model.saved)
    XCTAssertTrue(s.model.offline)
    XCTAssertTrue(s.model.earlier)
    try await capture("uncached", s)
    let recent = LibraryModel(source: s.client)
    try await studioCapture("m3-saved-library", env: s.env, view: LibraryView(model: recent),
                            ready: { _ in recent.offline && recent.recent.count == 1 })
    await s.workspace.forget("memo")
    XCTAssertTrue(s.workspace.saved.isEmpty)
    let library = LibraryModel(source: s.client)
    try await studioCapture("m3-unsaved-library", env: s.env, view: LibraryView(model: library),
                            ready: { _ in library.offline })
  }

  func testLoadingAndRecovery() async throws {
    let s = try await session(.inbox)
    let inbox = try XCTUnwrap(s.env.triage?.inbox)
    let gate = AsyncStream<Void>.makeStream()
    s.routes.held = gate.stream
    defer { gate.continuation.finish() }
    s.routes.feed = .loading
    try await studioCapture("m3-inload", env: s.env, view: TriageInbox(model: inbox),
                            ready: { _ in inbox.state == .loading })
    s.env.tab = .library
    let library = LibraryModel(source: s.client)
    let loading = AsyncStream<Void>.makeStream()
    s.routes.held = loading.stream
    try await studioCapture("m3-libload", env: s.env, view: LibraryView(model: library),
                            ready: { _ in library.state == .loading })
    loading.continuation.finish()
    s.routes.held = nil
    s.routes.feed = .failed
    let empty = LibraryModel(source: s.client)
    await empty.load()
    let summaries = await folderSummaries(s)
    try await studioCapture("m3-libfail", env: s.env, view: LibraryView(model: empty), received: summaries, ready: { _ in
      if case .failed = empty.state { return !empty.folders.isEmpty }
      return false
    })
    s.env.tab = .inbox
    let fresh = try XCTUnwrap(NativeTriage(client: s.client, origin: s.env.workspaceOrigin, me: s.workspace.me)?.inbox)
    await fresh.load()
    try await studioCapture("m3-infail", env: s.env, view: TriageInbox(model: fresh), ready: { _ in
      if case .failed = fresh.state { return true }
      return false
    })
    s.routes.feed = .empty
    await fresh.load()
    XCTAssertTrue(fresh.sections.isEmpty)
    s.env.inboxBadge = fresh.badge
    try await studioCapture("m3-inempty", env: s.env, view: TriageInbox(model: fresh),
                            ready: { _ in fresh.state == .loaded })
  }

  // Match the M2 Library captures. Counts arrive from the on-screen
  // folders' own requests, independently of the page list.
  private func folderSummaries(_ s: Session) async -> XCTestExpectation? {
    await s.routes.triage.expectRequests(["board", "design", "finance"].map { "/api/v1/folders/\($0)/children" })
  }

  func testCaptureAndUpload() async throws {
    let s = try await session()
    let library = LibraryModel(source: s.client)
    await library.load()
    let view = LibraryView(model: library)
    let model = try XCTUnwrap(LibraryCapture(client: s.client, me: s.workspace.me, parent: nil))
    let flow = CaptureSession(model)
    func sheet(_ name: String, _ step: CaptureSession.Step) async throws {
      flow.step = step
      let screen = view.oaSheet(isPresented: .constant(true), triage: true) {
        CaptureSheet(flow: flow, close: {}, created: { _ in }, uploaded: { _ in })
      }
      let summaries = await folderSummaries(s)
      try await studioCapture("m3-" + name, env: s.env, view: screen, received: summaries,
                              ready: { _ in library.state == .loaded })
    }
    try await sheet("create", .menu)
    flow.picking = .files
    flow.accept(Result { try CaptureFile(kind: .file, data: Data([1]), name: "Archive.zip") })
    XCTAssertNil(model.file)
    XCTAssertTrue(flow.pickerError?.contains("ZIP") == true)
    try await sheet("unsupported", .menu)
    flow.pickerError = nil
    try await sheet("camera", .camera)
    try await sheet("denied", .denied)
    try await sheet("unavailable", .unavailable)
    model.folderName = "Field notes"
    try await sheet("newfolder", .folder)
    model.folderName = "Design"
    let duplicate = await model.createFolder()
    XCTAssertNil(duplicate)
    XCTAssertNotNil(model.error)
    try await sheet("duplicate", .folder)

    let web = try await ReaderExample.load(ReaderExample.chart, height: 164)
    let picture = try await web.takeSnapshot(configuration: nil)
    let photo = try CaptureMedia.photo(XCTUnwrap(picture.pngData()), name: "Revenue chart.jpg")
    flow.accept(.success(photo))
    XCTAssertEqual(flow.step, .review)
    try await sheet("photo", .review)
    let scan = try CaptureMedia.scan(pages: 3) { _ in picture }
    XCTAssertEqual(PDFDocument(data: scan.data)?.pageCount, 3)
    flow.accept(.success(scan))
    model.name = "Board scan.pdf"
    try await sheet("scan", .review)
    let file = try ExportedDocument(scan.data, name: "Board notes.pdf")
    let selected = try await CaptureMedia.read(file.url)
    XCTAssertEqual(selected.name, "Board notes.pdf")
    // Only the active sheet should observe the change to .upload. Reusing the
    // picker session across detached windows lets a disappearing sheet start
    // the transfer and cancel it before the active sheet receives progress.
    let transfer = CaptureSession(model)
    transfer.accept(.success(selected))
    XCTAssertEqual(model.fileName, "Board notes.pdf")
    XCTAssertTrue(model.canUpload && !model.busy)
    let gate = AsyncStream<Void>.makeStream()
    s.routes.held = gate.stream
    defer { gate.continuation.finish() }
    let review = view.oaSheet(isPresented: .constant(true), triage: true) {
      CaptureSheet(flow: transfer, close: {}, created: { _ in }, uploaded: { _ in })
    }
    let loaded = await folderSummaries(s)
    try await studioCapture("m3-file", env: s.env, view: review, received: loaded,
                            ready: { _ in library.state == .loaded && transfer.step == .review },
                            following: [
      ("m3-upload", { transfer.step = .upload }, { model.progress > 0 && model.busy }),
      ("m3-uploadfail", { gate.continuation.finish() }, { transfer.step == .paused && model.error != nil }),
    ])
    s.routes.held = nil
    XCTAssertEqual(s.routes.transfers, 1)
    XCTAssertEqual(transfer.step, .paused)
    XCTAssertEqual(model.error, "Connection lost. Your file is ready to retry.")
    XCTAssertEqual(model.name, "Board notes.pdf")
    XCTAssertFalse(library.recent.contains { $0.id == "notes" })
    XCTAssertFalse(s.routes.published)
    let retried = await model.upload()
    let item = try XCTUnwrap(retried)
    XCTAssertTrue(s.routes.published)
    XCTAssertEqual(s.routes.transfers, 2)
    XCTAssertTrue(library.recordUpload(item))
    let summaries = await folderSummaries(s)
    try await studioCapture("m3-uploaded", env: s.env, view: view, received: summaries, ready: { _ in
      library.state == .loaded && library.recent.first?.id == "notes"
    })
    XCTAssertEqual(library.recent.filter { $0.id == "notes" }.count, 1)
    let board = try XCTUnwrap(library.folders.first)
    let child = LibraryModel(source: s.client, folder: board)
    await child.load()
    let parent = try XCTUnwrap(LibraryCapture(client: s.client, me: s.workspace.me, parent: board))
    await parent.prepare()
    XCTAssertEqual(parent.destination, "Library / Q4 Board")
    try await studioCapture("m3-folder-create", env: s.env, view: NavigationStack {
      LibraryBrowser(model: child, backTitle: "Library")
    }.oaSheet(isPresented: .constant(true), triage: true) {
      CaptureSheet(flow: CaptureSession(parent), close: {}, created: { _ in }, uploaded: { _ in })
    })
    await s.routes.triage.showEmptyBoard()
    await child.load()
    let reads = s.routes.folderReads
    try await studioCapture("m3-folder-empty", env: s.env, view: NavigationStack {
      LibraryBrowser(model: child, backTitle: "Library")
    }, ready: { _ in
      child.state == .loaded && child.recent.isEmpty && child.folders.isEmpty && s.routes.folderReads > reads
    })
  }
}
