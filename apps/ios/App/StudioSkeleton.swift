import OpenArtifactsCore
import SwiftUI

/// Static wells match the first response's geometry, including with Reduce
/// Motion. VoiceOver gets one loading element for the entire collection.
struct SkeletonBar: View {
  let width: CGFloat
  let height: CGFloat

  init(_ width: CGFloat = 1, _ height: CGFloat = 13) {
    self.width = width
    self.height = height
  }

  var body: some View {
    GeometryReader { geo in
      RoundedRectangle(cornerRadius: 7).fill(OA.fill).frame(width: geo.size.width * width)
    }.frame(height: height).accessibilityHidden(true)
  }
}

struct StudioSkeleton: View {
  enum Surface { case inbox, library }
  let surface: Surface

  var body: some View {
    VStack(spacing: surface == .inbox ? 11 : 10) {
      ForEach(0..<3, id: \.self) { _ in
        if surface == .inbox {
          VStack(alignment: .leading, spacing: 10) {
            SkeletonBar(0.44, 17)
            SkeletonBar(0.65, 19)
            SkeletonBar(0.95)
            SkeletonBar(0.70)
            SkeletonBar(1, 38)
          }.actionCard()
        } else {
          HStack(spacing: 10) { card; card }
        }
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(label)
    .onAppear { UIAccessibility.post(notification: .announcement, argument: label) }
  }

  private var label: String { surface == .inbox ? "Loading Inbox" : "Loading Library" }

  private var card: some View {
    VStack(alignment: .leading, spacing: 0) {
      SkeletonBar(1, 65).padding(.horizontal, 9).frame(height: 82).background(OA.surface2)
      OAHairline()
      VStack(alignment: .leading, spacing: 2) {
        SkeletonBar(0.86)
        SkeletonBar(0.45)
      }.padding(.horizontal, 9).padding(.vertical, 8)
    }.padding(OA.hairline).background(OA.surface)
      .clipShape(RoundedRectangle(cornerRadius: 13))
      .overlay(RoundedRectangle(cornerRadius: 13).strokeBorder(OA.sep, lineWidth: OA.hairline))
  }
}

struct ActionEmpty: View {
  let icon: String
  let title: String
  let message: String
  var button = "Try again"
  var action: (() -> Void)?

  var body: some View {
    VStack(spacing: 11) {
      ActionIcon(icon, 35).foregroundStyle(OA.muted)
      Text(title).triageText(17, 700, tracking: -0.3).foregroundStyle(OA.text)
      Text(message).triageText(15).foregroundStyle(OA.text2).fixedSize(horizontal: false, vertical: true)
      if let action { Button(button, action: action).buttonStyle(ActionButton()).frame(maxWidth: 215) }
    }
    .multilineTextAlignment(.center)
    .frame(maxWidth: .infinity).padding(.top, 72).padding(.bottom, 24)
  }
}
