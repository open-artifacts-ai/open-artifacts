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

struct TriageCaption: View {
  let text: String
  var body: some View {
    Text(text).triageText(12, 560, tracking: 0.18)
      .foregroundStyle(OA.muted).accessibilityAddTraits(.isHeader)
  }
}

/// DoR segmented control for Inbox (`t1ia9hczm6Ud8YjC` v3):
/// `Needs you` with a high-contrast gold count pill (`#EAB308` / `#281C04`)
/// and `Updates` with a soft accent count pill (`OA.accentSoft` / `OA.accentFg`).
struct InboxSegmentControl: View {
  let selection: InboxModel.Segment?
  let needsYouCount: Int
  let unreadUpdatesCount: Int
  let onSelect: @MainActor (InboxModel.Segment) -> Void
  @Environment(\.colorSchemeContrast) private var contrast
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize

  var body: some View {
    HStack(spacing: 2) {
      segmentButton(
        segment: .needsYou,
        title: "Needs you",
        count: needsYouCount,
        pillBackground: OA.gold,
        pillForeground: OA.goldInk,
        identifier: "inbox-segment-needs-you"
      )
      segmentButton(
        segment: .updates,
        title: "Updates",
        count: unreadUpdatesCount,
        pillBackground: OA.accentSoft,
        pillForeground: OA.accentFg,
        identifier: "inbox-segment-updates"
      )
    }
    .padding(2)
    .background(OA.fill, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Inbox section")
  }

  private func segmentButton(
    segment: InboxModel.Segment,
    title: String,
    count: Int,
    pillBackground: Color,
    pillForeground: Color,
    identifier: String
  ) -> some View {
    let selected = selection == segment
    let accessibleTitle = count > 0 ? "\(title) (\(count))" : title
    return Button {
      onSelect(segment)
    } label: {
      HStack(spacing: 5) {
        Text(title)
          .font(dynamicTypeSize.isAccessibilitySize
                ? .subheadline.weight(selected ? .semibold : .medium)
                : .oa(12.5, selected ? .semibold : .medium))
          .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
          .minimumScaleFactor(0.85)
        if count > 0 {
          Text("\(count)")
            .font(.oa(11, .semibold))
            .monospacedDigit()
            .foregroundStyle(pillForeground)
            .padding(.horizontal, 7)
            .frame(minWidth: 18, minHeight: 18)
            .background(pillBackground, in: Capsule())
            .accessibilityHidden(true)
        }
      }
      .foregroundStyle(selected ? OA.text : OA.text2)
      .padding(.horizontal, 6)
      .padding(.vertical, dynamicTypeSize.isAccessibilitySize ? 6 : 0)
      .frame(maxWidth: .infinity, minHeight: 30)
      .background {
        if selected {
          RoundedRectangle(cornerRadius: 7, style: .continuous)
            .fill(OA.surface)
            .overlay(
              RoundedRectangle(cornerRadius: 7, style: .continuous)
                .strokeBorder(OA.dividerColor(for: contrast), lineWidth: OA.dividerWidth(for: contrast))
            )
            .shadow(OA.segShadow)
        }
      }
      .contentShape(OAHitArea(minimum: 44))
    }
    .buttonStyle(.plain)
    .accessibilityLabel(accessibleTitle)
    .accessibilityAddTraits(selected ? .isSelected : [])
    .accessibilityIdentifier(identifier)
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

/// Bridges SwiftUI's `@Environment(\.isSearching)` (which is only readable
/// inside the view carrying `.searchable`) back to `StudioEnvironment.isSearching`
/// and local search-suggestion state so `.tabBarMinimizeBehavior(.never)` stays
/// active throughout search on iOS 26+.
struct SearchStateBridge: View {
  @Environment(\.isSearching) private var isSearching
  let onChange: (Bool) -> Void

  var body: some View {
    Color.clear
      .frame(width: 0, height: 0)
      .accessibilityHidden(true)
      .onChange(of: isSearching, initial: true) { _, active in
        onChange(active)
      }
  }
}
