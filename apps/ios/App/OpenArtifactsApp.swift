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
  static var resetAppearance: Bool {
    #if DEBUG
    UserDefaults.standard.bool(forKey: "OAResetAppearance")
    #else
    false
    #endif
  }
  static var resetCaptureDefaults: Bool {
    #if DEBUG
    UserDefaults.standard.bool(forKey: "OAResetCaptureDefaults")
    #else
    false
    #endif
  }

  #if DEBUG
  static let allowDevHTTP = true
  #else
  static let allowDevHTTP = false
  #endif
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
  @Environment(\.scenePhase) private var scenePhase
  @State private var appearance: AppearanceStore
  @State private var workspaceStore: WorkspaceStore
  @State private var studio: StudioEnvironment?
  @State private var checkedSession = false
  @State private var router: AppRouter
  @State private var initialRoute: StudioRoute?
  @State private var pendingLink: URL?
  @State private var linkMessage: String?
  private let credentialStore: any CredentialStore

  init() {
    TabBarBadgeStyle.configureAppearance()
    let appearance = AppearanceStore.shared
    if LaunchOptions.resetAppearance {
      appearance.selection = .system
    }
    if LaunchOptions.resetCaptureDefaults {
      CaptureDefaultsStore().clearAll()
    }
    _appearance = State(initialValue: appearance)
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
          TabShell(initialScreen: initialScreen, initialRoute: initialRoute)
            .environment(studio)
            .id(ObjectIdentifier(studio))
        } else if !checkedSession {
          ProgressView()
            .accessibilityLabel("Loading workspace")
        } else {
          SignInView(workspaceStore: workspaceStore) {
            Task { await workspaceChanged() }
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
        .preferredColorScheme(appearance.selection.colorScheme)
      }
      .environment(appearance)
      .oaAppearance(appearance.selection)
      .tint(OA.accent)
      .onChange(of: scenePhase) { _, phase in
        if phase == .active {
          appearance.reload()
          Task { await drainOfflineShares() }
        }
      }
      .safeAreaInset(edge: .top, spacing: 0) {
        if let linkMessage {
          ActionErrorBanner(message: linkMessage) { self.linkMessage = nil }
            .padding(.horizontal, 16)
        }
      }
      .onOpenURL { url in
        // The system browser session owns the PKCE callback.
        if url.scheme?.lowercased() == "open-artifacts", url.host?.lowercased() == "auth" { return }
        pendingLink = url
      }
      .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
        if let url = activity.webpageURL, url.scheme?.lowercased() == "https" { pendingLink = url }
      }
      // Cold launches must restore the saved workspaces before matching a link.
      .task(id: checkedSession ? pendingLink : nil) {
        guard checkedSession, let url = pendingLink else { return }
        await openLink(url)
      }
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
      .task(id: checkedSession && !LaunchOptions.demoMode) {
        guard checkedSession, !LaunchOptions.demoMode else { return }
        for await _ in ConnectionUpdates.available() {
          guard !Task.isCancelled else { return }
          await drainOfflineShares()
        }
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
      LaunchOptions.demoScreen, close: { demoDestination = "library" }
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
    pendingLink = nil
    linkMessage = nil
    #if DEBUG
    if LaunchOptions.demoMode { demoDestination = "inbox"; return }
    #endif
    await restoreSession(reload: false)
  }

  @MainActor
  private func openLink(_ url: URL) async {
    linkMessage = nil
    defer { if pendingLink == url { pendingLink = nil } }
    do {
      let link = try await workspaceStore.openLink(url, allowDevHTTP: LaunchOptions.allowDevHTTP)
      guard !Task.isCancelled, pendingLink == url else { return }
      await restoreSession(reload: false, link: link)
    } catch {
      guard !Task.isCancelled, pendingLink == url, !(error is CancellationError) else { return }
      // Never echo a supplied URL or offer to open an unrecognized host.
      switch error {
      case WorkspaceLinkError.unknownWorkspace, WorkspaceLinkError.signedOut, APIError.unauthorized:
        linkMessage = "Sign in to this workspace, then open the link again."
      case WorkspaceLinkError.invalid:
        linkMessage = "This link can’t be opened in Open Artifacts."
      default:
        linkMessage = "Couldn’t open this link. Check your connection and workspace access."
      }
    }
  }

  /// Open the active workspace if it has a stored credential.
  @MainActor
  private func restoreSession(
    reload: Bool = true, tap: PushRouter.Destination? = nil, link: WorkspaceNavigation? = nil
  ) async {
    if reload { await workspaceStore.load() }
    guard let ws = await workspaceStore.active,
          let credential = try? await credentialStore.load(for: ws.address.origin),
          credential.webSession?.isValid(for: ws.address) == true else {
      studio?.triage?.inbox?.cancelPendingGraceChoices()
      studio = nil
      checkedSession = true
      return
    }
    let client = APIClient(workspace: ws.address, credentialStore: credentialStore, boundSession: credential.webSession)
    var route: StudioRoute?
    if let tap {
      guard ws == tap.workspace, await client.registeredApnsDeviceId() == tap.deviceId,
            !Task.isCancelled else { return }
      route = .reader(tap.target)
    }
    if let link {
      guard ws == link.workspace, !Task.isCancelled else { return }
      route = StudioRoute(link.destination)
    }
    guard await workspaceStore.active == ws, !Task.isCancelled else { return }
    let origin = ws.address.origin
    let env = StudioEnvironment(
      source: client,
      // The capsule shows the host even when the workspace has a name.
      workspaceLabel: ws.address.host,
      workspaceOrigin: origin,
      thumbnailLoader: ThumbnailLoader(client: client)
    )
    env.showWorkspacesAction = { [router] in router.switcherShown = true }
    if tap != nil || link != nil {
      router.switcherShown = false
      router.addingWorkspace = false
      env.tab = route == nil ? .inbox : .library
    }
    initialRoute = route
    studio?.triage?.inbox?.cancelPendingGraceChoices()
    studio = env
    // URL delivery must not wait on APNs registration or replay while it runs.
    if link != nil { pendingLink = nil }
    checkedSession = true
    await PushRegistrar.shared.refreshEnrollment(client)
    await drainOfflineShares()
  }

  /// Drain any offline share captures persisted by the Share Extension once a
  /// workspace has an active session and connectivity.
  @MainActor
  private func drainOfflineShares() async {
    guard !LaunchOptions.demoMode else { return }
    for ws in await workspaceStore.all {
      guard let credential = try? await credentialStore.load(for: ws.address.origin),
            credential.webSession?.isValid(for: ws.address) == true else { continue }
      let count = await OfflineShareQueue.shared.count(forOrigin: ws.address.origin)
      guard count > 0 else { continue }
      let client = APIClient(workspace: ws.address, credentialStore: credentialStore, boundSession: credential.webSession)
      let ownerKey: String?
      do {
        let me = try await client.me()
        ownerKey = me.user.id.isEmpty ? nil : OfflineShareQueue.ownerKey(origin: ws.address.origin, userId: me.user.id)
      } catch APIError.unauthorized {
        continue
      } catch let error where ShareNetwork.isOffline(error) {
        continue
      } catch {
        ownerKey = nil
      }
      let report = await OfflineShareQueue.shared.drain(for: ws.address, using: client, ownerKey: ownerKey)
      if !report.uploaded.isEmpty, studio?.workspaceOrigin == ws.address.origin {
        studio?.libraryRevision += 1
        let uploadedCount = report.uploaded.count
        studio?.confirm(uploadedCount == 1 ? "Uploaded 1 queued capture" : "Uploaded \(uploadedCount) queued captures")
      }
    }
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
    let library = screen == "library" || screen == "library-scroll" || screen == "settings" || screen.hasPrefix("folder")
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

/// The four native tabs: Inbox, Library, Agents, Settings. Each tab owns its
/// own `NavigationStack`; the system tab bar hides only when pushed into Reader.
struct TabShell: View {
  @Environment(\.scenePhase) private var phase
  @Environment(StudioEnvironment.self) private var env
  @State private var inbox: InboxModel?
  @State private var library: LibraryModel?
  @State private var settings: SettingsModel?
  private let initialScreen: String
  private let libraryPath: [StudioRoute]

  init(initialScreen: String, initialRoute: StudioRoute?) {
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
    case "reader", "sheet", "voice", "voice-review", "voice-denied",
         "voice-permission", "voice-fallback", "voice-listening-empty",
         "voice-listening-long", "voice-finishing", "voice-interrupted", "voice-silence":
      // The voice states anchor the comment to the DoR's highlighted text.
      let anchored = initialScreen != "voice-denied" && initialScreen.hasPrefix("voice")
      libraryPath = [.reader(ReaderTarget(
        artifactId: "a-q4-memo", title: "Q4 Board Memo", version: 4, backTitle: "Library",
        openSheet: initialScreen == "sheet", openVoice: initialScreen.hasPrefix("voice"),
        voiceAnchor: anchored ? "Net retention reached 124%." : nil
      ))]
    default:
      libraryPath = initialRoute.map { [$0] } ?? []
    }
  }

  private var shouldMinimizeTabBar: Bool {
    env.tab != .settings && !env.isSearching
  }

  var body: some View {
    tabContent
      .background(TabBarBadgeSyncView(badgeCount: env.inboxBadge))
      .tint(OA.accent)
      .overlay(alignment: .bottom) {
        if let text = env.confirmation { ActionToast(text: text).allowsHitTesting(false) }
      }
      .onChange(of: env.triage?.inbox?.badge ?? inbox?.badgeCount ?? 0, initial: true) { _, count in
        env.inboxBadge = count
      }
      .task(id: env.workspace?.features.readerActions) {
        guard let workspace = env.workspace, workspace.features.readerActions else { return }
        for await _ in ConnectionUpdates.available() {
          guard !Task.isCancelled else { return }
          await workspace.reconnect()
        }
      }
      .onChange(of: phase) { _, value in
        if value == .active { Task { await env.workspace?.reconnect() } }
      }
      .task {
        guard inbox == nil else { return }
        if let client = env.source as? APIClient, let session = try? await ReaderWorkspace.connect(client) {
          env.workspace = session
          env.triage = NativeTriage(client: client, origin: env.workspaceOrigin, me: session.me)
          if session.offline && session.features.libraryActions && libraryPath.isEmpty { env.tab = .library }
        }
        guard !Task.isCancelled else { return }
        let inbox = InboxModel(source: env.source)
        self.inbox = inbox
        library = LibraryModel(source: env.source)
        settings = SettingsModel(source: env.settingsSource)
        guard env.triage?.inbox == nil else { return }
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

  @ViewBuilder private var tabContent: some View {
    @Bindable var env = env
    if #available(iOS 18, *) {
      TabView(selection: $env.tab) {
        Tab(OATab.inbox.title, systemImage: OATab.inbox.systemImage, value: OATab.inbox) {
          inboxTab
        }
        .badge(env.inboxBadge)

        Tab(OATab.library.title, systemImage: OATab.library.systemImage, value: OATab.library) {
          libraryTab
        }

        Tab(OATab.agents.title, systemImage: OATab.agents.systemImage, value: OATab.agents) {
          AgentsView()
        }

        Tab(OATab.settings.title, systemImage: OATab.settings.systemImage, value: OATab.settings) {
          settingsTab
        }
      }
      .oaTabBarMinimize(shouldMinimizeTabBar)
    } else {
      TabView(selection: $env.tab) {
        ZStack { inboxTab }
          .tabItem { Label(OATab.inbox.title, systemImage: OATab.inbox.systemImage) }
          .badge(env.inboxBadge)
          .tag(OATab.inbox)

        ZStack { libraryTab }
          .tabItem { Label(OATab.library.title, systemImage: OATab.library.systemImage) }
          .tag(OATab.library)

        AgentsView()
          .tabItem { Label(OATab.agents.title, systemImage: OATab.agents.systemImage) }
          .tag(OATab.agents)

        ZStack { settingsTab }
          .tabItem { Label(OATab.settings.title, systemImage: OATab.settings.systemImage) }
          .tag(OATab.settings)
      }
    }
  }

  @ViewBuilder private var inboxTab: some View {
    if let inbox { InboxView(model: inbox) } else { ProgressView() }
  }

  @ViewBuilder private var libraryTab: some View {
    if let library { LibraryView(model: library, initialPath: libraryPath) } else { ProgressView() }
  }

  @ViewBuilder private var settingsTab: some View {
    if let settings { SettingsView(model: settings) } else { Color.clear }
  }
}

/// Applies the DoR gold tab badge (`#EAB308` background, `#281C04` ink from
/// `t1ia9hczm6Ud8YjC` v3) to native `UITabBarItem`s without replacing
/// `UITabBar.standardAppearance`, preserving iOS 26 Liquid Glass tab bar chrome.
@MainActor
private enum TabBarBadgeStyle {
  static func configureAppearance() {
    let item = UITabBarItem.appearance()
    apply(to: item)
  }

  static func apply(to item: UITabBarItem) {
    item.badgeColor = OA.goldUIColor
    let attributes: [NSAttributedString.Key: Any] = [.foregroundColor: OA.goldInkUIColor]
    item.setBadgeTextAttributes(attributes, for: .normal)
    item.setBadgeTextAttributes(attributes, for: .selected)
  }
}

private struct TabBarBadgeSyncView: UIViewRepresentable {
  let badgeCount: Int

  func makeUIView(context: Context) -> SyncView {
    let view = SyncView()
    view.isHidden = true
    view.isUserInteractionEnabled = false
    return view
  }

  func updateUIView(_ uiView: SyncView, context: Context) {
    uiView.applyBadgeStyle()
  }

  final class SyncView: UIView {
    override func didMoveToWindow() {
      super.didMoveToWindow()
      applyBadgeStyle()
      Task { @MainActor [weak self] in
        self?.applyBadgeStyle()
      }
    }

    func applyBadgeStyle() {
      guard let tabBarController = findTabBarController() else { return }
      for item in tabBarController.tabBar.items ?? [] {
        TabBarBadgeStyle.apply(to: item)
      }
    }

    private func findTabBarController() -> UITabBarController? {
      var responder: UIResponder? = self
      while let next = responder?.next {
        if let vc = next as? UIViewController {
          if let tbc = vc.tabBarController { return tbc }
          if let tbc = vc as? UITabBarController { return tbc }
        }
        responder = next
      }
      guard let root = window?.rootViewController else { return nil }
      return Self.searchTabBarController(in: root)
    }

    private static func searchTabBarController(in controller: UIViewController) -> UITabBarController? {
      if let tbc = controller as? UITabBarController { return tbc }
      for child in controller.children {
        if let found = searchTabBarController(in: child) { return found }
      }
      if let presented = controller.presentedViewController,
         let found = searchTabBarController(in: presented) {
        return found
      }
      return nil
    }
  }
}
#endif
