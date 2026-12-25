import Speech
import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
import UIKit

/// Lightweight value summary of an Ask inside a thread, usable across
/// app views and tests without requiring `OpenArtifactsCore`'s internal `AskCard` initializer.
struct ReaderAskSummary: Sendable, Equatable, Identifiable {
  let threadId: String
  let comment: Comment
  var id: String { comment.id }
  var ask: CommentAsk { comment.ask! }
}

/// The three Reader thread filters matching web parity and the iOS 26 DoR (`t1ia9hczm6Ud8YjC`).
/// - `all`: every open thread (comments + open asks + selected open asks).
/// - `asks`: every open Ask thread (including selected/answered and other recipients).
/// - `resolved`: every closed thread (`status != "open"`).
enum ReaderThreadFilter: String, CaseIterable, Hashable, Sendable, Identifiable {
  case all
  case asks
  case resolved

  var id: String { rawValue }

  var title: String {
    switch self {
    case .all: "All"
    case .asks: "Asks"
    case .resolved: "Resolved"
    }
  }

  func label(count: Int) -> String {
    "\(title) (\(count))"
  }

  static func isOpen(_ thread: CommentThread) -> Bool {
    thread.status == "open"
  }

  static func isResolved(_ thread: CommentThread) -> Bool {
    !isOpen(thread)
  }

  static func isAskThread(_ thread: CommentThread) -> Bool {
    thread.comments.contains { $0.ask != nil }
  }

  /// Filter threads for a tab, counting each thread at most once.
  static func threads(in allThreads: [CommentThread], for filter: ReaderThreadFilter) -> [CommentThread] {
    switch filter {
    case .all:
      allThreads.filter(isOpen)
    case .asks:
      allThreads.filter { isOpen($0) && isAskThread($0) }
    case .resolved:
      allThreads.filter(isResolved)
    }
  }

  static func count(in allThreads: [CommentThread], for filter: ReaderThreadFilter) -> Int {
    threads(in: allThreads, for: filter).count
  }

  /// Only unanswered questions in open threads waiting on this viewer
  /// (`role == "decide" || role == "weigh"`) contribute to the gold jump.
  static func viewerPendingAsks(in allThreads: [CommentThread]) -> [ReaderAskSummary] {
    allThreads.filter(isOpen).flatMap { thread in
      thread.comments.compactMap { comment -> ReaderAskSummary? in
        guard let ask = comment.ask, ask.isOpen,
              let role = ask.role, role == "decide" || role == "weigh" else { return nil }
        return ReaderAskSummary(threadId: thread.id, comment: comment)
      }
    }
  }

  static func goldJumpLabel(in allThreads: [CommentThread]) -> String? {
    let count = viewerPendingAsks(in: allThreads).count
    guard count > 0 else { return nil }
    return count == 1 ? "1 ask" : "\(count) asks"
  }

  /// Preserve an active `Asks` filter on selected/open Ask deep links;
  /// reveal a resolved target in `Resolved`.
  static func resolvedFilter(current: ReaderThreadFilter, for thread: CommentThread) -> ReaderThreadFilter {
    if isResolved(thread) { return .resolved }
    if isAskThread(thread) { return current == .asks ? .asks : .all }
    return .all
  }

  /// Eligible inline choices can be answered directly in `All` / `Asks` with the
  /// 5-second grace period. Mirrors `Comment.canQueue` 1:1 (edited comments, sensitive
  /// passkey/confirmation, irreversible, sign-offs, one-use option actions, or weigh-only
  /// asks route to full review).
  static func allowsInlineAnswer(_ comment: Comment) -> Bool {
    guard let ask = comment.ask,
          ask.role == "decide",
          ask.isOpen,
          comment.editedAt == nil,
          !ask.options.isEmpty,
          ask.irreversible != true,
          ask.confirm == nil,
          ask.shape == nil,
          !ask.options.contains(where: { $0.action != nil }) else { return false }
    return true
  }

  /// Select the primary Ask to summarize for an Ask thread card:
  /// prefers an unanswered Ask waiting on this viewer, else any open Ask, else the latest Ask.
  static func primaryAsk(in thread: CommentThread) -> ReaderAskSummary? {
    let cards = thread.comments.compactMap { comment -> ReaderAskSummary? in
      guard comment.ask != nil else { return nil }
      return ReaderAskSummary(threadId: thread.id, comment: comment)
    }
    if let viewerOpen = cards.first(where: {
      $0.ask.isOpen && ($0.ask.role == "decide" || $0.ask.role == "weigh")
    }) {
      return viewerOpen
    }
    if let anyOpen = cards.first(where: { $0.ask.isOpen }) {
      return anyOpen
    }
    return cards.last
  }

  /// Context-aware empty state copy for the `All` comments tab: uses "in the memo"
  /// only when the artifact title names a memo, and "on this page" everywhere else.
  static func emptyCommentPrompt(title: String, pageNoun: String?, canWriteComments: Bool) -> String {
    guard canWriteComments else { return "No comments on this page yet." }
    let isMemo: Bool
    if let pageNoun {
      isMemo = pageNoun == "memo"
    } else {
      let words = title.lowercased().split { !$0.isLetter && !$0.isNumber }
      isMemo = words.contains("memo")
    }
    return isMemo
      ? "Add a comment or highlight a passage in the memo."
      : "Add a comment or highlight a passage on this page."
  }
}

/// High-contrast gold surface & dark ink (`#281C04` on `#EAB308`, >8:1 contrast)
/// for unanswered Asks waiting on this viewer per DoR `t1ia9hczm6Ud8YjC`.
let readerGoldBackground = Color(UIColor(hex: 0xEAB308))
let readerGoldInk = Color(UIColor(hex: 0x281C04))

extension ReaderModel {
  /// True when the viewer is online and permitted to post comments/replies or change thread status.
  var canWriteComments: Bool {
    guard !offline else { return false }
    if workspace?.me.auth?.readOnly == true { return false }
    if let page = actions?.page {
      if page.comments == false { return false }
      if page.can?.comment == false { return false }
    }
    return true
  }

  /// Look up the authoritative `ReaderModel.AskCard` for answering.
  func askCard(for commentId: String) -> AskCard? {
    openAsks.first(where: { $0.id == commentId }) ?? decidedAsks.first(where: { $0.id == commentId })
  }

  /// True when voice dictation is permitted and available on this device.
  var canUseVoiceComments: Bool {
    guard canWriteComments else { return false }
    #if DEBUG
    if LaunchOptions.demoMode { return true }
    #endif
    return SFSpeechRecognizer.authorizationStatus() != .restricted
      && !SFSpeechRecognizer.supportedLocales().isEmpty
  }
}

/// Shared `All` / `Asks` / `Resolved` thread filter used by both `NativeReader` and `ReaderView`.
/// Uses a native segmented `Picker` at standard Dynamic Type and wrapping accessible pills
/// at accessibility Dynamic Type sizes so labels and counts never clip.
struct ReaderThreadFilterControl: View {
  @Binding var selection: ReaderThreadFilter
  let threads: [CommentThread]
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  var body: some View {
    if dynamicTypeSize.isAccessibilitySize {
      OAFlowLayout(spacing: 6) {
        ForEach(ReaderThreadFilter.allCases) { filter in
          let count = ReaderThreadFilter.count(in: threads, for: filter)
          let selected = selection == filter
          Button {
            selection = filter
          } label: {
            Text(filter.label(count: count))
              .font(.subheadline.weight(selected ? .semibold : .medium))
              .foregroundStyle(selected ? OA.accentText : OA.text2)
              .padding(.horizontal, 12)
              .padding(.vertical, 8)
              .frame(minHeight: 44)
              .background(selected ? OA.text : OA.fill, in: Capsule())
              .contentShape(Capsule())
          }
          .buttonStyle(OAPressStyle())
          .accessibilityAddTraits(selected ? .isSelected : [])
          .accessibilityIdentifier("reader-filter-" + filter.rawValue)
        }
      }
    } else {
      Picker("Thread filter", selection: $selection) {
        ForEach(ReaderThreadFilter.allCases) { filter in
          let count = ReaderThreadFilter.count(in: threads, for: filter)
          Text(filter.label(count: count))
            .tag(filter)
            .accessibilityIdentifier("reader-filter-" + filter.rawValue)
        }
      }
      .pickerStyle(.segmented)
      .labelsHidden()
      .accessibilityIdentifier("reader-thread-filter")
    }
  }
}

/// DoR screen 4: sandboxed WKWebView reader with a native nav bar, a floating
/// Liquid Glass dock, and the native Comments/Asks sheet.
struct ReaderView: View {
  @State var model: ReaderModel
  let backTitle: String
  @State private var nativeComments: Bool?
  @State private var sheetOpen: Bool
  @State private var voiceOpen: Bool
  /// Voice was opened from the sheet's mic: closing it goes back to the sheet.
  @State private var voiceFromSheet = false
  @State private var replyThreadId: String?
  @State private var threadFilter: ReaderThreadFilter = .all
  @State private var sheetDetent: PresentationDetent = .medium
  @FocusState private var composerFocused: Bool
  @Environment(StudioEnvironment.self) private var env
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  private var navTitle: String { model.title.isEmpty ? " " : model.title }

  init(model: ReaderModel, backTitle: String, openSheet: Bool, openVoice: Bool = false, replyThreadId: String? = nil) {
    _model = State(initialValue: model)
    self.backTitle = backTitle
    _sheetOpen = State(initialValue: openSheet)
    _voiceOpen = State(initialValue: openVoice && !openSheet)
    _replyThreadId = State(initialValue: openVoice && !openSheet ? replyThreadId : nil)
  }

  var body: some View {
    Group {
      if nativeComments == true {
        NativeReader(model: model, backTitle: backTitle, openSheet: sheetOpen,
                     openVoice: voiceOpen, replyThreadId: replyThreadId)
      } else if nativeComments == false {
        legacyReader
      } else {
        ProgressView()
      }
    }
    .onChange(of: env.workspace?.features.readerActions) { _, enabled in
      guard enabled == false, model.actions != nil, let workspace = env.workspace, !workspace.revoked else { return }
      model.detach()
      nativeComments = workspace.me.flags?["mobile.native_comments"] == true
    }
    .id(model.actions != nil)
    .toolbar(.hidden, for: .tabBar)
    .task {
      guard nativeComments == nil else { return }
      if let workspace = env.workspace, workspace.features.readerActions {
        model.attach(workspace)
        nativeComments = true
      } else {
        nativeComments = await model.discussion?.nativeCommentsEnabled() ?? false
      }
    }
  }

  private var legacyDockVisible: Bool {
    !sheetOpen && !voiceOpen && !model.offline
  }

  private var legacyBottomInset: CGFloat {
    if sheetOpen { return 360 }
    if legacyDockVisible { return dynamicTypeSize.isAccessibilitySize ? 148 : 88 }
    return 16
  }

  private var legacyReader: some View {
    ZStack {
      OA.surface.ignoresSafeArea(edges: .bottom)
      page(for: model.source)
    }
    // The voice states fade the page to 45% behind the composer: one
    // group over `--ios-bg`, not each layer on its own.
    .compositingGroup()
    .opacity(voiceOpen ? 0.45 : 1)
    .background(OA.bg.ignoresSafeArea(edges: .bottom))
    .safeAreaInset(edge: .bottom, spacing: 0) {
      if legacyDockVisible {
        ReaderDock(
          commentsLabel: Presentation.commentsLabel(ReaderThreadFilter.count(in: model.threads, for: .all)),
          askLabel: ReaderThreadFilter.goldJumpLabel(in: model.threads),
          showVoice: model.canUseVoiceComments,
          onComments: { open(filter: .all) },
          onAsks: { open(filter: .asks) },
          onMic: { openVoice(fromSheet: false) }
        )
        .padding(.horizontal, 15)
        .padding(.top, 6)
        .padding(.bottom, 5)
        .transition(.move(edge: .bottom).combined(with: .opacity))
      }
    }
    .sheet(isPresented: $sheetOpen) {
      CommentsSheet(
        model: model,
        filter: $threadFilter,
        composerFocused: $composerFocused,
        onDone: { sheetOpen = false },
        onVoice: { openVoice(fromSheet: true) }
      )
      .presentationDetents([.medium, .large], selection: $sheetDetent)
      .presentationDragIndicator(.visible)
      .presentationBackgroundInteraction(.enabled(upThrough: .medium))
      .interactiveDismissDisabled(model.sending)
    }
    // Dictation ends on Cancel, Send or the back control, not on a stray tap.
    .sheet(isPresented: $voiceOpen) {
      VoiceComposerSheet(model: model, onClose: closeVoice, replyThreadId: replyThreadId)
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .interactiveDismissDisabled(true)
    }
    .onChange(of: sheetOpen) { _, open in
      if open {
        sheetDetent = dynamicTypeSize.isAccessibilitySize ? .large : .medium
      } else {
        composerFocused = false
      }
    }
    .onChange(of: composerFocused) { _, focused in
      if focused { sheetDetent = .large }
    }
    .onChange(of: dynamicTypeSize.isAccessibilitySize) { _, isAccessibility in
      if isAccessibility { sheetDetent = .large }
    }
    .navigationBarTitleDisplayMode(.inline)
    .navigationBarBackButtonHidden(voiceOpen)
    .toolbar {
      if voiceOpen {
        ToolbarItem(placement: .topBarLeading) {
          Button("Reader", action: closeVoice)
        }
        ToolbarItem(placement: .principal) {
          Text(navTitle)
            .font(.headline)
            .foregroundStyle(OA.text)
            .lineLimit(1)
            .truncationMode(.tail)
            .accessibilityAddTraits(.isHeader)
        }
      } else {
        ToolbarItem(placement: .principal) {
          VStack(spacing: 0) {
            Text(navTitle)
              .font(.subheadline.weight(.semibold))
              .foregroundStyle(OA.text)
              .lineLimit(1)
              .truncationMode(.tail)
            if model.version > 0 {
              Text(Presentation.versionLabel(model.version))
                .font(.caption2)
                .foregroundStyle(OA.muted)
                .lineLimit(1)
            }
          }
          .accessibilityElement(children: .combine)
          .accessibilityAddTraits(.isHeader)
        }
        if let url = env.pageURL(artifactId: model.artifactId) {
          ToolbarItem(placement: .topBarTrailing) {
            ShareLink(item: url) { Image(systemName: "square.and.arrow.up") }
              .accessibilityLabel("Share")
          }
        }
      }
    }
    .toolbar(.hidden, for: .tabBar)
    .oaAnimation(.snappy(duration: 0.22), value: sheetOpen)
    .oaAnimation(.snappy(duration: 0.22), value: voiceOpen)
    .task {
      await model.load()
      if let link = model.linkedComment, let thread = link.thread(in: model.threads) {
        threadFilter = ReaderThreadFilter.resolvedFilter(current: threadFilter, for: thread)
        model.linkedComment = nil
      }
    }
  }

  private func open(filter: ReaderThreadFilter) {
    threadFilter = filter
    sheetDetent = dynamicTypeSize.isAccessibilitySize ? .large : .medium
    sheetOpen = true
  }

  /// Voice never stacks on the Comments sheet: it takes its place.
  private func openVoice(fromSheet: Bool) {
    guard model.canUseVoiceComments else { return }
    voiceFromSheet = fromSheet
    composerFocused = false
    sheetOpen = false
    voiceOpen = true
  }

  private func closeVoice() {
    replyThreadId = nil
    voiceOpen = false
    if voiceFromSheet {
      voiceFromSheet = false
      sheetOpen = true
    }
  }

  @ViewBuilder private func page(for source: ReaderSource?) -> some View {
    if let source {
      ArtifactWebView(
        source: source,
        workspaceOrigin: env.workspaceOrigin,
        extraBottomInset: legacyBottomInset
      )
      .ignoresSafeArea(edges: .bottom)
    } else if let error = model.sourceError {
      ScrollView {
        StateMessage(
          systemImage: "doc.questionmark", title: "Couldn't open this page", message: error,
          tint: OA.danger, tintSoft: OA.dangerSoft, retry: { Task { await model.loadSource() } }
        )
      }
    } else {
      ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
    }
  }
}

struct ReaderBubble: View {
  let size: CGFloat

  // Studio v4 MessageCircle, in the mock’s 24-point viewBox.
  private static let outline = Path(svg:
    "M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092a10 10 0 1 0-4.777-4.719"
  )

  var body: some View {
    Self.outline.applying(CGAffineTransform(scaleX: size / 24, y: size / 24))
      .stroke(style: StrokeStyle(lineWidth: 1.85 * size / 24, lineCap: .round, lineJoin: .round))
      .frame(width: size, height: size)
      .accessibilityHidden(true)
  }
}

/// Adds subtle elevation shadow behind `ReaderDock` on iOS 17/18 and when
/// Reduce Transparency is enabled so the dock separates cleanly over pure white pages.
/// No-op on iOS 26+ when Liquid Glass supplies its own optical lift.
private struct ReaderDockFallbackShadow: ViewModifier {
  @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
  @Environment(\.colorScheme) private var colorScheme

  func body(content: Content) -> some View {
    if #available(iOS 26, *), !reduceTransparency {
      content
    } else {
      content.shadow(
        color: .black.opacity(colorScheme == .dark ? 0.36 : 0.14),
        radius: 12,
        y: 6
      )
    }
  }
}

/// `.reader-dock`: ONE regular Liquid Glass capsule backing (with iOS 17/18 material
/// and Reduce Transparency fallbacks) wrapping Comments (N), the high-contrast gold
/// pending-Ask jump (hidden at zero), and the Voice note button (hidden when unavailable).
struct ReaderDock: View {
  let commentsLabel: String
  let askLabel: String?
  var showVoice = true
  let onComments: () -> Void
  let onAsks: () -> Void
  let onMic: () -> Void
  var nativeComments = false
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  var body: some View {
    Group {
      if dynamicTypeSize.isAccessibilitySize {
        VStack(alignment: .leading, spacing: 6) {
          commentsButton(fullWidth: true)
          if askLabel != nil || showVoice {
            HStack(spacing: 8) {
              if let askLabel {
                goldAskButton(askLabel)
              }
              Spacer(minLength: 0)
              if showVoice {
                voiceButton
              }
            }
          }
        }
        .padding(8)
        .oaGlassSurface(in: RoundedRectangle(cornerRadius: 24, style: .continuous), interactive: false)
      } else {
        HStack(spacing: 6) {
          commentsButton(fullWidth: false)
          Spacer(minLength: 0)
          if let askLabel {
            goldAskButton(askLabel)
          }
          if showVoice {
            voiceButton
          }
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 5)
        .oaGlassCapsule(interactive: false)
      }
    }
    .modifier(ReaderDockFallbackShadow())
    .accessibilityElement(children: .contain)
  }

  private func commentsButton(fullWidth: Bool) -> some View {
    Button(action: onComments) {
      HStack(spacing: 7) {
        Image(systemName: "bubble.left")
          .font(.system(size: 15, weight: .semibold))
          .accessibilityHidden(true)
        Text(commentsLabel)
          .font(.subheadline.weight(.semibold))
          .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
      }
      .foregroundStyle(OA.text)
      .padding(.horizontal, 12)
      .frame(maxWidth: fullWidth ? .infinity : nil, alignment: .leading)
      .frame(minHeight: 44)
      .contentShape(Capsule())
    }
    .buttonStyle(OAPressStyle())
    .accessibilityIdentifier("reader-dock-comments")
  }

  private func goldAskButton(_ label: String) -> some View {
    Button(action: onAsks) {
      Text(label)
        .font(.subheadline.weight(.semibold))
        .lineLimit(1)
        .foregroundStyle(readerGoldInk)
        .padding(.horizontal, 12)
        .frame(minWidth: 44, minHeight: 44)
        .background(readerGoldBackground, in: Capsule())
        .contentShape(Capsule())
    }
    .buttonStyle(OAPressStyle())
    .accessibilityHint("Jump to unanswered ask waiting on you")
    .accessibilityIdentifier("reader-ask-jump")
  }

  private var voiceButton: some View {
    Button(action: onMic) {
      Image(systemName: "mic.fill")
        .font(.system(size: 16, weight: .semibold))
        .foregroundStyle(OA.accentText)
        .frame(width: 44, height: 44)
        .background(OA.accent, in: Circle())
        .contentShape(Circle())
    }
    .buttonStyle(OAPressStyle())
    .accessibilityLabel("Voice note")
    .accessibilityIdentifier("reader-dock-voice")
  }
}

// MARK: - Comments / Asks sheet (legacy path when nativeComments == false)

struct CommentsSheet: View {
  @Bindable var model: ReaderModel
  @Binding var filter: ReaderThreadFilter
  var composerFocused: FocusState<Bool>.Binding
  let onDone: () -> Void
  /// The composer's mic: the Voice Comment sheet takes this sheet's place.
  let onVoice: () -> Void
  @State private var confirmDiscardDraft = false
  @State private var sendFailed = false
  @State private var pendingAnswer: (card: ReaderModel.AskCard, optionId: String)?

  private var hasDraft: Bool {
    !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 12) {
        HStack(spacing: 8) {
          Text("Comments")
            .font(.headline)
            .foregroundStyle(OA.text)
          Spacer(minLength: 8)
          if hasDraft {
            Button("Discard", role: .destructive) {
              confirmDiscardDraft = true
            }
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(OA.danger)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
          }
          Button("Done", action: onDone)
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(OA.accentFg)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }

        ReaderThreadFilterControl(selection: $filter, threads: model.threads)

        if filter == .all && model.canWriteComments {
          Composer(
            model: model,
            focused: composerFocused,
            canUseVoice: model.canUseVoiceComments,
            onSend: { Task { await submitDraft() } },
            onVoice: onVoice
          )
        }

        if let message = model.actionError {
          HStack(spacing: 8) {
            Text(message)
              .font(.footnote)
              .foregroundStyle(OA.danger)
              .frame(maxWidth: .infinity, alignment: .leading)
            if let retry = pendingAnswer {
              Button("Retry") {
                Task { await submitAnswer(retry.card, optionId: retry.optionId) }
              }
              .buttonStyle(OAButtonStyle(minimumHitSize: 44))
              .disabled(model.sending)
            }
          }
        } else if case .failed(let message) = model.commentsState {
          HStack(spacing: 8) {
            Text(message)
              .font(.footnote)
              .foregroundStyle(OA.danger)
              .frame(maxWidth: .infinity, alignment: .leading)
            Button("Retry") {
              Task {
                if sendFailed && hasDraft {
                  await submitDraft()
                } else {
                  sendFailed = false
                  await model.loadComments()
                }
              }
            }
            .buttonStyle(OAButtonStyle(minimumHitSize: 44))
            .disabled(model.sending)
          }
        }

        threadList
      }
      .padding(16)
    }
    .scrollBounceBehavior(.basedOnSize)
    .onChange(of: hasDraft) { _, present in
      if !present { sendFailed = false }
    }
    .confirmationDialog(
      "Discard draft?",
      isPresented: $confirmDiscardDraft,
      titleVisibility: .visible
    ) {
      Button("Discard Draft", role: .destructive) {
        model.draft = ""
        model.notifyPageAgent = true
        sendFailed = false
      }
      Button("Keep Draft", role: .cancel) {}
    }
  }

  @ViewBuilder private var threadList: some View {
    let threads = ReaderThreadFilter.threads(in: model.threads, for: filter)
    ForEach(threads) { thread in
      if let askSummary = ReaderThreadFilter.primaryAsk(in: thread) {
        if askSummary.ask.isOpen && ReaderThreadFilter.isOpen(thread),
           let askCard = model.askCard(for: askSummary.id) {
          SheetAskCard(card: askCard, sending: model.sending) { optionId in
            Task { await submitAnswer(askCard, optionId: optionId) }
          }
        } else {
          SheetDecisionCard(card: askSummary, resolved: ReaderThreadFilter.isResolved(thread))
        }
      } else if let root = thread.comments.first {
        SheetCommentCard(
          comment: root,
          replies: thread.comments.count - 1,
          resolved: ReaderThreadFilter.isResolved(thread)
        )
      }
    }
    if model.commentsState == .loaded && threads.isEmpty {
      Text(emptyMessage)
        .font(.subheadline)
        .foregroundStyle(OA.muted)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
    }
  }

  private var emptyMessage: String {
    switch filter {
    case .all: model.canWriteComments ? "No comments yet. Start one above." : "No comments yet."
    case .asks: "No open asks."
    case .resolved: "No resolved threads."
    }
  }

  private func submitDraft() async {
    sendFailed = false
    if await model.sendDraft() {
      sendFailed = false
    } else {
      sendFailed = true
    }
  }

  private func submitAnswer(_ card: ReaderModel.AskCard, optionId: String) async {
    pendingAnswer = (card, optionId)
    if await model.answer(card, optionId: optionId) {
      pendingAnswer = nil
      UIImpactFeedbackGenerator(style: .medium).impactOccurred()
    }
  }
}

private let sheetCardPadding = OA.cardPaddingCompact

struct SheetAskCard: View {
  let card: ReaderModel.AskCard
  var sending = false
  let onAnswer: (String) -> Void

  var body: some View {
    let ask = card.ask
    let canDecide = ask.role == "decide"
    OACard(padding: sheetCardPadding) {
      HStack {
        OAPill(text: "Open ask · \(card.comment.author.name)", tone: .amber)
        Spacer(minLength: 6)
        Text(Presentation.relativeTime(card.comment.createdAt)).oaText(12).foregroundStyle(OA.muted)
      }
      Text(ask.question)
        .oaText(13.5, 600)
        .foregroundStyle(OA.text)
        .fixedSize(horizontal: false, vertical: true)
      if canDecide {
        let primary = Presentation.primaryOptionId(ask)
        ViewThatFits(in: .horizontal) {
          HStack(spacing: 7) { buttons(ask, primary: primary, fill: true) }
          VStack(spacing: 7) { buttons(ask, primary: primary, fill: true) }
        }
        .disabled(sending)
        if sending {
          HStack(spacing: 8) {
            ProgressView()
            Text("Waiting for confirmation…").font(.footnote).foregroundStyle(OA.text2)
          }
        }
      } else {
        let waiting = ask.waitingFor.isEmpty ? "the decider" : ask.waitingFor.joined(separator: ", ")
        Text("Waiting on \(waiting).").font(.oa(12.5)).foregroundStyle(OA.muted)
      }
    }
  }

  @ViewBuilder private func buttons(_ ask: CommentAsk, primary: String?, fill: Bool) -> some View {
    ForEach(ask.options) { option in
      Button(option.label) { onAnswer(option.id) }
        .buttonStyle(OAButtonStyle(kind: option.id == primary ? .accent : .plain, fullWidth: fill, minimumHitSize: 44))
    }
  }
}

struct SheetCommentCard: View {
  let comment: Comment
  let replies: Int
  var resolved = false

  var body: some View {
    OACard(padding: sheetCardPadding) {
      HStack {
        Text(comment.author.name).oaText(12, 700).foregroundStyle(OA.text)
        Spacer(minLength: 6)
        Text(Presentation.relativeTime(comment.createdAt)).oaText(12).foregroundStyle(OA.muted)
      }
      Text(comment.body)
        .oaText(13)
        .foregroundStyle(OA.text2)
        .fixedSize(horizontal: false, vertical: true)
      if resolved {
        Text(replies > 0 ? "Resolved · \(replies) \(replies == 1 ? "reply" : "replies")" : "Resolved")
          .oaText(12).foregroundStyle(OA.success)
      } else if replies > 0 {
        Text(replies == 1 ? "1 reply" : "\(replies) replies").oaText(12).foregroundStyle(OA.muted)
      }
    }
  }
}

struct SheetDecisionCard: View {
  let card: ReaderAskSummary
  var resolved = false

  var body: some View {
    let ask = card.ask
    OACard(padding: sheetCardPadding) {
      HStack {
        if ask.withdrawn != nil {
          OAPill(text: "Withdrawn · \(card.comment.author.name)", tone: .neutral)
        } else if resolved {
          OAPill(text: "Resolved · \(card.comment.author.name)", tone: .success)
        } else {
          OAPill(text: "Selected · \(card.comment.author.name)", tone: .success)
        }
        Spacer(minLength: 6)
        Text(Presentation.relativeTime(ask.answer?.at ?? card.comment.createdAt))
          .oaText(12).foregroundStyle(OA.muted)
      }
      Text(ask.question)
        .oaText(13.5, 600)
        .foregroundStyle(OA.text)
        .fixedSize(horizontal: false, vertical: true)
      if let answered = Presentation.answeredLabel(ask) {
        Label(answered, systemImage: "checkmark")
          .labelStyle(TightLabelStyle())
          .font(.oa(13, .semibold))
          .foregroundStyle(OA.success)
          .padding(.vertical, 10)
          .padding(.horizontal, 12)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(OA.successSoft, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      }
    }
  }
}

/// The sheet composer: a field and the round accent button (mic opens
/// Voice-to-Comment when empty and permitted; send when there is text).
struct Composer: View {
  @Bindable var model: ReaderModel
  var focused: FocusState<Bool>.Binding
  var canUseVoice = true
  var onSend: (() -> Void)? = nil
  let onVoice: () -> Void

  var body: some View {
    let hasText = !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    if model.pageAgent != nil {
      VStack(spacing: 4) {
        TextField(
          "Reply or @mention an agent...", text: $model.draft,
          prompt: OA.prompt("Reply or @mention an agent..."), axis: .vertical
        )
        .font(.oa(14.5))
        .foregroundStyle(OA.text)
        .tint(OA.accent)
        .lineLimit(1...4)
        .focused(focused)
        .submitLabel(.send)
        .onSubmit {
          if let onSend { onSend() }
          else { Task { await model.sendDraft() } }
        }
        .padding(.vertical, 4)
        LegacyNotifyRow(model: model, style: .embedded)
        HStack(spacing: 8) {
          Spacer()
          if hasText || canUseVoice {
            actionButton(hasText: hasText)
          }
        }
      }
      .padding(10)
      .background(OA.surface2, in: RoundedRectangle(cornerRadius: 14))
      .overlay(
        RoundedRectangle(cornerRadius: 14)
          .strokeBorder(focused.wrappedValue ? OA.accent : OA.sep, lineWidth: 1)
      )
      .padding(.top, 4)
    } else {
      HStack(spacing: 8) {
        TextField(
          "Reply or @mention an agent...", text: $model.draft,
          prompt: OA.prompt("Reply or @mention an agent..."), axis: .vertical
        )
        .lineLimit(1...4)
        .focused(focused)
        .submitLabel(.send)
        .onSubmit {
          if let onSend { onSend() }
          else { Task { await model.sendDraft() } }
        }
        .oaInput(.sheet, focused: focused.wrappedValue, multiline: true)
        if hasText || canUseVoice {
          actionButton(hasText: hasText)
        }
      }
      .padding(.top, 4)
    }
  }

  private func actionButton(hasText: Bool) -> some View {
    Button {
      if hasText {
        if let onSend { onSend() }
        else { Task { await model.sendDraft() } }
      } else {
        focused.wrappedValue = false
        onVoice()
      }
    } label: {
      Group {
        if model.sending {
          ProgressView().tint(OA.accentText)
        } else if hasText {
          Image(systemName: "arrow.up").font(.system(size: 16, weight: .semibold))
        } else {
          Image(systemName: "mic.fill").font(.system(size: 16, weight: .semibold))
        }
      }
      .foregroundStyle(OA.accentText)
      .frame(width: 40, height: 40)
      .background(OA.accent, in: Circle())
      .frame(minWidth: 44, minHeight: 44)
      .contentShape(Circle())
    }
    .buttonStyle(OAPressStyle())
    .accessibilityLabel(model.sending ? "Sending" : hasText ? "Send comment" : "Voice to comment")
    .disabled(model.sending)
  }
}
#endif
