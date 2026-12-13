import Foundation

/// A destination and its choices all belong to one selection of a workspace.
/// A second visit to the same origin must also ignore the first visit's results.
public struct ShareDestinations: Sendable {
  public private(set) var workspace: Workspace?
  public private(set) var folders: [Folder] = []
  public private(set) var pages: [ArtifactSummary] = []
  public private(set) var folder: Folder?
  public private(set) var target: ArtifactSummary?
  public private(set) var revision = UUID()
  public private(set) var loaded = false

  public init() {}

  public mutating func begin(_ workspace: Workspace) -> UUID {
    self = ShareDestinations()
    self.workspace = workspace
    return revision
  }

  public mutating func finish(_ request: UUID, folders: [Folder], pages: [ArtifactSummary]) {
    guard request == revision, workspace != nil, !loaded else { return }
    self.folders = folders
    self.pages = pages
    loaded = true
  }

  public mutating func select(folder: Folder?, revision: UUID) {
    guard loaded, revision == self.revision else { return }
    if let folder, !folders.contains(folder) { return }
    self.folder = folder
  }

  public mutating func select(page: ArtifactSummary, revision: UUID) {
    guard loaded, revision == self.revision, pages.contains(page) else { return }
    target = page
  }
}
