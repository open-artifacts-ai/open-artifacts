import OpenArtifactsCore
import SwiftUI

/// The 24-unit symbols, 48-point menu rows and 13-point inset wells in the
/// locked iPhone v2 action and capture sheets (iXKMp3zLdZV6sNYc v4).
struct ActionIcon: View {
  let name: String
  var size: CGFloat

  init(_ name: String, _ size: CGFloat = 19) {
    self.name = name
    self.size = size
  }

  var body: some View { ReaderGlyph(name: "action-" + name, size: size) }
}

struct ActionPanel<Content: View>: View {
  @ViewBuilder var content: Content
  var body: some View {
    VStack(spacing: 0) { content }
      .padding(.horizontal, 13)
      .background(OA.surface2, in: RoundedRectangle(cornerRadius: 14))
  }
}

struct ActionLine: View {
  let icon: String
  let title: String
  var hint: String?
  var note: String?
  var checked = false
  var next = false
  var red = false
  var divided = true
  let tap: () -> Void
  @Environment(\.isEnabled) private var enabled

  var body: some View {
    Button(action: tap) {
      HStack(spacing: 12) {
        ActionIcon(icon).foregroundStyle(red ? OA.danger : OA.accentFg)
        VStack(alignment: .leading, spacing: 2) {
          Text(title).triageText(15.5, checked ? 600 : 400)
          if let note { Text(note).triageText(13).foregroundStyle(OA.text2) }
        }.frame(maxWidth: .infinity, alignment: .leading)
        if let hint {
          Text(hint).triageText(13, checked ? 600 : 400).foregroundStyle(OA.muted)
        }
        if checked { ActionIcon("Check", 18) }
        else if next { ActionIcon("ChevronRight", 15) }
      }
      .foregroundStyle(red ? OA.danger : checked ? OA.accentFg : OA.text)
      .multilineTextAlignment(.leading)
      .fixedSize(horizontal: false, vertical: true)
      .padding(.vertical, 9)
      .frame(maxWidth: .infinity, minHeight: 48)
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .opacity(enabled ? 1 : 0.55)
    .accessibilityAddTraits(checked ? .isSelected : [])
    .overlay(alignment: .top) { if divided { OA.sep.frame(height: 1) } }
  }
}

struct ActionNote: View {
  let text: String
  init(_ text: String) { self.text = text }
  var body: some View {
    Text(text).triageText(13, lineHeight: 1.45).foregroundStyle(OA.text2).fixedSize(horizontal: false, vertical: true)
  }
}

struct ActionNotice: View {
  let text: String
  var error = false
  var body: some View {
    Text(text).triageText(14).foregroundStyle(error ? OA.danger : OA.amber)
      .multilineTextAlignment(.leading)
      .fixedSize(horizontal: false, vertical: true)
      .padding(.horizontal, 12).padding(.vertical, 11)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(error ? OA.dangerSoft : OA.amberSoft, in: RoundedRectangle(cornerRadius: 12))
      .accessibilityLabel((error ? "Error. " : "") + text)
      .onAppear { UIAccessibility.post(notification: .announcement, argument: text) }
  }
}

struct ActionButton: ButtonStyle {
  var primary = false
  var red = false
  var paired = false
  @Environment(\.isEnabled) private var enabled

  func makeBody(configuration: Configuration) -> some View {
    let shape = RoundedRectangle(cornerRadius: 12)
    configuration.label
      .triageText(paired ? 14 : 15, 600, lineHeight: 1.15)
      .foregroundStyle(red ? OA.danger : primary ? OA.accentText : OA.text)
      .multilineTextAlignment(.center)
      .fixedSize(horizontal: false, vertical: true)
      .padding(.horizontal, paired ? 5 : 16).padding(.vertical, 8)
      .frame(maxWidth: .infinity, minHeight: 44)
      .background(primary ? OA.accent : OA.surface, in: shape)
      .overlay(shape.strokeBorder(primary ? OA.accent : OA.sep, lineWidth: OA.hairline))
      .opacity(!enabled ? 0.45 : configuration.isPressed ? 0.7 : 1)
      .contentShape(Rectangle())
  }
}

struct ActionField: View {
  let label: String
  @Binding var text: String
  var email = false
  @FocusState private var active

  var body: some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(label).triageText(15)
      TextField("", text: $text)
        .accessibilityLabel(label)
        .keyboardType(email ? .emailAddress : .default)
        .textInputAutocapitalization(email ? .never : .sentences)
        .autocorrectionDisabled()
        .focused($active)
        .font(.subheadline)
        .padding(.horizontal, 12).frame(minHeight: 42)
        .background(OA.surface2, in: RoundedRectangle(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(active ? OA.accent : OA.sep, lineWidth: 1))
    }.foregroundStyle(OA.text)
  }
}

extension View {
  func actionCard(selected: Bool = false) -> some View {
    padding(.vertical, 13).padding(.horizontal, 14)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(selected ? OA.accentSoft : OA.surface, in: RoundedRectangle(cornerRadius: 14))
      .overlay(RoundedRectangle(cornerRadius: 14).strokeBorder(OA.sep, lineWidth: OA.hairline))
  }
}
