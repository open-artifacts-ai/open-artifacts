import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
import UIKit

/// DoR screen 5: the Voice Comment sheet. Live transcript, waveform, Stop &
/// edit, and an editable review; it posts only on Send now / Post comment.
struct VoiceComposerSheet: View {
  @Bindable var model: ReaderModel
  let onClose: () -> Void
  var replyThreadId: String?
  @State private var dictation = SpeechDictation()
  @State private var posting = false
  @FocusState private var editorFocused: Bool
  @Environment(\.scenePhase) private var scenePhase

  /// The sheet's rows, for an `OASheet` (which supplies the grabber, the
  /// padding and the 11pt gap).
  var body: some View {
    VStack(alignment: .leading, spacing: 11) {
      HStack {
        Text("Voice Comment").font(.oa(16, .bold)).foregroundStyle(OA.text)
        Spacer()
        Button("Cancel") {
          model.draft = dictation.cancel()
          onClose()
        }
        .buttonStyle(OAButtonStyle())
      }
      // "Highlight Anchor Preserved": the passage the comment pins to. The
      // denied state draws neither this line nor the chips.
      if let anchor = model.voiceAnchor?.trimmingCharacters(in: .whitespacesAndNewlines), !anchor.isEmpty,
         dictation.state.phase != .denied {
        (Text("Anchored to highlight: ") + Text("\u{201C}\(anchor)\u{201D}").italic())
          .oaText(11.5)
          .foregroundStyle(OA.muted)
          .fixedSize(horizontal: false, vertical: true)
      }
      if !model.mentionableAgents.isEmpty, dictation.state.phase != .denied {
        MentionChips(names: model.mentionableAgents) { dictation.state.mention($0) }
      }
      phaseBody
    }
    .task { await dictation.start(base: model.draft) }
    .onChange(of: scenePhase) { _, phase in
      if phase == .active {
        Task { await dictation.recheckIfDenied(base: model.draft) }
      }
    }
    .onDisappear {
      _ = dictation.cancel()
    }
  }

  @ViewBuilder private var phaseBody: some View {
    switch dictation.state.phase {
    case .idle, .requestingPermission:
      HStack(spacing: 8) {
        ProgressView()
        Text("Asking for microphone access\u{2026}").font(.oa(13)).foregroundStyle(OA.text2)
      }
      .padding(.vertical, 12)
    case .denied:
      DeniedCard(
        title: legacyDeniedTitle,
        message: legacyDeniedMessage,
        onSettings: legacyDeniedSettings,
        onRetry: legacyDeniedRetry,
        onType: { dictation.typeInstead() }
      )
    case .failed(let message):
      DeniedCard(
        title: "Dictation stopped",
        message: message,
        onSettings: nil,
        onRetry: nil,
        onType: { dictation.typeInstead() }
      )
    case .listening:
      TranscriptCard(text: dictation.state.text, caret: true)
      VoiceWave(label: "Listening\u{2026} \(dictation.state.elapsedLabel)", heights: dictation.state.barHeights)
      HStack(spacing: 8) {
        Button("Stop & edit") {
          Task { if await dictation.stop() { editorFocused = true } }
        }
        .buttonStyle(OAButtonStyle(fullWidth: true))
        Button("Send now") {
          Task { if await dictation.stop(requireTranscript: true) { await post() } }
        }
        .buttonStyle(OAButtonStyle(kind: .accent, fullWidth: true))
        .disabled(dictation.state.transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
      .disabled(dictation.isFinishing)
    case .review:
      if let notice = dictation.state.notice {
        Text(notice)
          .oaText(12.5)
          .foregroundStyle(OA.text2)
          .fixedSize(horizontal: false, vertical: true)
      }
      // Preserve the live transcript's line box and mention styling until
      // editing begins. The native editor owns focus, selection and typing.
      ZStack(alignment: .topLeading) {
        let showPreview = !editorFocused && !dictation.state.text.isEmpty
        TextEditor(text: $dictation.state.text)
          .focused($editorFocused)
          .font(.oa(14.5))
          .lineSpacing(3)
          .foregroundStyle(OA.text)
          .scrollContentBackground(.hidden)
          .padding(.horizontal, 9)
          .padding(.vertical, 6)
          .frame(minHeight: 92)
          .background(OA.surface2, in: RoundedRectangle(cornerRadius: 14))
          .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(OA.sep, lineWidth: OA.hairline))
          .accessibilityLabel("Comment text")
        if showPreview {
          TranscriptCard(text: dictation.state.text, caret: false)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
      }
      HStack(spacing: 8) {
        Button {
          Task { await dictation.resume() }
        } label: {
          HStack(spacing: 8) {
            OAIcon(.mic, size: 13)
            Text("Dictate more")
          }
        }
        .buttonStyle(OAButtonStyle())
        Spacer(minLength: 8)
        Button(posting ? "Posting\u{2026}" : "Post comment") { Task { await post() } }
          .buttonStyle(OAButtonStyle(kind: .accent))
          .disabled(!dictation.state.canPost || posting)
      }
    }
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
      _ = Task { await dictation.start(base: model.draft) }
    }
  }

  private func post() async {
    let text = dictation.state.text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty, !posting else { return }
    posting = true
    defer { posting = false }
    let original = model.draft
    model.draft = text
    if await model.sendDraft(replyTo: replyThreadId) {
      UIImpactFeedbackGenerator(style: .medium).impactOccurred()
      onClose()
    } else {
      // Keep the words in dictation for retry. A dismissed reply must
      // never turn into an unrelated page note in the main composer.
      if replyThreadId != nil { model.draft = original }
      dictation.typeInstead()
    }
  }
}

private struct MentionChips: View {
  let names: [String]
  let onTap: (String) -> Void

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 6) {
        ForEach(names, id: \.self) { name in
          Button("@\(name)") { onTap(name) }
            .font(.oa(12, .semibold))
            .foregroundStyle(OA.accentFg)
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(OA.accentSoft, in: Capsule())
            .buttonStyle(.plain)
            .accessibilityLabel("Mention \(name)")
        }
      }
    }
  }
}

private struct TranscriptCard: View {
  let text: String
  let caret: Bool

  var body: some View {
    Text(styled)
      .oaText(14.5, lineHeight: 1.5)
      .fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: .infinity, alignment: .topLeading)
      .padding(OA.cardPadding)
      .padding(OA.hairline)
      .frame(minHeight: 92, alignment: .topLeading)
      .background(OA.surface2, in: RoundedRectangle(cornerRadius: 14))
      .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(OA.sep, lineWidth: OA.hairline))
      .accessibilityLabel(text.isEmpty ? "Listening" : text)
  }

  /// @-mentions in accent, and the caret inline after the last word (DoR).
  private var styled: AttributedString {
    guard !text.isEmpty else {
      var a = AttributedString("Start speaking\u{2026}")
      a.foregroundColor = OA.muted
      return a
    }
    var out = AttributedString()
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

  var body: some View {
    HStack(spacing: 10) {
      HStack(spacing: 8) {
        Image(systemName: "mic").font(.system(size: 14, weight: .semibold))
        Text(label).font(.oa(13, .semibold)).monospacedDigit()
      }
      .foregroundStyle(OA.accentFg)
      Spacer()
      HStack(alignment: .center, spacing: 3) {
        ForEach(heights.indices, id: \.self) { i in
          Capsule().fill(OA.accent).frame(width: 3.5, height: heights[i])
        }
      }
      .frame(height: 28)
      .animation(.easeOut(duration: 0.12), value: heights)
      .accessibilityHidden(true)
    }
    .padding(.horizontal, 14)
    .frame(height: 46)
    .background(OA.accentSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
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
      Text(title).oaText(14, 650).foregroundStyle(OA.danger)
      Text(message).oaText(13).foregroundStyle(OA.danger).fixedSize(horizontal: false, vertical: true)
      if let onRetry {
        VStack(alignment: .leading, spacing: 8) {
          HStack(spacing: 8) {
            if let onSettings {
              Button("Open iOS Settings") { onSettings() }.buttonStyle(OAButtonStyle(kind: .accent))
            }
            Button("Try again") { onRetry() }.buttonStyle(OAButtonStyle())
          }
          Button("Type instead") { onType() }.buttonStyle(OAButtonStyle())
        }
        .padding(.top, 4)
      } else {
        HStack(spacing: 8) {
          if let onSettings {
            Button("Open iOS Settings") { onSettings() }.buttonStyle(OAButtonStyle(kind: .accent))
          }
          Button("Type instead") { onType() }.buttonStyle(OAButtonStyle())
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

struct NativeVoiceComposer: View {
  @Bindable var session: ReaderConversation
  @State private var dictation = SpeechDictation()
  @State private var focus: Int?
  @Environment(\.scenePhase) private var scenePhase

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      MentionList(session: session, query: session.draft.query ?? "", quick: true) { target in
        if dictation.state.isListening {
          dictation.state.mention(target, in: &session.draft)
        } else {
          session.draft.insert(target)
        }
      }
      .disabled(dictation.isFinishing || dictation.state.phase == .requestingPermission)
      Group {
        if dictation.state.phase == .review {
          MentionEditor(draft: $session.draft, focus: focus, label: "Transcript")
        } else {
          ScrollView {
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
          }
        }
      }
      .padding(13).frame(height: 104).background(OA.surface2, in: RoundedRectangle(cornerRadius: 10))
      .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(OA.sep, lineWidth: 1))
      switch dictation.state.phase {
      case .idle, .requestingPermission: ProgressView("Asking for microphone access…")
      case .listening:
        wave
        HStack(spacing: 9) {
          Button("Stop & edit") {
            Task {
              if await dictation.stop() {
                focus = (focus ?? 0) + 1
              }
            }
          }
            .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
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
          }.buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
            .disabled(dictation.state.transcript.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }.disabled(dictation.isFinishing)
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
              session.draft.update(session.draft.text + " ")
            }
            .font(.oa(13, .semibold))
            .foregroundStyle(OA.accentFg)
            .buttonStyle(.plain)
          }
        } else {
          Text(dictation.state.notice ?? "Check your transcript before sending.")
            .font(.oa(13))
            .foregroundStyle(OA.text2)
        }
        HStack(spacing: 9) {
          record
          Button(session.threadID == nil ? "Send comment" : "Send reply") { Task { await session.send() } }
            .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
            .disabled(session.draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                      session.draft.query != nil)
        }
      case .denied: failure(deniedMessage, denied: true)
      case .failed(let reason): failure(reason, denied: false)
      }
    }
    .task { await dictation.start(base: session.draft.text) }
    .onChange(of: dictation.state.text) { _, value in session.draft.update(value) }
    .onChange(of: scenePhase) { _, phase in
      if phase == .active {
        Task { await dictation.recheckIfDenied(base: session.draft.text) }
      }
    }
    .onDisappear { _ = dictation.cancel() }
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
      .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
  }

  @ViewBuilder private func failure(_ message: String, denied: Bool) -> some View {
    Text(message).font(.oa(14)).foregroundStyle(OA.danger).padding(12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(OA.dangerSoft, in: RoundedRectangle(cornerRadius: 12))
    if denied {
      VStack(spacing: 8) {
        HStack(spacing: 9) {
          if dictation.state.deniedReason != .restricted {
            Button("Open Settings") { SpeechDictation.openSystemSettings() }
              .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
          }
          Button("Try again") { Task { await dictation.start(base: session.draft.text) } }
            .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
        }
        Button("Type instead") { dictation.typeInstead(); focus = (focus ?? 0) + 1 }
          .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
      }
    } else {
      HStack(spacing: 9) {
        record
        Button("Type instead") { dictation.typeInstead(); focus = (focus ?? 0) + 1 }
          .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
      }
    }
  }

  private var wave: some View {
    HStack {
      OAIcon(.mic, size: 16)
      Text("Listening · \(dictation.state.elapsedLabel)").font(.oa(15, .semibold)).monospacedDigit()
      Spacer()
      let heights: [Double] = LaunchOptions.demoMode ? [8,14,9,24,16,32,28,12,22,10,26,14,6] : dictation.state.barHeights
      HStack(spacing: 3) {
        ForEach(heights.indices, id: \.self) { i in Capsule().frame(width: 3, height: heights[i]) }
      }.accessibilityHidden(true)
    }
    .padding(.horizontal, 12).frame(height: 53).foregroundStyle(OA.accentFg)
    .background(OA.accentSoft, in: RoundedRectangle(cornerRadius: 12))
  }
}
#endif
