#if DEBUG
import SwiftUI
import OpenArtifactsCore

/// Debug only: the share sheet over a Mail attachment, as the DoR draws it
/// (`.safari-bg` under `.ios-scrim`). The backdrop stands in for the host
/// app; only `ShareSheetView` is product UI.
struct ShareDemoScreen: View {
  @State var model: ShareModel
  var onSheetFrame: (@MainActor (CGRect) -> Void)? = nil
  @Environment(\.colorSchemeContrast) private var contrast
  @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

  var body: some View {
    GeometryReader { geo in
      ZStack(alignment: .bottom) {
        // `.ios-body`: the status strip stays `--ios-bg`, undimmed.
        OA.bg.ignoresSafeArea()
        // `.safari-bg`: surface, padding 14 16, gap 10, the whole group at 48%.
        // Constrained and clipped to `geo.size` so decorative preview content never
        // stretches the host stack beyond compact viewports (#6010).
        VStack(alignment: .leading, spacing: 10) {
          Text("Attachment Preview").oaText(12).foregroundStyle(OA.muted)
          Text("Q4 Vendor Contract Draft").oaText(17, 700).foregroundStyle(OA.text)
          Text("Section 1. Scope of Services and Annual Licensing Terms...")
            .oaText(12)
            .foregroundStyle(OA.muted)
            // `padding: 14px` inside a full 1px border, 260 high in all.
            .padding(14 + 1)
            .frame(maxWidth: .infinity, alignment: .topLeading)
            .frame(height: 260, alignment: .top)
            .background(OA.surface2, in: RoundedRectangle(cornerRadius: 10, style: .circular))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .circular).strokeBorder(OA.sep, lineWidth: 1))
        }
        .padding(.vertical, 14)
        .padding(.horizontal, 16)
        .frame(width: geo.size.width, height: geo.size.height, alignment: .topLeading)
        .clipped()
        .background(OA.surface.ignoresSafeArea(edges: .bottom))
        .compositingGroup()
        .opacity(0.48)

        OA.scrim.ignoresSafeArea(edges: .bottom)

        let shape = UnevenRoundedRectangle(topLeadingRadius: 24, topTrailingRadius: 24, style: .continuous)
        // Match the installed Share Extension's tall system sheet (y = 57..844 on iPhone:
        // 10pt below the top safe area and flush to the bottom edge) with content pinned
        // at the top (#5990#issuecomment-8095242873, #6010).
        ShareSheetView(model: model)
          .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
          .padding(.bottom, geo.safeAreaInsets.bottom)
          .background(reduceTransparency ? OA.surface : OA.bg)
          .clipShape(shape)
          .overlay(shape.strokeBorder(OA.dividerColor(for: contrast), lineWidth: OA.dividerWidth(for: contrast)))
          .background {
            if let onSheetFrame {
              GeometryReader { sheetGeo in
                let frame = sheetGeo.frame(in: .global)
                Color.clear
                  .onAppear { onSheetFrame(frame) }
                  .onChange(of: frame) { _, updated in onSheetFrame(updated) }
              }
            }
          }
          .shadow(OA.sheetShadow)
          .padding(.top, 10)
          .ignoresSafeArea(edges: .bottom)
      }
      .frame(width: geo.size.width, height: geo.size.height, alignment: .bottom)
    }
  }
}
#endif
