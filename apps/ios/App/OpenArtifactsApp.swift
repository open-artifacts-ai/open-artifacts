import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
import UIKit

/// Launch arguments for the simulator walkthrough and screenshots:
/// `-OADemoMode YES` runs on the DoR's demo workspace (no sign-in), and
/// `-OADemoScreen inbox|library|folder|reader|sheet|voice|settings|share|share-attach|share-saved`
/// opens a screen.
enum LaunchOptions {
  /// Debug builds only: a Release build can never boot into demo data.
  static var demoMode: Bool {
    #if DEBUG
    UserDefaults.standard.bool(forKey: "OADemoMode")
    #else
    false
    #endif
  }
  static var demoScreen: String { UserDefaults.standard.string(forKey: "OADemoScreen") ?? "inbox" }
}

@main
struct OpenArtifactsApp: App {
  @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
  @State private var workspaceStore: WorkspaceStore
  @State private var studio: StudioEnvironment?
  @State private var checkedSession = false
  @State private var notificationPage: ReaderTarget?
  private let credentialStore: any CredentialStore

  init() {
    if LaunchOptions.demoMode {
      let creds = InMemoryCredentialStore()
      credentialStore = creds
      _workspaceStore = State(initialValue: WorkspaceStore(credentialStore: creds, persistence: InMemoryWorkspaceListPersistence()))
      _studio = State(initialValue: Self.demoEnvironment())
    } else {
      // Shared with the Share Extension through the App Group and Keychain group.
      let creds = AppGroup.credentialStore()
      credentialStore = creds
      _workspaceStore = State(initialValue: WorkspaceStore(
        credentialStore: creds, persistence: UserDefaultsWorkspaceListPersistence()
      ))
    }
  }

  var body: some Scene {
    WindowGroup {
      Group {
        if let share = Self.demoShare {
          share
        } else if let studio {
          TabShell(
            workspaceStore: workspaceStore,
            initialScreen: LaunchOptions.demoMode ? LaunchOptions.demoScreen : "inbox",
            notificationPage: notificationPage,
            onWorkspaceChange: { Task { await workspaceChanged() } }
          )
          .environment(studio)
          .id(ObjectIdentifier(studio))
        } else if !checkedSession {
          ProgressView()
        } else {
          SignInView(workspaceStore: workspaceStore) {
            Task { await restoreSession() }
          }
        }
      }
      .tint(OA.accent)
      .task(id: checkedSession ? PushRouter.shared.destination?.id : nil) {
        guard checkedSession, let tap = PushRouter.shared.destination,
              let ws = await workspaceStore.all.first(where: { $0 == tap.workspace }) else { return }
        let client = APIClient(workspace: ws.address, credentialStore: credentialStore)
        guard await client.registeredApnsDeviceId() == tap.deviceId, !Task.isCancelled else { return }
        await workspaceStore.switchTo(id: ws.id)
        guard !Task.isCancelled else { return }
        await restoreSession(reload: false, tap: tap)
        if PushRouter.shared.destination?.id == tap.id { PushRouter.shared.destination = nil }
      }
      .task {
        guard studio == nil else { return }
        await restoreSession()
      }
    }
  }

  /// Debug demo only: the share sheet screens (`-OADemoScreen share...`).
  private static var demoShare: AnyView? {
    #if DEBUG
    guard LaunchOptions.demoMode, LaunchOptions.demoScreen.hasPrefix("share") else { return nil }
    return AnyView(ShareDemoScreen(model: .demo(LaunchOptions.demoScreen)))
    #else
    return nil
    #endif
  }

  /// After a switch or sign-out: rebuild everything for the new active
  /// workspace, or go back to sign-in when none is left.
  @MainActor
  private func workspaceChanged() async {
    guard !LaunchOptions.demoMode else { return }
    await restoreSession(reload: false)
  }

  /// Open the active workspace if it has a stored credential.
  @MainActor
  private func restoreSession(reload: Bool = true, tap: PushRouter.Destination? = nil) async {
    if reload { await workspaceStore.load() }
    defer { checkedSession = true }
    guard let ws = await workspaceStore.active,
          let credential = try? await credentialStore.load(for: ws.address.origin),
          credential.webSession?.isValid(for: ws.address) == true else {
      studio = nil
      return
    }
    let client = APIClient(workspace: ws.address, credentialStore: credentialStore)
    notificationPage = nil
    if let tap {
      guard ws == tap.workspace, await client.registeredApnsDeviceId() == tap.deviceId,
            !Task.isCancelled else { return }
      notificationPage = tap.target
    }
    let creds = credentialStore
    let origin = ws.address.origin
    studio = StudioEnvironment(
      source: client,
      workspaceLabel: ws.displayName ?? ws.address.host,
      workspaceOrigin: origin,
      thumbnailLoader: ThumbnailLoader(origin: origin) {
        try? await creds.load(for: origin)?.accessToken
      }
    )
    await PushRegistrar.shared.refreshEnrollment(client)
  }

  @MainActor
  static func demoEnvironment() -> StudioEnvironment {
    let origin = "https://\(DemoDataSource.workspaceLabel)"
    return StudioEnvironment(
      source: DemoDataSource(),
      workspaceLabel: DemoDataSource.workspaceLabel,
      workspaceOrigin: origin,
      thumbnailLoader: ThumbnailLoader(origin: origin) { nil }
    )
  }
}

/// The DoR tab bar: Inbox (amber badge), Library, Agents, Settings.
struct TabShell: View {
  let workspaceStore: WorkspaceStore
  let onWorkspaceChange: () -> Void
  @Environment(StudioEnvironment.self) private var env
  @State private var tab: Tab
  @State private var inbox: InboxModel?
  @State private var library: LibraryModel?
  @State private var settings: SettingsModel?
  private let libraryPath: [StudioRoute]

  enum Tab: Hashable { case inbox, library, agents, settings }

  init(workspaceStore: WorkspaceStore, initialScreen: String, notificationPage: ReaderTarget?, onWorkspaceChange: @escaping () -> Void) {
    self.workspaceStore = workspaceStore
    self.onWorkspaceChange = onWorkspaceChange
    let initialScreen = notificationPage == nil ? initialScreen : "library"
    _tab = State(initialValue: initialScreen == "inbox" ? .inbox : initialScreen == "settings" ? .settings : .library)
    switch initialScreen {
    case "folder":
      libraryPath = [.folder(Folder(id: "f-oa", name: "Open Artifacts", createdAt: "", updatedAt: "", itemCount: 18))]
    case "reader", "sheet", "voice", "voice-review", "voice-denied":
      libraryPath = [.reader(ReaderTarget(
        artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, backTitle: "Library",
        openSheet: initialScreen == "sheet", openVoice: initialScreen.hasPrefix("voice")
      ))]
    default:
      libraryPath = notificationPage.map { [.reader($0)] } ?? []
    }
    let item = UITabBarItemAppearance()
    item.normal.badgeBackgroundColor = UIColor(OA.amberDot)
    item.normal.badgeTextAttributes = [.foregroundColor: UIColor.white, .font: UIFont.systemFont(ofSize: 10, weight: .bold)]
    let appearance = UITabBarAppearance()
    appearance.configureWithDefaultBackground()
    appearance.stackedLayoutAppearance = item
    appearance.inlineLayoutAppearance = item
    appearance.compactInlineLayoutAppearance = item
    UITabBar.appearance().standardAppearance = appearance
    UITabBar.appearance().scrollEdgeAppearance = appearance
    UITabBar.appearance().unselectedItemTintColor = UIColor(OA.muted)
  }

  var body: some View {
    @Bindable var env = env
    TabView(selection: $tab) {
      Group {
        if let inbox { InboxView(model: inbox) } else { Color.clear }
      }
      .tabItem { Label("Inbox", systemImage: "tray").environment(\.symbolVariants, .none) }
      .badge(inbox?.badgeCount ?? 0)
      .tag(Tab.inbox)

      Group {
        if let library { LibraryView(model: library, initialPath: libraryPath) } else { Color.clear }
      }
      .tabItem { Label("Library", systemImage: "square.grid.2x2").environment(\.symbolVariants, .none) }
      .tag(Tab.library)

      PlaceholderTab(title: "Agents", message: "Your agents and their status land in a later slice.")
        .tabItem { Label("Agents", systemImage: "dot.radiowaves.left.and.right").environment(\.symbolVariants, .none) }
        .tag(Tab.agents)

      Group {
        if let settings { SettingsView(model: settings) } else { Color.clear }
      }
      .tabItem { Label("Settings", systemImage: "gearshape").environment(\.symbolVariants, .none) }
      .tag(Tab.settings)
    }
    .tint(OA.accent)
    .sheet(isPresented: $env.workspacesShown) {
      WorkspaceSwitcherSheet(workspaceStore: workspaceStore, onChange: onWorkspaceChange)
    }
    .onAppear {
      if inbox == nil { inbox = InboxModel(source: env.source) }
      if library == nil { library = LibraryModel(source: env.source) }
      if settings == nil { settings = SettingsModel(source: env.settingsSource) }
    }
    .task {
      guard let inbox else { return }
      // The Inbox badge shows on every tab, so load it even when another tab opens first.
      if tab != .inbox, inbox.state == .idle { await inbox.load() }
      #if DEBUG
      // Demo screenshots show the DoR's inbox state: the first ask's option picked.
      if LaunchOptions.demoMode, tab == .inbox {
        if inbox.state != .loaded { await inbox.load() }
        inbox.pick(itemId: "ask:c-dor-ask", optionId: "ready")
      }
      #endif
    }
  }
}

struct PlaceholderTab: View {
  let title: String
  let message: String
  @Environment(StudioEnvironment.self) private var env

  var body: some View {
    VStack(spacing: 0) {
      StudioHeader(title: title, workspace: env.workspaceLabel, onWorkspace: env.showWorkspaces) {
        EmptyView()
      } bottom: {
        EmptyView()
      }
      ScrollView {
        StateMessage(systemImage: "hammer", title: "Coming soon", message: message, tint: OA.muted, tintSoft: OA.fill)
      }
    }
    .background(OA.bg.ignoresSafeArea())
  }
}

/// Keep the edge-swipe back gesture while the system nav bar is hidden.
extension UINavigationController: @retroactive UIGestureRecognizerDelegate {
  override open func viewDidLoad() {
    super.viewDidLoad()
    interactivePopGestureRecognizer?.delegate = self
  }

  public func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    viewControllers.count > 1
  }
}
#endif
