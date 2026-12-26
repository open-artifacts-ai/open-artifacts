import OpenArtifactsCore
import SwiftUI

@MainActor
@Observable
final class ReaderConversation {
  enum Sheet: Equatable {
    case comments, thread(String), decision(String), compose, voice
  }

  /// Keys drafts by comment context so dismissing a sheet preserves unsaved text
  /// without leaking a reply draft into a different thread or page note.
  enum DraftKey: Hashable, Sendable {
    case page
    case textQuote(exact: String, prefix: String, suffix: String, version: Int)
    case thread(String)

    static func quote(_ quote: ReaderQuote) -> Self {
      .textQuote(exact: quote.exact, prefix: quote.prefix, suffix: quote.suffix, version: quote.version)
    }
  }

  /// Tracks the 5-second web grace period for eligible inline Ask choices.
  /// Undo cancels locally without sending; Send now or countdown expiry commits once.
  struct InlineGrace: Equatable, Sendable {
    let askId: String
    let optionId: String
    let optionLabel: String
    var remainingSeconds: Int
    var sending: Bool
  }

  struct FailedAgentUpdate: Equatable, Sendable {
    let threadID: String
    let agentKey: String
    let agentName: String
    let removed: Bool
  }

  let reader: ReaderModel
  var sheet: Sheet?
  var filter: ReaderThreadFilter = .all
  var threadID: String?
  var quote: ReaderQuote?
  var draft = CommentDraft()
  var returnTo: Sheet?
  var beforeVoice: CommentDraft?
  var scrollToReply: String?
  var highlightedThreadID: String?
  var choice: String?
  var inlineGrace: InlineGrace?
  /// Locks an inline Ask after an uncertain non-queued write failure until status is refreshed.
  var uncertainInlineAskId: String?
  var notice: String?
  var directory: [MentionTarget] = []
  var directoryError = false
  var searching = false
  var review: PendingAction.State?
  var reselecting = false
  var hasSelection = false
  var composerEditing = false
  var updatingAgentKey: String?
  var failedAgentUpdate: FailedAgentUpdate?
  var reloadingRecipients = false
  var retry = 0
  var focus = 0

  var isUpdatingRecipients: Bool { updatingAgentKey != nil }
  /// True when replying to a thread whose recipient list has not resolved yet
  /// (e.g. `loadComments()` failed or omitted that thread). Posting is blocked until resolved.
  var hasUnresolvedReplyTarget: Bool {
    guard let threadID else { return false }
    return thread(threadID) == nil
  }
  private(set) var savedDrafts: [DraftKey: CommentDraft] = [:]
  @ObservationIgnored private var inlineGraceTask: Task<Void, Never>?
  @ObservationIgnored var onInlineCommit: (() -> Void)?

  init(_ reader: ReaderModel) { self.reader = reader }

  var currentDraftKey: DraftKey {
    if let threadID { return .thread(threadID) }
    if let quote { return .quote(quote) }
    return .page
  }

  var hasUnsavedDraft: Bool {
    !draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  func savedDraft(for key: DraftKey) -> CommentDraft? {
    savedDrafts[key]
  }

  func saveDraftIfNeeded() {
    if hasUnsavedDraft {
      savedDrafts[currentDraftKey] = draft
    } else {
      savedDrafts.removeValue(forKey: currentDraftKey)
    }
  }

  func thread(_ id: String?) -> CommentThread? { reader.threads.first { $0.id == id } }

  func openComments() {
    guard let link = reader.linkedComment, let thread = link.thread(in: reader.threads) else {
      sheet = .comments
      return
    }
    applyDeepLink(commentId: link.commentId, thread: thread)
    reader.linkedComment = nil
  }

  func applyDeepLink(commentId: String?, thread: CommentThread) {
    filter = ReaderThreadFilter.resolvedFilter(current: filter, for: thread)
    highlightedThreadID = thread.id
    if ReaderThreadFilter.isOpen(thread) {
      let pendingAsks = ReaderThreadFilter.viewerPendingAsks(in: [thread])
      let matchedAsk: ReaderAskSummary? = if let commentId {
        pendingAsks.first(where: { $0.id == commentId })
      } else {
        pendingAsks.last
      }
      if let ask = matchedAsk {
        choice = nil
        sheet = .decision(ask.id)
        return
      }
    }
    sheet = .thread(thread.id)
    scrollToReply = commentId
  }

  func begin(_ quote: ReaderQuote? = nil, voice: Bool = false, thread: String? = nil) {
    if sheet == .compose || sheet == .voice {
      saveDraftIfNeeded()
    } else {
      returnTo = sheet
    }
    review = nil
    failedAgentUpdate = nil
    reader.clearError()
    threadID = thread
    self.quote = quote ?? self.thread(thread)?.anchor?.quote
    let key = currentDraftKey
    draft = savedDrafts[key] ?? CommentDraft()
    beforeVoice = nil
    composerEditing = false
    sheet = voice ? .voice : .compose
  }

  func cancel(preserveDraft: Bool = true) {
    reader.clearError()
    failedAgentUpdate = nil
    composerEditing = false
    if sheet == .voice, let beforeVoice {
      draft = beforeVoice
      self.beforeVoice = nil
      sheet = .compose
    } else {
      if preserveDraft {
        saveDraftIfNeeded()
      } else {
        savedDrafts.removeValue(forKey: currentDraftKey)
      }
      sheet = returnTo
      draft = CommentDraft()
      threadID = nil
      quote = nil
    }
  }

  func discardCurrentDraftAndClose() {
    cancel(preserveDraft: false)
  }

  func dismissSheetPreservingDraft() {
    if inlineGrace?.sending != true {
      undoInlineChoice()
    }
    if sheet == .compose || sheet == .voice {
      saveDraftIfNeeded()
    }
    reader.clearError()
    failedAgentUpdate = nil
    notice = nil
    composerEditing = false
    beforeVoice = nil
    sheet = nil
  }

  func stageInlineChoice(askId: String, optionId: String, optionLabel: String, graceSeconds: Int = 5) {
    guard inlineGrace?.sending != true, uncertainInlineAskId != askId else { return }
    inlineGraceTask?.cancel()
    inlineGraceTask = nil
    reader.clearError()
    let clamped = max(1, graceSeconds)
    inlineGrace = InlineGrace(
      askId: askId,
      optionId: optionId,
      optionLabel: optionLabel,
      remainingSeconds: clamped,
      sending: false
    )
    inlineGraceTask = Task { [weak self] in
      var remaining = clamped
      while remaining > 0 {
        do { try await Task.sleep(for: .seconds(1)) } catch { return }
        guard !Task.isCancelled else { return }
        guard let strongSelf = self,
              let current = strongSelf.inlineGrace,
              current.askId == askId,
              current.optionId == optionId,
              !current.sending else { return }
        remaining -= 1
        if remaining > 0 {
          strongSelf.inlineGrace?.remainingSeconds = remaining
        } else {
          strongSelf.inlineGraceTask = nil
          await strongSelf.commitInlineChoice(askId: askId, cancelTimer: false)
          return
        }
      }
    }
  }

  func undoInlineChoice() {
    guard inlineGrace?.sending != true else { return }
    inlineGraceTask?.cancel()
    inlineGraceTask = nil
    inlineGrace = nil
  }

  func commitInlineChoice(askId: String, cancelTimer: Bool = true) async {
    guard let grace = inlineGrace, grace.askId == askId, !grace.sending else { return }
    if cancelTimer {
      inlineGraceTask?.cancel()
      inlineGraceTask = nil
    }
    inlineGrace?.sending = true
    defer {
      inlineGrace = nil
      onInlineCommit?()
    }
    guard let card = reader.askCard(for: askId) else { return }
    let ok = await reader.answer(card, optionId: grace.optionId)
    if ok {
      uncertainInlineAskId = nil
    } else if pending(askId) == nil {
      uncertainInlineAskId = askId
    }
  }

  func refreshUncertainInlineChoice() async {
    reader.clearError()
    await reader.loadComments()
    if reader.commentsState == .loaded {
      uncertainInlineAskId = nil
    }
  }

  func send() async {
    guard review == nil, !isUpdatingRecipients, !hasUnresolvedReplyTarget,
          await reader.post(draft, quote: quote, replyTo: threadID) else { return }
    failedAgentUpdate = nil
    savedDrafts.removeValue(forKey: currentDraftKey)
    draft = CommentDraft()
    quote = nil
    beforeVoice = nil
    composerEditing = false
    scrollToReply = thread(threadID)?.comments.last?.id
    sheet = threadID.map(Sheet.thread) ?? .comments
    threadID = nil
  }

  func toggleThreadAgent(key: String, name: String, in threadID: String, currentlyNotified: Bool) async {
    guard !isUpdatingRecipients, let thread = thread(threadID) else { return }
    let nextRemoved = currentlyNotified
    updatingAgentKey = key
    failedAgentUpdate = nil
    defer { updatingAgentKey = nil }
    let ok = await reader.setThreadAgent(key, in: thread, removed: nextRemoved)
    if !ok {
      failedAgentUpdate = FailedAgentUpdate(
        threadID: threadID,
        agentKey: key,
        agentName: name,
        removed: nextRemoved
      )
    }
  }

  func retryFailedAgentUpdate() async {
    guard let failed = failedAgentUpdate, !isUpdatingRecipients, let thread = thread(failed.threadID) else { return }
    updatingAgentKey = failed.agentKey
    defer { updatingAgentKey = nil }
    let ok = await reader.setThreadAgent(failed.agentKey, in: thread, removed: failed.removed)
    if ok {
      failedAgentUpdate = nil
    }
  }

  func reloadRecipients() async {
    guard !reloadingRecipients, !reader.offline else { return }
    reloadingRecipients = true
    defer { reloadingRecipients = false }
    await reader.loadComments()
    if let threadID, quote == nil {
      quote = thread(threadID)?.anchor?.quote
    }
  }

  func loadDirectory(_ query: String) async {
    guard let api = reader.discussion else { return }
    directory = []
    directoryError = false
    searching = true
    do {
      let people = try await api.directory(artifactId: reader.artifactId, query: query, thread: threadID)
      guard !Task.isCancelled else { return }
      directory = people
    } catch {
      guard !Task.isCancelled else { return }
      directoryError = true
    }
    searching = false
  }
}

struct NativeReader: View {
  let model: ReaderModel
  let backTitle: String
  let openSheet: Bool
  let openVoice: Bool
  let replyThreadId: String?
  @Environment(StudioEnvironment.self) private var env
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @State private var session: ReaderConversation
  @State private var selection = ReaderSelection()
  #if DEBUG
  @State private var studioPDF: ExportedDocument?
  #endif

  init(model: ReaderModel, backTitle: String, openSheet: Bool, openVoice: Bool, replyThreadId: String?) {
    self.model = model
    self.backTitle = backTitle
    self.openSheet = openSheet
    self.openVoice = openVoice
    self.replyThreadId = replyThreadId
    _session = State(initialValue: ReaderConversation(model))
  }

  private var dockVisible: Bool {
    !session.reselecting && !model.offline && (model.actions == nil || model.source != nil)
  }

  private var webBottomInset: CGFloat {
    if session.sheet != nil { return 380 }
    if dockVisible { return dynamicTypeSize.isAccessibilitySize ? 148 : 88 }
    return 16
  }

  var body: some View {
    ReaderSurface(session: session, selection: selection, backTitle: backTitle) { source in
      ArtifactWebView(
        source: source,
        workspaceOrigin: env.workspaceOrigin,
        selection: selection,
        extraBottomInset: webBottomInset
      )
      .ignoresSafeArea(edges: .bottom)
    }
    #if DEBUG
    .sheet(item: $studioPDF) { ShareDocument(document: $0).ignoresSafeArea() }
    #endif
    .task {
      selection.canComment = model.canWriteComments
      selection.canVoice = model.canUseVoiceComments
      selection.onSelect = { [weak current = session] quote, voice in
        guard let session = current, session.sheet == nil, session.reader.canWriteComments else { return }
        if session.reselecting { session.finishReselect(quote) }
        else { session.begin(quote, voice: voice && session.reader.canUseVoiceComments) }
      }
      if model.actions != nil {
        selection.onQuoteChanged = { [weak current = session] selected in
          if current?.reselecting == true { current?.hasSelection = selected }
        }
        selection.onSnapshot = { [weak model] document, version in
          Task { await model?.remember(document: document, displayed: version) }
        }
        selection.onFailure = { [weak model] error, page in model?.navigationFailed(error, page: page) }
      }
      if LaunchOptions.demoMode { selection.demoVersion = model.version }
      await model.load()
      selection.canComment = model.canWriteComments
      selection.canVoice = model.canUseVoiceComments
      guard !model.offline else { return }
      if openVoice, model.canUseVoiceComments { session.begin(voice: true, thread: replyThreadId) }
      else if openSheet { session.openComments() }
      #if DEBUG
      if LaunchOptions.demoMode { await prepareDemo() }
      #endif
    }
  }

  #if DEBUG
  private func prepareDemo() async {
    let screen = LaunchOptions.demoScreen
    let quote = session.thread("renewal")?.anchor?.quote
    switch screen {
    case "m1-pdf-handoff" where UserDefaults.standard.bool(forKey: "OAStudioProof"):
      studioPDF = try? ExportedDocument.studioExample()
    case "m1-blank", "m1-comments": session.sheet = .comments
    case "m1-thread": session.sheet = .thread("renewal")
    case "m1-resolved-deeplink":
      if let renewal = session.thread("renewal") {
        await model.toggleResolved(renewal)
      }
      if let resolved = session.thread("renewal") {
        session.filter = .asks
        session.applyDeepLink(commentId: "source", thread: resolved)
      }
    case "m1-scrolled-undo":
      for index in 1...10 {
        _ = await model.post(
          CommentDraft("Scroll spacer note \(index): verifying the pinned inline Ask undo bar stays visible when scrolled far below the filter row."),
          quote: nil,
          replyTo: nil
        )
      }
      session.filter = .all
      session.sheet = .comments
    case "m1-voice", "m1-voicefail", "m1-review": session.begin(quote, voice: true)
    case "m1-compose", "m1-mention", "m1-mentionfail", "m1-long", "m1-nomatch":
      session.begin(quote)
      if screen != "m1-compose" { session.draft = CommentDraft(screen == "m1-nomatch" ? "@zz" : "@") }
    default: break
    }
  }
  #endif
}

/// The Reader owns the selected layer and the conversation. The live web
/// canvas is a child, so saved or unavailable pages never construct one.
struct ReaderSurface<Canvas: View>: View {
  let session: ReaderConversation
  let selection: ReaderSelection
  let backTitle: String
  @State var flow: ReaderActionSession? = nil
  @State private var sheetDetent: PresentationDetent = .medium
  @State private var confirmDiscardDraft = false
  @ViewBuilder let content: (ReaderSource) -> Canvas
  private var model: ReaderModel { session.reader }
  @Environment(StudioEnvironment.self) private var env
  @Environment(\.dismiss) private var dismiss
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    if model.accessLost {
      VStack(spacing: 12) {
        StateMessage(systemImage: "doc.questionmark", title: "Couldn't open this page",
                     message: "This page is unavailable.", tint: OA.danger, tintSoft: OA.dangerSoft)
        Button("Back to Library") { dismiss(); env.tab = .library }.buttonStyle(OAButtonStyle(minimumHitSize: 44))
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
      .background(OA.surface.ignoresSafeArea())
      .navigationBarTitleDisplayMode(.inline)
      .toolbar(.hidden, for: .tabBar)
      .onAppear { flow = nil; session.sheet = nil; selection.reset() }
    } else {
      permittedReader
    }
  }

  private var dockVisible: Bool {
    !session.reselecting && !model.offline && (model.actions == nil || model.source != nil)
  }

  private var sheetPresented: Binding<Bool> {
    Binding(
      get: { session.sheet != nil },
      set: { presented in
        if !presented {
          session.dismissSheetPreservingDraft()
        }
      }
    )
  }

  private var permittedReader: some View {
    VStack(spacing: 0) {
      if model.actions != nil, model.workspace?.features.readerActions == true {
        ReaderVersionNotice(model: model)
      }
      canvas.frame(maxWidth: .infinity, maxHeight: .infinity)
    }
    .accessibilityHidden(flow != nil)
    .background(OA.surface.ignoresSafeArea())
    .safeAreaInset(edge: .bottom, spacing: 0) {
      if dockVisible {
        ReaderDock(
          commentsLabel: Presentation.commentsLabel(ReaderThreadFilter.count(in: model.threads, for: .all)),
          askLabel: ReaderThreadFilter.goldJumpLabel(in: model.threads),
          showVoice: model.canUseVoiceComments,
          onComments: {
            session.filter = .all
            session.sheet = .comments
          },
          onAsks: openAsks,
          onMic: { session.begin(voice: true) },
          nativeComments: true
        )
        .padding(.horizontal, 15)
        .padding(.top, 6)
        .padding(.bottom, 5)
      }
    }
    .sheet(isPresented: sheetPresented) {
      if let sheet = session.sheet {
        sheetContainer(sheet)
          .presentationDetents([.medium, .large], selection: $sheetDetent)
          .presentationDragIndicator(.visible)
          .presentationBackgroundInteraction(.enabled(upThrough: .medium))
          .interactiveDismissDisabled(model.sending || sheet == .voice || session.inlineGrace?.sending == true)
      }
    }
    .oaSheet(isPresented: Binding(get: { flow != nil }, set: { if !$0 { flow = nil } }),
             dismissOnScrimTap: flow?.locked == false, triage: true) {
      if let flow {
        ReaderActionSheet(flow: flow, model: model, close: { self.flow = nil },
                          trashed: { self.flow = nil; dismiss() })
      }
    }
    .onChange(of: session.reselecting) { _, value in selection.reselecting = value }
    .onChange(of: model.canWriteComments, initial: true) { _, _ in syncSelectionPermissions() }
    .onChange(of: model.canUseVoiceComments, initial: true) { _, _ in syncSelectionPermissions() }
    .onChange(of: model.workspace?.revision) { _, _ in
      Task { await model.loadComments() }
    }
    .onChange(of: model.workspace?.offline) { _, disconnected in
      if disconnected == false && model.offline && !model.selecting && !model.accessLost { Task { await model.load() } }
    }
    .onChange(of: model.workspace?.features.readerActions) { _, enabled in
      if enabled == false { flow = nil; session.sheet = nil }
    }
    .modifier(ReaderNavigationToolbar(model: model, selection: selection, session: session) { step in
      if let actions = model.actions {
        flow = ReaderActionSession(actions: actions, step: step)
      }
    })
    .toolbar(.hidden, for: .tabBar)
    .onChange(of: session.sheet, initial: true) { oldSheet, nextSheet in
      if oldSheet != nextSheet {
        if oldSheet == .comments && nextSheet != .comments && session.inlineGrace?.sending != true {
          session.undoInlineChoice()
        }
        session.notice = nil
        session.failedAgentUpdate = nil
        model.clearError()
      }
      guard let nextSheet else { return }
      updateDetent(for: nextSheet)
      revealActiveQuoteAboveSheet(for: nextSheet)
    }
    .onChange(of: session.composerEditing) { _, editing in
      if editing {
        sheetDetent = .large
      }
    }
    .onChange(of: session.draft.query != nil, initial: true) { _, hasQuery in
      if hasQuery {
        sheetDetent = .large
      }
    }
    .onChange(of: dynamicTypeSize.isAccessibilitySize, initial: true) { _, isAccessibility in
      if isAccessibility {
        sheetDetent = .large
      }
    }
    .onDisappear {
      if session.inlineGrace?.sending != true {
        session.undoInlineChoice()
      }
    }
  }

  private func syncSelectionPermissions() {
    selection.canComment = model.canWriteComments
    selection.canVoice = model.canUseVoiceComments
  }

  private func updateDetent(for sheet: ReaderConversation.Sheet) {
    if dynamicTypeSize.isAccessibilitySize {
      sheetDetent = .large
      return
    }
    switch sheet {
    case .compose:
      sheetDetent = (session.composerEditing || session.draft.query != nil) ? .large : .medium
    case .comments, .thread, .decision, .voice:
      sheetDetent = .medium
    }
  }

  /// `#1865` quote clearance: scroll the highlighted passage into the unobstructed
  /// top area above the sheet whenever a quoted compose/voice/thread view opens.
  private func revealActiveQuoteAboveSheet(for sheet: ReaderConversation.Sheet) {
    let activeQuote: ReaderQuote? = switch sheet {
    case .compose, .voice:
      session.quote
    case .thread(let id):
      session.thread(id)?.anchor?.quote
    case .comments, .decision:
      nil
    }
    guard let activeQuote else { return }
    let clearance: CGFloat = sheetDetent == .medium ? 0.52 : 0.72
    let reduced = reduceMotion
    Task {
      _ = await selection.reveal(activeQuote, clearanceFraction: clearance, reduceMotion: reduced)
    }
  }

  private func openAsks() {
    session.filter = .asks
    let pending = ReaderThreadFilter.viewerPendingAsks(in: model.threads)
    if pending.count == 1, let ask = pending.first {
      session.choice = nil
      session.sheet = .decision(ask.id)
    } else {
      session.sheet = .comments
    }
  }

  @ViewBuilder private var canvas: some View {
    if let saved = model.saved {
      SavedReader(copy: saved).id(saved.id).ignoresSafeArea(edges: .bottom)
    } else if model.offline {
      UncachedReader(model: model)
    } else if let source = model.source {
      content(source)
    } else if let error = model.sourceError {
      StateMessage(systemImage: "doc.questionmark", title: "Couldn't open this page", message: error,
                   tint: OA.danger, tintSoft: OA.dangerSoft, retry: { Task { await model.loadSource() } })
    } else { ProgressView() }
  }

  private func sheetContainer(_ sheet: ReaderConversation.Sheet) -> some View {
    VStack(spacing: 0) {
      if sheet == .comments, let grace = session.inlineGrace {
        inlineGraceBanner(grace)
          .padding(.horizontal, 16)
          .padding(.top, 14)
          .padding(.bottom, 10)
          .background(OA.surface)
          .overlay(alignment: .bottom) { OAHairline() }
      }
      if sheet == .voice {
        NativeVoiceComposer(
          session: session,
          header: { voiceSheetContext },
          errorBanner: { sheetErrorRow(for: .voice) }
        )
        .disabled(model.sending && !session.isUpdatingRecipients)
        .onChange(of: model.actionError) { _, error in
          if let error { UIAccessibility.post(notification: .announcement, argument: error) }
        }
      } else {
        ScrollViewReader { proxy in
          ScrollView {
            panel(sheet)
              .padding(.horizontal, 16)
              .padding(.top, sheet == .comments && session.inlineGrace != nil ? 10 : 16)
              .padding(.bottom, 24)
              .frame(maxWidth: .infinity, alignment: .leading)
          }
          .accessibilityIdentifier("reader-sheet-scroll")
          .scrollBounceBehavior(.basedOnSize)
          .onChange(of: session.scrollToReply, initial: true) { _, target in
            if let target {
              proxy.scrollTo(target, anchor: .bottom)
              session.scrollToReply = nil
            }
          }
          .onChange(of: session.highlightedThreadID, initial: true) { _, target in
            if session.sheet == .comments, let target {
              proxy.scrollTo(target, anchor: .center)
              session.highlightedThreadID = nil
            }
          }
          .onChange(of: session.sheet) { _, nextSheet in
            if nextSheet == .comments, let target = session.highlightedThreadID {
              proxy.scrollTo(target, anchor: .center)
              session.highlightedThreadID = nil
            }
          }
        }
      }
    }
    .confirmationDialog(
      "Unsaved comment",
      isPresented: $confirmDiscardDraft,
      titleVisibility: .visible
    ) {
      Button("Keep Draft") {
        session.cancel(preserveDraft: true)
      }
      Button("Discard Draft", role: .destructive) {
        session.discardCurrentDraftAndClose()
      }
      Button("Continue Editing", role: .cancel) {}
    } message: {
      Text("You can keep this draft for later or discard it.")
    }
  }

  @ViewBuilder private var voiceSheetContext: some View {
    let title = session.threadID == nil ? "Voice comment" : "Voice reply"
    header(title, close: "Cancel") {
      if session.beforeVoice != nil {
        session.cancel(preserveDraft: true)
      } else if session.hasUnsavedDraft {
        confirmDiscardDraft = true
      } else {
        session.cancel(preserveDraft: false)
      }
    }
    if let quote = session.quote {
      if session.review == .staleQuote { ActionNote("From v\(quote.version)") }
      quoteHeader(quote)
    }
    if session.review != nil { ReviewAnchor(session: session, selection: selection) }
  }

  @ViewBuilder private func sheetErrorRow(for sheet: ReaderConversation.Sheet) -> some View {
    if let error = session.notice ?? model.actionError {
      HStack(spacing: 8) {
        Text(error)
          .font(.oa(14))
          .foregroundStyle(OA.danger)
          .frame(maxWidth: .infinity, alignment: .leading)
          .accessibilityLabel("Error. " + error)
        retryControl(for: sheet)
      }
    }
  }

  @ViewBuilder private func panel(_ sheet: ReaderConversation.Sheet) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      switch sheet {
      case .comments: comments
      case .thread(let id):
        if let thread = session.thread(id) { conversation(thread) }
        else { header("Thread") { session.sheet = .comments }; Text("Thread unavailable.") }
      case .decision(let id):
        if let ask = session.pending(id)?.card ?? model.openAsks.first(where: { $0.id == id }) { decision(ask) }
        else { comments }
      case .compose:
        let reply = session.thread(session.threadID)
        let name = reply?.comments.first?.author.name
        let title = name.map { "Reply to " + $0 } ?? (session.quote == nil ? "Page comment" : "New comment")
        header(title, close: "Cancel") {
          if session.hasUnsavedDraft {
            confirmDiscardDraft = true
          } else {
            session.cancel(preserveDraft: false)
          }
        }
        if let quote = session.quote {
          if session.review == .staleQuote { ActionNote("From v\(quote.version)") }
          quoteHeader(quote)
        }
        if session.review != nil { ReviewAnchor(session: session, selection: selection) }
        if let root = reply?.comments.first { ReaderMessage(comment: root) }
        MentionComposer(session: session, canUseVoice: model.canUseVoiceComments)
      case .voice:
        EmptyView()
      }
      sheetErrorRow(for: sheet)
    }
    .disabled(model.sending && !session.isUpdatingRecipients)
    .onChange(of: model.actionError) { _, error in
      if let error { UIAccessibility.post(notification: .announcement, argument: error) }
    }
  }

  @ViewBuilder private func retryControl(for sheet: ReaderConversation.Sheet) -> some View {
    if model.actionError != nil {
      switch sheet {
      case .compose:
        if session.failedAgentUpdate != nil {
          Button("Retry") { Task { await session.retryFailedAgentUpdate() } }
            .buttonStyle(OAButtonStyle(minimumHitSize: 44))
            .disabled(model.sending || session.isUpdatingRecipients)
        } else if session.review == nil && session.hasUnsavedDraft && session.draft.query == nil && !session.hasUnresolvedReplyTarget {
          Button("Retry") { Task { await session.send() } }
            .buttonStyle(OAButtonStyle(minimumHitSize: 44))
            .disabled(model.sending || session.isUpdatingRecipients || session.hasUnresolvedReplyTarget)
        }
      case .decision(let id):
        if let card = model.openAsks.first(where: { $0.id == id }), let choice = session.choice {
          Button("Retry") {
            Task {
              if await model.answer(card, optionId: choice) { session.sheet = .comments }
            }
          }
          .buttonStyle(OAButtonStyle(minimumHitSize: 44))
          .disabled(model.sending)
        }
      case .thread(let id):
        if session.failedAgentUpdate != nil {
          Button("Retry") { Task { await session.retryFailedAgentUpdate() } }
            .buttonStyle(OAButtonStyle(minimumHitSize: 44))
            .disabled(model.sending || session.isUpdatingRecipients)
        } else if let thread = session.thread(id), model.canWriteComments {
          Button("Retry") { Task { await model.toggleResolved(thread) } }
            .buttonStyle(OAButtonStyle(minimumHitSize: 44))
            .disabled(model.sending)
        }
      case .comments:
        if let uncertainId = session.uncertainInlineAskId, session.pending(uncertainId) == nil {
          Button("Refresh status") { Task { await session.refreshUncertainInlineChoice() } }
            .buttonStyle(OAButtonStyle(minimumHitSize: 44))
            .disabled(model.sending)
        }
      case .voice:
        if session.failedAgentUpdate != nil {
          Button("Retry") { Task { await session.retryFailedAgentUpdate() } }
            .buttonStyle(OAButtonStyle(minimumHitSize: 44))
            .disabled(model.sending || session.isUpdatingRecipients)
        }
      }
    }
  }

  private func header(_ title: String, close: String = "Done", action: @escaping () -> Void) -> some View {
    HStack {
      Text(title).font(.oa(17, .bold)).foregroundStyle(OA.text)
      Spacer()
      Button(close, action: action)
        .font(.oa(15, .semibold))
        .foregroundStyle(OA.accentFg)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
    }
    .frame(minHeight: 44)
  }

  private func quoteHeader(_ quote: ReaderQuote) -> some View {
    Button {
      Task {
        let sheet = session.sheet
        let isEditing = sheet == .compose || sheet == .voice
        let clearance: CGFloat = isEditing ? (sheetDetent == .medium ? 0.52 : 0.72) : 0
        if await selection.reveal(quote, clearanceFraction: clearance, reduceMotion: reduceMotion) {
          guard session.sheet == sheet, !isEditing else { return }
          session.sheet = nil
        } else {
          session.notice = "This passage couldn’t be located in the displayed version."
        }
      }
    } label: {
      VStack(alignment: .leading, spacing: 2) {
        Text("\(model.title) · v\(quote.version)").font(.oa(12, .semibold)).foregroundStyle(OA.accentFg)
        Text("“\(quote.exact)”").font(.oa(14)).foregroundStyle(OA.text)
          .fixedSize(horizontal: false, vertical: true)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(.horizontal, 14).padding(.vertical, 9).frame(minHeight: 56)
      .background(OA.accentSoft, in: UnevenRoundedRectangle(bottomTrailingRadius: 9, topTrailingRadius: 9))
      .overlay(alignment: .leading) { Rectangle().fill(OA.accentFg).frame(width: 3) }
    }.buttonStyle(.plain)
  }

  @ViewBuilder private var comments: some View {
    let openCount = ReaderThreadFilter.count(in: model.threads, for: .all)
    header(openCount == 0 ? "Comments" : Presentation.commentsLabel(openCount)) {
      session.dismissSheetPreservingDraft()
    }
    ReaderThreadFilterControl(
      selection: Binding(get: { session.filter }, set: { session.filter = $0 }),
      threads: model.threads
    )

    if session.filter == .all && model.canWriteComments {
      HStack(spacing: 9) {
        Button("Add comment") { session.begin() }
          .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
        if model.canUseVoiceComments {
          Button("Voice note") { session.begin(voice: true) }
            .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
        }
      }
    }

    if case .failed(let reason) = model.commentsState {
      Text(reason).foregroundStyle(OA.danger)
      Button("Try again") { Task { await model.loadComments() } }
        .buttonStyle(OAButtonStyle(minimumHitSize: 44))
    }

    let threads = ReaderThreadFilter.threads(in: model.threads, for: session.filter)
    let threadIDs = Set(threads.map(\.id))
    let orphanWaitingPicks = model.pending.filter {
      $0.pickID != nil && $0.state != .conflict("Ask unavailable") && !($0.threadID.map(threadIDs.contains) ?? false)
    }

    if session.filter == .all {
      ForEach(session.unfiled) { item in
        if let card = item.card {
          Text(card.ask.question).triageText(17, 700)
          if case .pick(_, let choice) = item.payload {
            Text(card.ask.options.first(where: { $0.id == choice })?.label ?? choice)
              .triageText(15, 600).foregroundStyle(OA.accentFg)
          }
          PendingPick(item: item, session: session)
        } else { PendingComment(item: item, session: session) }
      }
    }

    if session.filter == .asks {
      ForEach(orphanWaitingPicks) { item in
        if let card = item.card {
          Button(card.ask.question + (item.state == .waiting ? " · Pending" : " · Not sent")) {
            session.sheet = .decision(card.id)
          }.buttonStyle(ActionButton())
        }
      }
    }

    if threads.isEmpty && model.commentsState == .loaded &&
       ((session.filter == .all && session.unfiled.isEmpty) ||
        (session.filter == .asks && orphanWaitingPicks.isEmpty) ||
        session.filter == .resolved) {
      emptyFilterView
    }

    ForEach(threads) { thread in
      threadCard(thread)
        .id(thread.id)
    }
  }

  @ViewBuilder private var emptyFilterView: some View {
    switch session.filter {
    case .all:
      VStack(spacing: 12) {
        ReaderBubble(size: 32).foregroundStyle(OA.muted)
        Text("Start the conversation").font(.oa(17, .bold))
        Text(ReaderThreadFilter.emptyCommentPrompt(
          title: model.title,
          pageNoun: model.actions?.pageNoun,
          canWriteComments: model.canWriteComments
        ))
          .font(.oa(14)).foregroundStyle(OA.text2)
      }.multilineTextAlignment(.center).padding(.horizontal, 20).frame(maxWidth: .infinity, minHeight: 200)
    case .asks:
      Text("No open asks.")
        .font(.oa(14))
        .foregroundStyle(OA.text2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 16)
    case .resolved:
      Text("No resolved threads.")
        .font(.oa(14))
        .foregroundStyle(OA.text2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, 16)
    }
  }

  @ViewBuilder private func threadCard(_ thread: CommentThread) -> some View {
    if let askCard = ReaderThreadFilter.primaryAsk(in: thread) {
      askThreadRow(thread: thread, card: askCard)
    } else if let root = thread.comments.first {
      Button { session.sheet = .thread(thread.id) } label: {
        VStack(alignment: .leading, spacing: 10) {
          ReaderMessage(comment: root)
          if model.pending.contains(where: {
            $0.threadID == thread.id && $0.pickID == nil && $0.state != .missingThread
          }) { ActionNote("Pending") }
          let n = thread.comments.count - 1
          Text(ReaderThreadFilter.isResolved(thread) ? "Resolved · View thread"
               : n == 0 ? "View thread" : "\(n) \(n == 1 ? "reply" : "replies") · View thread")
            .font(.oa(12, .semibold)).foregroundStyle(OA.accentFg)
        }
        .padding(14).overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(OA.sep, lineWidth: OA.hairline))
        .contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityIdentifier("thread-" + thread.id)
    }
  }

  private func inlineGraceBanner(_ grace: ReaderConversation.InlineGrace) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      if grace.sending {
        HStack(spacing: 8) {
          ProgressView()
          Text("Waiting for confirmation…")
            .font(.oa(14, .semibold))
            .foregroundStyle(OA.text)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      } else {
        Text("Sending “\(grace.optionLabel)” in \(grace.remainingSeconds)s")
          .font(.oa(14, .semibold))
          .monospacedDigit()
          .foregroundStyle(OA.text)
          .fixedSize(horizontal: false, vertical: true)
        HStack(spacing: 10) {
          Button("Undo send") {
            session.undoInlineChoice()
          }
          .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
          Button("Send now") {
            Task { await session.commitInlineChoice(askId: grace.askId) }
          }
          .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
        }
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(OA.accentSoft, in: RoundedRectangle(cornerRadius: 12))
    .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(OA.accentFg.opacity(0.35), lineWidth: OA.hairline))
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("inline-grace-banner")
  }

  private func askThreadRow(thread: CommentThread, card: ReaderAskSummary) -> some View {
    let ask = card.ask
    let isOpen = ReaderThreadFilter.isOpen(thread)
    let viewerCanAnswer = isOpen && ask.isOpen && (ask.role == "decide" || ask.role == "weigh")
    let inlineEligible = model.canWriteComments && isOpen && ReaderThreadFilter.allowsInlineAnswer(card.comment)
    let pending = session.pending(card.id)
    let grace = session.inlineGrace?.askId == card.id ? session.inlineGrace : nil
    let isUncertain = session.uncertainInlineAskId == card.id && pending == nil
    let replies = thread.comments.count - 1

    return VStack(alignment: .leading, spacing: 10) {
      Button {
        if pending != nil || (viewerCanAnswer && !inlineEligible) {
          session.choice = nil
          session.sheet = .decision(card.id)
        } else {
          session.sheet = .thread(thread.id)
        }
      } label: {
        VStack(alignment: .leading, spacing: 8) {
          HStack {
            if !isOpen {
              OAPill(text: "Resolved · \(card.comment.author.name)", tone: .success)
            } else if pending != nil {
              OAPill(text: "Pending · \(card.comment.author.name)", tone: .amber)
            } else if ask.withdrawn != nil {
              OAPill(text: "Withdrawn · \(card.comment.author.name)", tone: .neutral)
            } else if ask.isOpen {
              if grace != nil {
                OAPill(text: "Ask · \(card.comment.author.name)", tone: .neutral)
              } else {
                OAPill(
                  text: viewerCanAnswer ? "Open ask · \(card.comment.author.name)" : "Ask · \(card.comment.author.name)",
                  tone: viewerCanAnswer ? .amber : .neutral
                )
              }
            } else {
              OAPill(text: "Selected · \(card.comment.author.name)", tone: .success)
            }
            Spacer(minLength: 6)
            Text(Presentation.relativeTime(ask.answer?.at ?? card.comment.createdAt))
              .font(.oa(12)).foregroundStyle(OA.muted)
          }
          Text(ask.question)
            .font(.oa(15, .semibold))
            .foregroundStyle(OA.text)
            .multilineTextAlignment(.leading)
            .fixedSize(horizontal: false, vertical: true)
          if let answered = Presentation.answeredLabel(ask) {
            HStack(spacing: 6) {
              Image(systemName: "checkmark")
                .font(.system(size: 12, weight: .bold))
              Text(answered)
                .font(.oa(13, .semibold))
            }
            .foregroundStyle(OA.success)
          } else if ask.isOpen && !viewerCanAnswer {
            let waiting = ask.waitingFor.isEmpty ? "another recipient" : ask.waitingFor.joined(separator: ", ")
            Text("Waiting on \(waiting)")
              .font(.oa(13))
              .foregroundStyle(OA.muted)
          }
          if replies > 0 {
            Text("\(replies) \(replies == 1 ? "reply" : "replies")")
              .font(.oa(12)).foregroundStyle(OA.muted)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("thread-" + thread.id)

      if pending != nil {
        Button("View pending choice") {
          session.choice = nil
          session.sheet = .decision(card.id)
        }
        .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
      } else if inlineEligible {
        let locked = grace != nil || model.sending || isUncertain
        VStack(spacing: 7) {
          ForEach(ask.options) { option in
            let staged = grace?.optionId == option.id
            Button {
              session.stageInlineChoice(askId: card.id, optionId: option.id, optionLabel: option.label)
            } label: {
              HStack(spacing: 8) {
                Text(option.label)
                  .multilineTextAlignment(.leading)
                  .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
              }
              .font(.oa(15, .semibold))
              .padding(.horizontal, 12)
              .padding(.vertical, 10)
              .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
              .background(staged ? OA.accentSoft : OA.surface, in: RoundedRectangle(cornerRadius: 11))
              .foregroundStyle(staged ? OA.accentFg : OA.text)
              .overlay(
                RoundedRectangle(cornerRadius: 11)
                  .strokeBorder(staged ? OA.accentFg : OA.sep, lineWidth: staged ? 1 : OA.hairline)
              )
              .contentShape(Rectangle())
            }
            .buttonStyle(OAPressStyle())
            .disabled(locked)
            .accessibilityAddTraits(staged ? .isSelected : [])
          }
          if isUncertain {
            Button("Refresh status") {
              Task { await session.refreshUncertainInlineChoice() }
            }
            .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
            .disabled(model.sending)
          }
        }
      } else if viewerCanAnswer {
        Button("Review ask") {
          session.choice = nil
          session.sheet = .decision(card.id)
        }
        .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(14)
    .background(OA.surface2, in: RoundedRectangle(cornerRadius: 14))
    .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(OA.sep, lineWidth: OA.hairline))
  }

  @ViewBuilder private func conversation(_ thread: CommentThread) -> some View {
    header("Thread") { session.sheet = .comments }
    if let quote = thread.anchor?.quote { quoteHeader(quote) }
    ForEach(thread.comments) { comment in
      if let ask = comment.ask {
        VStack(alignment: .leading, spacing: 8) {
          ReaderAuthor(author: comment.author)
          Text(ask.question)
            .font(.oa(15, .semibold))
            .foregroundStyle(OA.text)
            .fixedSize(horizontal: false, vertical: true)
          if let answered = Presentation.answeredLabel(ask) {
            HStack(spacing: 6) {
              Image(systemName: "checkmark").font(.system(size: 12, weight: .bold))
              Text(answered).font(.oa(13, .semibold))
            }
            .foregroundStyle(OA.success)
          } else if ask.withdrawn != nil {
            Text("Withdrawn").font(.oa(13)).foregroundStyle(OA.muted)
          } else if ask.isOpen && ReaderThreadFilter.isOpen(thread) &&
                    (ask.role == "decide" || ask.role == "weigh") {
            Button("Answer ask") {
              session.choice = nil
              session.sheet = .decision(comment.id)
            }
            .buttonStyle(OAButtonStyle(kind: .accent, minimumHitSize: 44))
          } else if ask.isOpen {
            let waiting = ask.waitingFor.isEmpty ? "another recipient" : ask.waitingFor.joined(separator: ", ")
            Text("Waiting on \(waiting)").font(.oa(13)).foregroundStyle(OA.muted)
          }
          if !comment.body.isEmpty && comment.body != ask.question {
            Text(comment.body)
              .font(.oa(14)).foregroundStyle(OA.text2)
              .fixedSize(horizontal: false, vertical: true)
          }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(OA.surface2, in: RoundedRectangle(cornerRadius: 12))
      } else {
        ReaderMessage(comment: comment)
      }
    }
    let pending = model.pending.filter { $0.threadID == thread.id && $0.pickID == nil && $0.state != .missingThread }
    if !pending.isEmpty {
      ForEach(pending) { PendingComment(item: $0, session: session) }
    } else if ReaderThreadFilter.isResolved(thread) {
      let by = thread.resolvedBy.map { " by " + $0.name } ?? ""
      let when = thread.resolvedAt.map { " · " + Presentation.relativeTime($0) } ?? ""
      Text("Resolved\(by)\(when)").font(.oa(14)).foregroundStyle(OA.success)
        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .background(OA.successSoft, in: RoundedRectangle(cornerRadius: 10))
      if model.canWriteComments {
        Button {
          Task { await model.toggleResolved(thread) }
        } label: {
          HStack(spacing: 8) {
            if model.sending { ProgressView() }
            Text(model.sending ? "Reopening…" : "Reopen")
          }
        }
        .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
      }
    } else if model.canWriteComments {
      if thread.agents?.isEmpty == false {
        ComposerNotifyRow(session: session, threadOverride: thread, style: .standalone)
      }
      HStack(spacing: 8) {
        if model.canUseVoiceComments {
          Button { session.begin(voice: true, thread: thread.id) } label: {
            Image(systemName: "mic")
              .font(.system(size: 18, weight: .medium))
              .frame(width: 44, height: 44)
              .contentShape(Rectangle())
          }
          .accessibilityLabel("Voice reply")
          .foregroundStyle(OA.accentFg)
        }
        Spacer()
        Button {
          Task { await model.toggleResolved(thread) }
        } label: {
          HStack(spacing: 6) {
            if model.sending { ProgressView() }
            Text("Resolve")
          }
        }
        .buttonStyle(OAButtonStyle(minimumHitSize: 44))
        Button("Reply") { session.begin(thread: thread.id) }
          .buttonStyle(OAButtonStyle(kind: .accent, minimumHitSize: 44))
      }.padding(.top, 10).overlay(alignment: .top) { OAHairline() }
    }
  }

  @ViewBuilder private func decision(_ card: ReaderModel.AskCard) -> some View {
    header("Decision") { session.sheet = .comments }
    if card.comment.author.kind == .agent,
       let target = session.directory.first(where: {
         $0.key != nil && $0.name == card.comment.author.name && $0.animal == card.comment.author.animal
       }),
       session.directory.filter({ $0.name == target.name }).count == 1 {
      MentionRow(target: target, quick: false)
    } else {
      ReaderAuthor(author: card.comment.author)
        .task {
          if card.comment.author.kind == .agent { await session.loadDirectory("") }
        }
    }
    Text(card.ask.question)
      .font(.oa(17, .bold))
      .foregroundStyle(OA.text)
      .fixedSize(horizontal: false, vertical: true)
    if card.ask.role == "decide" {
      let pending = session.pending(card.id)
      let chosen = choice(for: pending)
      let locked = pending != nil || model.sending
      ForEach(card.ask.options) { option in
        Button { session.choice = option.id } label: {
          HStack(spacing: 8) {
            Text(option.label)
              .multilineTextAlignment(.leading)
              .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            if chosen == option.id {
              Image(systemName: "checkmark")
                .font(.system(size: 13, weight: .bold))
                .accessibilityHidden(true)
            }
          }
          .font(.oa(15, .semibold))
          .padding(.horizontal, 12)
          .padding(.vertical, 10)
          .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
          .background(chosen == option.id ? OA.accentSoft : OA.surface)
          .foregroundStyle(chosen == option.id ? OA.accentFg : OA.text)
          .clipShape(RoundedRectangle(cornerRadius: 12))
          .overlay(
            RoundedRectangle(cornerRadius: 12)
              .strokeBorder(chosen == option.id ? OA.accent : OA.sep, lineWidth: chosen == option.id ? 1 : OA.hairline)
          )
        }
        .buttonStyle(.plain)
        .disabled(locked)
        .opacity(locked ? 0.55 : 1)
        .accessibilityAddTraits(chosen == option.id ? .isSelected : [])
      }
      if let pending {
        PendingPick(item: pending, session: session)
      } else {
        if model.sending {
          HStack(spacing: 8) {
            ProgressView()
            Text("Waiting for confirmation…")
              .font(.oa(14))
              .foregroundStyle(OA.text2)
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        }
        Button {
          guard let choice = session.choice else { return }
          Task {
            if await model.answer(card, optionId: choice) { session.sheet = .comments }
          }
        } label: {
          Text(model.sending ? "Sending…" : "Send answer")
        }
        .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
        .disabled(session.choice == nil || model.sending)
      }
    } else {
      let waiting = card.ask.waitingFor.isEmpty ? "the decider" : card.ask.waitingFor.joined(separator: ", ")
      Text("Waiting on \(waiting).")
    }
  }

  private func choice(for pending: PendingAction?) -> String? {
    if case .pick(_, let choice) = pending?.payload { return choice }
    return session.choice
  }
}
