import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
/// The workspace switcher's rows, for the `OASheet` the app root presents
/// (DoR state signin-switcher): "Workspaces" + Done, one card per signed-in
/// workspace (the active one has the accent border), "+ Add workspace".
struct WorkspaceSwitcherSheet: View {
  let workspaceStore: WorkspaceStore
  /// Open asks per workspace id: "3 asks" in amber, or "Signed in".
  var askCounts: [String: Int] = [:]
  /// Called after a switch or sign-out so the app rebuilds for the new workspace.
  var onChange: () -> Void
  /// "+ Add workspace": the root shows the sign-in screen.
  var onAdd: () -> Void
  var onDone: () -> Void

  @State private var workspaces: [Workspace] = []
  @State private var activeId: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 11) {
      HStack {
        Text("Workspaces")
          .font(.oa(17, .bold))
          .foregroundStyle(OA.text)
          .accessibilityAddTraits(.isHeader)
        Spacer()
        Button("Done", action: onDone).buttonStyle(OAButtonStyle(minimumHitSize: 44))
      }
      ForEach(workspaces) { ws in
        Button {
          Task {
            let changed = ws.id != activeId
            await workspaceStore.switchTo(id: ws.id)
            onDone()
            if changed { onChange() }
          }
        } label: {
          row(ws)
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(ws.id == activeId ? .isSelected : [])
        // Sign out is not drawn by the DoR; it stays reachable by long press and VoiceOver actions.
        .contextMenu {
          Button("Sign Out", role: .destructive) {
            signOut(ws)
          }
        }
        .accessibilityActions {
          Button("Sign Out") {
            signOut(ws)
          }
        }
      }
      Button("+ Add workspace", action: onAdd)
        .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
    }
    .task {
      workspaces = await workspaceStore.all
      activeId = await workspaceStore.activeWorkspaceId
    }
  }

  private func signOut(_ ws: Workspace) {
    Task {
      _ = try? await workspaceStore.signOut(id: ws.id)
      onDone()
      onChange()
    }
  }

  private func row(_ ws: Workspace) -> some View {
    let asks = askCounts[ws.id] ?? 0
    return OACard(padding: OA.cardPaddingCompact, border: ws.id == activeId ? OA.accent : OA.sep) {
      HStack(spacing: 8) {
        HStack(spacing: 10) {
          OAMark(size: 20)
          VStack(alignment: .leading, spacing: 0) {
            Text(ws.displayName ?? ws.address.host).oaText(14, 650).foregroundStyle(OA.text).lineLimit(1)
            Text(ws.address.host).oaText(11.5).foregroundStyle(OA.muted).lineLimit(1)
          }
        }
        Spacer(minLength: 8)
        if asks > 0 {
          OAPill(text: asks == 1 ? "1 ask" : "\(asks) asks", tone: .amber)
        } else {
          OAPill(text: "Signed in")
        }
      }
    }
    .contentShape(Rectangle())
  }
}
#endif
