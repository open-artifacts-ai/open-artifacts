import OpenArtifactsCore
import SwiftUI

@MainActor
@Observable
final class ReaderConversation {
  enum Sheet: Equatable {
    case comments, thread(String), decision(String), compose, voice
  }

  let reader: ReaderModel
  var sheet: Sheet?
  var threadID: String?
  var quote: ReaderQuote?
  var draft = CommentDraft()
  var returnTo: Sheet?
  var beforeVoice: CommentDraft?
  var scrollToReply: String?
  var choice: String?
  var notice: String?
  var directory: [MentionTarget] = []
  var directoryError = false
  var searching = false
  var review: PendingAction.State?
  var reselecting = false
  var hasSelection = false
  var retry = 0
  var focus = 0

  init(_ reader: ReaderModel) { self.reader = reader }

  func thread(_ id: String?) -> CommentThread? { reader.threads.first { $0.id == id } }

  func openComments() {
    guard let link = reader.linkedComment, let thread = link.thread(in: reader.threads) else {
      sheet = .comments
      return
    }
    let target = link.commentId ?? thread.comments.first?.id
    if let ask = reader.openAsks.first(where: { $0.id == target && $0.threadId == thread.id }) {
      sheet = .decision(ask.id)
    } else {
      sheet = .thread(thread.id)
      scrollToReply = link.commentId
    }
    reader.linkedComment = nil
  }

  func begin(_ quote: ReaderQuote? = nil, voice: Bool = false, thread: String? = nil) {
    review = nil
    returnTo = sheet
    reader.clearError()
    threadID = thread
    self.quote = quote ?? self.thread(thread)?.anchor?.quote
    draft = CommentDraft()
    beforeVoice = nil
    sheet = voice ? .voice : .compose
  }

  func cancel() {
    reader.clearError()
    if sheet == .voice, let beforeVoice {
      draft = beforeVoice
      self.beforeVoice = nil
      sheet = .compose
    } else {
      sheet = returnTo
      draft = CommentDraft()
      threadID = nil
      quote = nil
    }
  }

  func send() async {
    guard review == nil, await reader.post(draft, quote: quote, replyTo: threadID) else { return }
    draft = CommentDraft()
    quote = nil
    beforeVoice = nil
    scrollToReply = thread(threadID)?.comments.last?.id
    sheet = threadID.map(Sheet.thread) ?? .comments
    threadID = nil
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

  var body: some View {
    ReaderSurface(session: session, selection: selection, backTitle: backTitle) { source in
      ArtifactWebView(source: source, workspaceOrigin: env.workspaceOrigin, selection: selection)
        .ignoresSafeArea(edges: .bottom)
    }
    #if DEBUG
    .sheet(item: $studioPDF) { ShareDocument(document: $0).ignoresSafeArea() }
    #endif
    .task {
      selection.onSelect = { [weak current = session] quote, voice in
        guard let session = current, session.sheet == nil else { return }
        if session.reselecting { session.finishReselect(quote) }
        else { session.begin(quote, voice: voice) }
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
      guard !model.offline else { return }
      if openVoice { session.begin(voice: true, thread: replyThreadId) }
      else if openSheet { session.openComments() }
      #if DEBUG
      if LaunchOptions.demoMode { prepareDemo() }
      #endif
    }
  }

  #if DEBUG
  private func prepareDemo() {
    let screen = LaunchOptions.demoScreen
    let quote = session.thread("renewal")?.anchor?.quote
    switch screen {
    case "m1-pdf-handoff" where UserDefaults.standard.bool(forKey: "OAStudioProof"):
      studioPDF = try? ExportedDocument.studioExample()
    case "m1-blank", "m1-comments": session.sheet = .comments
    case "m1-thread": session.sheet = .thread("renewal")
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
  @ViewBuilder let content: (ReaderSource) -> Canvas
  private var model: ReaderModel { session.reader }
  @Environment(StudioEnvironment.self) private var env
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    if model.accessLost {
      VStack(spacing: 12) {
        StateMessage(systemImage: "doc.questionmark", title: "Couldn't open this page",
                     message: "This page is unavailable.", tint: OA.danger, tintSoft: OA.dangerSoft)
        Button("Back to Library") { dismiss(); env.tab = .library }.buttonStyle(OAButtonStyle())
      }
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
      .background(OA.surface.ignoresSafeArea())
      .toolbar(.hidden, for: .navigationBar)
      .toolbar(.hidden, for: .tabBar)
      .onAppear { flow = nil; session.sheet = nil; selection.reset() }
    } else {
      permittedReader
    }
  }

  private var permittedReader: some View {
    ZStack(alignment: .bottom) {
      VStack(spacing: 0) {
        if let actions = model.actions, model.workspace?.features.readerActions == true {
          ReaderNavigation(model: model, backTitle: backTitle, selection: selection, session: session) {
            flow = ReaderActionSession(actions: actions, step: $0)
          }
          ReaderVersionNotice(model: model)
        } else {
          navigation
        }
        ZStack(alignment: .bottom) {
          canvas.frame(maxWidth: .infinity, maxHeight: .infinity)
          if !session.reselecting && !model.offline && (model.actions == nil || model.source != nil) {
            ReaderDock(commentsLabel: Presentation.commentsLabel(model.commentCount),
                       askLabel: askLabel, onComments: { session.sheet = .comments },
                       onAsks: openAsks, onMic: { session.begin(voice: true) }, nativeComments: true)
              .padding(.horizontal, 12).padding(.bottom, 2)
          }
        }
      }
      .accessibilityHidden(session.sheet != nil || flow != nil)
      if let sheet = session.sheet {
        OA.scrim.ignoresSafeArea().accessibilityHidden(true)
          .onTapGesture {
            if !model.sending && sheet != .compose && sheet != .voice { session.sheet = nil }
          }
        GeometryReader { geo in
          ScrollViewReader { proxy in
            OASheet(maxHeight: geo.size.height) {
              panel(sheet)
            }
            .onChange(of: session.scrollToReply, initial: true) { _, target in
              if let target {
                proxy.scrollTo(target, anchor: .bottom)
                session.scrollToReply = nil
              }
            }
          }
          .padding(.bottom, sheet == .compose ? -4 : -16)
          .frame(maxHeight: .infinity, alignment: .bottom)
          .accessibilityAddTraits(.isModal)
        }
        .allowsHitTesting(true)
      }
    }
    .background(OA.surface.ignoresSafeArea())
    .oaSheet(isPresented: Binding(get: { flow != nil }, set: { if !$0 { flow = nil } }),
             dismissOnScrimTap: flow?.locked == false, triage: true) {
      if let flow {
        ReaderActionSheet(flow: flow, model: model, close: { self.flow = nil },
                          trashed: { self.flow = nil; dismiss() })
      }
    }
    .onChange(of: session.reselecting) { _, value in selection.reselecting = value }
    .onChange(of: model.workspace?.revision) { _, _ in
      Task { await model.loadComments() }
    }
    .onChange(of: model.workspace?.offline) { _, disconnected in
      if disconnected == false && model.offline && !model.selecting && !model.accessLost { Task { await model.load() } }
    }
    .onChange(of: model.workspace?.features.readerActions) { _, enabled in
      if enabled == false { flow = nil; session.sheet = nil }
    }
    .toolbar(.hidden, for: .navigationBar)
    .toolbar(.hidden, for: .tabBar)
    .onChange(of: session.sheet) { _, _ in
      session.notice = nil
      model.clearError()
    }
  }

  private var askLabel: String? {
    let count = model.openAsksForYou.count
    return count == 0 ? nil : "\(count) \(count == 1 ? "ask" : "asks") open"
  }

  private func openAsks() {
    if model.openAsksForYou.count == 1, let ask = model.openAsksForYou.first {
      session.choice = nil
      session.sheet = .decision(ask.id)
    } else {
      model.sheetTab = .decisions
      session.sheet = .comments
    }
  }

  private var navigation: some View {
    HStack(spacing: 8) {
      Button { dismiss() } label: {
        HStack(spacing: 0) {
          Image(systemName: "chevron.left")
          Text(backTitle).lineLimit(1)
        }
        .frame(width: 78, height: 44, alignment: .leading)
      }
      VStack(spacing: 0) {
        Text(model.title).font(.oa(14, .bold)).foregroundStyle(OA.text).lineLimit(1)
        if model.version > 0 { Text(Presentation.versionLabel(model.version)).font(.oa(12)) }
      }.frame(maxWidth: .infinity)
      HStack(spacing: 0) {
        if let page = env.pageURL(artifactId: model.artifactId) {
          ShareLink(item: page) { OAIcon(.share, size: 20).frame(width: 44, height: 44) }
            .accessibilityLabel("Share")
        }
      }.frame(width: 78, alignment: .trailing)
    }
    .font(.oa(15, .medium)).foregroundStyle(OA.accentFg)
    .padding(.horizontal, 10).frame(height: 44)
    .background(OA.chrome).overlay(alignment: .bottom) { OAHairline() }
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
      case .compose, .voice:
        let reply = session.thread(session.threadID)
        let name = reply?.comments.first?.author.name
        let title = sheet == .voice ? (session.threadID == nil ? "Voice comment" : "Voice reply")
          : name.map { "Reply to " + $0 } ?? (session.quote == nil ? "Page comment" : "New comment")
        header(title, close: "Cancel") { session.cancel() }
        if let quote = session.quote {
          if session.review == .staleQuote { ActionNote("From v\(quote.version)") }
          quoteHeader(quote)
        }
        if session.review != nil { ReviewAnchor(session: session, selection: selection) }
        if sheet == .voice {
          NativeVoiceComposer(session: session)
        } else {
          if let root = reply?.comments.first { ReaderMessage(comment: root) }
          MentionComposer(session: session)
        }
      }
      if let error = session.notice ?? model.actionError {
        Text(error).font(.oa(14)).foregroundStyle(OA.danger).accessibilityLabel("Error. " + error)
      }
    }
    .disabled(model.sending)
    .onChange(of: model.actionError) { _, error in
      if let error { UIAccessibility.post(notification: .announcement, argument: error) }
    }
  }

  private func header(_ title: String, close: String = "Done", action: @escaping () -> Void) -> some View {
    HStack {
      Text(title).font(.oa(17, .bold)).foregroundStyle(OA.text)
      Spacer()
      Button(close, action: action).font(.oa(15, .semibold)).foregroundStyle(OA.accentFg)
        .padding(.vertical, 12).contentShape(Rectangle()).padding(.vertical, -4)
    }.frame(minHeight: 36)
  }

  private func quoteHeader(_ quote: ReaderQuote) -> some View {
    Button {
      Task {
        let sheet = session.sheet
        if await selection.reveal(quote) {
          guard session.sheet == sheet, sheet != .compose, sheet != .voice else { return }
          session.sheet = nil
        }
        else { session.notice = "This passage couldn’t be located in the displayed version." }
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
    header(model.commentCount == 0 ? "Comments" : Presentation.commentsLabel(model.commentCount)) {
      session.sheet = nil
    }
    @Bindable var model = model
    OASegmented(items: [.init(tag: ReaderModel.SheetTab.comments, title: "Comments"),
                        .init(tag: .decisions, title: "Decisions")], selection: $model.sheetTab)
    if case .failed(let reason) = model.commentsState {
      Text(reason).foregroundStyle(OA.danger)
      Button("Try again") { Task { await model.loadComments() } }
    }
    if model.sheetTab == .comments {
      let threads = model.threads.filter { $0.comments.first?.ask == nil }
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
      if threads.isEmpty && session.unfiled.isEmpty && model.commentsState == .loaded {
        VStack(spacing: 12) {
          ReaderBubble(size: 32).foregroundStyle(OA.muted)
          Text("Start the conversation").font(.oa(17, .bold))
          Text("Add a comment or highlight a passage in the memo.").font(.oa(14)).foregroundStyle(OA.text2)
        }.multilineTextAlignment(.center).padding(.horizontal, 20).frame(maxWidth: .infinity, minHeight: 260)
      }
      ForEach(threads) { thread in
        if let root = thread.comments.first {
          Button { session.sheet = .thread(thread.id) } label: {
            VStack(alignment: .leading, spacing: 10) {
              ReaderMessage(comment: root)
              if model.pending.contains(where: {
                $0.threadID == thread.id && $0.pickID == nil && $0.state != .missingThread
              }) { ActionNote("Pending") }
              let n = thread.comments.count - 1
              Text(thread.status == "resolved" ? "Resolved · View thread"
                   : n == 0 ? "View thread" : "\(n) \(n == 1 ? "reply" : "replies") · View thread")
                .font(.oa(12, .semibold)).foregroundStyle(OA.accentFg)
            }
            .padding(14).overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(OA.sep, lineWidth: OA.hairline))
            .contentShape(Rectangle())
          }.buttonStyle(.plain).accessibilityIdentifier("thread-" + thread.id)
        }
      }
    } else {
      let waiting = model.pending.filter { $0.pickID != nil && $0.state != .conflict("Ask unavailable") }
      ForEach(waiting) { item in
        if let card = item.card {
          Button(card.ask.question + (item.state == .waiting ? " · Pending" : " · Not sent")) {
            session.sheet = .decision(card.id)
          }.buttonStyle(ActionButton())
        }
      }
      ForEach(model.openAsks.filter { session.pending($0.id) == nil }) { card in
        Button(card.ask.question) { session.choice = nil; session.sheet = .decision(card.id) }
          .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
      }
      ForEach(model.decidedAsks) { SheetDecisionCard(card: $0) }
      if waiting.isEmpty && model.openAsks.isEmpty && model.decidedAsks.isEmpty { Text("No decisions on this page yet.") }
    }
    HStack(spacing: 9) {
      Button("Add comment") { session.begin() }.buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
      Button("Voice note") { session.begin(voice: true) }.buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
    }
  }

  @ViewBuilder private func conversation(_ thread: CommentThread) -> some View {
    header("Thread") { session.sheet = .comments }
    if let quote = thread.anchor?.quote { quoteHeader(quote) }
    ForEach(thread.comments) { ReaderMessage(comment: $0) }
    let pending = model.pending.filter { $0.threadID == thread.id && $0.pickID == nil && $0.state != .missingThread }
    if !pending.isEmpty {
      ForEach(pending) { PendingComment(item: $0, session: session) }
    } else if thread.status == "resolved" {
      let by = thread.resolvedBy.map { " by " + $0.name } ?? ""
      let when = thread.resolvedAt.map { " · " + Presentation.relativeTime($0) } ?? ""
      Text("Resolved\(by)\(when)").font(.oa(14)).foregroundStyle(OA.success)
        .padding(12).frame(maxWidth: .infinity, alignment: .leading)
        .background(OA.successSoft, in: RoundedRectangle(cornerRadius: 10))
      Button("Reopen") { Task { await model.toggleResolved(thread) } }
        .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
    } else {
      HStack(spacing: 8) {
        Button { session.begin(voice: true, thread: thread.id) } label: {
          OAIcon(.mic, size: 20).frame(width: 44, height: 36)
        }.accessibilityLabel("Voice reply").foregroundStyle(OA.accentFg)
        Spacer()
        Button("Resolve") { Task { await model.toggleResolved(thread) } }.buttonStyle(OAButtonStyle())
        Button("Reply") { session.begin(thread: thread.id) }.buttonStyle(OAButtonStyle(kind: .accent))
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
    Text(card.ask.question).font(.oa(17, .bold))
    if card.ask.role == "decide" {
      let pending = session.pending(card.id)
      let chosen = choice(for: pending)
      ForEach(card.ask.options) { option in
        Button { session.choice = option.id } label: {
          HStack {
            Text(option.label)
            if chosen == option.id { Image(systemName: "checkmark") }
          }
          .font(.oa(15, .semibold)).frame(maxWidth: .infinity, minHeight: 44)
          .background(chosen == option.id ? OA.accentSoft : OA.surface)
          .foregroundStyle(chosen == option.id ? OA.accentFg : OA.text)
          .clipShape(RoundedRectangle(cornerRadius: 12))
          .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(OA.sep, lineWidth: OA.hairline))
        }.disabled(pending != nil).opacity(pending == nil ? 1 : 0.55)
      }
      if let pending {
        PendingPick(item: pending, session: session)
      } else {
        Button("Send answer") {
          guard let choice = session.choice else { return }
          Task {
            if await model.answer(card, optionId: choice) { session.sheet = .comments }
          }
        }.buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
          .disabled(session.choice == nil)
      }
    } else { Text("Waiting on the decider.") }
  }

  private func choice(for pending: PendingAction?) -> String? {
    if case .pick(_, let choice) = pending?.payload { return choice }
    return session.choice
  }
}
