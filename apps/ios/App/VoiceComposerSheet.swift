import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
import UIKit

/// DoR screen 5: the Voice Comment sheet. Distinct, accessible states for
/// permission, service fallback, listening, partial speech, finishing, review,
/// denial, interruption, and silence. Posting requires an explicit Send/Post tap.
struct VoiceComposerSheet: View {
  let model: ReaderModel
  let onClose: () -> Void
  var replyThreadId: String?
  @State private var dictation = SpeechDictation()
  @State private var draft: CommentDraft
  @State private var posting = false
  @State private var notify: LegacyNotifyController
  @State private var directoryTargets: [MentionTarget] = []
  @State private var editorFocus: Int?
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.colorSchemeContrast) private var contrast

  private var quickMentionTargets: [MentionTarget] {
    directoryTargets.isEmpty ? model.mentionableTargets : directoryTargets
  }

  init(model: ReaderModel, onClose: @escaping () -> Void, replyThreadId: String? = nil) {
    self.model = model
    self.onClose = onClose
    self.replyThreadId = replyThreadId
    let initialDraft = CommentDraft(model.draft, notifyPageAgent: model.notifyPageAgent)
    _draft = State(initialValue: initialDraft)
    let controller = LegacyNotifyController(model: model, replyThreadID: replyThreadId)
    controller.draft = initialDraft
    _notify = State(initialValue: controller)
  }

  private var hasPartialSpeech: Bool {
    !dictation.state.transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private var isListeningFooterVisible: Bool {
    !dictation.awaitingPermissionPrompt &&
    !dictation.awaitingNetworkFallback &&
    dictation.state.phase == .listening
  }

  private var isReviewFooterVisible: Bool {
    !dictation.awaitingPermissionPrompt &&
    !dictation.awaitingNetworkFallback &&
    dictation.state.phase == .review
  }

  /// The sheet's pinned header above scrollable content, with the
  /// listening/finishing indicator, Notify row, and primary actions pinned
  /// in a bottom safe-area inset.
  var body: some View {
    VStack(spacing: 0) {
      HStack {
        Text(replyThreadId == nil ? "Voice comment" : "Voice reply")
          .font(.oa(17, .bold))
          .foregroundStyle(OA.text)
          .accessibilityAddTraits(.isHeader)
        Spacer()
        Button("Cancel") {
          model.draft = dictation.cancel()
          onClose()
        }
        .font(.oa(15, .semibold))
        .foregroundStyle(OA.accentFg)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
      }
      .padding(EdgeInsets(
        top: 16,
        leading: 16,
        bottom: dictation.state.phase == .review ? 8 : 11,
        trailing: 16
      ))

      ScrollViewReader { scrollProxy in
        ScrollView {
          VStack(alignment: .leading, spacing: dictation.state.phase == .review ? 8 : 11) {
            // Quoted passage matching `t1ia9hczm6Ud8YjC` v3 `.quote` and `NativeReader.quoteHeader`.
            // The denied state draws neither this card nor the mention strip.
          if let anchor = model.voiceAnchor?.trimmingCharacters(in: .whitespacesAndNewlines), !anchor.isEmpty,
             dictation.state.phase != .denied {
            VStack(alignment: .leading, spacing: 2) {
              Text(model.version > 0 ? "\(model.title) \u{00B7} v\(model.version)" : model.title)
                .font(.oa(12, .semibold))
                .foregroundStyle(OA.accentFg)
              Text("\u{201C}\(anchor)\u{201D}")
                .font(.oa(14))
                .foregroundStyle(OA.text)
                .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .frame(minHeight: 56)
            .background(OA.accentSoft, in: UnevenRoundedRectangle(bottomTrailingRadius: 9, topTrailingRadius: 9))
            .overlay(alignment: .leading) { Rectangle().fill(OA.accentFg).frame(width: 3) }
            .accessibilityElement(children: .contain)
          }
          if !quickMentionTargets.isEmpty,
             dictation.state.phase != .denied,
             !dictation.awaitingPermissionPrompt,
             !dictation.awaitingNetworkFallback {
            ScrollView(.horizontal, showsIndicators: false) {
              HStack(spacing: 8) {
                ForEach(quickMentionTargets) { person in
                  Button {
                    insertQuickMention(person)
                  } label: {
                    MentionRow(target: person, quick: true)
                  }
                  .buttonStyle(.plain)
                  .accessibilityLabel("Mention \(person.name)")
                  .accessibilityIdentifier("mention-" + person.id)
                }
              }
            }
            .disabled(dictation.isFinishing || dictation.state.phase == .requestingPermission)
          }
          phaseBody
          Color.clear
            .frame(height: 1)
            .id("voice-transcript-bottom")
            .accessibilityHidden(true)
        }
        .padding(EdgeInsets(
          top: 0,
          leading: 16,
          bottom: (isListeningFooterVisible || isReviewFooterVisible) ? 12 : 24,
          trailing: 16
        ))
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      .scrollBounceBehavior(.basedOnSize)
      .safeAreaInset(edge: .bottom, spacing: 0) {
        if isListeningFooterVisible {
          VStack(alignment: .leading, spacing: 8) {
            if dictation.isFinishing {
              VoiceFinishingBanner()
            } else {
              VoiceWave(
                label: "Listening \u{00B7} \(dictation.state.elapsedLabel)",
                heights: dictation.state.barHeights,
                hasPartialSpeech: hasPartialSpeech
              )
              .accessibilityIdentifier("voice-listening-indicator")
            }
            LegacyNotifyRow(controller: notify, style: .standalone)
            if notify.failedAgentUpdate != nil, let message = model.actionError {
              legacyNotifyErrorBanner(message)
            }
            listeningActions
          }
          .padding(.horizontal, 16)
          .padding(.top, 8)
          .padding(.bottom, 10)
          .background(OA.surface)
          .overlay(alignment: .top) { OAHairline() }
        } else if isReviewFooterVisible {
          reviewActions
            .padding(.horizontal, 16)
            .padding(.top, 10)
            .padding(.bottom, 12)
            .background(OA.surface)
            .overlay(alignment: .top) { OAHairline() }
        }
      }
      .task {
        async let loadDir: Void = loadQuickMentions()
        async let prep: Void = dictation.prepare(base: draft.text)
        _ = await (loadDir, prep)
        draft.update(dictation.state.text)
        notify.draft = draft
      }
      .onChange(of: draft.text, initial: true) { _, _ in
        guard dictation.state.phase == .listening else { return }
        scrollProxy.scrollTo("voice-transcript-bottom", anchor: .bottom)
      }
      .onChange(of: dictation.state.transcript, initial: true) { _, _ in
        guard dictation.state.phase == .listening else { return }
        scrollProxy.scrollTo("voice-transcript-bottom", anchor: .bottom)
      }
      .onChange(of: dictation.state.phase, initial: true) { _, phase in
        guard phase == .listening else { return }
        scrollProxy.scrollTo("voice-transcript-bottom", anchor: .bottom)
      }
      .onChange(of: quickMentionTargets.count) { _, _ in
        guard dictation.state.phase == .listening else { return }
        scrollProxy.scrollTo("voice-transcript-bottom", anchor: .bottom)
      }
      .onChange(of: dictation.state.text) { _, value in
        draft.update(value)
        notify.draft = draft
      }
      .onChange(of: draft) { _, updated in
        if dictation.state.text != updated.text {
          dictation.state.text = updated.text
        }
        notify.draft = updated
      }
      .onChange(of: scenePhase) { _, phase in
        if phase == .active {
          Task { await dictation.recheckIfDenied(base: draft.text) }
        } else if phase == .background, dictation.state.isListening {
          dictation.handleInterruption()
        }
      }
      .onChange(of: dictation.isFinishing) { _, finishing in
        if finishing {
          UIAccessibility.post(notification: .announcement, argument: "Finishing dictation. Waiting for the last words.")
        }
      }
      .onChange(of: dictation.awaitingNetworkFallback) { _, waiting in
        if waiting {
          UIAccessibility.post(
            notification: .announcement,
            argument: "On-device recognition is unavailable. Apple may process speech online."
          )
        }
      }
      .onChange(of: dictation.state.notice) { _, notice in
        if let notice {
          UIAccessibility.post(notification: .announcement, argument: notice)
        }
      }
      .onDisappear {
        _ = dictation.cancel()
      }
      }
    }
  }

  @ViewBuilder private var phaseBody: some View {
    if dictation.awaitingPermissionPrompt {
      VoicePermissionCard(
        draft: dictation.state.text,
        onContinue: { Task { await dictation.confirmPermissionPrompt() } },
        onType: {
          dictation.typeInstead()
          editorFocus = (editorFocus ?? 0) + 1
        }
      )
    } else if dictation.awaitingNetworkFallback {
      VoiceServiceFallbackCard(
        draft: draft.text,
        onContinue: { Task { await dictation.confirmNetworkFallback() } },
        onType: {
          dictation.typeInstead()
          editorFocus = (editorFocus ?? 0) + 1
        }
      )
    } else {
      switch dictation.state.phase {
      case .idle, .requestingPermission:
        VoicePermissionCard(draft: "", onContinue: nil, onType: nil)
      case .denied:
        DeniedCard(
          title: legacyDeniedTitle,
          message: legacyDeniedMessage,
          onSettings: legacyDeniedSettings,
          onRetry: legacyDeniedRetry,
          onType: {
            dictation.typeInstead()
            editorFocus = (editorFocus ?? 0) + 1
          }
        )
      case .failed(let message):
        DeniedCard(
          title: "Dictation stopped",
          message: message,
          onSettings: nil,
          onRetry: { Task { await dictation.start(base: draft.text) } },
          onType: {
            dictation.typeInstead()
            editorFocus = (editorFocus ?? 0) + 1
          }
        )
      case .listening:
        TranscriptCard(
          text: draft.text,
          tokens: draft.tokens,
          caret: !dictation.isFinishing,
          activeSpeech: hasPartialSpeech && !dictation.isFinishing,
          minHeight: 72
        )
      case .review:
        if let notice = dictation.state.notice {
          VoiceReviewBanner(kind: dictation.noticeKind, message: notice)
        }
        MentionEditor(draft: $draft, focus: editorFocus, label: "Comment text")
          .padding(.horizontal, 12)
          .padding(.vertical, 10)
          .frame(minHeight: 76, maxHeight: 92)
          .background(OA.surface2, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
          .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
              .strokeBorder(OA.dividerColor(for: contrast), lineWidth: OA.dividerWidth(for: contrast))
          )
        LegacyNotifyRow(controller: notify, style: .standalone)
        if notify.failedAgentUpdate != nil, let message = model.actionError {
          legacyNotifyErrorBanner(message)
        }
      }
    }
  }

  private var reviewActions: some View {
    HStack(spacing: 8) {
      Button {
        Task { await dictation.start(base: draft.text) }
      } label: {
        HStack(spacing: 8) {
          Image(systemName: "mic")
            .font(.system(size: 13, weight: .semibold))
            .accessibilityHidden(true)
          Text("Dictate more")
        }
      }
      .buttonStyle(OAButtonStyle(size: .regular, minimumHitSize: 44))
      Spacer(minLength: 8)
      Button(posting ? "Posting\u{2026}" : "Post comment") { Task { await post() } }
        .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, minimumHitSize: 44))
        .disabled(draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                  posting || model.sending || notify.blocksSend)
    }
  }

  private var listeningActions: some View {
    HStack(spacing: 8) {
      Button("Stop & edit") {
        Task { if await dictation.stop() { editorFocus = (editorFocus ?? 0) + 1 } }
      }
      .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true, minimumHitSize: 48, minimumHitFrameHeight: 48))
      Button("Send now") {
        Task {
          if await dictation.stop(requireTranscript: true) {
            draft.update(dictation.state.text)
            notify.draft = draft
            await post()
          }
        }
      }
      .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true, minimumHitSize: 48, minimumHitFrameHeight: 48))
      .disabled(!hasPartialSpeech || posting || model.sending || notify.blocksSend)
    }
    .disabled(dictation.isFinishing)
  }

  private var legacyDeniedTitle: String {
    switch dictation.state.deniedReason {
    case .microphone, nil: "Microphone access is turned off"
    case .speech: "Speech Recognition is turned off"
    case .restricted: "Speech Recognition is restricted"
    }
  }

  private var legacyDeniedMessage: String {
    switch dictation.state.deniedReason {
    case .microphone:
      "Allow Microphone access in iOS Settings to dictate comments, then tap Try again, or keep typing below."
    case .speech:
      "Allow Speech Recognition in iOS Settings to dictate comments, then tap Try again, or keep typing below."
    case .restricted:
      "Speech Recognition is restricted on this iPhone. You can keep typing below."
    case nil:
      "Allow Microphone & Speech Recognition in iOS Settings to dictate comments, or keep typing below."
    }
  }

  private var legacyDeniedSettings: (@MainActor () -> Void)? {
    guard dictation.state.deniedReason != .restricted else { return nil }
    return { SpeechDictation.openSystemSettings() }
  }

  private var legacyDeniedRetry: (@MainActor () -> Void)? {
    guard dictation.state.deniedReason != nil else { return nil }
    return {
      _ = Task { await dictation.start(base: dictation.state.text) }
    }
  }

  private func legacyNotifyErrorBanner(_ message: String) -> some View {
    HStack(spacing: 8) {
      Text(message)
        .font(.footnote)
        .foregroundStyle(OA.danger)
        .frame(maxWidth: .infinity, alignment: .leading)
      Button("Retry") {
        Task { await notify.retryFailedAgentUpdate() }
      }
      .buttonStyle(OAButtonStyle(minimumHitSize: 44))
      .disabled(posting || model.sending || notify.isUpdatingRecipients)
      .accessibilityIdentifier("notify-agent-retry")
    }
  }

  private func insertQuickMention(_ person: MentionTarget) {
    if dictation.state.isListening {
      dictation.state.mention(person, in: &draft)
    } else if !draft.recipients.contains(where: { $0.id == person.id }) {
      draft.update(dictation.state.text)
      draft.insert(person)
      dictation.state.text = draft.text
    }
    notify.draft = draft
  }

  private func post() async {
    draft.update(dictation.state.text)
    let text = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, !posting, !model.sending, !notify.blocksSend else { return }
    posting = true
    defer { posting = false }
    if await notify.send(draft: draft) {
      UIImpactFeedbackGenerator(style: .medium).impactOccurred()
      onClose()
    } else {
      // Keep the words and committed mentions in the draft for retry.
      dictation.typeInstead()
    }
  }

  private func loadQuickMentions() async {
    guard let discussion = model.discussion else { return }
    if let people = try? await discussion.directory(artifactId: model.artifactId, query: "", thread: replyThreadId),
       !Task.isCancelled {
      directoryTargets = people
    }
  }
}

private struct VoicePermissionCard: View {
  let draft: String
  let onContinue: (@MainActor () -> Void)?
  let onType: (@MainActor () -> Void)?
  @Environment(\.colorSchemeContrast) private var contrast

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .center, spacing: 12) {
        if onContinue != nil {
          Image(systemName: "mic.badge.plus")
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(OA.accentFg)
            .accessibilityHidden(true)
        } else {
          ProgressView()
            .accessibilityHidden(true)
        }
        VStack(alignment: .leading, spacing: 2) {
          Text("Microphone and speech access")
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(OA.text)
          Text("Allow access to dictate a comment.")
            .font(.footnote)
            .foregroundStyle(OA.text2)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 0)
      }
      if !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        Text(draft)
          .font(.footnote)
          .foregroundStyle(OA.text)
          .lineLimit(3)
          .padding(10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(OA.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      }
      if let onContinue, let onType {
        HStack(spacing: 8) {
          Button("Continue", action: onContinue)
            .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true, minimumHitSize: 44))
          Button("Type instead", action: onType)
            .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true, minimumHitSize: 44))
        }
      }
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(OA.surface2, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .strokeBorder(OA.dividerColor(for: contrast), lineWidth: OA.dividerWidth(for: contrast))
    )
  }
}

private struct VoiceServiceFallbackCard: View {
  let draft: String
  let onContinue: @MainActor () -> Void
  let onType: @MainActor () -> Void
  @Environment(\.colorSchemeContrast) private var contrast

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        Image(systemName: "waveform.badge.exclamationmark")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(OA.accentFg)
          .accessibilityHidden(true)
        Text("Speech recognition")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(OA.text)
      }
      Text("On-device recognition is unavailable. Apple may process speech online.")
        .font(.footnote)
        .foregroundStyle(OA.text2)
        .fixedSize(horizontal: false, vertical: true)
      if !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        Text(draft)
          .font(.footnote)
          .foregroundStyle(OA.text)
          .lineLimit(3)
          .padding(10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(OA.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      }
      HStack(spacing: 8) {
        Button("Continue", action: onContinue)
          .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true, minimumHitSize: 44))
        Button("Type instead", action: onType)
          .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true, minimumHitSize: 44))
      }
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(OA.surface2, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .strokeBorder(OA.dividerColor(for: contrast), lineWidth: OA.dividerWidth(for: contrast))
    )
  }
}

private struct VoiceFinishingBanner: View {
  var body: some View {
    HStack(spacing: 12) {
      ProgressView()
        .tint(OA.accentFg)
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text("Finishing dictation\u{2026}")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(OA.text)
        Text("Waiting for the last words.")
          .font(.caption)
          .foregroundStyle(OA.text2)
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 10)
    .frame(minHeight: 50)
    .oaGlassSurface(in: RoundedRectangle(cornerRadius: 14, style: .continuous), fallback: .thin)
    .accessibilityElement(children: .combine)
    .accessibilityLabel("Finishing dictation. Waiting for the last words.")
  }
}

private struct VoiceReviewBanner: View {
  let kind: VoiceNoticeKind
  let message: String
  @Environment(\.colorSchemeContrast) private var contrast

  var body: some View {
    switch kind {
    case .interrupted:
      HStack(alignment: .top, spacing: 10) {
        Image(systemName: "exclamationmark.triangle.fill")
          .font(.subheadline)
          .foregroundStyle(OA.amber)
          .padding(.top, 2)
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 2) {
          Text("Dictation interrupted")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(OA.amber)
          Text(message)
            .font(.footnote)
            .foregroundStyle(OA.text2)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 0)
      }
      .padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(OA.amberSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .strokeBorder(OA.amberDot.opacity(contrast == .increased ? 0.65 : 0.3), lineWidth: 1)
      )
      .accessibilityElement(children: .combine)
    case .silence:
      HStack(alignment: .top, spacing: 10) {
        Image(systemName: "waveform.slash")
          .font(.subheadline)
          .foregroundStyle(OA.muted)
          .padding(.top, 2)
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 2) {
          Text("No speech detected")
            .font(.footnote.weight(.semibold))
            .foregroundStyle(OA.text)
          Text(message)
            .font(.footnote)
            .foregroundStyle(OA.text2)
            .fixedSize(horizontal: false, vertical: true)
        }
        Spacer(minLength: 0)
      }
      .padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(OA.surface2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .strokeBorder(OA.dividerColor(for: contrast), lineWidth: OA.dividerWidth(for: contrast))
      )
      .accessibilityElement(children: .combine)
    case .info:
      Text(message)
        .font(.footnote)
        .foregroundStyle(OA.text2)
        .fixedSize(horizontal: false, vertical: true)
    }
  }
}

private struct TranscriptCard: View {
  let text: String
  var tokens: [CommentDraft.Token] = []
  let caret: Bool
  var activeSpeech = false
  var minHeight: CGFloat = 92
  @Environment(\.colorSchemeContrast) private var contrast

  var body: some View {
    let borderColor: Color = activeSpeech
      ? OA.accent.opacity(contrast == .increased ? 0.9 : 0.55)
      : OA.dividerColor(for: contrast)
    let borderWidth: CGFloat = activeSpeech ? 1 : OA.dividerWidth(for: contrast)

    Text(styled)
      .oaText(14.5, lineHeight: 1.5)
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity, alignment: .topLeading)
      .padding(OA.cardPadding)
      .padding(OA.hairline)
      .frame(minHeight: minHeight, alignment: .topLeading)
      .background(OA.surface2, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(borderColor, lineWidth: borderWidth))
      .accessibilityLabel(text.isEmpty ? "Listening. Start speaking." : text)
      .accessibilityValue(activeSpeech ? "Live transcript" : "")
      .accessibilityIdentifier("voice-transcript-card")
  }

  /// Committed mention identities in accent (or demo `@`-words when no token list is present),
  /// and the caret inline after the last word (DoR).
  private var styled: AttributedString {
    guard !text.isEmpty else {
      var a = AttributedString("Start speaking\u{2026}")
      a.foregroundColor = OA.muted
      return a
    }
    var out: AttributedString
    if !tokens.isEmpty {
      out = AttributedString(text)
      out.foregroundColor = OA.text
      for token in tokens {
        guard let swiftRange = Range(token.range, in: text),
              let attrStart = AttributedString.Index(swiftRange.lowerBound, within: out),
              let attrEnd = AttributedString.Index(swiftRange.upperBound, within: out) else { continue }
        out[attrStart..<attrEnd].foregroundColor = OA.accentFg
        out[attrStart..<attrEnd].font = .oa(14.5, .semibold)
      }
    } else {
      out = AttributedString()
      var first = true
      for word in text.split(separator: " ", omittingEmptySubsequences: false) {
        if !first { out += AttributedString(" ") }
        first = false
        var w = AttributedString(String(word))
        if word.hasPrefix("@"), word.count > 1 {
          w.foregroundColor = OA.accentFg
          w.font = .oa(14.5, .semibold)
        } else {
          w.foregroundColor = OA.text
        }
        out += w
      }
    }
    if caret {
      var c = AttributedString("\u{2009}\u{258F}")
      c.foregroundColor = OA.accent
      c.font = .oa(15)
      out += c
    }
    return out
  }
}

private struct VoiceWave: View {
  let label: String
  let heights: [Double]
  var hasPartialSpeech = false
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    HStack(spacing: 10) {
      HStack(spacing: 8) {
        Image(systemName: hasPartialSpeech ? "waveform" : "mic.fill")
          .font(.system(size: 14, weight: .semibold))
          .accessibilityHidden(true)
        Text(label).font(.oa(13, .semibold)).monospacedDigit()
      }
      .foregroundStyle(OA.accentFg)
      Spacer()
      HStack(alignment: .center, spacing: 3) {
        ForEach(heights.indices, id: \.self) { i in
          Capsule()
            .fill(OA.accent)
            .frame(width: 3.5, height: reduceMotion ? 14 : heights[i])
        }
      }
      .frame(height: 28)
      .oaAnimation(.easeOut(duration: 0.12), value: heights)
      .accessibilityHidden(true)
    }
    .padding(.horizontal, 14)
    .frame(minHeight: 46)
    .background(OA.accentSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .accessibilityElement(children: .combine)
    .accessibilityLabel(hasPartialSpeech ? "\(label), receiving speech" : label)
  }
}

private struct DeniedCard: View {
  let title: String
  let message: String
  let onSettings: (@MainActor () -> Void)?
  let onRetry: (@MainActor () -> Void)?
  let onType: @MainActor () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 9) {
      HStack(spacing: 8) {
        Image(systemName: "exclamationmark.circle.fill")
          .font(.subheadline)
          .foregroundStyle(OA.danger)
          .accessibilityHidden(true)
        Text(title).oaText(14, 650).foregroundStyle(OA.danger)
      }
      Text(message).oaText(13).foregroundStyle(OA.danger).fixedSize(horizontal: false, vertical: true)
      if let onRetry {
        VStack(alignment: .leading, spacing: 8) {
          HStack(spacing: 8) {
            if let onSettings {
              Button("Open iOS Settings") { onSettings() }
                .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, minimumHitSize: 44))
            }
            Button("Try again") { onRetry() }
              .buttonStyle(OAButtonStyle(size: .regular, minimumHitSize: 44))
          }
          Button("Type instead") { onType() }
            .buttonStyle(OAButtonStyle(size: .regular, minimumHitSize: 44))
        }
        .padding(.top, 4)
      } else {
        HStack(spacing: 8) {
          if let onSettings {
            Button("Open iOS Settings") { onSettings() }
              .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, minimumHitSize: 44))
          }
          Button("Type instead") { onType() }
            .buttonStyle(OAButtonStyle(size: .regular, minimumHitSize: 44))
        }
        .padding(.top, 4)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(OA.cardPadding)
    .padding(OA.hairline)
    .background(OA.dangerSoft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
  }
}

struct NativeVoiceComposer<Header: View, ErrorBanner: View>: View {
  @Bindable var session: ReaderConversation
  private let header: Header
  private let errorBanner: ErrorBanner
  @State private var dictation = SpeechDictation()
  @State private var focus: Int?
  @Environment(\.scenePhase) private var scenePhase
  @Environment(\.colorSchemeContrast) private var contrast
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  @MainActor
  init(
    session: ReaderConversation,
    @ViewBuilder header: () -> Header,
    @ViewBuilder errorBanner: () -> ErrorBanner
  ) {
    self._session = Bindable(wrappedValue: session)
    self.header = header()
    self.errorBanner = errorBanner()
  }

  private var hasPartialSpeech: Bool {
    !dictation.state.transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private var isListeningFooterVisible: Bool {
    !dictation.awaitingPermissionPrompt &&
    !dictation.awaitingNetworkFallback &&
    dictation.state.phase == .listening
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: (dictation.state.phase == .review || isListeningFooterVisible) ? 8 : 12) {
        header
        if !dictation.awaitingPermissionPrompt && !dictation.awaitingNetworkFallback && dictation.state.phase != .denied {
          MentionList(session: session, query: session.draft.query ?? "", quick: true) { target in
            if dictation.state.isListening {
              dictation.state.mention(target, in: &session.draft)
            } else {
              session.draft.insert(target)
            }
          }
          .disabled(dictation.isFinishing || dictation.state.phase == .requestingPermission)
        }
        if !dictation.awaitingPermissionPrompt && !dictation.awaitingNetworkFallback {
          transcriptBox
        }
        if dictation.awaitingPermissionPrompt {
          VoicePermissionCard(
            draft: session.draft.text,
            onContinue: { Task { await dictation.confirmPermissionPrompt() } },
            onType: {
              dictation.typeInstead()
              focus = (focus ?? 0) + 1
            }
          )
        } else if dictation.awaitingNetworkFallback {
          VoiceServiceFallbackCard(
            draft: session.draft.text,
            onContinue: { Task { await dictation.confirmNetworkFallback() } },
            onType: {
              dictation.typeInstead()
              focus = (focus ?? 0) + 1
            }
          )
        } else {
          switch dictation.state.phase {
          case .idle, .requestingPermission:
            VoicePermissionCard(draft: "", onContinue: nil, onType: nil)
          case .listening:
            EmptyView()
          case .review:
            if let query = session.draft.query {
              HStack(spacing: 8) {
                Text(query.isEmpty
                     ? "Pick a mention above, or keep @ as text."
                     : "Pick a mention for @\(query) above, or keep it as text.")
                  .font(.oa(13))
                  .foregroundStyle(OA.text2)
                Spacer(minLength: 4)
                Button("Keep as text") {
                  session.draft.replace(session.draft.selection, with: " ")
                }
                .font(.oa(13, .semibold))
                .foregroundStyle(OA.accentFg)
                .contentShape(OAHitArea(minimum: 44))
                .buttonStyle(.plain)
              }
            } else if let notice = dictation.state.notice {
              VoiceReviewBanner(kind: dictation.noticeKind, message: notice)
            } else {
              Text("Check your transcript before sending.")
                .font(.oa(13))
                .foregroundStyle(OA.text2)
            }
            ComposerNotifyRow(session: session, style: .standalone)
            HStack(spacing: 9) {
              record
              Button(session.threadID == nil ? "Send comment" : "Send reply") { Task { await session.send() } }
                .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true, minimumHitSize: 44))
                .disabled(session.draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                          session.draft.query != nil ||
                          session.isUpdatingRecipients ||
                          session.hasUnresolvedReplyTarget ||
                          session.reader.sending)
            }
          case .denied:
            failure(deniedMessage, denied: true)
          case .failed(let reason):
            failure(reason, denied: false)
          }
        }
        if !isListeningFooterVisible {
          errorBanner
        }
      }
      .padding(.horizontal, 16)
      .padding(.top, isListeningFooterVisible ? 10 : 16)
      // Keep extra bottom padding in review and editing states so the action row
      // stays clear of the keyboard when scrolled.
      .padding(.bottom, isListeningFooterVisible ? 10 : 40)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .accessibilityIdentifier("reader-sheet-scroll")
    .scrollBounceBehavior(.basedOnSize)
    .safeAreaInset(edge: .bottom, spacing: 0) {
      if isListeningFooterVisible {
        VStack(alignment: .leading, spacing: 2) {
          if dictation.isFinishing {
            VoiceFinishingBanner()
          } else {
            wave
          }
          ComposerNotifyRow(session: session, style: .standalone)
          errorBanner
          listeningActions
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .padding(.bottom, 6)
        .background(OA.surface)
        .overlay(alignment: .top) { OAHairline() }
      }
    }
    .task { await dictation.prepare(base: session.draft.text) }
    .onChange(of: dictation.state.text) { _, value in session.draft.update(value) }
    .onChange(of: scenePhase) { _, phase in
      if phase == .active {
        Task { await dictation.recheckIfDenied(base: session.draft.text) }
      } else if phase == .background, dictation.state.isListening {
        dictation.handleInterruption()
      }
    }
    .onChange(of: dictation.isFinishing) { _, finishing in
      if finishing {
        UIAccessibility.post(notification: .announcement, argument: "Finishing dictation. Waiting for the last words.")
      }
    }
    .onChange(of: dictation.awaitingNetworkFallback) { _, waiting in
      if waiting {
        UIAccessibility.post(
          notification: .announcement,
          argument: "On-device recognition is unavailable. Apple may process speech online."
        )
      }
    }
    .onChange(of: dictation.state.notice) { _, notice in
      if let notice {
        UIAccessibility.post(notification: .announcement, argument: notice)
      }
    }
    .onDisappear { _ = dictation.cancel() }
  }

  private var listeningActions: some View {
    HStack(spacing: 9) {
      Button("Stop & edit") {
        Task {
          if await dictation.stop() {
            focus = (focus ?? 0) + 1
          }
        }
      }
      .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true, minimumHitSize: 48, minimumHitFrameHeight: 48))
      Button("Send now") {
        Task {
          guard await dictation.stop(requireTranscript: true) else { return }
          session.draft.update(dictation.state.text)
          if session.draft.query != nil {
            focus = (focus ?? 0) + 1
            return
          }
          await session.send()
        }
      }
      .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true, minimumHitSize: 48, minimumHitFrameHeight: 48))
      .disabled(!hasPartialSpeech || session.isUpdatingRecipients || session.hasUnresolvedReplyTarget || session.reader.sending)
    }
    .disabled(dictation.isFinishing)
  }

  private var transcriptBox: some View {
    let activeSpeech = dictation.state.isListening && hasPartialSpeech && !dictation.isFinishing
    let borderColor: Color = activeSpeech
      ? OA.accent.opacity(contrast == .increased ? 0.9 : 0.55)
      : OA.dividerColor(for: contrast)
    let borderWidth: CGFloat = activeSpeech ? 1 : max(1, OA.dividerWidth(for: contrast))

    return Group {
      if dictation.state.phase == .review {
        MentionEditor(draft: $session.draft, focus: focus, label: "Transcript")
      } else {
        ScrollViewReader { proxy in
          ScrollView {
            VStack(alignment: .leading, spacing: 0) {
              if session.draft.text.isEmpty && dictation.state.isListening {
                Text("Start speaking\u{2026}")
                  .font(.oa(15))
                  .lineSpacing(3)
                  .foregroundStyle(OA.muted)
                  .frame(maxWidth: .infinity, alignment: .leading)
              } else {
                Text(session.draft.text)
                  .font(.oa(15))
                  .lineSpacing(3)
                  .foregroundStyle(OA.text)
                  .frame(maxWidth: .infinity, alignment: .leading)
              }
              Color.clear
                .frame(height: 1)
                .id("native-transcript-bottom")
                .accessibilityHidden(true)
            }
          }
          .onChange(of: session.draft.text, initial: true) { _, _ in
            guard dictation.state.isListening else { return }
            proxy.scrollTo("native-transcript-bottom", anchor: .bottom)
          }
        }
      }
    }
    .padding(dictation.state.phase == .review || isListeningFooterVisible ? 10 : 13)
    .frame(height: dictation.state.phase == .review ? 76 : (isListeningFooterVisible ? 72 : 104))
    .background(OA.surface2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(borderColor, lineWidth: borderWidth))
  }

  private var deniedMessage: String {
    switch dictation.state.deniedReason {
    case .microphone:
      "Microphone access is turned off. Allow Microphone in Settings, then tap Try again, or type instead."
    case .speech:
      "Speech Recognition is turned off. Allow Speech Recognition in Settings, then tap Try again, or type instead."
    case .restricted:
      "Speech Recognition is restricted on this iPhone. You can type your comment instead."
    case nil:
      "Allow microphone and speech access in Settings, then tap Try again, or type instead."
    }
  }

  private var record: some View {
    Button("Record again") { Task { await dictation.start(base: session.draft.text) } }
      .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true, minimumHitSize: 44))
  }

  @ViewBuilder private func failure(_ message: String, denied: Bool) -> some View {
    HStack(alignment: .top, spacing: 10) {
      Image(systemName: "exclamationmark.circle.fill")
        .font(.subheadline)
        .foregroundStyle(OA.danger)
        .padding(.top, 2)
        .accessibilityHidden(true)
      Text(message)
        .font(.oa(14))
        .foregroundStyle(OA.danger)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(OA.dangerSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    if denied {
      VStack(spacing: 8) {
        HStack(spacing: 9) {
          if dictation.state.deniedReason != .restricted {
            Button("Open Settings") { SpeechDictation.openSystemSettings() }
              .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true, minimumHitSize: 44))
          }
          Button("Try again") { Task { await dictation.start(base: session.draft.text) } }
            .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true, minimumHitSize: 44))
        }
        Button("Type instead") { dictation.typeInstead(); focus = (focus ?? 0) + 1 }
          .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true, minimumHitSize: 44))
      }
    } else {
      HStack(spacing: 9) {
        record
        Button("Type instead") { dictation.typeInstead(); focus = (focus ?? 0) + 1 }
          .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true, minimumHitSize: 44))
      }
    }
  }

  private var wave: some View {
    HStack {
      Image(systemName: hasPartialSpeech ? "waveform" : "mic.fill")
        .font(.system(size: 16, weight: .semibold))
        .accessibilityHidden(true)
      Text("Listening \u{00B7} \(dictation.state.elapsedLabel)").font(.oa(15, .semibold)).monospacedDigit()
      Spacer()
      let heights: [Double] = LaunchOptions.demoMode ? [7,12,8,20,14,26,22,10,18,9,22,12,6] : dictation.state.barHeights
      HStack(spacing: 3) {
        ForEach(heights.indices, id: \.self) { i in
          Capsule().frame(width: 3, height: reduceMotion ? 14 : min(heights[i], 26.0))
        }
      }
      .frame(height: 26)
      .oaAnimation(.easeOut(duration: 0.12), value: heights)
      .accessibilityHidden(true)
    }
    .padding(.horizontal, 12)
    .frame(minHeight: 42)
    .foregroundStyle(OA.accentFg)
    .background(OA.accentSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier("voice-listening-indicator")
    .accessibilityLabel(hasPartialSpeech ? "Listening, \(dictation.state.elapsedLabel), receiving speech" : "Listening, \(dictation.state.elapsedLabel)")
  }
}
#endif
