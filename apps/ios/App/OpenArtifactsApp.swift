import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
import UIKit

/// Launch arguments for the simulator walkthrough and screenshots:
/// `-OADemoMode YES` runs on the DoR's demo workspace (no sign-in), and
/// `-OADemoScreen <name>` opens one of the DoR's drawn states:
///
///     signin | signin-switcher | signin-error
///     inbox | inbox-swipe | inbox-empty
///     library | folder | settings
///     reader | sheet
///     voice | voice-review | voice-denied
///     share | share-attach | share-dest-error | share-note-error | share-saved
///
/// Demo mode supplies data and state only; every screen is the real view.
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

/// What the app root presents over any screen: the workspace switcher and
/// the add-workspace sign-in.
@MainActor
@Observable
final class AppRouter {
  var switcherShown = false
  var addingWorkspace = false
  /// Open asks per workspace id, for the switcher's amber pills.
  var askCounts: [String: Int] = [:]
}

@main
struct OpenArtifactsApp: App {
  @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
  @State private var workspaceStore: WorkspaceStore
  @State private var studio: StudioEnvironment?
  @State private var checkedSession = false
  @State private var router: AppRouter
  @State private var notificationPage: ReaderTarget?
  private let credentialStore: any CredentialStore

  init() {
    let router = AppRouter()
    _router = State(initialValue: router)
    if LaunchOptions.demoMode {
      let creds = InMemoryCredentialStore()
      credentialStore = creds
      // The DoR's two signed-in workspaces; the first is active.
      let workspaces = DemoDataSource.workspaces.compactMap { ws in
        (try? WorkspaceAddress(raw: ws.host)).map { Workspace(id: ws.host, address: $0, displayName: ws.name) }
      }
      _workspaceStore = State(initialValue: WorkspaceStore(credentialStore: creds, workspaces: workspaces))
      router.askCounts = Dictionary(uniqueKeysWithValues: DemoDataSource.workspaces.map { ($0.host, $0.asks) })
      router.switcherShown = LaunchOptions.demoScreen == "signin-switcher"
      _studio = State(initialValue: Self.demoEnvironment(router: router))
      _checkedSession = State(initialValue: true)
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
        if let share = demoShare {
          share
        } else if let signIn = demoSignIn {
          signIn
        } else if let studio {
          TabShell(initialScreen: initialScreen, notificationPage: notificationPage)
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
      // The switcher sits over whatever is on screen: sign-in or the tabs.
      .oaSheet(isPresented: $router.switcherShown) {
        WorkspaceSwitcherSheet(
          workspaceStore: workspaceStore,
          askCounts: router.askCounts,
          onChange: { Task { await workspaceChanged() } },
          onAdd: {
            router.switcherShown = false
            router.addingWorkspace = true
          },
          onDone: { router.switcherShown = false }
        )
      }
      // "+ Add workspace": the sign-in screen while still signed in.
      .sheet(isPresented: $router.addingWorkspace) {
        SignInView(workspaceStore: workspaceStore) {
          router.addingWorkspace = false
          Task { await workspaceChanged() }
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
        guard !LaunchOptions.demoMode, studio == nil else { return }
        await restoreSession()
      }
      .task(id: router.switcherShown) {
        if router.switcherShown { await loadAskCounts() }
      }
    }
  }

  private var initialScreen: String {
    #if DEBUG
    if LaunchOptions.demoMode { return demoDestination ?? LaunchOptions.demoScreen }
    #endif
    return "inbox"
  }

  /// Debug demo only: the share sheet screens (`-OADemoScreen share...`).
  #if DEBUG
  @State private var demoDestination: String?
  #endif
  private var demoShare: AnyView? {
    #if DEBUG
    guard LaunchOptions.demoMode, demoDestination == nil, LaunchOptions.demoScreen.hasPrefix("share") else { return nil }
    return AnyView(ShareDemoScreen(model: .demo(
      LaunchOptions.demoScreen, close: { demoDestination = "library" },
      openInApp: { _ in demoDestination = "reader" }
    )))
    #else
    return nil
    #endif
  }

  /// Debug demo only: the real sign-in screen in one of the DoR's states
  /// (`-OADemoScreen signin | signin-switcher | signin-error`).
  private var demoSignIn: AnyView? {
    #if DEBUG
    guard LaunchOptions.demoMode, demoDestination == nil, LaunchOptions.demoScreen.hasPrefix("signin") else { return nil }
    let unreachable = "https://artifacts.internal.local"
    let initial: SignInView.InitialState = LaunchOptions.demoScreen == "signin-error"
      ? .init(address: unreachable, failure: .unreachable(url: unreachable))
      : .init(address: "artifacts.example.com")
    return AnyView(SignInView(
      workspaceStore: workspaceStore, initial: initial, onSignIn: { demoDestination = "inbox" }
    ))
    #else
    return nil
    #endif
  }

  /// After a switch or sign-out: rebuild everything for the new active
  /// workspace, or go back to sign-in when none is left.
  @MainActor
  private func workspaceChanged() async {
    #if DEBUG
    if LaunchOptions.demoMode { demoDestination = "inbox"; return }
    #endif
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
    let origin = ws.address.origin
    let env = StudioEnvironment(
      source: client,
      // The capsule shows the host even when the workspace has a name.
      workspaceLabel: ws.address.host,
      workspaceOrigin: origin,
      thumbnailLoader: ThumbnailLoader(client: client)
    )
    env.showWorkspacesAction = { [router] in router.switcherShown = true }
    if notificationPage != nil {
      router.switcherShown = false
      router.addingWorkspace = false
      env.tab = .library
    }
    studio = env
    await PushRegistrar.shared.refreshEnrollment(client)
  }

  /// The switcher's amber pills: each signed-in workspace's open asks.
  @MainActor
  private func loadAskCounts() async {
    guard !LaunchOptions.demoMode else { return }
    for ws in await workspaceStore.all {
      guard (try? await credentialStore.load(for: ws.address.origin)) != nil else { continue }
      let client = APIClient(workspace: ws.address, credentialStore: credentialStore)
      if let inbox = try? await client.inbox(cursor: nil) {
        router.askCounts[ws.id] = inbox.counts.needsYou
      }
    }
  }

  @MainActor
  static func demoEnvironment(router: AppRouter) -> StudioEnvironment {
    let screen = LaunchOptions.demoScreen
    let library = screen == "library" || screen == "settings" || screen.hasPrefix("folder")
    let host = library ? "acme.open-artifacts.app" : DemoDataSource.workspaceLabel
    let env = StudioEnvironment(
      source: DemoDataSource(scenario: .init(demoScreen: screen)),
      workspaceLabel: host,
      workspaceOrigin: "https://\(host)",
      deviceLabel: "this iPhone",
      thumbnailLoader: ThumbnailLoader(client: nil)
    )
    env.tab = screen.hasPrefix("inbox") || screen.hasPrefix("signin") ? .inbox : screen == "settings" ? .settings : .library
    env.showWorkspacesAction = { [router] in router.switcherShown = true }
    return env
  }
}

/// The tabs: Inbox, Library, Agents, Settings. The system tab bar is hidden;
/// each tab root draws the DoR bar (`StudioTabBar`) as its last row, so a
/// pushed Reader has none.
struct TabShell: View {
  @Environment(StudioEnvironment.self) private var env
  @State private var inbox: InboxModel?
  @State private var library: LibraryModel?
  @State private var settings: SettingsModel?
  private let initialScreen: String
  private let libraryPath: [StudioRoute]

  init(initialScreen: String, notificationPage: ReaderTarget?) {
    self.initialScreen = initialScreen
    switch initialScreen {
    case let screen where screen.hasPrefix("folder") && LaunchOptions.demoMode:
      let parent = Folder(id: "f-oa", name: "Open Artifacts", createdAt: "", updatedAt: "", itemCount: 18)
      switch screen {
      case "folder-leaf", "folder-empty":
        let leaf = screen == "folder-leaf"
        let child = Folder(id: leaf ? "f-ios" : "f-desktop", name: leaf ? "iOS" : "Desktop",
                           parentId: parent.id, createdAt: "", updatedAt: "")
        libraryPath = [.folder(parent), .folder(child, backTitle: parent.name)]
      case "folder-long", "folder-error", "folder-folders":
        let long = screen == "folder-long"
        let id = long ? "f-long" : screen == "folder-error" ? "f-error" : "f-only"
        let title = long ? "Acme Platform research and quarterly planning" : parent.name
        libraryPath = [.folder(Folder(id: id, name: title, createdAt: "", updatedAt: ""))]
      default:
        libraryPath = [.folder(parent)]
      }
    case let screen where screen.hasPrefix("m1-") && LaunchOptions.demoMode:
      libraryPath = [.reader(ReaderTarget(
        artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, backTitle: "Library", openSheet: false
      ))]
    case "reader", "sheet", "voice", "voice-review", "voice-denied":
      // The voice states anchor the comment to the DoR's highlighted text.
      let anchored = initialScreen == "voice" || initialScreen == "voice-review"
      libraryPath = [.reader(ReaderTarget(
        artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, backTitle: "Library",
        openSheet: initialScreen == "sheet", openVoice: initialScreen.hasPrefix("voice"),
        voiceAnchor: anchored ? "real-time Docs and collaborative commenting" : nil
      ))]
    default:
      libraryPath = notificationPage.map { [.reader($0)] } ?? []
    }
  }

  var body: some View {
    @Bindable var env = env
    TabView(selection: $env.tab) {
      Group {
        if let inbox { InboxView(model: inbox) } else { Color.clear }
      }
      .toolbar(.hidden, for: .tabBar)
      .tag(OATab.inbox)

      Group {
        if let library { LibraryView(model: library, initialPath: libraryPath) } else { Color.clear }
      }
      .toolbar(.hidden, for: .tabBar)
      .tag(OATab.library)

      PlaceholderTab(title: "Agents", message: "Your agents and their status land in a later slice.")
        .toolbar(.hidden, for: .tabBar)
        .tag(OATab.agents)

      Group {
        if let settings { SettingsView(model: settings) } else { Color.clear }
      }
      .toolbar(.hidden, for: .tabBar)
      .tag(OATab.settings)
    }
    .tint(OA.accent)
    .onAppear {
      if inbox == nil { inbox = InboxModel(source: env.source) }
      if library == nil { library = LibraryModel(source: env.source) }
      if settings == nil { settings = SettingsModel(source: env.settingsSource) }
    }
    .onChange(of: inbox?.badgeCount ?? 0, initial: true) { _, count in
      env.inboxBadge = count
    }
    .task {
      guard let inbox else { return }
      // The Inbox badge shows on every tab, so load it even when another tab opens first.
      if env.tab != .inbox, inbox.state == .idle { await inbox.load() }
      #if DEBUG
      // Demo screenshots: put the real Inbox into the DoR's drawn state.
      if LaunchOptions.demoMode, env.tab == .inbox {
        if inbox.state != .loaded { await inbox.load() }
        // inbox-needs and inbox-swipe draw the first ask with its first option picked.
        if initialScreen != "inbox-empty" { inbox.pick(itemId: "ask:c-dor-ask", optionId: "ready") }
        // inbox-swipe draws the mention row with its swipe actions open.
        if initialScreen == "inbox-swipe" { inbox.revealedItemId = "i-memo-mention" }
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
      StudioTabBar()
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
