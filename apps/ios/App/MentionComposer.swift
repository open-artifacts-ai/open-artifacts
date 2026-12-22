import OpenArtifactsCore
import SwiftUI
import UIKit

struct ReaderGlyph: View {
  let name: String
  let size: CGFloat

  var body: some View {
    if let index = ReaderGlyphs.names.firstIndex(of: name) {
      Image("ReaderGlyphs").resizable().renderingMode(.template)
        .frame(width: 8 * size, height: CGFloat(ReaderGlyphs.rows) * size)
        .offset(x: -CGFloat(index % 8) * size, y: -CGFloat(index / 8) * size)
        .frame(width: size, height: size, alignment: .topLeading).clipped().accessibilityHidden(true)
    } else {
      Text(name.prefix(1).uppercased()).font(.oa(size * 0.8, .bold))
    }
  }
}

struct ReaderFace: View {
  let name: String
  let animal: MentionTarget.Animal?
  var size: CGFloat = 36

  var body: some View {
    let palette = [(OA.accentFg, OA.accentSoft), (OA.success, OA.successSoft),
                   (OA.amber, OA.amberSoft), (OA.danger, OA.dangerSoft)]
    if let animal {
      let tint = palette[max(0, animal.color) % palette.count]
      ReaderGlyph(name: animal.id, size: 22).foregroundStyle(tint.0)
        .frame(width: size, height: size).background(tint.1, in: RoundedRectangle(cornerRadius: 11))
    } else {
      Text(name.split(separator: " ").prefix(2).compactMap(\.first).map(String.init).joined().uppercased())
        .font(.oa(13, .semibold)).foregroundStyle(OA.text2)
        .frame(width: size, height: size).background(OA.fill, in: Circle())
    }
  }
}

struct ReaderAuthor: View {
  let author: Author
  var body: some View {
    HStack(spacing: 10) {
      ReaderFace(name: author.name, animal: author.animal)
      VStack(alignment: .leading, spacing: 2) {
        Text(author.name).font(.oa(15, .bold))
        if let product = author.product { Text(product).font(.oa(12)).foregroundStyle(OA.muted) }
      }
    }
  }
}

struct ReaderMessage: View {
  let comment: Comment

  var body: some View {
    HStack(alignment: .top, spacing: 8) {
      ReaderFace(name: comment.author.name, animal: comment.author.animal)
      VStack(alignment: .leading, spacing: 3) {
        HStack {
          Text(comment.author.me == true ? "You" : comment.author.name)
            .foregroundStyle(OA.text).font(.oa(15, .bold))
          Spacer()
          if let time = Presentation.parseISO(comment.createdAt) {
            Text(Date().timeIntervalSince(time) < 60 ? "Now" : time.formatted(date: .omitted, time: .shortened))
              .font(.oa(12)).foregroundStyle(OA.muted)
          }
        }
        Text(comment.body).font(.oa(14)).foregroundStyle(OA.text2)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}

struct MentionRow: View {
  let target: MentionTarget
  var quick = false
  var identity = false
  @Environment(StudioEnvironment.self) private var env

  var body: some View {
    HStack(spacing: 10) {
      ReaderFace(name: target.name, animal: target.animal, size: quick ? 29 : identity ? 36 : 32)
      VStack(alignment: .leading, spacing: 2) {
        Text((quick ? "@" : "") + target.name).font(.oa(15, .bold)).foregroundStyle(OA.text)
        HStack(spacing: 4) {
          if let product = target.product ?? target.appKind {
            ReaderGlyph(name: product.replacingOccurrences(of: " ", with: "-"), size: 14)
              .foregroundStyle(product == "Claude Code" ? Color(red: 0.85, green: 0.47, blue: 0.34) : OA.text)
          }
          Text(detail).font(.oa(quick ? 11 : 12)).foregroundStyle(OA.muted)
        }
      }
      .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 0)
      if let online = target.online {
        HStack(spacing: 4) {
          Circle().frame(width: 6, height: 6)
          Text(online ? "Online" : "Away").font(.oa(quick ? 11 : 12))
        }.foregroundStyle(online ? OA.success : OA.muted).fixedSize()
      }
    }
    .padding(.horizontal, quick ? 10 : 0).padding(.vertical, quick ? 7 : identity ? 0 : 4)
    .frame(width: quick ? 265 : nil).frame(minHeight: quick ? 59 : identity ? 36 : 51)
    .background(quick ? OA.surface2 : Color.clear, in: RoundedRectangle(cornerRadius: 14))
    .contentShape(Rectangle())
  }

  private var detail: String {
    if target.key == nil && !identity { return LaunchOptions.demoMode ? "Acme member" : "\(env.workspaceLabel) member" }
    return [target.product ?? target.appKind, target.machine].compactMap { $0 }
      .filter { !$0.isEmpty }.joined(separator: " · ")
  }
}

struct MentionList: View {
  let session: ReaderConversation
  let query: String
  var quick = false
  let choose: (MentionTarget) -> Void
  @Environment(StudioEnvironment.self) private var env
  @State private var displayedQuery: String?

  var body: some View {
    Group {
      if displayedQuery != query || session.searching {
        ProgressView().frame(maxWidth: .infinity, minHeight: 44)
      } else if session.directoryError {
        Button("Can’t load people and agents. Retry") { session.retry += 1 }
          .font(.oa(15, .semibold)).foregroundStyle(OA.accentFg).frame(minHeight: 44)
      } else if session.directory.isEmpty {
        if !quick {
          let workspace = LaunchOptions.demoMode ? "Acme" : env.workspaceLabel
          Text("No matches in \(workspace). Try another name.")
            .font(.oa(13)).foregroundStyle(OA.text2).padding(.vertical, 18)
        }
      } else if quick {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 8) { entries }
        }
      } else {
        ScrollView {
          VStack(spacing: 0) { entries }
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(maxHeight: 222).fixedSize(horizontal: false, vertical: true)
      }
    }
    .task(id: "\(session.retry):\(query)") {
      // .task(id:) cancels a superseded search. Opening @ and retrying an
      // empty query should still show the directory immediately.
      if !query.isEmpty {
        do { try await Task.sleep(for: .milliseconds(180)) } catch { return }
      }
      guard !Task.isCancelled else { return }
      await session.loadDirectory(query)
      if !Task.isCancelled { displayedQuery = query }
    }
  }

  private var entries: some View {
    ForEach(session.directory) { person in
      Button { choose(person) } label: { MentionRow(target: person, quick: quick) }
        .buttonStyle(.plain)
        .accessibilityIdentifier("mention-" + person.id)
        .overlay(alignment: .top) {
          if !quick && person.id != session.directory.first?.id { OAHairline() }
        }
    }
  }
}

struct MentionComposer: View {
  @Bindable var session: ReaderConversation
  var canUseVoice = true
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  var body: some View {
    VStack(spacing: 12) {
      VStack(spacing: 4) {
        ZStack(alignment: .topLeading) {
          if session.draft.text.isEmpty {
            Text("Write a comment").font(.body).foregroundStyle(OA.muted)
          }
          MentionEditor(
            draft: $session.draft,
            focus: session.focus,
            label: "Comment",
            onEditingChanged: { editing in session.composerEditing = editing }
          )
        }
        .frame(minHeight: dynamicTypeSize.isAccessibilitySize ? 72 : 52,
               maxHeight: dynamicTypeSize.isAccessibilitySize ? 140 : 96)
        ComposerNotifyRow(session: session)
        HStack(spacing: 4) {
          Button {
            var draft = session.draft
            guard Range(draft.selection, in: draft.text) != nil else { return }
            let before = (draft.text as NSString).substring(to: draft.selection.location)
            draft.replace(draft.selection, with: before.last?.isWhitespace == false ? " @" : "@")
            session.draft = draft
            session.focus += 1
          } label: {
            Image(systemName: "at")
              .font(.system(size: 17, weight: .medium))
              .frame(minWidth: 44, minHeight: 44)
              .contentShape(Rectangle())
          }
          .accessibilityLabel("Mention")
          if canUseVoice {
            Button {
              session.beforeVoice = session.draft
              session.sheet = .voice
            } label: {
              Image(systemName: "mic")
                .font(.system(size: 17, weight: .medium))
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
            }
            .disabled(session.review != nil)
            .accessibilityLabel("Voice comment")
          }
          Spacer()
          Button {
            Task { await session.send() }
          } label: {
            Group {
              if session.reader.sending {
                ProgressView()
                  .tint(OA.accentText)
              } else {
                Image(systemName: "arrow.up")
                  .font(.system(size: 15, weight: .semibold))
                  .foregroundStyle(OA.accentText)
              }
            }
            .frame(width: 36, height: 36)
            .background(OA.accent, in: Circle())
            .frame(minWidth: 44, minHeight: 44)
            .contentShape(Circle())
          }
          .buttonStyle(OAPressStyle())
          .accessibilityLabel(session.reader.sending ? "Sending" : "Send")
          .disabled(
            session.reader.sending ||
            session.isUpdatingRecipients ||
            session.hasUnresolvedReplyTarget ||
            session.review != nil ||
            session.draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
            session.draft.query != nil
          )
        }.foregroundStyle(OA.accentFg)
      }
      .padding(10).background(OA.surface2, in: RoundedRectangle(cornerRadius: 14))
      .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(OA.sep, lineWidth: 1))
      if let query = session.draft.query {
        MentionList(session: session, query: query) { person in
          session.draft.insert(person)
          session.focus += 1
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .top) { OAHairline().padding(.horizontal, -16) }
      }
    }
  }
}

/// Keep native marked text, caret and keyboard while styling only committed identities.
struct MentionEditor: UIViewRepresentable {
  @Binding var draft: CommentDraft
  let focus: Int?
  let label: String
  var onEditingChanged: ((Bool) -> Void)? = nil

  func makeCoordinator() -> Coordinator { Coordinator(self) }

  func makeUIView(context: Context) -> UITextView {
    let text = UITextView()
    text.accessibilityLabel = label
    text.textContainerInset = .zero
    text.textContainer.lineFragmentPadding = 0
    text.backgroundColor = .clear
    text.font = .preferredFont(forTextStyle: .body)
    text.adjustsFontForContentSizeCategory = true
    text.delegate = context.coordinator
    text.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    return text
  }

  static func dismantleUIView(_ text: UITextView, coordinator: Coordinator) {
    text.delegate = nil
    text.resignFirstResponder()
  }

  func updateUIView(_ text: UITextView, context: Context) {
    let coordinator = context.coordinator
    coordinator.parent = self
    guard text.markedTextRange == nil else { return }
    coordinator.updating = true
    defer { coordinator.updating = false }
    if !text.text.utf16.elementsEqual(draft.text.utf16) { text.text = draft.text }
    let storage = text.textStorage
    let style: [NSAttributedString.Key: Any] = [.foregroundColor: UIColor(OA.text),
                                               .font: UIFontMetrics.default.scaledFont(for: .systemFont(ofSize: 16))]
    storage.setAttributes(style, range: NSRange(location: 0, length: storage.length))
    for token in draft.tokens where Self.fits(token.range, length: storage.length) {
      storage.addAttribute(.foregroundColor, value: UIColor(OA.accentFg), range: token.range)
    }
    text.typingAttributes = style
    if text.selectedRange != draft.selection, Self.fits(draft.selection, length: storage.length) {
      text.selectedRange = draft.selection
    }
    if let focus, coordinator.focus != focus {
      coordinator.focus = focus
      Task { @MainActor [weak text] in text?.becomeFirstResponder() }
    }
  }

  // NSTextStorage and UITextView measure in UTF-16. Subtract only after
  // checking the location, including NSNotFound during marked-text edits.
  static func fits(_ range: NSRange, length: Int) -> Bool {
    range.location >= 0 && range.location <= length && range.length >= 0 && range.length <= length - range.location
  }

  @MainActor
  final class Coordinator: NSObject, UITextViewDelegate {
    var parent: MentionEditor
    var focus: Int?
    var updating = false
    var pending: CommentDraft?
    init(_ parent: MentionEditor) { self.parent = parent }

    func textViewDidBeginEditing(_ view: UITextView) {
      parent.onEditingChanged?(true)
    }

    func textViewDidEndEditing(_ view: UITextView) {
      parent.onEditingChanged?(false)
    }

    func textViewDidChange(_ view: UITextView) {
      guard !updating else { return }
      var draft = parent.draft
      if let pending, pending.text == view.text { draft = pending }
      pending = nil
      draft.notifyPageAgent = parent.draft.notifyPageAgent
      draft.replyNotifyKeys = parent.draft.replyNotifyKeys
      draft.update(view.text)
      if MentionEditor.fits(view.selectedRange, length: draft.text.utf16.count) {
        draft.selection = view.selectedRange
      }
      parent.draft = draft
    }

    func textViewDidChangeSelection(_ view: UITextView) {
      guard !updating, view.text.utf16.elementsEqual(parent.draft.text.utf16),
            MentionEditor.fits(view.selectedRange, length: view.textStorage.length) else { return }
      parent.draft.selection = view.selectedRange
    }

    func textView(_ view: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String) -> Bool {
      pending = nil
      guard MentionEditor.fits(range, length: view.textStorage.length) else { return false }
      if text.isEmpty, range.length == 1,
         let token = parent.draft.tokens.first(where: { NSMaxRange($0.range) == NSMaxRange(range) }) {
        parent.draft.replace(token.range, with: "")
        return false
      }
      // Preserve the actual edit range even with repeated identical display names.
      var next = parent.draft
      next.replace(range, with: text)
      pending = next
      return true
    }
  }
}
