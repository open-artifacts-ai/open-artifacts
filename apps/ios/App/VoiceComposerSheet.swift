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
    .onDisappear {
      if dictation.state.isListening { dictation.stop() }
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
        title: "Microphone access is turned off",
        message: "Allow Microphone & Speech Recognition in iOS Settings to dictate comments, or keep typing below.",
        onSettings: SpeechDictation.openSystemSettings,
        onType: { dictation.typeInstead() }
      )
    case .failed(let message):
      DeniedCard(title: "Dictation stopped", message: message, onSettings: nil, onType: { dictation.typeInstead() })
    case .listening:
      TranscriptCard(text: dictation.state.text, caret: true)
      VoiceWave(label: "Listening\u{2026} \(dictation.state.elapsedLabel)", heights: dictation.state.barHeights)
      HStack(spacing: 8) {
        Button("Stop & edit") {
          dictation.stop()
          editorFocused = true
        }
        .buttonStyle(OAButtonStyle(fullWidth: true))
        Button("Send now") {
          dictation.stop()
          Task { await post() }
        }
        .buttonStyle(OAButtonStyle(kind: .accent, fullWidth: true))
        .disabled(dictation.state.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    case .review:
      TextEditor(text: $dictation.state.text)
        .focused($editorFocused)
        .font(.oa(14.5))
        .lineSpacing(3)
        .foregroundStyle(OA.text)
        .scrollContentBackground(.hidden)
        .padding(.horizontal, 9)
        .padding(.vertical, 6)
        .frame(minHeight: 92)
        .background(OA.surface2, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(OA.sep, lineWidth: OA.hairline))
        .accessibilityLabel("Comment text")
      HStack(spacing: 8) {
        Button {
          Task { await dictation.resume() }
        } label: {
          Label("Dictate more", systemImage: "mic").labelStyle(TightLabelStyle(spacing: 8))
        }
        .buttonStyle(OAButtonStyle())
        Spacer(minLength: 8)
        Button(posting ? "Posting\u{2026}" : "Post comment") { Task { await post() } }
          .buttonStyle(OAButtonStyle(kind: .accent))
          .disabled(!dictation.state.canPost || posting)
      }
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
      .font(.oa(14.5))
      .lineSpacing(3)
      .fixedSize(horizontal: false, vertical: true)
    .frame(maxWidth: .infinity, minHeight: 66, alignment: .topLeading)
    .padding(EdgeInsets(top: 13, leading: 14, bottom: 13, trailing: 14))
    .background(OA.surface2, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(OA.sep, lineWidth: OA.hairline))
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
      var c = AttributedString("\u{202F}|")
      c.foregroundColor = OA.accent
      c.font = .oa(14.5, .semibold)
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
  let onSettings: (() -> Void)?
  let onType: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 9) {
      Text(title).font(.oa(14, .semibold)).foregroundStyle(OA.danger)
      Text(message).font(.oa(13)).foregroundStyle(OA.danger).fixedSize(horizontal: false, vertical: true)
      HStack(spacing: 8) {
        if let onSettings {
          Button("Open iOS Settings", action: onSettings).buttonStyle(OAButtonStyle(kind: .accent))
        }
        Button("Type instead", action: onType).buttonStyle(OAButtonStyle())
      }
      .padding(.top, 4)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(EdgeInsets(top: 13, leading: 14, bottom: 13, trailing: 14))
    .background(OA.dangerSoft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
  }
}
#endif
