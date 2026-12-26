import Foundation

/// Pure, deterministic sizing rules for the iOS Share Extension sheet (#6010).
///
/// The sheet shrinks tightly to its rendered SwiftUI content height across every
/// state (signed-out, loading, default capture, PDF/selection, Attach to page,
/// Edit defaults, saving, queued, saved, and error recovery), while clamping to
/// the available viewport height so tall states (Dynamic Type, landscape, small
/// screens, or long notes) scroll cleanly instead of clipping or overflowing.
public enum ShareSheetSizing: Sendable {
  /// Height of the grabber chrome above the scrollable content (`8 + 5 + 4` pt).
  public static let grabberHeight: Double = 17
  /// Minimum fitted sheet height so compact cards (e.g. signed-out ~135pt) never
  /// collapse while avoiding excess whitespace below short messages.
  public static let minSheetHeight: Double = 120
  /// Initial placeholder height before SwiftUI emits the first measured content height.
  public static let initialPlaceholderHeight: Double = 220
  /// Fallback width when container bounds are not yet laid out.
  public static let fallbackWidth: Double = 390
  /// Fallback maximum height when container height is unavailable.
  public static let fallbackMaxHeight: Double = 680
  /// Top breathing room below the top safe area when deriving a max ceiling from
  /// container bounds outside a `UISheetPresentationController` resolution context.
  public static let topMargin: Double = 12
  /// Maximum fraction of container height allowed for the sheet.
  public static let maxHeightRatio: Double = 0.88
  /// Threshold in points below which height updates are ignored to avoid layout churn.
  public static let changeTolerance: Double = 0.5

  /// Computes the maximum sheet content height (excluding bottom safe area, matching
  /// `UISheetPresentationController.Detent.custom` and `ShareSheetView.maxHeight`)
  /// from a host container's bounds and safe area insets.
  public static func maxContentHeight(
    containerHeight: Double,
    safeAreaTop: Double,
    safeAreaBottom: Double
  ) -> Double {
    guard containerHeight.isFinite, containerHeight > 0 else {
      return fallbackMaxHeight
    }
    let topInset = safeAreaTop.isFinite ? max(0, safeAreaTop) : 0
    let bottomInset = safeAreaBottom.isFinite ? max(0, safeAreaBottom) : 0
    let usable = max(0, containerHeight - topInset - bottomInset - topMargin)
    let ratioCap = containerHeight * maxHeightRatio
    let ceiling = min(usable, ratioCap)
    guard ceiling > 0 else { return min(containerHeight, minSheetHeight) }
    return floor(ceiling)
  }

  /// Computes the height of the `ScrollView` region inside `ShareSheetView`
  /// given the measured inner content height and optional sheet `maxHeight` ceiling.
  /// Returns `nil` before measurement (`contentHeight <= 0`) or when unbounded.
  public static func fittedScrollHeight(
    contentHeight: Double,
    maxHeight: Double?,
    grabberHeight: Double = grabberHeight
  ) -> Double? {
    guard contentHeight.isFinite, contentHeight > 0,
          let maxHeight, maxHeight.isFinite, maxHeight > 0 else {
      return nil
    }
    let safeGrabber = grabberHeight.isFinite ? max(0, grabberHeight) : 0
    let maxScroll = max(0, maxHeight - safeGrabber)
    return min(contentHeight, maxScroll)
  }

  /// Computes the clamped total sheet height (grabber + content) for a measured
  /// SwiftUI height and maximum available sheet height.
  public static func clampedSheetHeight(
    measuredHeight: Double,
    maxHeight: Double
  ) -> Double {
    let safeMax = (maxHeight.isFinite && maxHeight > 0) ? maxHeight : fallbackMaxHeight
    let effectiveMin = min(minSheetHeight, safeMax)
    guard measuredHeight.isFinite, measuredHeight > 0 else {
      return ceil(min(safeMax, max(effectiveMin, initialPlaceholderHeight)))
    }
    return ceil(min(safeMax, max(effectiveMin, measuredHeight)))
  }

  /// Resolves the custom `UISheetPresentationController.Detent` height from the
  /// latest measured height (or `0` before the first measurement) and UIKit's
  /// `context.maximumDetentValue`.
  public static func resolvedDetentHeight(
    measuredHeight: Double,
    maximumDetentValue: Double
  ) -> Double {
    clampedSheetHeight(measuredHeight: measuredHeight, maxHeight: maximumDetentValue)
  }

  /// Returns `true` when `nextHeight` differs enough from `currentHeight` to
  /// warrant updating `preferredContentSize` and invalidating sheet detents.
  public static func shouldUpdateHeight(current: Double, next: Double) -> Bool {
    guard next.isFinite, next > 0 else { return false }
    if !current.isFinite || current <= 0 { return true }
    return abs(next - current) > changeTolerance
  }
}
