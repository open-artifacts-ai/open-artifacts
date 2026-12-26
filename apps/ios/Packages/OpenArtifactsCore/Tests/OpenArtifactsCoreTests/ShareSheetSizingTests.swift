import Testing
@testable import OpenArtifactsCore

@Suite("Share sheet height sizing (#6010)")
struct ShareSheetSizingTests {
  @Test("All five Share Extension states size tightly on portrait iPhone without empty tail")
  func portraitFiveStates() {
    let maxHeight = ShareSheetSizing.maxContentHeight(
      containerHeight: 844,
      safeAreaTop: 59,
      safeAreaBottom: 34
    )
    #expect(maxHeight == 739)

    // Measured inner content heights across all 5 DoR states (+ 17pt grabber).
    let states: [(name: String, content: Double, expectedTotal: Double)] = [
      ("signed-out", 118, 135),
      ("default-capture", 420, 437),
      ("pdf-or-selection", 445, 462),
      ("attach-to-page", 430, 447),
      ("edit-defaults", 250, 267),
    ]

    for state in states {
      let total = state.content + ShareSheetSizing.grabberHeight
      let resolved = ShareSheetSizing.resolvedDetentHeight(
        measuredHeight: total,
        maximumDetentValue: maxHeight
      )
      #expect(resolved == state.expectedTotal, "Unexpected height for \(state.name)")
      #expect(resolved < 787, "Sheet must not expand to full screen for \(state.name)")

      let scrollHeight = ShareSheetSizing.fittedScrollHeight(
        contentHeight: state.content,
        maxHeight: maxHeight
      )
      #expect(scrollHeight == state.content, "Scroll view should hug content for \(state.name)")
    }
  }

  @Test("Compact landscape viewport clamps tall states and keeps ScrollView scrollable")
  func landscapeClampsTallStates() {
    let landscapeMax = ShareSheetSizing.maxContentHeight(
      containerHeight: 390,
      safeAreaTop: 0,
      safeAreaBottom: 21
    )
    #expect(landscapeMax == 343)

    // Signed-out and Edit defaults still fit without scrolling.
    #expect(
      ShareSheetSizing.resolvedDetentHeight(
        measuredHeight: 118 + ShareSheetSizing.grabberHeight,
        maximumDetentValue: landscapeMax
      ) == 135
    )
    #expect(
      ShareSheetSizing.resolvedDetentHeight(
        measuredHeight: 250 + ShareSheetSizing.grabberHeight,
        maximumDetentValue: landscapeMax
      ) == 267
    )

    // Default capture (437pt) and PDF/selection (462pt) clamp cleanly to 343pt.
    #expect(
      ShareSheetSizing.resolvedDetentHeight(
        measuredHeight: 420 + ShareSheetSizing.grabberHeight,
        maximumDetentValue: landscapeMax
      ) == landscapeMax
    )
    #expect(
      ShareSheetSizing.fittedScrollHeight(
        contentHeight: 420,
        maxHeight: landscapeMax
      ) == landscapeMax - ShareSheetSizing.grabberHeight
    )
  }

  @Test("Dynamic Type / keyboard / tiny bounds never overflow maxHeight or collapse below floor")
  func minimumAndMaximumBounds() {
    // Sub-floor content clamps up to minSheetHeight (120pt) when room exists.
    #expect(
      ShareSheetSizing.clampedSheetHeight(measuredHeight: 72, maxHeight: 700) == ShareSheetSizing.minSheetHeight
    )

    // Tiny container shorter than minSheetHeight never exceeds maxHeight.
    #expect(ShareSheetSizing.clampedSheetHeight(measuredHeight: 135, maxHeight: 96) == 96)
    #expect(ShareSheetSizing.fittedScrollHeight(contentHeight: 118, maxHeight: 96) == 79)

    // Placeholder height before first measurement stays compact and clamped.
    #expect(
      ShareSheetSizing.resolvedDetentHeight(measuredHeight: 0, maximumDetentValue: 739)
        == ShareSheetSizing.initialPlaceholderHeight
    )
    #expect(
      ShareSheetSizing.resolvedDetentHeight(measuredHeight: 0, maximumDetentValue: 180) == 180
    )

    // Remote Share Extension window (787pt tall, top safe area 0, bottom 34).
    let remoteMax = ShareSheetSizing.maxContentHeight(
      containerHeight: 787,
      safeAreaTop: 0,
      safeAreaBottom: 34
    )
    #expect(remoteMax == 692)
    #expect(ShareSheetSizing.clampedSheetHeight(measuredHeight: 920, maxHeight: remoteMax) == 692)
  }

  @Test("Non-finite and sub-tolerance inputs are guarded cleanly")
  func nonFiniteAndToleranceGuards() {
    #expect(
      ShareSheetSizing.maxContentHeight(containerHeight: 0, safeAreaTop: 0, safeAreaBottom: 0)
        == ShareSheetSizing.fallbackMaxHeight
    )
    #expect(
      ShareSheetSizing.maxContentHeight(containerHeight: .nan, safeAreaTop: .infinity, safeAreaBottom: -10)
        == ShareSheetSizing.fallbackMaxHeight
    )
    #expect(ShareSheetSizing.fittedScrollHeight(contentHeight: 0, maxHeight: 700) == nil)
    #expect(ShareSheetSizing.fittedScrollHeight(contentHeight: 200, maxHeight: nil) == nil)
    #expect(ShareSheetSizing.fittedScrollHeight(contentHeight: .nan, maxHeight: 700) == nil)
    #expect(
      ShareSheetSizing.clampedSheetHeight(measuredHeight: .infinity, maxHeight: 500)
        == ShareSheetSizing.initialPlaceholderHeight
    )

    // Tolerance deduplication avoids feedback loops while accepting real mode transitions.
    #expect(ShareSheetSizing.shouldUpdateHeight(current: 0, next: 135))
    #expect(!ShareSheetSizing.shouldUpdateHeight(current: 135, next: 135.4))
    #expect(ShareSheetSizing.shouldUpdateHeight(current: 135, next: 136))
    #expect(ShareSheetSizing.shouldUpdateHeight(current: 437, next: 267))
    #expect(!ShareSheetSizing.shouldUpdateHeight(current: 135, next: 0))
    #expect(!ShareSheetSizing.shouldUpdateHeight(current: 135, next: .nan))
  }
}
