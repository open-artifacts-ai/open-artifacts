import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
@main
struct OpenArtifactsApp: App {
  @State private var workspaceStore: WorkspaceStore
  @State private var isAuthenticated = false

  init() {
    let credentialStore = KeychainCredentialStore()
    _workspaceStore = State(initialValue: WorkspaceStore(credentialStore: credentialStore))
  }

  var body: some Scene {
    WindowGroup {
      if isAuthenticated {
        TabShell()
      } else {
        SignInView(workspaceStore: workspaceStore) {
          isAuthenticated = true
        }
      }
    }
  }
}

struct TabShell: View {
  var body: some View {
    TabView {
      Tab("Inbox", systemImage: "tray") {
        InboxPlaceholder()
      }
      Tab("Library", systemImage: "square.grid.2x2") {
        LibraryPlaceholder()
      }
      Tab("Settings", systemImage: "gear") {
        SettingsPlaceholder()
      }
    }
  }
}

struct InboxPlaceholder: View {
  var body: some View {
    NavigationStack {
      Text("Inbox")
        .navigationTitle("Inbox")
    }
  }
}

struct LibraryPlaceholder: View {
  var body: some View {
    NavigationStack {
      Text("Library")
        .navigationTitle("Library")
    }
  }
}

struct SettingsPlaceholder: View {
  var body: some View {
    NavigationStack {
      Text("Settings")
        .navigationTitle("Settings")
    }
  }
}
#endif
