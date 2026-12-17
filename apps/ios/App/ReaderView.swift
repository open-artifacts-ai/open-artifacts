import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
import UIKit

/// DoR screen 4: sandboxed WKWebView reader with a native nav bar, a floating
/// dock, and the native Comments/Asks sheet.
struct ReaderView: View {
  @State var model: ReaderModel
  let backTitle: String
  @State private var nativeComments: Bool?
  @State private var sheetOpen: Bool
  @State private var voiceOpen: Bool
  /// Voice was opened from the sheet's mic: closing it goes back to the sheet.
  @State private var voiceFromSheet = false
  @State private var replyThreadId: String?
  @FocusState private var composerFocused: Bool
  @Environment(StudioEnvironment.self) private var env
  @Environment(\.dismiss) private var dismiss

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

  private var legacyReader: some View {
    VStack(spacing: 0) {
      nav
      // The DoR's body: the page, the dock, and the sheets with their scrim.
      // The top bar is outside it, so a sheet never dims the bar.
      ZStack(alignment: .bottom) {
        OA.bg.ignoresSafeArea(edges: .bottom)
        ZStack {
          OA.surface.ignoresSafeArea(edges: .bottom)
          page(for: model.source)
        }
        // The voice states fade the page to 45% behind the composer: one
        // group over `--ios-bg`, not each layer on its own.
        .compositingGroup()
        .opacity(voiceOpen ? 0.45 : 1)
        if !sheetOpen && !voiceOpen {
          ReaderDock(
            commentsLabel: Presentation.commentsLabel(model.commentCount),
            askLabel: model.askPillLabel,
            onComments: { open(tab: .comments) },
            onAsks: { open(tab: .comments) },
            onMic: { openVoice(fromSheet: false) }
          )
          .padding(.horizontal, 12)
          .padding(.bottom, 12)
          .transition(.move(edge: .bottom).combined(with: .opacity))
        }
      }
      .oaSheet(isPresented: $sheetOpen) {
        CommentsSheet(
          model: model, composerFocused: $composerFocused, onDone: { sheetOpen = false },
          onVoice: { openVoice(fromSheet: true) }
        )
      }
      // Dictation ends on Cancel, Send or the back control, not on a stray tap.
      .oaSheet(isPresented: $voiceOpen, dismissOnScrimTap: false) {
        VoiceComposerSheet(model: model, onClose: closeVoice, replyThreadId: replyThreadId)
      }
    }
    .toolbar(.hidden, for: .navigationBar)
    .toolbar(.hidden, for: .tabBar)
    .animation(.snappy(duration: 0.22), value: sheetOpen)
    .animation(.snappy(duration: 0.22), value: voiceOpen)
    .task { await model.load() }
  }

  /// `.reader-nav`. The voice states draw their own variant: the back
  /// control reads "Reader" and closes the composer, the title is bold with
  /// no version line, and a blank 42pt spacer holds the share button's place.
  @ViewBuilder private var nav: some View {
    let title = model.title.isEmpty ? " " : model.title
    if voiceOpen {
      ReaderStyleNav(backTitle: "Reader", title: title, subtitle: nil, titleWeight: 700, onBack: closeVoice) {
        Color.clear.frame(width: 42, height: 1)
      }
    } else {
      ReaderStyleNav(
        backTitle: backTitle,
        title: title,
        subtitle: model.version > 0 ? Presentation.versionLabel(model.version) : nil,
        onBack: { dismiss() }
      ) {
        if let url = env.pageURL(artifactId: model.artifactId) {
          ShareLink(item: url) { OAIcon(.share, size: 16) }
            .buttonStyle(OAButtonStyle(kind: .text, hPadding: 6))
            .accessibilityLabel("Share")
        }
      }
    }
  }

  private func open(tab: ReaderModel.SheetTab) {
    model.sheetTab = tab
    sheetOpen = true
  }

  /// Voice never stacks on the Comments sheet: it takes its place.
  private func openVoice(fromSheet: Bool) {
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
      ArtifactWebView(source: source, workspaceOrigin: env.workspaceOrigin)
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

/// `.reader-dock`: Comments (N), the amber ask pill (hidden at zero), the mic.
struct ReaderDock: View {
  let commentsLabel: String
  let askLabel: String?
  let onComments: () -> Void
  let onAsks: () -> Void
  let onMic: () -> Void
  var nativeComments = false

  var body: some View {
    HStack(spacing: 8) {
      Button(action: onComments) {
        HStack(spacing: 8) {
          if nativeComments { ReaderBubble(size: 16) }
          else { OAIcon(.chat, size: 14) }
          Text(commentsLabel)
        }
      }
      .buttonStyle(OAButtonStyle())
      Spacer(minLength: 0)
      if let askLabel {
        Button(askLabel, action: onAsks).buttonStyle(OAButtonStyle(kind: .amber))
        Spacer(minLength: 0)
      }
      OACircleButton(icon: .mic, size: 34, label: "Voice note", action: onMic)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 7)
    .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    .background {
      RoundedRectangle(cornerRadius: 16, style: .continuous)
        .fill(OA.chrome)
        .shadow(color: OA.dockShadow.color, radius: OA.dockShadow.radius, y: OA.dockShadow.y)
    }
    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(OA.sep, lineWidth: OA.hairline))
  }
}

// MARK: - Comments / Asks sheet

/// The Comments / Decisions sheet's rows, for an `OASheet` (which supplies
/// the grabber, the padding and the 11pt gap).
struct CommentsSheet: View {
  @Bindable var model: ReaderModel
  var composerFocused: FocusState<Bool>.Binding
  let onDone: () -> Void
  /// The composer's mic: the Voice Comment sheet takes this sheet's place.
  let onVoice: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 11) {
      HStack(spacing: 8) {
        OASegmented(
          items: [
            .init(tag: ReaderModel.SheetTab.comments, title: Presentation.commentsLabel(model.commentCount)),
            .init(tag: .decisions, title: "Decisions"),
          ],
          selection: $model.sheetTab
        )
        .frame(width: 210)
        Spacer(minLength: 8)
        Button("Done", action: onDone).buttonStyle(OAButtonStyle())
      }

      switch model.sheetTab {
      case .comments: commentsTab
      case .decisions: decisionsTab
      }

      Composer(model: model, focused: composerFocused, onVoice: onVoice)
    }
  }

  @ViewBuilder private var commentsTab: some View {
    if let message = model.actionError {
      Text(message).oaText(13).foregroundStyle(OA.danger).frame(maxWidth: .infinity, alignment: .leading)
    } else if case .failed(let message) = model.commentsState {
      Text(message).oaText(13).foregroundStyle(OA.danger).frame(maxWidth: .infinity, alignment: .leading)
    }
    ForEach(model.openAsks) { card in
      SheetAskCard(card: card) { optionId in
        Task {
          if await model.answer(card, optionId: optionId) {
            UIImpactFeedbackGenerator(style: .medium).impactOccurred()
          }
        }
      }
    }
    ForEach(model.commentThreads) { thread in
      if let root = thread.comments.first {
        SheetCommentCard(comment: root, replies: thread.comments.count - 1)
      }
    }
    if model.commentsState == .loaded && model.openAsks.isEmpty && model.commentThreads.isEmpty {
      Text("No comments yet. Start one below.")
        .oaText(13)
        .foregroundStyle(OA.muted)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
    }
  }

  @ViewBuilder private var decisionsTab: some View {
    ForEach(model.decidedAsks) { card in
      SheetDecisionCard(card: card)
    }
    if model.decidedAsks.isEmpty {
      Text("No decisions on this page yet.")
        .oaText(13)
        .foregroundStyle(OA.muted)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
    }
  }
}

private let sheetCardPadding = OA.cardPaddingCompact

struct SheetAskCard: View {
  let card: ReaderModel.AskCard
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
      } else {
        Text("Waiting on the decider.").font(.oa(12.5)).foregroundStyle(OA.muted)
      }
    }
  }

  @ViewBuilder private func buttons(_ ask: CommentAsk, primary: String?, fill: Bool) -> some View {
    ForEach(ask.options) { option in
      Button(option.label) { onAnswer(option.id) }
        .buttonStyle(OAButtonStyle(kind: option.id == primary ? .accent : .plain, fullWidth: fill))
    }
  }
}

struct SheetCommentCard: View {
  let comment: Comment
  let replies: Int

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
      if replies > 0 {
        Text(replies == 1 ? "1 reply" : "\(replies) replies").oaText(12).foregroundStyle(OA.muted)
      }
    }
  }
}

struct SheetDecisionCard: View {
  let card: ReaderModel.AskCard

  var body: some View {
    let ask = card.ask
    OACard(padding: sheetCardPadding) {
      HStack {
        if ask.withdrawn != nil {
          OAPill(text: "Withdrawn · \(card.comment.author.name)", tone: .neutral)
        } else {
          OAPill(text: "Decided · \(card.comment.author.name)", tone: .success)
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
/// Voice-to-Comment when empty; send when there is text).
struct Composer: View {
  @Bindable var model: ReaderModel
  var focused: FocusState<Bool>.Binding
  let onVoice: () -> Void

  var body: some View {
    let hasText = !model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    HStack(spacing: 8) {
      TextField(
        "Reply or @mention an agent...", text: $model.draft,
        prompt: OA.prompt("Reply or @mention an agent..."), axis: .vertical
      )
      .lineLimit(1...4)
      .focused(focused)
      .submitLabel(.send)
      .onSubmit { Task { await model.sendDraft() } }
      .oaInput(.sheet, focused: focused.wrappedValue, multiline: true)
      // Send (with text) is a state the DoR does not draw; the mic is.
      Group {
        if hasText {
          OACircleButton(systemImage: "arrow.up", size: 38, label: "Send comment") {
            Task { await model.sendDraft() }
          }
        } else {
          OACircleButton(icon: .mic, size: 38, label: "Voice to comment") {
            focused.wrappedValue = false
            onVoice()
          }
        }
      }
      .disabled(model.sending)
    }
    .padding(.top, 4)
  }
}
#endif
