import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
import UIKit

/// DoR screen 4: sandboxed WKWebView reader with a native nav bar, a floating
/// dock, and the native Comments/Asks sheet.
struct ReaderView: View {
  @State var model: ReaderModel
  let backTitle: String
  @State private var sheetOpen: Bool
  @State private var voiceOpen: Bool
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
    VStack(spacing: 0) {
      ReaderStyleNav(
        backTitle: backTitle,
        title: model.title.isEmpty ? " " : model.title,
        subtitle: model.version > 0 ? Presentation.versionLabel(model.version) : nil,
        onBack: { dismiss() }
      ) {
        if let url = env.pageURL(artifactId: model.artifactId) {
          ShareLink(item: url) {
            Image(systemName: "square.and.arrow.up")
              .font(.system(size: 15, weight: .medium))
              .foregroundStyle(OA.accentFg)
              .frame(width: 28, height: 28)
          }
          .accessibilityLabel("Share")
        }
      }
      ZStack(alignment: .bottom) {
        OA.surface.ignoresSafeArea(edges: .bottom)
        page(for: model.source)
        if !sheetOpen && !voiceOpen {
          ReaderDock(
            commentsLabel: Presentation.commentsLabel(model.commentCount),
            askLabel: model.askPillLabel,
            onComments: { open(tab: .comments) },
            onAsks: { open(tab: .comments) },
            onMic: { voiceOpen = true }
          )
          .padding(.horizontal, 12)
          .padding(.bottom, 12)
          .transition(.move(edge: .bottom).combined(with: .opacity))
        }
      }
    }
    .background(OA.surface.ignoresSafeArea())
    .toolbar(.hidden, for: .navigationBar)
    .toolbar(.hidden, for: .tabBar)
    .sheet(isPresented: $sheetOpen) {
      CommentsSheet(model: model, composerFocused: $composerFocused, onDone: { sheetOpen = false })
        .presentationDetents([.medium, .large])
        .presentationCornerRadius(22)
        .presentationDragIndicator(.visible)
        .presentationBackground(OA.surface)
    }
    .sheet(isPresented: $voiceOpen, onDismiss: { replyThreadId = nil }) {
      VoiceComposerSheet(model: model, onClose: { voiceOpen = false }, replyThreadId: replyThreadId)
        .voiceSheetPresentation()
    }
    .animation(.snappy(duration: 0.22), value: sheetOpen)
    .task { await model.load() }
  }

  private func open(tab: ReaderModel.SheetTab) {
    model.sheetTab = tab
    sheetOpen = true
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

/// `.reader-nav`: back, centered title + subtitle, trailing control.
struct ReaderStyleNav<Trailing: View>: View {
  let backTitle: String
  let title: String
  let subtitle: String?
  let onBack: () -> Void
  @ViewBuilder var trailing: Trailing

  var body: some View {
    ZStack {
      VStack(spacing: 1) {
        Text(title).font(.oa(13.5, .semibold)).foregroundStyle(OA.text).lineLimit(1).truncationMode(.tail)
        if let subtitle {
          Text(subtitle).font(.oa(10.5)).foregroundStyle(OA.muted).lineLimit(1)
        }
      }
      .padding(.horizontal, 96)
      HStack {
        Button(action: onBack) {
          HStack(spacing: 3) {
            Image(systemName: "chevron.left").font(.system(size: 14, weight: .semibold))
            Text(backTitle).font(.oa(13, .semibold)).lineLimit(1)
          }
          .foregroundStyle(OA.accentFg)
          .frame(maxWidth: 92, alignment: .leading)
          .frame(height: 44)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Back to \(backTitle)")
        Spacer()
        trailing
      }
      .padding(.horizontal, 12)
    }
    .frame(height: 44)
    .background(.bar)
    .background(OA.chrome)
    .overlay(alignment: .bottom) { Rectangle().fill(OA.sep).frame(height: OA.hairline) }
  }
}

/// `.reader-dock`: Comments (N), the amber ask pill (hidden at zero), the mic.
struct ReaderDock: View {
  let commentsLabel: String
  let askLabel: String?
  let onComments: () -> Void
  let onAsks: () -> Void
  let onMic: () -> Void

  var body: some View {
    HStack(spacing: 8) {
      Button(action: onComments) {
        Label(commentsLabel, systemImage: "bubble.left").labelStyle(TightLabelStyle(spacing: 8))
      }
      .buttonStyle(OAButtonStyle())
      Spacer(minLength: 0)
      if let askLabel {
        Button(askLabel, action: onAsks).buttonStyle(OAButtonStyle(kind: .amber))
        Spacer(minLength: 0)
      }
      OACircleButton(systemImage: "mic", size: 34, label: "Voice note", action: onMic)
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 7)
    .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    .background(OA.chrome, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(OA.sep, lineWidth: OA.hairline))
    .shadow(color: .black.opacity(0.16), radius: 12, y: 8)
  }
}

extension View {
  /// The Voice Comment sheet: medium and large, surface background.
  func voiceSheetPresentation() -> some View {
    presentationDetents([.medium, .large])
      .presentationCornerRadius(22)
      .presentationDragIndicator(.visible)
      .presentationBackground(OA.surface)
      .interactiveDismissDisabled()
  }
}

// MARK: - Comments / Asks sheet

struct CommentsSheet: View {
  @Bindable var model: ReaderModel
  var composerFocused: FocusState<Bool>.Binding
  let onDone: () -> Void
  @State private var voiceOpen = false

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
      .padding(.top, 14)

      ScrollView {
        VStack(spacing: 11) {
          switch model.sheetTab {
          case .comments: commentsTab
          case .decisions: decisionsTab
          }
        }
        .padding(.bottom, 4)
      }
      .scrollBounceBehavior(.basedOnSize)

      Composer(model: model, focused: composerFocused, onVoice: { voiceOpen = true })
    }
    .padding(.horizontal, 16)
    .padding(.bottom, 16)
    .sheet(isPresented: $voiceOpen) {
      VoiceComposerSheet(model: model, onClose: { voiceOpen = false })
        .voiceSheetPresentation()
    }
  }

  @ViewBuilder private var commentsTab: some View {
    if case .failed(let message) = model.commentsState {
      Text(message).font(.oa(13)).foregroundStyle(OA.danger).frame(maxWidth: .infinity, alignment: .leading)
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
        .font(.oa(13))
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
        .font(.oa(13))
        .foregroundStyle(OA.muted)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 24)
    }
  }
}

private let sheetCardPadding = EdgeInsets(top: 11, leading: 12, bottom: 11, trailing: 12)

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
        Text(Presentation.relativeTime(card.comment.createdAt)).font(.oa(12)).foregroundStyle(OA.muted)
      }
      Text(ask.question)
        .font(.oa(13.5, .semibold))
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
        Text(comment.author.name).font(.oa(12, .bold)).foregroundStyle(OA.text)
        Spacer(minLength: 6)
        Text(Presentation.relativeTime(comment.createdAt)).font(.oa(12)).foregroundStyle(OA.muted)
      }
      Text(comment.body)
        .font(.oa(13))
        .foregroundStyle(OA.text2)
        .fixedSize(horizontal: false, vertical: true)
      if replies > 0 {
        Text(replies == 1 ? "1 reply" : "\(replies) replies").font(.oa(12)).foregroundStyle(OA.muted)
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
          .font(.oa(12)).foregroundStyle(OA.muted)
      }
      Text(ask.question)
        .font(.oa(13.5, .semibold))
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
      TextField("Reply or @mention an agent...", text: $model.draft, axis: .vertical)
        .lineLimit(1...4)
        .font(.oa(13.5))
        .foregroundStyle(OA.text)
        .focused(focused)
        .submitLabel(.send)
        .onSubmit { Task { await model.sendDraft() } }
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
        .frame(minHeight: 38)
        .background(OA.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 10, style: .continuous)
            .strokeBorder(focused.wrappedValue ? OA.accent : OA.sep, lineWidth: 1)
        )
      OACircleButton(
        systemImage: hasText ? "arrow.up" : "mic",
        size: 38,
        label: hasText ? "Send comment" : "Voice to comment"
      ) {
        if hasText {
          Task { await model.sendDraft() }
        } else {
          focused.wrappedValue = false
          onVoice()
        }
      }
      .disabled(model.sending)
    }
    .padding(.top, 4)
  }
}
#endif
