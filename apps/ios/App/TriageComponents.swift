import OpenArtifactsCore
import SwiftUI

/// Keep the design’s line boxes at standard text size and let rows grow
/// with the user's preferred reading size.
private struct TriageText: ViewModifier {
  let size: CGFloat
  let weight: Int
  let lineHeight: CGFloat
  let tracking: CGFloat
  @ScaledMetric(relativeTo: .body) var bodySize: CGFloat = 17

  func body(content: Content) -> some View {
    content.oaText(size * bodySize / 17, weight, lineHeight: lineHeight, tracking: tracking)
  }
}

extension View {
  func triageText(_ size: CGFloat, _ weight: Int = 400, lineHeight: CGFloat = OA.lineHeight,
                  tracking: CGFloat = 0) -> some View {
    modifier(TriageText(size: size, weight: weight, lineHeight: lineHeight, tracking: tracking))
  }

  func announceChanges(_ message: String?) -> some View {
    onChange(of: message) { _, value in
      if let value { UIAccessibility.post(notification: .announcement, argument: value) }
    }
  }
}

extension LoadState {
  var triageFailure: String? {
    if case .failed(let reason) = self { return reason }
    return nil
  }
}

/// The compact v4 Studio header. Folder pushes substitute a back link for
/// the workspace capsule, keeping the title on its own line.
struct TriageHeader<Trailing: View, Bottom: View>: View {
  let title: String
  var backTitle: String?
  @ViewBuilder var trailing: Trailing
  @ViewBuilder var bottom: Bottom
  @Environment(StudioEnvironment.self) private var env
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(alignment: .leading, spacing: 7) {
      HStack(spacing: 8) {
        if let backTitle {
          Button { dismiss() } label: {
            HStack(spacing: 8) {
              Image(systemName: "chevron.left").font(.oa(12))
              Text(backTitle).font(.oa(15, .semibold)).lineLimit(1)
            }.foregroundStyle(OA.accentFg).frame(height: 44).contentShape(OAHitArea())
          }
          .buttonStyle(.plain)
        } else {
          WorkspaceCapsule(label: env.workspaceLabel, action: env.showWorkspaces, minimumHitSize: 44)
        }
        Spacer(minLength: 0)
        trailing
      }
      .frame(minHeight: 30)
      Text(title).oaText(28, 700, lineHeight: 1.15, tracking: -0.7)
        .foregroundStyle(OA.text).lineLimit(2).accessibilityAddTraits(.isHeader)
      bottom
    }
    .padding(.horizontal, 16).padding(.top, 4).padding(.bottom, 10)
  }
}

struct TriageCaption: View {
  let text: String
  var body: some View {
    Text(text).triageText(12, 560, tracking: 0.18)
      .foregroundStyle(OA.muted).accessibilityAddTraits(.isHeader)
  }
}

struct FilterChip: View {
  let title: String
  var selected = false
  var wrapped = false
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      Text(title).font(.footnote.weight(.semibold)).lineLimit(wrapped ? nil : 1)
        .foregroundStyle(selected ? OA.accentFg : OA.text)
        .padding(.horizontal, wrapped ? 11 : 12).frame(minHeight: wrapped ? 36 : 32)
        .background(selected ? OA.accentSoft : OA.fill, in: Capsule())
        .overlay { if selected { Capsule().strokeBorder(OA.accentFg, lineWidth: 1) } }
        .contentShape(OAHitArea())
    }.buttonStyle(.plain).accessibilityAddTraits(selected ? .isSelected : [])
  }
}

struct FilterStrip<Choice: Hashable & RawRepresentable>: View where Choice.RawValue == String {
  let choices: [Choice]
  let selected: Choice
  let choose: (Choice) -> Void

  var body: some View {
    ScrollViewReader { reader in
      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 7) {
          ForEach(choices, id: \.self) { choice in
            FilterChip(title: choice.rawValue, selected: selected == choice) { choose(choice) }.id(choice)
          }
        }.padding(.vertical, 6)
      }
      .padding(.vertical, -4)
      .onChange(of: selected, initial: true) { _, value in reader.scrollTo(value) }
    }
  }
}

struct TriageSheetTitle: View {
  let title: String
  var button = "Cancel"
  let close: () -> Void

  var body: some View {
    HStack {
      Text(title).oaText(17, 700, tracking: -0.3).foregroundStyle(OA.text).accessibilityAddTraits(.isHeader)
      Spacer()
      Button(action: close) {
        Text(button).font(.subheadline.weight(.semibold)).foregroundStyle(OA.accentFg)
          .frame(minHeight: 36).contentShape(OAHitArea())
      }.buttonStyle(.plain)
    }
  }
}

struct TriageSheetLine: View {
  let icon: String
  let title: String
  var detail: String?
  var last = false
  var chevron = false
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 12) {
        Image(systemName: icon).foregroundStyle(OA.accentFg).frame(width: 19)
        Text(title).triageText(15).foregroundStyle(OA.text).multilineTextAlignment(.leading)
        Spacer(minLength: 0)
        if let detail { Text(detail).triageText(13).foregroundStyle(OA.muted) }
        if chevron { Image(systemName: "chevron.right").font(.oa(12)).foregroundStyle(OA.text) }
      }
      .frame(minHeight: 48).contentShape(Rectangle())
      .overlay(alignment: .bottom) { if !last { OAHairline() } }
      .padding(.horizontal, 13)
    }.buttonStyle(.plain)
  }
}

struct FilterButtons: View {
  let label: String
  let reset: () -> Void
  let apply: () -> Void

  var body: some View {
    HStack(spacing: 9) {
      Button("Reset", action: reset).buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
      Button(label, action: apply).buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
    }
  }
}

struct TriageEmpty: View {
  let icon: String
  let title: String
  let message: String
  var button: String?
  var action: (() -> Void)?

  var body: some View {
    VStack(spacing: 11) {
      Image(systemName: icon).font(.system(size: 28)).foregroundStyle(OA.muted)
      Text(title).triageText(17, 700, tracking: -0.3).foregroundStyle(OA.text)
      Text(message).triageText(14).foregroundStyle(OA.text2).fixedSize(horizontal: false, vertical: true)
      if let button, let action {
        Button(button, action: action).buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
          .frame(maxWidth: 215)
      }
    }
    .multilineTextAlignment(.center)
    .frame(maxWidth: .infinity).padding(.top, 72).padding(.bottom, 24)
  }
}
