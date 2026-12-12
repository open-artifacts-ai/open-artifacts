import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)

// MARK: - Card (.ios-card)

struct OACard<Content: View>: View {
  var padding = EdgeInsets(top: 13, leading: 14, bottom: 13, trailing: 14)
  var spacing: CGFloat = 9
  var border: Color = OA.sep
  @ViewBuilder var content: Content

  var body: some View {
    VStack(alignment: .leading, spacing: spacing) { content }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(padding)
      .background(OA.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 14, style: .continuous)
          .strokeBorder(border, lineWidth: border == OA.sep ? OA.hairline : 1)
      )
  }
}

// MARK: - Pill (.ios-pill)

struct OAPill: View {
  let text: String
  var tone: Presentation.PillTone = .neutral
  var compact = false

  var body: some View {
    Text(text)
      .font(.oa(compact ? 10 : 11, .semibold))
      .lineLimit(1)
      .truncationMode(.tail)
      .padding(.horizontal, compact ? 5 : 8)
      .padding(.vertical, compact ? 1 : 2.5)
      .foregroundStyle(fg)
      .background(bg, in: Capsule())
  }

  private var fg: Color {
    switch tone {
    case .neutral: OA.text2
    case .amber: OA.amber
    case .accent: OA.accentFg
    case .success: OA.success
    case .danger: OA.danger
    }
  }

  private var bg: Color {
    switch tone {
    case .neutral: OA.fill
    case .amber: OA.amberSoft
    case .accent: OA.accentSoft
    case .success: OA.successSoft
    case .danger: OA.dangerSoft
    }
  }
}

// MARK: - Buttons (.ios-btn, .ios-btn.sm, .accent)

struct OAButtonStyle: ButtonStyle {
  enum Kind { case plain, accent, amber }
  var kind: Kind = .plain
  var small = true
  var fullWidth = false

  func makeBody(configuration: Configuration) -> some View {
    configuration.label
      .font(.oa(small ? 13 : 15, .semibold))
      .lineLimit(1)
      .padding(.horizontal, small ? 12 : 16)
      .frame(height: small ? 34 : 44)
      .frame(maxWidth: fullWidth ? .infinity : nil)
      .foregroundStyle(fg)
      .background(bg, in: RoundedRectangle(cornerRadius: small ? 9 : 12, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: small ? 9 : 12, style: .continuous)
          .strokeBorder(border, lineWidth: OA.hairline)
      )
      .opacity(configuration.isPressed ? 0.7 : 1)
      .contentShape(Rectangle())
  }

  private var fg: Color {
    switch kind {
    case .plain: OA.text
    case .accent: OA.accentText
    case .amber: OA.amber
    }
  }

  private var bg: Color {
    switch kind {
    case .plain: OA.surface
    case .accent: OA.accent
    case .amber: OA.amberSoft
    }
  }

  private var border: Color {
    switch kind {
    case .plain: OA.sep
    case .accent: OA.accent
    case .amber: .clear
    }
  }
}

/// The round accent mic/send button (38pt in the sheet, 34pt on the dock).
struct OACircleButton: View {
  let systemImage: String
  var size: CGFloat = 38
  let label: String
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      Image(systemName: systemImage)
        .font(.system(size: size * 0.42, weight: .semibold))
        .foregroundStyle(OA.accentText)
        .frame(width: size, height: size)
        .background(OA.accent, in: Circle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(label)
  }
}

// MARK: - Segmented control (.ios-seg)

struct OASegmented<Tag: Hashable>: View {
  struct Item {
    let tag: Tag
    let title: String
    var badge: Int? = nil
  }

  let items: [Item]
  @Binding var selection: Tag

  var body: some View {
    HStack(spacing: 2) {
      ForEach(items, id: \.tag) { item in
        let on = item.tag == selection
        Button {
          withAnimation(.snappy(duration: 0.2)) { selection = item.tag }
        } label: {
          HStack(spacing: 5) {
            Text(item.title).lineLimit(1).minimumScaleFactor(0.85)
            if let badge = item.badge, badge > 0 {
              OAPill(text: "\(badge)", tone: .amber, compact: true)
            }
          }
          .font(.oa(12.5, on ? .semibold : .medium))
          .foregroundStyle(on ? OA.text : OA.text2)
          .frame(maxWidth: .infinity)
          .frame(height: 28)
          .background {
            if on {
              RoundedRectangle(cornerRadius: 7, style: .continuous)
                .fill(OA.surface)
                .shadow(color: .black.opacity(0.12), radius: 1.5, y: 1)
            }
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
      }
    }
    .padding(2)
    .background(OA.fill, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
  }
}

// MARK: - Workspace capsule (.ios-ws-btn)

struct WorkspaceCapsule: View {
  let label: String
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 6) {
        OAMark(size: 14)
        Text(label).lineLimit(1).truncationMode(.tail)
        Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold))
      }
      .font(.oa(12, .semibold))
      .foregroundStyle(OA.text)
      .padding(.horizontal, 10)
      .frame(height: 28)
      .frame(maxWidth: 240, alignment: .leading)
      .fixedSize(horizontal: true, vertical: false)
      .background(OA.fill, in: Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Workspace \(label). Switch workspace")
  }
}

/// The Open Artifacts mark (the DoR's `oa-mark` symbol, 32x32 viewBox).
struct OAMark: View {
  var size: CGFloat = 14

  var body: some View {
    ZStack {
      OAMarkFrame().fill(OA.text)
      OAMarkAccent().fill(OA.accent)
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

private struct OAMarkFrame: Shape {
  func path(in r: CGRect) -> Path {
    let s = r.width / 32
    func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: r.minX + x * s, y: r.minY + y * s) }
    var path = Path()
    path.move(to: p(22, 2))
    path.addLine(to: p(5, 2))
    path.addArc(tangent1End: p(2, 2), tangent2End: p(2, 5), radius: 3 * s)
    path.addLine(to: p(2, 22))
    path.addLine(to: p(6, 26))
    path.addLine(to: p(6, 6))
    path.addLine(to: p(26, 6))
    path.closeSubpath()
    path.move(to: p(10, 30))
    path.addLine(to: p(27, 30))
    path.addArc(tangent1End: p(30, 30), tangent2End: p(30, 27), radius: 3 * s)
    path.addLine(to: p(30, 10))
    path.addLine(to: p(26, 6))
    path.addLine(to: p(26, 26))
    path.addLine(to: p(6, 26))
    path.closeSubpath()
    return path
  }
}

private struct OAMarkAccent: Shape {
  func path(in r: CGRect) -> Path {
    let s = r.width / 32
    func p(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: r.minX + x * s, y: r.minY + y * s) }
    var path = Path()
    path.move(to: p(22, 2))
    path.addLine(to: p(27, 2))
    path.addArc(tangent1End: p(30, 2), tangent2End: p(30, 5), radius: 3 * s)
    path.addLine(to: p(30, 10))
    path.closeSubpath()
    path.move(to: p(2, 22))
    path.addLine(to: p(2, 27))
    path.addArc(tangent1End: p(2, 30), tangent2End: p(5, 30), radius: 3 * s)
    path.addLine(to: p(10, 30))
    path.closeSubpath()
    path.addRoundedRect(
      in: CGRect(origin: p(10, 10), size: CGSize(width: 12 * s, height: 12 * s)),
      cornerSize: CGSize(width: 2 * s, height: 2 * s)
    )
    return path
  }
}

// MARK: - Header (.ios-nav)

/// The DoR's top header: a row (capsule + trailing control), a 28pt large
/// title, then an optional control (segmented control or search).
struct StudioHeader<Trailing: View, Bottom: View>: View {
  let title: String
  let workspace: String
  let onWorkspace: () -> Void
  @ViewBuilder var trailing: Trailing
  @ViewBuilder var bottom: Bottom

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        WorkspaceCapsule(label: workspace, action: onWorkspace)
          .layoutPriority(1)
        Spacer(minLength: 8)
        trailing
      }
      Text(title)
        .font(.oa(28, .bold))
        .tracking(-0.7)
        .foregroundStyle(OA.text)
        .accessibilityAddTraits(.isHeader)
      bottom
    }
    .padding(.horizontal, 16)
    .padding(.top, 4)
    .padding(.bottom, 10)
    .background(OA.bg)
  }
}

/// "FOLDERS", "RECENT" section labels.
struct SectionLabel: View {
  let text: String
  var body: some View {
    Text(text.uppercased())
      .font(.oa(12, .bold))
      .tracking(0.48)
      .foregroundStyle(OA.muted)
  }
}

/// A centered empty / error state.
struct StateMessage: View {
  let systemImage: String
  let title: String
  let message: String
  var tint: Color = OA.success
  var tintSoft: Color = OA.successSoft
  var retry: (() -> Void)? = nil

  var body: some View {
    VStack(spacing: 11) {
      Image(systemName: systemImage)
        .font(.system(size: 22, weight: .bold))
        .foregroundStyle(tint)
        .frame(width: 52, height: 52)
        .background(tintSoft, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
      Text(title).font(.oa(18, .bold)).foregroundStyle(OA.text)
      Text(message)
        .font(.oa(13.5))
        .foregroundStyle(OA.text2)
        .multilineTextAlignment(.center)
        .frame(maxWidth: 260)
      if let retry {
        Button("Try again", action: retry).buttonStyle(OAButtonStyle())
      }
    }
    .frame(maxWidth: .infinity)
    .padding(.top, 48)
    .padding(.horizontal, 16)
  }
}
#endif
