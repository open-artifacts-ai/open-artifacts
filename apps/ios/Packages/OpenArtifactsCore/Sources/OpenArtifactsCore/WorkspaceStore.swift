import Foundation

public struct Workspace: Sendable, Codable, Identifiable, Equatable {
  public let id: String
  public let address: WorkspaceAddress
  public let displayName: String?

  public init(id: String = UUID().uuidString, address: WorkspaceAddress, displayName: String? = nil) {
    self.id = id
    self.address = address
    self.displayName = displayName
  }
}

public actor WorkspaceStore {
  private var workspaces: [Workspace] = []
  private var activeId: String?
  private let credentialStore: any CredentialStore
  private let persistence: (any WorkspaceListPersistence)?

  /// `workspaces` seeds the list (the first is active unless `activeId` says
  /// otherwise), for a store that starts signed in without a `load()`.
  public init(
    credentialStore: any CredentialStore, persistence: (any WorkspaceListPersistence)? = nil,
    workspaces: [Workspace] = [], activeId: String? = nil
  ) {
    self.credentialStore = credentialStore
    self.persistence = persistence
    self.workspaces = workspaces
    self.activeId = activeId
  }

  public var active: Workspace? {
    if let activeId, let match = workspaces.first(where: { $0.id == activeId }) {
      return match
    }
    return workspaces.first
  }

  public var activeWorkspaceId: String? { active?.id }

  public var all: [Workspace] { workspaces }

  func signIn(address: WorkspaceAddress, credential: OAuthCredential) async throws {
    let previous = try? await credentialStore.load(for: address.origin)
    try await credentialStore.save(credential, for: address.origin)
    if previous?.webSession != credential.webSession {
      await ReaderStorage.shared.revoke(address.origin)
      if previous != nil {
        await OfflineShareQueue.shared.removeAll(forOrigin: address.origin)
      }
    }
    let workspace = workspaces.first { $0.address.origin == address.origin } ?? Workspace(address: address)
    if !workspaces.contains(where: { $0.id == workspace.id }) { workspaces.append(workspace) }
    activeId = workspace.id
    try await persistence?.save(workspaces)
    try await persistence?.saveActiveId(workspace.id)
  }

  public func add(_ workspace: Workspace) async {
    if !workspaces.contains(where: { $0.address.origin == workspace.address.origin }) {
      workspaces.append(workspace)
    }
    if activeId == nil || !workspaces.contains(where: { $0.id == activeId }) {
      activeId = workspace.id
    }
    await persist()
  }

  public func switchTo(id: String) async {
    guard workspaces.contains(where: { $0.id == id }) else { return }
    activeId = id
    await persist()
  }

  /// Resolve with the saved workspace's session before changing the active
  /// workspace. A failed request or a sign-out during the read cannot navigate.
  public func openLink(
    _ url: URL, allowDevHTTP: Bool = false, transport: any HTTPTransport = URLSessionTransport()
  ) async throws -> WorkspaceNavigation {
    let link = try WorkspaceLink(url.absoluteString, allowDevHTTP: allowDevHTTP)
    guard let workspace = workspaces.first(where: link.matches) else { throw WorkspaceLinkError.unknownWorkspace }
    let previous = active
    let origin = workspace.address.origin
    guard let session = try await credentialStore.load(for: origin)?.webSession,
          session.isValid(for: workspace.address) else { throw WorkspaceLinkError.signedOut }
    try Task.checkCancellation()
    let client = APIClient(workspace: workspace.address, credentialStore: credentialStore, transport: transport)
    let destination = try await client.resolve(link)
    guard try await credentialStore.load(for: origin)?.webSession == session, session.isValid(for: workspace.address),
          workspaces.contains(workspace), active == previous else { throw CancellationError() }
    try Task.checkCancellation()
    if active != workspace { await switchTo(id: workspace.id) }
    guard active == workspace else { throw CancellationError() }
    return WorkspaceNavigation(workspace: workspace, destination: destination)
  }

  /// Local sign-out must still work when the server is unreachable.
  @discardableResult
  public func signOut(
    id: String, transport: any HTTPTransport = URLSessionTransport()
  ) async throws -> Task<Void, Never>? {
    guard let address = workspaces.first(where: { $0.id == id })?.address else { return nil }
    let credential = try? await credentialStore.load(for: address.origin)
    try await remove(id: id)
    guard let credential else { return nil }
    let api = APIClient(workspace: address, credentialStore: credentialStore, transport: transport)
    return Task { await api.endRegistration(credential) }
  }

  public func remove(id: String) async throws {
    guard let workspace = workspaces.first(where: { $0.id == id }) else { return }
    try await credentialStore.delete(for: workspace.address.origin)
    await ReaderStorage.shared.revoke(workspace.address.origin)
    await OfflineShareQueue.shared.removeAll(forOrigin: workspace.address.origin)
    workspaces.removeAll { $0.id == id }
    if activeId == id {
      activeId = workspaces.first?.id
    }
    await persist()
  }

  public func load() async {
    if let persistence {
      workspaces = (try? await persistence.load()) ?? []
      let loadedActive = try? await persistence.loadActiveId()
      if let loadedActive, workspaces.contains(where: { $0.id == loadedActive }) {
        activeId = loadedActive
      } else {
        activeId = workspaces.first?.id
      }
    }
  }

  private func persist() async {
    try? await persistence?.save(workspaces)
    if let activeId {
      try? await persistence?.saveActiveId(activeId)
    }
  }
}

public protocol WorkspaceListPersistence: Sendable {
  func save(_ workspaces: [Workspace]) async throws
  func load() async throws -> [Workspace]
  func saveActiveId(_ id: String) async throws
  func loadActiveId() async throws -> String?
}

public actor InMemoryWorkspaceListPersistence: WorkspaceListPersistence {
  private var stored: [Workspace] = []
  private var storedActiveId: String?

  public init() {}

  public func save(_ workspaces: [Workspace]) async throws {
    stored = workspaces
  }

  public func load() async throws -> [Workspace] {
    stored
  }

  public func saveActiveId(_ id: String) async throws {
    storedActiveId = id
  }

  public func loadActiveId() async throws -> String? {
    storedActiveId
  }
}
