import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
import UIKit

// Shared chrome, ported from the iOS DoR's own CSS (artifact dM8aCSRgMuvHGHD1).
// Compiled into the app and the share extension: nothing here may use
// app-only types. CSS rules that hold everywhere:
//   - radii are circular arcs (`style: .circular`), never squircles;
//   - a border takes layout space (`box-sizing: border-box`), so a bordered,
//     content-sized box insets its content by padding + border width;
//   - text outside a fixed-height control has a 1.45 line box (`oaText`).

/// Expand the interactive region of compact Studio controls without making
/// the visible capsule, border or label taller. Larger rows keep their size.
struct OAHitArea: Shape {
  var minimum: CGFloat = 44

  func path(in rect: CGRect) -> Path {
    Path(rect.insetBy(dx: min(0, (rect.width - minimum) / 2),
                      dy: min(0, (rect.height - minimum) / 2)))
  }
}

// MARK: - Hairline

/// A 0.5pt rule in `--ios-sep` (use this, not `Divider`, which tints twice).
struct OAHairline: View {
  var color: Color = OA.sep
  var body: some View {
    Rectangle().fill(color).frame(height: OA.hairline)
  }
}

// MARK: - Card (.ios-card)

extension OA {
  /// `.ios-card` padding, `13px 14px`.
  static let cardPadding = EdgeInsets(top: 13, leading: 14, bottom: 13, trailing: 14)
  /// The `padding: 11px 12px` cards in sheets and the workspace switcher.
  static let cardPaddingCompact = EdgeInsets(top: 11, leading: 12, bottom: 11, trailing: 12)
}

/// `.ios-card`: radius 14, 0.5pt border, column with gap 9. `padding` is the
/// CSS padding; the border's width is added inside it, as in the DoR.
struct OACard<Content: View>: View {
  var padding = OA.cardPadding
  var spacing: CGFloat = 9
  var border: Color = OA.sep
  var background: Color = OA.surface
  /// CSS `min-height` (border-box).
  var minHeight: CGFloat? = nil
  /// `false` draws the padded column only, for a card whose surface, border
  /// and radius come from its container (`OASwipeRow`).
  var chrome = true
  @ViewBuilder var content: Content

  var body: some View {
    let column = VStack(alignment: .leading, spacing: spacing) { content }
      .frame(maxWidth: .infinity, alignment: .leading)
      .padding(padding)
    if chrome {
      column
        .padding(OA.hairline)
        .frame(minHeight: minHeight, alignment: .top)
        .background(background, in: RoundedRectangle(cornerRadius: 14, style: .circular))
        .overlay(
          RoundedRectangle(cornerRadius: 14, style: .circular)
            .strokeBorder(border, lineWidth: OA.hairline)
        )
    } else {
      column
    }
  }
}

// MARK: - Swipe row (.swipe-wrap, .swipe-actions, .swipe-front)

/// One trailing action of an `OASwipeRow` (`.sw-btn`): a white 600 11.5/1.15
/// title over a 10px line at 85%, on a fixed colour.
struct OASwipeAction: Identifiable {
  let id: String
  let title: String
  let subtitle: String
  let color: Color
  /// VoiceOver's name for the action ("Snooze 1 hour").
  let label: String
  var symbol: String? = nil
  let action: () -> Void
}

/// `.swipe-wrap`: a card (radius 14, hairline border, surface) whose content
/// slides left to uncover its trailing actions, 73pt each (146pt for the
/// DoR's two). `isOpen` is state, so a row can be opened from a model as
/// well as by dragging. `front(revealed)` draws the content without card
/// chrome: the full card when closed, the DoR's compact `.swipe-front` row
/// once the actions are open.
struct OASwipeRow<Front: View>: View {
  @Binding var isOpen: Bool
  let actions: [OASwipeAction]
  @ViewBuilder var front: (_ revealed: Bool) -> Front

  /// Horizontal travel of the drag in progress.
  @GestureState(resetTransaction: Transaction(animation: .snappy(duration: 0.22))) private var drag: CGFloat = 0

  private var separated: Bool { actions.first?.symbol != nil }
  private var width: CGFloat { CGFloat(actions.count) * (separated ? 78 : 73) }

  private var offset: CGFloat {
    min(0, max(-width, (isOpen ? -width : 0) + drag))
  }

  var body: some View {
    let inner = RoundedRectangle(cornerRadius: 14 - OA.hairline, style: .circular)
    let outer = RoundedRectangle(cornerRadius: 14, style: .circular)
    front(isOpen)
      .frame(maxWidth: .infinity, alignment: .leading)
      .overlay {
        // An open row closes on a tap anywhere on its content.
        if isOpen {
          Color.clear.contentShape(Rectangle()).onTapGesture { isOpen = false }
        }
      }
      .background {
        if separated {
          inner.fill(OA.surface).overlay(inner.strokeBorder(OA.sep, lineWidth: OA.hairline))
        } else {
          Rectangle().fill(OA.surface)
        }
      }
      .offset(x: offset)
      .background(alignment: .trailing) {
        // A closed row offers the VoiceOver actions below, without duplicate
        // controls behind the card. Draw the buttons as the drag reveals them.
        if isOpen || drag < 0 {
          HStack(spacing: separated ? 8 : 0) {
            ForEach(actions) { action in
              Button {
                isOpen = false
                action.action()
              } label: {
                VStack(spacing: separated ? 7 : 4) {
                  if let symbol = action.symbol {
                    Image(systemName: symbol).font(.oa(16))
                    Text(action.title).oaText(13)
                  } else {
                    Text(action.title).oaText(11.5, 600, lineHeight: 1.15)
                    Text(action.subtitle).oaText(10, 600, lineHeight: 1.15).opacity(0.85)
                  }
                }
                .lineLimit(1)
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .contentShape(Rectangle())
              }
              .buttonStyle(OAPressStyle())
              // An explicit rectangle: inside a list row a bare colour
              // background is drawn with the row's rounded container shape.
              .background {
                RoundedRectangle(cornerRadius: separated ? 13 : 0, style: .circular).fill(action.color)
              }
              .accessibilityLabel(action.label)
              .accessibilityIdentifier("swipe-" + action.id)
            }
          }
          .padding(.leading, separated ? 8 : 0)
          .frame(width: width)
          .allowsHitTesting(isOpen)
          .accessibilityHidden(!isOpen)
          .transition(.identity)
        }
      }
      // `overflow: hidden` clips at the padding box, inside the border.
      .clipShape(RoundedRectangle(cornerRadius: separated ? 0 : 14 - OA.hairline, style: .circular))
      .padding(OA.hairline)
      .background(separated ? Color.clear : OA.surface, in: outer)
      .overlay { if !separated { outer.strokeBorder(OA.sep, lineWidth: OA.hairline) } }
      .contentShape(outer)
      .simultaneousGesture(
        DragGesture(minimumDistance: 14)
          .updating($drag) { value, state, _ in
            // Leave vertical drags to the list.
            guard abs(value.translation.width) > abs(value.translation.height) else { return }
            state = value.translation.width
          }
          .onEnded { value in
            guard abs(value.translation.width) > abs(value.translation.height) else { return }
            let end = (isOpen ? -width : 0) + value.predictedEndTranslation.width
            isOpen = end < -width / 2
          }
      )
      .animation(.snappy(duration: 0.22), value: isOpen)
      .accessibilityActions {
        ForEach(actions) { action in
          Button(action.label, action: action.action)
        }
      }
  }
}

// MARK: - Pill (.ios-pill)

/// `.ios-pill`: 600 11/1.2 in an 18.2pt capsule. `compact` is the count pill
/// inside the segmented control (10px, padding 0 5, 12pt tall).
struct OAPill: View {
  let text: String
  var tone: Presentation.PillTone = .neutral
  var compact = false
  var fillRow = false

  var body: some View {
    Text(text)
      .font(.oa(compact ? 10 : 11, .semibold))
      .lineLimit(1)
      .truncationMode(.tail)
      .padding(.horizontal, compact ? 5 : 8)
      .frame(maxWidth: fillRow ? .infinity : nil, alignment: .leading)
      .frame(height: compact ? 12 : 18.2)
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

// MARK: - Buttons (.ios-btn, .sm, .accent, .apple)

/// `.ios-btn`. The label is laid out with the DoR's `gap: 8px`, so an icon
/// button is `HStack(spacing: 8) { OAIcon(.mic, size: 13); Text("Voice reply") }`.
struct OAButtonStyle: ButtonStyle {
  enum Kind {
    /// Surface with a hairline border.
    case plain
    /// `.accent`.
    case accent
    /// The amber "1 ask for you" pill button (amber-soft, no border).
    case amber
    /// `.apple`: near-black in light, white in dark.
    case apple
    /// `border:0; background:transparent` in accent-fg (reader nav back and share).
    case text
  }

  enum Size {
    /// `.ios-btn`: 44 high, 15px, radius 12, padding 0 16.
    case regular
    /// `.ios-btn.sm`: 34 high, 13px, radius 9, padding 0 12.
    case small
    /// `.ios-btn.sm` in the top bar: 28 high, 12px.
    case nav
    case retry

    var height: CGFloat {
      switch self {
      case .regular: 44
      case .small: 34
      case .retry: 26
      case .nav: 28
      }
    }

    var fontSize: CGFloat {
      switch self {
      case .regular: 15
      case .small: 13
      case .retry: 11.5
      case .nav: 12
      }
    }

    var radius: CGFloat { self == .regular ? 12 : 9 }
    var padding: CGFloat { self == .regular ? 16 : 12 }
  }

  var kind: Kind = .plain
  var size: Size = .small
  /// `width: 100%` (or `flex: 1` in a row).
  var fullWidth = false
  /// CSS horizontal padding when the markup overrides it (reader nav: 4 and 6).
  var hPadding: CGFloat? = nil
  var minimumHitSize: CGFloat = 0

  func makeBody(configuration: Configuration) -> some View {
    Chrome(style: self, configuration: configuration)
  }

  private struct Chrome: View {
    let style: OAButtonStyle
    let configuration: Configuration
    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
      let size = style.size
      let borderWidth: CGFloat = style.kind == .text ? 0 : OA.hairline
      let padding = style.hPadding ?? (style.kind == .text ? 4 : size.padding)
      let shape = RoundedRectangle(cornerRadius: size.radius, style: .circular)
      configuration.label
        .font(.oa(size.fontSize, .semibold))
        .lineLimit(1)
        .offset(y: OA.labelShift(size.fontSize))
        .padding(.horizontal, padding + borderWidth)
        .frame(height: size.height)
        .frame(maxWidth: style.fullWidth ? .infinity : nil)
        .foregroundStyle(style.fg)
        .background(style.bg, in: shape)
        .overlay(shape.strokeBorder(style.border, lineWidth: borderWidth))
        // `.ios-btn:disabled`. The pressed look is not drawn by the DoR.
        .opacity(isEnabled ? (configuration.isPressed ? 0.7 : 1) : 0.45)
        .contentShape(OAHitArea(minimum: style.minimumHitSize))
    }
  }

  private var fg: Color {
    switch kind {
    case .plain: OA.text
    case .accent: OA.accentText
    case .amber: OA.amber
    case .apple: OA.appleFg
    case .text: OA.accentFg
    }
  }

  private var bg: Color {
    switch kind {
    case .plain: OA.surface
    case .accent: OA.accent
    case .amber: OA.amberSoft
    case .apple: OA.appleBg
    case .text: .clear
    }
  }

  private var border: Color {
    switch kind {
    case .plain: OA.sep
    case .accent: OA.accent
    case .apple: OA.appleBg
    case .amber, .text: .clear
    }
  }
}

/// The round accent button: 38pt with a 16pt mic in the sheet composer, 34pt
/// with a 15pt mic on the reader dock.
struct OACircleButton: View {
  enum Glyph {
    case icon(OAIconKind, size: CGFloat)
    /// A state the DoR does not draw (send).
    case system(String)
  }

  let glyph: Glyph
  var size: CGFloat = 38
  let label: String
  let action: () -> Void

  init(icon: OAIconKind = .mic, iconSize: CGFloat? = nil, size: CGFloat = 38, label: String, action: @escaping () -> Void) {
    glyph = .icon(icon, size: iconSize ?? (size >= 38 ? 16 : 15))
    self.size = size
    self.label = label
    self.action = action
  }

  init(systemImage: String, size: CGFloat = 38, label: String, action: @escaping () -> Void) {
    glyph = .system(systemImage)
    self.size = size
    self.label = label
    self.action = action
  }

  var body: some View {
    Button(action: action) {
      Group {
        switch glyph {
        case .icon(let kind, let iconSize): OAIcon(kind, size: iconSize)
        case .system(let name): Image(systemName: name).font(.system(size: size * 0.42, weight: .semibold))
        }
      }
      .foregroundStyle(OA.accentText)
      .frame(width: size, height: size)
      .background(OA.accent, in: Circle())
    }
    .buttonStyle(OAPressStyle())
    .accessibilityLabel(label)
  }
}

/// Pressed and disabled looks for hand-drawn buttons (`.ios-btn:disabled`).
struct OAPressStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    Chrome(configuration: configuration)
  }

  private struct Chrome: View {
    let configuration: Configuration
    @Environment(\.isEnabled) private var isEnabled
    var body: some View {
      configuration.label.opacity(isEnabled ? (configuration.isPressed ? 0.7 : 1) : 0.45)
    }
  }
}

// MARK: - Input (.ios-input)

enum OAInputSize {
  /// `.ios-input`: 42 high, 15px.
  case regular
  /// The sheet variant (comment composer, share note): 38 high, 13.5px.
  case sheet

  var height: CGFloat { self == .regular ? 42 : 38 }
  var fontSize: CGFloat { self == .regular ? 15 : 13.5 }
}

extension View {
  /// `.ios-input` chrome for a `TextField`: radius 10, a full 1pt border
  /// (accent on focus, danger on error), surface-2. Give the field its
  /// placeholder with `prompt: OA.prompt("...")`.
  func oaInput(_ size: OAInputSize = .regular, focused: Bool = false, error: Bool = false, multiline: Bool = false) -> some View {
    let shape = RoundedRectangle(cornerRadius: 10, style: .circular)
    let natural = UIFont.oa(size.fontSize).lineHeight
    return font(.oa(size.fontSize))
      .foregroundStyle(OA.text)
      .tint(OA.accent)
      .padding(.horizontal, 12 + 1)
      .padding(.vertical, multiline ? max(0, (size.height - natural) / 2) : 0)
      .frame(minHeight: size.height)
      .background(OA.surface2, in: shape)
      .overlay(shape.strokeBorder(error ? OA.danger : focused ? OA.accent : OA.sep, lineWidth: 1))
  }
}

extension OA {
  /// A text field placeholder in the DoR's placeholder gray.
  static func prompt(_ text: String) -> Text {
    Text(text).foregroundStyle(OA.placeholder)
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
  var minimumHitSize: CGFloat = 0

  var body: some View {
    HStack(spacing: 2) {
      ForEach(items, id: \.tag) { item in
        let on = item.tag == selection
        Button {
          withAnimation(.snappy(duration: 0.2)) { selection = item.tag }
        } label: {
          HStack(spacing: 5) {
            Text(item.title).lineLimit(1).minimumScaleFactor(0.85)
              .offset(y: OA.labelShift(12.5))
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
              RoundedRectangle(cornerRadius: 7, style: .circular)
                .fill(OA.surface)
                .shadow(OA.segShadow)
            }
          }
          .contentShape(OAHitArea(minimum: minimumHitSize))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
      }
    }
    .padding(2)
    .background(OA.fill, in: RoundedRectangle(cornerRadius: 9, style: .circular))
  }
}

// MARK: - Workspace capsule (.ios-ws-btn)

struct WorkspaceCapsule: View {
  let label: String
  let action: () -> Void
  var minimumHitSize: CGFloat = 0

  var body: some View {
    Button(action: action) {
      HStack(spacing: 6) {
        OAMark(size: 14)
        Text(label).lineLimit(1).truncationMode(.tail)
        // The DoR's caret is the text glyph, not a symbol.
        Text("\u{25BE}")
      }
      .font(.oa(12, .semibold))
      .foregroundStyle(OA.text)
      .padding(.horizontal, 10)
      .frame(height: 28)
      .frame(maxWidth: 240, alignment: .leading)
      .fixedSize(horizontal: true, vertical: false)
      .background(OA.fill, in: Capsule())
      .contentShape(OAHitArea(minimum: minimumHitSize))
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

// MARK: - Icons (the DoR's `#ic-*` symbols)

/// Every icon the DoR draws. No SF Symbol matches these, so each is the
/// symbol's own path data.
enum OAIconKind: CaseIterable {
  case inbox, lib, radio, gear, folder, search, lock, mic, share, pin, chat, pdf

  /// The `<symbol>`'s path data, verbatim (16-unit viewBox).
  fileprivate var data: String {
    switch self {
    case .inbox:
      "M2.5 9.5L4.2 3.5h7.6l1.7 6v3.5a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-3.5z"
        + "M2.5 9.5h3.2l1 1.6h2.6l1-1.6h3.2"
    case .lib: ""
    case .radio:
      "M4.8 11.2a4.5 4.5 0 0 1 0-6.4M11.2 4.8a4.5 4.5 0 0 1 0 6.4"
        + "M2.7 13.3a7.5 7.5 0 0 1 0-10.6M13.3 2.7a7.5 7.5 0 0 1 0 10.6"
    case .gear:
      "M8 2.2v1.4M8 12.4v1.4M2.2 8h1.4M12.4 8h1.4M3.9 3.9l1 1M11.1 11.1l1 1M12.1 3.9l-1 1M4.9 11.1l-1 1"
    case .folder:
      "M2 4.2A1.2 1.2 0 0 1 3.2 3h3l1.3 1.4h5.3A1.2 1.2 0 0 1 14 5.6v6.2a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.8V4.2z"
    case .search: "M10.8 10.8L14 14"
    case .lock: "M5.2 7V5.2a2.8 2.8 0 0 1 5.6 0V7"
    case .mic: "M3.4 7.6a4.6 4.6 0 0 0 9.2 0M8 12.2v2.2M5.8 14.4h4.4"
    case .share: "M8 10V2.5M5.2 5.2L8 2.4l2.8 2.8M3.2 7.5v5.3a1 1 0 0 0 1 1h7.6a1 1 0 0 0 1-1V7.5"
    case .pin:
      "M9.8 2.4l3.8 3.8-1.5 1.5-1.1-.4-2.5 2.5.4 1.6-1.2 1.2-2.2-2.2-2.8 2.8-.7-.7 2.8-2.8-2.2-2.2 1.2-1.2 1.6.4 2.5-2.5-.4-1.1 1.5-1.5z"
    case .chat:
      "M2.5 3.6A1.4 1.4 0 0 1 3.9 2.2h8.2a1.4 1.4 0 0 1 1.4 1.4v6.6a1.4 1.4 0 0 1-1.4 1.4H6.4L3 14v-2.4h-.5V3.6z"
    case .pdf: "M3.5 2h6l3 3v9a1 1 0 0 1-1 1h-8a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1zM9.5 2v3h3"
    }
  }

  /// The symbol's `<rect rx>` and `<circle>` elements that are stroked.
  fileprivate func addPrimitives(to path: inout Path) {
    func rect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat, _ rx: CGFloat) {
      path.addRoundedRect(
        in: CGRect(x: x, y: y, width: w, height: h), cornerSize: CGSize(width: rx, height: rx), style: .circular
      )
    }
    func circle(_ cx: CGFloat, _ cy: CGFloat, _ r: CGFloat) {
      path.addEllipse(in: CGRect(x: cx - r, y: cy - r, width: 2 * r, height: 2 * r))
    }
    switch self {
    case .lib:
      rect(2, 2, 5, 5, 1.2)
      rect(9, 2, 5, 5, 1.2)
      rect(2, 9, 5, 5, 1.2)
      rect(9, 9, 5, 5, 1.2)
    case .gear: circle(8, 8, 2.2)
    case .search: circle(7.2, 7.2, 4.6)
    case .lock: rect(3.2, 7, 9.6, 6.8, 1.6)
    case .mic: rect(5.5, 2, 5, 7.6, 2.5)
    default: break
    }
  }

  /// `stroke-width` in the 16-unit box.
  var stroke: CGFloat {
    switch self {
    case .inbox, .lib, .search, .lock, .mic, .share: 1.4
    case .radio, .gear, .folder, .chat, .pdf: 1.35
    case .pin: 1.25
    }
  }

  var cap: CGLineCap {
    switch self {
    case .radio, .gear, .search, .lock, .mic, .share: .round
    default: .butt
    }
  }

  var join: CGLineJoin {
    switch self {
    case .share, .pin, .chat: .round
    default: .miter
    }
  }

  /// The stroked outline in the 16-unit box, built once per kind.
  fileprivate static let outlines: [OAIconKind: Path] = Dictionary(
    uniqueKeysWithValues: allCases.map { kind in
      var path = Path(svg: kind.data)
      kind.addPrimitives(to: &path)
      return (kind, path)
    }
  )
}

struct OAIconShape: Shape {
  let kind: OAIconKind

  func path(in r: CGRect) -> Path {
    let unit = OAIconKind.outlines[kind] ?? Path()
    return unit.applying(
      CGAffineTransform(translationX: r.minX, y: r.minY).scaledBy(x: r.width / 16, y: r.height / 16)
    )
  }
}

/// One DoR icon at `size` points, in the current foreground style (the
/// symbols use `currentColor`). The stroke scales with the size, as in SVG.
struct OAIcon: View {
  let kind: OAIconKind
  var size: CGFloat = 16

  init(_ kind: OAIconKind, size: CGFloat = 16) {
    self.kind = kind
    self.size = size
  }

  var body: some View {
    let k = size / 16
    ZStack {
      OAIconShape(kind: kind).stroke(style: StrokeStyle(
        lineWidth: kind.stroke * k, lineCap: kind.cap, lineJoin: kind.join, miterLimit: 4
      ))
      // `#ic-radio`'s centre dot is filled.
      if kind == .radio { Circle().frame(width: 2.8 * k, height: 2.8 * k) }
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

extension Path {
  /// The subset of SVG path data the DoR's symbols use: M m L l H h V v Z z
  /// and circular arcs (A a).
  init(svg data: String) {
    self.init()
    var scanner = SVGPathScanner(data)
    var current = CGPoint.zero
    var start = CGPoint.zero
    var command: Character = "M"
    while let next = scanner.nextCommand(or: command) {
      command = next
      let relative = command.isLowercase
      func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
        relative ? CGPoint(x: current.x + x, y: current.y + y) : CGPoint(x: x, y: y)
      }
      switch command {
      case "M", "m":
        guard let x = scanner.number(), let y = scanner.number() else { return }
        current = point(x, y)
        start = current
        move(to: current)
        // Further pairs after a move are line-tos.
        command = relative ? "l" : "L"
      case "L", "l":
        guard let x = scanner.number(), let y = scanner.number() else { return }
        current = point(x, y)
        addLine(to: current)
      case "H", "h":
        guard let x = scanner.number() else { return }
        current = CGPoint(x: relative ? current.x + x : x, y: current.y)
        addLine(to: current)
      case "V", "v":
        guard let y = scanner.number() else { return }
        current = CGPoint(x: current.x, y: relative ? current.y + y : y)
        addLine(to: current)
      case "A", "a":
        guard let rx = scanner.number(), scanner.number() != nil, scanner.number() != nil,
              let large = scanner.flag(), let sweep = scanner.flag(),
              let x = scanner.number(), let y = scanner.number() else { return }
        let end = point(x, y)
        addSVGArc(from: current, radius: rx, large: large, sweep: sweep, to: end)
        current = end
      case "Z", "z":
        closeSubpath()
        current = start
      default:
        return
      }
    }
  }

  /// SVG `A r r 0 large sweep x y` for a circular arc.
  private mutating func addSVGArc(from p0: CGPoint, radius: CGFloat, large: Bool, sweep: Bool, to p1: CGPoint) {
    let dx = p1.x - p0.x, dy = p1.y - p0.y
    let d = (dx * dx + dy * dy).squareRoot()
    guard d > 0 else { return }
    let r = max(radius, d / 2)
    let h = max(0, r * r - d * d / 4).squareRoot()
    let side: CGFloat = (large != sweep) ? 1 : -1
    let c = CGPoint(x: (p0.x + p1.x) / 2 - side * h * dy / d, y: (p0.y + p1.y) / 2 + side * h * dx / d)
    addArc(
      center: c, radius: r,
      startAngle: .radians(atan2(p0.y - c.y, p0.x - c.x)),
      endAngle: .radians(atan2(p1.y - c.y, p1.x - c.x)),
      // SwiftUI's flag is flipped in its y-down space.
      clockwise: !sweep
    )
  }
}

private struct SVGPathScanner {
  private let chars: [Character]
  private var i = 0

  init(_ data: String) { chars = Array(data) }

  private mutating func skipSeparators() {
    while i < chars.count, chars[i] == " " || chars[i] == "," { i += 1 }
  }

  /// The next command letter, or `previous` again when more numbers follow.
  mutating func nextCommand(or previous: Character) -> Character? {
    skipSeparators()
    guard i < chars.count else { return nil }
    if chars[i].isLetter {
      defer { i += 1 }
      return chars[i]
    }
    return previous == "Z" || previous == "z" ? nil : previous
  }

  mutating func number() -> CGFloat? {
    skipSeparators()
    var s = ""
    if i < chars.count, chars[i] == "-" || chars[i] == "+" {
      s.append(chars[i])
      i += 1
    }
    var seenDot = false
    while i < chars.count {
      let ch = chars[i]
      if ch.isNumber {
        s.append(ch)
      } else if ch == ".", !seenDot {
        seenDot = true
        s.append(ch)
      } else {
        break
      }
      i += 1
    }
    return Double(s).map { CGFloat($0) }
  }

  /// An arc flag is a single 0 or 1, with or without a separator after it.
  mutating func flag() -> Bool? {
    skipSeparators()
    guard i < chars.count, chars[i] == "0" || chars[i] == "1" else { return nil }
    defer { i += 1 }
    return chars[i] == "1"
  }
}

// MARK: - Tab bar (.ios-tabbar)

enum OATab: Hashable, CaseIterable {
  case inbox, library, agents, settings

  var title: String {
    switch self {
    case .inbox: "Inbox"
    case .library: "Library"
    case .agents: "Agents"
    case .settings: "Settings"
    }
  }

  var icon: OAIconKind {
    switch self {
    case .inbox: .inbox
    case .library: .lib
    case .agents: .radio
    case .settings: .gear
    }
  }
}

/// `.ios-tabbar`: a 54pt band above the home indicator, four equal cells
/// inside 8pt side padding, 20pt icons over 10pt labels, and the amber Inbox
/// badge. Nothing scrolls under it in the DoR, so its chrome is flat.
struct OATabBar: View {
  let active: OATab
  var inboxBadge = 0
  let onSelect: (OATab) -> Void

  var body: some View {
    HStack(spacing: 0) {
      ForEach(OATab.allCases, id: \.self) { tab in
        cell(tab)
      }
    }
    .padding(.horizontal, 8)
    .padding(.top, 6 + OA.hairline)
    .frame(height: 54)
    .background { ZStack { OA.bg; OA.chrome }.ignoresSafeArea(edges: .bottom) }
    .overlay(alignment: .top) { OAHairline() }
  }

  private func cell(_ tab: OATab) -> some View {
    let on = tab == active
    let badge = tab == .inbox ? inboxBadge : 0
    return Button {
      onSelect(tab)
    } label: {
      VStack(spacing: 3) {
        OAIcon(tab.icon, size: 20)
        Text(tab.title)
          .font(.oa(10, on ? .semibold : .medium))
          .lineLimit(1)
          .fixedSize()
          // Measured on the DoR render: the 10px label sits a pixel lower.
          .offset(y: 1.0 / 3)
          .frame(height: 10)
      }
      .foregroundStyle(on ? OA.accent : OA.muted)
      .frame(maxWidth: .infinity, maxHeight: .infinity)
      .overlay(alignment: .top) {
        if badge > 0 {
          // `.tab-badge`: top 1, right edge 19pt right of the cell centre.
          Text("\(badge)")
            .font(.oa(10, .bold))
            .foregroundStyle(.white)
            .padding(.horizontal, 4)
            .frame(minWidth: 16)
            .frame(height: 16)
            .background(OA.amberDot, in: Capsule())
            .fixedSize()
            .frame(width: 38, height: 16, alignment: .trailing)
            .offset(y: 1)
        }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .accessibilityLabel(tab.title)
    .accessibilityValue(badge > 0 ? "\(badge) waiting" : "")
    .accessibilityAddTraits(on ? .isSelected : [])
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
      // `.ios-large-title`: 700 28/1.15, letter-spacing -0.025em.
      Text(title)
        .oaText(28, 700, lineHeight: 1.15, tracking: -0.7)
        .lineLimit(1)
        .foregroundStyle(OA.text)
        .accessibilityAddTraits(.isHeader)
      bottom
    }
    .padding(.horizontal, 16)
    .padding(.top, 4)
    .padding(.bottom, 10)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(OA.bg)
  }
}

/// "FOLDERS", "RECENT" section labels: 700 12/1.45, uppercase, +0.04em.
struct SectionLabel: View {
  let text: String
  var body: some View {
    Text(text.uppercased())
      .oaText(12, 700, tracking: 0.48)
      .lineLimit(1)
      .foregroundStyle(OA.muted)
  }
}

// MARK: - Reader top bar (.reader-nav)

/// `.reader-nav`: text back button, title (+ subtitle) between the side
/// controls, trailing control. The DoR spaces the three with
/// `justify-content: space-between`, so the title is centred between the
/// side controls, not on the bar. Voice states use `titleWeight: 700`, no
/// subtitle and a blank 42pt trailing spacer.
struct ReaderStyleNav<Trailing: View>: View {
  let backTitle: String
  let title: String
  let subtitle: String?
  /// CSS weight of the title: 650 in the reader, 700 (`<strong>`) in voice.
  var titleWeight = 650
  let onBack: () -> Void
  @ViewBuilder var trailing: Trailing

  var body: some View {
    HStack(spacing: 0) {
      Button("\u{2039} \(backTitle)", action: onBack)
        .buttonStyle(OAButtonStyle(kind: .text))
        .accessibilityLabel("Back to \(backTitle)")
      Spacer(minLength: 8)
      VStack(spacing: 0) {
        Text(title)
          .oaText(13.5, titleWeight)
          .foregroundStyle(OA.text)
          .lineLimit(1)
          .truncationMode(.tail)
        if let subtitle {
          Text(subtitle).oaText(10.5).foregroundStyle(OA.muted).lineLimit(1)
        }
      }
      .accessibilityElement(children: .combine)
      .accessibilityAddTraits(.isHeader)
      Spacer(minLength: 8)
      trailing
    }
    .padding(.horizontal, 12)
    .frame(height: 44)
    // Flat chrome on the 44pt bar only: nothing scrolls under it, and the
    // status strip above it stays `--ios-bg`, as drawn. (A colour background
    // would otherwise run up under the status bar.)
    .background(OA.chrome, ignoresSafeAreaEdges: [])
    .background(OA.bg.ignoresSafeArea(edges: .top))
    .overlay(alignment: .bottom) { OAHairline() }
  }
}

// MARK: - Sheet (.ios-scrim, .ios-sheet, .sheet-grab)

/// `.ios-sheet`: a bottom panel that hugs its content. Top corners 22, top
/// hairline, grabber, padding 8/16/16, column gap 11, and the DoR's upward
/// shadow on the panel only. Past `maxHeight` (78% of the body) it scrolls.
struct OASheet<Content: View>: View {
  var maxHeight: CGFloat? = nil
  var triage = false
  @ViewBuilder var content: Content

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: triage ? 12 : 11) {
        Capsule()
          .fill(OA.muted.opacity(0.45))
          .frame(width: 36, height: 4.5)
          .frame(maxWidth: .infinity)
          .padding(.bottom, triage ? 0 : 2)
          .accessibilityHidden(true)
        content
      }
      .padding(EdgeInsets(top: 8 + OA.hairline, leading: 16, bottom: triage ? 30 : 16, trailing: 16))
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .scrollBounceBehavior(.basedOnSize)
    .frame(maxHeight: maxHeight)
    // Hug the content up to the cap: the scroll view's ideal height is its content's.
    .fixedSize(horizontal: false, vertical: true)
    .background { OASheetBackground() }
  }
}

/// The sheet's surface: runs under the home indicator, carries the shadow.
private struct OASheetBackground: View {
  var body: some View {
    let shape = UnevenRoundedRectangle(topLeadingRadius: 22, topTrailingRadius: 22, style: .circular)
    shape
      .fill(OA.surface)
      .shadow(OA.sheetShadow)
      .overlay {
        // `border-top` follows the rounded corners.
        shape.strokeBorder(OA.sep, lineWidth: OA.hairline)
          .mask(alignment: .top) { Rectangle().frame(height: 22) }
      }
      .ignoresSafeArea(edges: .bottom)
  }
}

private struct OASheetPresenter<Sheet: View>: ViewModifier {
  @Binding var isPresented: Bool
  let dismissOnScrimTap: Bool
  let triage: Bool
  @ViewBuilder var sheet: () -> Sheet

  func body(content: Content) -> some View {
    content.overlay {
      GeometryReader { geo in
        ZStack(alignment: .bottom) {
          if isPresented {
            OA.scrim
              .ignoresSafeArea(edges: triage ? .vertical : .bottom)
              .contentShape(Rectangle())
              .onTapGesture { if dismissOnScrimTap { isPresented = false } }
              .accessibilityHidden(true)
              .transition(.opacity)
            OASheet(maxHeight: geo.size.height * (triage ? 0.91 : 0.78), triage: triage, content: sheet)
              .accessibilityAddTraits(.isModal)
              .transition(.move(edge: .bottom))
          }
        }
        .frame(width: geo.size.width, height: geo.size.height, alignment: .bottom)
      }
      // The v4 triage panel's 30 pt bottom padding already includes the
      // home indicator. Keep respecting the keyboard when editing a filter.
      .ignoresSafeArea(.container, edges: triage ? .bottom : [])
      .animation(.snappy(duration: 0.25), value: isPresented)
    }
  }
}

extension View {
  /// Present an `OASheet` over this view, as the DoR draws it: a 36% scrim
  /// over this view only (a top bar outside it stays undimmed), the panel
  /// pinned to the bottom at its content height.
  func oaSheet<Sheet: View>(
    isPresented: Binding<Bool>, dismissOnScrimTap: Bool = true, triage: Bool = false,
    @ViewBuilder content: @escaping () -> Sheet
  ) -> some View {
    modifier(OASheetPresenter(isPresented: isPresented, dismissOnScrimTap: dismissOnScrimTap, triage: triage, sheet: content))
  }
}

// MARK: - Wrapping row (.mention-row)

/// `display: flex; flex-wrap: wrap` with one gap on both axes.
struct OAFlowLayout: Layout {
  var spacing: CGFloat = 6

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let rows = arrange(width: proposal.width ?? .infinity, subviews: subviews)
    return CGSize(width: rows.width, height: rows.height)
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    let rows = arrange(width: bounds.width, subviews: subviews)
    for (index, origin) in rows.origins.enumerated() {
      subviews[index].place(
        at: CGPoint(x: bounds.minX + origin.x, y: bounds.minY + origin.y), proposal: .unspecified
      )
    }
  }

  private func arrange(width: CGFloat, subviews: Subviews) -> (origins: [CGPoint], width: CGFloat, height: CGFloat) {
    var origins: [CGPoint] = []
    var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0, widest: CGFloat = 0
    for subview in subviews {
      let size = subview.sizeThatFits(.unspecified)
      if x > 0, x + size.width > width {
        x = 0
        y += rowHeight + spacing
        rowHeight = 0
      }
      origins.append(CGPoint(x: x, y: y))
      x += size.width + spacing
      rowHeight = max(rowHeight, size.height)
      widest = max(widest, x - spacing)
    }
    return (origins, widest, y + rowHeight)
  }
}

// MARK: - Browser-wrapped text

/// Wrapped body text that breaks lines the way the browser does (greedy, no
/// orphan avoidance) in fixed CSS line boxes. Use it where a paragraph must
/// wrap exactly like the DoR; `Text.oaText` is enough for one-line text.
struct OAText: UIViewRepresentable {
  let text: String
  var size: CGFloat = 13.5
  var css = 400
  var lineHeight = OA.lineHeight
  var color: Color = OA.text
  var alignment: NSTextAlignment = .natural

  func makeUIView(context: Context) -> UILabel {
    let label = UILabel()
    label.numberOfLines = 0
    label.backgroundColor = .clear
    label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    label.setContentHuggingPriority(.required, for: .vertical)
    return label
  }

  func updateUIView(_ label: UILabel, context: Context) {
    let font = UIFont.oa(size, css: css)
    let line = size * lineHeight
    let style = NSMutableParagraphStyle()
    style.minimumLineHeight = line
    style.maximumLineHeight = line
    style.lineBreakMode = .byWordWrapping
    style.lineBreakStrategy = []
    style.alignment = alignment
    label.attributedText = NSAttributedString(string: text, attributes: [
      .font: font,
      .foregroundColor: UIColor(color),
      .paragraphStyle: style,
      // A fixed line height sets glyphs on the line's bottom; lift them to the centre.
      .baselineOffset: (line - font.lineHeight) / 2,
    ])
  }

  func sizeThatFits(_ proposal: ProposedViewSize, uiView: UILabel, context: Context) -> CGSize? {
    let width = proposal.width ?? .greatestFiniteMagnitude
    let fit = uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
    let lines = max(1, (fit.height / (size * lineHeight)).rounded())
    return CGSize(width: min(fit.width, width), height: lines * size * lineHeight)
  }
}

// MARK: - Empty / error state

/// A centered empty / error state: 52pt tile, 18/700 title, 13.5 message
/// (max 260 wide), column gap 11. Drawn states use the DoR's text glyph
/// (`glyph: "\u{2713}"`); states the DoR does not draw keep their SF Symbol.
/// To centre it in the body as the DoR does, pass `topPadding: 0` and put it
/// in an `OACenteredBody`.
struct StateMessage: View {
  var systemImage: String? = nil
  /// A text glyph drawn at 22/700 (the DoR's check is U+2713, not a symbol).
  var glyph: String? = nil
  let title: String
  let message: String
  var tint: Color = OA.success
  var tintSoft: Color = OA.successSoft
  var topPadding: CGFloat = 48
  var retry: (() -> Void)? = nil

  var body: some View {
    VStack(spacing: 11) {
      Group {
        if let glyph {
          Text(glyph).font(.oa(22, .bold))
        } else {
          Image(systemName: systemImage ?? "questionmark").font(.system(size: 22, weight: .bold))
        }
      }
      .foregroundStyle(tint)
      .frame(width: 52, height: 52)
      .background(tintSoft, in: RoundedRectangle(cornerRadius: 14, style: .circular))
      .accessibilityHidden(true)
      Text(title).oaText(18, 700).foregroundStyle(OA.text).multilineTextAlignment(.center)
      Text(message)
        .oaText(13.5)
        .foregroundStyle(OA.text2)
        .multilineTextAlignment(.center)
        .frame(maxWidth: 260)
      if let retry {
        Button("Try again", action: retry).buttonStyle(OAButtonStyle())
      }
    }
    .frame(maxWidth: .infinity)
    .padding(.top, topPadding)
    .padding(.horizontal, 16)
  }
}

/// The DoR's centered body (`.ios-pad` with `flex: 1; justify-content:
/// center; padding-top: 48px`): the content sits in the vertical centre of
/// the space under a 48pt top pad and above the 18pt bottom pad, and still
/// scrolls (so pull to refresh keeps working).
struct OACenteredBody<Content: View>: View {
  @ViewBuilder var content: Content

  var body: some View {
    GeometryReader { geo in
      ScrollView {
        content
          .frame(maxWidth: .infinity)
          .padding(.top, 48)
          .padding(.bottom, 18)
          .frame(minHeight: geo.size.height)
      }
    }
  }
}
#endif
