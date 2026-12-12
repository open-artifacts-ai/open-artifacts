import SwiftUI

#if canImport(UIKit)
import UIKit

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
  static let chrome = dyn(0xF9F9FB, 0x1C1C1E, la: 0.88, da: 0.88)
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
  static let danger = dyn(0xBE2F1C, 0xFF7F6B)
  static let dangerSoft = dyn(0xFBE7E3, 0xFF7F6B, da: 0.18)

  // Swipe actions (fixed in both modes)
  static let swipeSnooze = Color(UIColor(hex: 0x5856D6))
  static let swipeDone = Color(UIColor(hex: 0x157A3A))

  /// The DoR's 0.5px hairline.
  static let hairline: CGFloat = 0.5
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

extension Font {
  /// SF at an exact point size and weight (the DoR specifies px at 1x).
  static func oa(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
    .system(size: size, weight: weight)
  }
}
#endif
