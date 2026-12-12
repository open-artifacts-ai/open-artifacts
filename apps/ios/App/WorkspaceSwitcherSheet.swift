import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
struct WorkspaceSwitcherSheet: View {
  let workspaceStore: WorkspaceStore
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
                await workspaceStore.switchTo(id: ws.id)
                dismiss()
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
