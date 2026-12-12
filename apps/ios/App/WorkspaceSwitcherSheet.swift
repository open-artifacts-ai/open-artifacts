import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
struct WorkspaceSwitcherSheet: View {
  let workspaceStore: WorkspaceStore
  /// Called after a switch or sign-out so the app rebuilds for the new workspace.
  var onChange: () -> Void = {}
  @Environment(\.dismiss) private var dismiss

  @State private var workspaces: [Workspace] = []
  @State private var activeId: String?

  var body: some View {
    NavigationStack {
      List {
        Section("Workspaces") {
          ForEach(workspaces) { ws in
            Button {
              Task {
                let changed = ws.id != activeId
                await workspaceStore.switchTo(id: ws.id)
                dismiss()
                if changed { onChange() }
              }
            } label: {
              HStack {
                VStack(alignment: .leading) {
                  Text(ws.displayName ?? ws.address.host)
                    .font(.body)
                  Text(ws.address.origin)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                }
                Spacer()
                if ws.id == activeId {
                  Image(systemName: "checkmark")
                    .foregroundStyle(.tint)
                }
              }
            }
            .tint(.primary)
          }
        }

        Section {
          Button("Add Another Workspace") {
            dismiss()
          }
          .tint(.accentColor)
        }

        Section {
          Button("Sign Out", role: .destructive) {
            Task {
              if let activeId {
                try? await workspaceStore.remove(id: activeId)
              }
              dismiss()
              onChange()
            }
          }
        }
      }
      .navigationTitle("Switch Workspace")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .cancellationAction) {
          Button("Done") { dismiss() }
        }
      }
      .task {
        workspaces = await workspaceStore.all
        activeId = await workspaceStore.activeWorkspaceId
      }
    }
  }
}
#endif
