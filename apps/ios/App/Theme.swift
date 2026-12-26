import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
import UIKit

/// Per-device appearance preference (#4657 / #5493), stored locally in the
/// shared App Group `UserDefaults` so both the main app and Share Extension
/// render with the same theme on this device.
enum AppAppearance: String, CaseIterable, Identifiable, Sendable {
  case system
  case light
  case dark

  static let storageKey = "oa.appearance"

  var id: String { rawValue }

  var title: String {
    switch self {
    case .system: "System"
    case .light: "Light"
    case .dark: "Dark"
    }
  }

  /// SwiftUI `.preferredColorScheme(_:)` value (`nil` follows the system).
  var colorScheme: ColorScheme? {
    switch self {
    case .system: nil
    case .light: .light
    case .dark: .dark
    }
  }

  /// UIKit interface style applied to the hosting `UIWindow` so app-owned
  /// `WKWebView` chrome and UIKit presentations follow the effective theme
  /// without overriding authored document colors.
  var userInterfaceStyle: UIUserInterfaceStyle {
    switch self {
    case .system: .unspecified
    case .light: .light
    case .dark: .dark
    }
  }

  static func load(from defaults: UserDefaults = AppGroup.defaults(), key: String = storageKey) -> AppAppearance {
    guard let raw = defaults.string(forKey: key), let value = AppAppearance(rawValue: raw) else {
      return .system
    }
    return value
  }

  func save(to defaults: UserDefaults = AppGroup.defaults(), key: String = Self.storageKey) {
    defaults.set(rawValue, forKey: key)
  }
}

/// Observable per-device appearance store backed by the shared App Group
/// `UserDefaults` (falling back to `.standard` in unsigned/test environments).
@MainActor
@Observable
final class AppearanceStore {
  static let shared = AppearanceStore()

  private let defaults: UserDefaults
  private let key: String

  var selection: AppAppearance {
    didSet {
      guard selection != oldValue else { return }
      selection.save(to: defaults, key: key)
    }
  }

  init(defaults: UserDefaults = AppGroup.defaults(), key: String = AppAppearance.storageKey) {
    self.defaults = defaults
    self.key = key
    self.selection = AppAppearance.load(from: defaults, key: key)
  }

  /// Reload from shared defaults (e.g. when returning to foreground or
  /// presenting a warm Share Extension after changing Settings in the app).
  func reload() {
    let stored = AppAppearance.load(from: defaults, key: key)
    if stored != selection {
      selection = stored
    }
  }
}

private struct WindowAppearanceSyncView: UIViewRepresentable {
  let style: UIUserInterfaceStyle

  func makeUIView(context: Context) -> SyncView {
    let view = SyncView()
    view.isHidden = true
    view.isUserInteractionEnabled = false
    view.targetStyle = style
    return view
  }

  func updateUIView(_ uiView: SyncView, context: Context) {
    uiView.targetStyle = style
    uiView.applyStyle()
  }

  final class SyncView: UIView {
    var targetStyle: UIUserInterfaceStyle = .unspecified

    override func didMoveToWindow() {
      super.didMoveToWindow()
      applyStyle()
    }

    func applyStyle() {
      guard let window, window.overrideUserInterfaceStyle != targetStyle else { return }
      window.overrideUserInterfaceStyle = targetStyle
    }
  }
}

extension View {
  /// Applies the per-device appearance preference to both SwiftUI
  /// (`.preferredColorScheme`) and the hosting `UIWindow`
  /// (`overrideUserInterfaceStyle`) so embedded `WKWebView` chrome and
  /// UIKit sheets stay in sync without overriding authored content.
  func oaAppearance(_ appearance: AppAppearance) -> some View {
    preferredColorScheme(appearance.colorScheme)
      .background(WindowAppearanceSyncView(style: appearance.userInterfaceStyle))
  }
}

/// Tokens from the iOS Studio UI DoR (artifact dM8aCSRgMuvHGHD1 v1),
/// light and dark, as dynamic colors.
enum OA {
  static func dyn(_ light: UInt32, _ dark: UInt32, la: CGFloat = 1, da: CGFloat = 1) -> Color {
    Color(UIColor { trait in
      trait.userInterfaceStyle == .dark ? UIColor(hex: dark, alpha: da) : UIColor(hex: light, alpha: la)
    })
  }

  // Native iOS semantic surfaces
  static let bg = dyn(0xF2F2F7, 0x000000)
  static let surface = dyn(0xFFFFFF, 0x1C1C1E)
  static let surface2 = dyn(0xF5F6F8, 0x2C2C2E)
  static let fill = dyn(0x787880, 0x787880, la: 0.12, da: 0.28)
  static let sep = dyn(0x3C3C43, 0x545458, la: 0.14, da: 0.55)
  /// Stronger divider color used when Increase Contrast is enabled.
  static let sepHighContrast = dyn(0x3C3C43, 0x8E8E93, la: 0.38, da: 0.78)
  static let chrome = dyn(0xF9F9FB, 0x1C1C1E, la: 0.88, da: 0.88)

  static func dividerColor(for contrast: ColorSchemeContrast) -> Color {
    contrast == .increased ? sepHighContrast : sep
  }

  static func dividerWidth(for contrast: ColorSchemeContrast) -> CGFloat {
    contrast == .increased ? 1 : hairline
  }
  static let text = dyn(0x15181C, 0xF3F5F8)
  static let text2 = dyn(0x454C56, 0xB8BFC9)
  static let muted = dyn(0x6E7682, 0x8E8E93)

  // Open Artifacts brand
  static let accent = dyn(0x2350D0, 0x7F9CFF)
  static let accentFg = dyn(0x1D45B8, 0xA3B8FF)
  static let accentSoft = dyn(0xE7EDFC, 0x7F9CFF, da: 0.18)
  static let accentText = dyn(0xFFFFFF, 0x111318)
  static let success = dyn(0x157A3A, 0x5BC77F)
  static let successSoft = dyn(0xE3F3E8, 0x5BC77F, da: 0.18)
  static let amber = dyn(0x8A5A00, 0xF3C15B)
  static let amberSoft = dyn(0xFBF0D9, 0xE7B44F, da: 0.18)
  static let amberDot = dyn(0xD97706, 0xF59E0B)
  /// High-contrast gold (`#EAB308`) and dark ink (`#281C04`) for Needs you counts and pending Ask jumps (`t1ia9hczm6Ud8YjC` v3).
  static let gold = Color(UIColor(hex: 0xEAB308))
  static let goldInk = Color(UIColor(hex: 0x281C04))
  static var goldUIColor: UIColor { UIColor(hex: 0xEAB308) }
  static var goldInkUIColor: UIColor { UIColor(hex: 0x281C04) }
  static let danger = dyn(0xBE2F1C, 0xFF7F6B)
  static let dangerSoft = dyn(0xFBE7E3, 0xFF7F6B, da: 0.18)
  /// `--oa-purple`: defined by the DoR, used by no drawn element.
  static let purple = dyn(0x7C3AED, 0xA78BFA)

  // `.ios-btn.apple`
  static let appleBg = dyn(0x111317, 0xFFFFFF)
  static let appleFg = dyn(0xFFFFFF, 0x111317)

  // Swipe actions (fixed in both modes)
  static let swipeSnooze = Color(UIColor(hex: 0x5856D6))
  static let swipeDone = Color(UIColor(hex: 0x157A3A))

  /// `.ios-scrim`: the same 36% black in both modes.
  static let scrim = Color.black.opacity(0.36)
  /// The input placeholder as the DoR renders it (both modes).
  static let placeholder = Color(UIColor(hex: 0x757575))
  /// The sign-in logo tile's tinted shadow, `rgba(35,80,208,.14)` (both modes).
  static let tileShadow = Color(UIColor(hex: 0x2350D0, alpha: 0.14))

  /// The DoR's 0.5px hairline. The CSS value wins: the reference PNGs draw it
  /// as 1px only because of the renderer's emulated device scale.
  static let hairline: CGFloat = 0.5

  // MARK: Shadows (CSS blur B is SwiftUI radius B / 2)

  struct Shadow {
    let color: Color
    let radius: CGFloat
    let y: CGFloat
  }

  /// `.ios-seg` selected thumb: `0 1px 3px rgba(0,0,0,.12)`.
  static let segShadow = Shadow(color: .black.opacity(0.12), radius: 1.5, y: 1)
  /// `.reader-dock`: `0 8px 24px rgba(0,0,0,.16)`.
  static let dockShadow = Shadow(color: .black.opacity(0.16), radius: 12, y: 8)
  /// `.ios-sheet`: `0 -10px 30px rgba(0,0,0,.22)`.
  static let sheetShadow = Shadow(color: .black.opacity(0.22), radius: 15, y: -10)
  /// Sign-in logo tile: `0 6px 18px rgba(35,80,208,.14)`.
  static let logoShadow = Shadow(color: tileShadow, radius: 9, y: 6)

  // MARK: Type

  /// The DoR's inherited `line-height: 1.45`.
  static let lineHeight: CGFloat = 1.45

  /// UIKit weight for a CSS `font-weight`. 650 is a real in-between weight in
  /// the DoR (card titles, nav title, row names).
  static func weight(css: Int) -> UIFont.Weight {
    switch css {
    case ..<450: .regular
    case ..<550: .medium
    case ..<625: .semibold
    case ..<675: UIFont.Weight(rawValue: 0.35)
    default: .bold
    }
  }
}

extension View {
  func shadow(_ s: OA.Shadow) -> some View {
    shadow(color: s.color, radius: s.radius, y: s.y)
  }
}

extension UIColor {
  convenience init(hex: UInt32, alpha: CGFloat = 1) {
    self.init(
      red: CGFloat((hex >> 16) & 0xFF) / 255,
      green: CGFloat((hex >> 8) & 0xFF) / 255,
      blue: CGFloat(hex & 0xFF) / 255,
      alpha: alpha
    )
  }
}

extension UIFont {
  /// SF at an exact point size and CSS weight (400, 500, 600, 650, 700).
  static func oa(_ size: CGFloat, css: Int = 400) -> UIFont {
    .systemFont(ofSize: size, weight: OA.weight(css: css))
  }
}

extension Font {
  /// SF at an exact point size and weight (the DoR specifies px at 1x).
  static func oa(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
    .system(size: size, weight: weight)
  }

  /// SF at an exact point size and CSS weight: `.oa(15, css: 650)`.
  static func oa(_ size: CGFloat, css: Int) -> Font {
    Font(UIFont.oa(size, css: css))
  }

  /// The DoR's `code` face (SF Mono; 12px unless the markup overrides it).
  static func oaMono(_ size: CGFloat = 12, _ weight: Font.Weight = .regular) -> Font {
    .system(size: size, weight: weight, design: .monospaced)
  }
}

// MARK: - CSS line boxes

/// How to pad SF text so it fills a CSS line box (`size * lineHeight`) with
/// its glyphs where the browser puts them.
struct OALineMetrics {
  /// Extra space between wrapped lines.
  let spacing: CGFloat
  let top: CGFloat
  let bottom: CGFloat

  init(size: CGFloat, css: Int = 400, lineHeight: CGFloat = OA.lineHeight) {
    let natural = UIFont.oa(size, css: css).lineHeight
    let extra = size * lineHeight - natural
    spacing = max(0, extra)
    top = extra / 2
    bottom = extra / 2
  }
}

extension OA {
  /// The label of a `line-height: 1` control (button, segment) sits this far
  /// from where SwiftUI centres it: the browser floors the baseline, SwiftUI
  /// centres the glyph box. Measured on the DoR renders at 3x, per font size;
  /// negative is up. Text in a taller line box (`oaText`) needs none.
  static func labelShift(_ size: CGFloat) -> CGFloat {
    switch size {
    case 12.5, 13: -2.0 / 3
    case 12, 15: -1.0 / 3
    default: 0
    }
  }
}

extension View {
  /// CSS `font: <weight> <size>px/<lineHeight>`: sets the font and makes every
  /// line `size * lineHeight` tall, for text that sizes its own box (anything
  /// outside a fixed-height control). Wrapped text keeps the same pitch.
  ///
  ///     Text(title).oaText(15, 650)            // 21.75pt line
  ///     Text("Inbox").oaText(28, 700, lineHeight: 1.15, tracking: -0.7)
  func oaText(_ size: CGFloat, _ css: Int = 400, lineHeight: CGFloat = OA.lineHeight, tracking: CGFloat = 0) -> some View {
    let m = OALineMetrics(size: size, css: css, lineHeight: lineHeight)
    return font(.oa(size, css: css))
      .tracking(tracking)
      .lineSpacing(m.spacing)
      .padding(.top, m.top)
      .padding(.bottom, m.bottom)
  }

  /// The line box alone, for text whose font is set elsewhere (for example a
  /// row that mixes weights): spacing and padding for `size * lineHeight`.
  func oaLineHeight(_ size: CGFloat, css: Int = 400, _ lineHeight: CGFloat = OA.lineHeight) -> some View {
    let m = OALineMetrics(size: size, css: css, lineHeight: lineHeight)
    return lineSpacing(m.spacing).padding(.top, m.top).padding(.bottom, m.bottom)
  }

  /// A one-line CSS line box by height only: `frame(height: size * lineHeight)`.
  func oaLineBox(_ size: CGFloat, _ lineHeight: CGFloat = OA.lineHeight) -> some View {
    frame(height: size * lineHeight)
  }
}
#endif
