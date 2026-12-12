#if DEBUG
import SwiftUI
import OpenArtifactsCore

/// Debug only: the share sheet over a Mail attachment, as the DoR draws it.
struct ShareDemoScreen: View {
  let model: ShareModel

  var body: some View {
    ZStack(alignment: .bottom) {
      VStack(alignment: .leading, spacing: 10) {
        Text("Mail · Attachment Preview").font(.oa(11.5)).foregroundStyle(OA.muted)
        Text("Q4 Vendor Contract Draft").font(.oa(18, .bold)).foregroundStyle(OA.text)
        Text("Section 1. Scope of Services and Annual Licensing Terms...")
          .font(.oa(12)).foregroundStyle(OA.muted)
          .padding(14)
          .frame(maxWidth: .infinity, maxHeight: 280, alignment: .topLeading)
          .background(OA.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
          .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(OA.sep, lineWidth: 1))
        Spacer()
      }
      .padding(16)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      .background(OA.surface)
      Color.black.opacity(0.4).ignoresSafeArea()
      ShareSheetView(model: model)
    }
  }
}
#endif
