import Foundation

/// A saved default capture folder for a workspace (either a specific folder ID
/// or an explicit choice to save unfiled at the Library root).
public enum CaptureDefaultFolder: Codable, Equatable, Sendable {
  case folder(String)
  case unfiled
}

/// Persists per-workspace capture default folders across shares in the shared
/// App Group `UserDefaults` so both the Share Extension and main app see updates.
public struct CaptureDefaultsStore: Sendable {
  public static let storageKey = "oa.capture.defaults.v1"

  private let suiteName: String?
  private let key: String

  /// `suiteName` nil uses `.standard`; `AppGroup.identifier` shares with the extension.
  public init(suiteName: String? = AppGroup.identifier, key: String = storageKey) {
    self.suiteName = suiteName
    self.key = key
  }

  private var defaults: UserDefaults {
    guard let suiteName else { return .standard }
    if suiteName == AppGroup.identifier,
       FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: AppGroup.identifier) == nil {
      return .standard
    }
    return UserDefaults(suiteName: suiteName) ?? .standard
  }

  public func defaultFolder(forOrigin origin: String) -> CaptureDefaultFolder? {
    loadMap()[origin]
  }

  public func setDefaultFolder(_ value: CaptureDefaultFolder?, forOrigin origin: String) {
    var map = loadMap()
    if let value {
      map[origin] = value
    } else {
      map.removeValue(forKey: origin)
    }
    if map.isEmpty {
      defaults.removeObject(forKey: key)
    } else if let data = try? JSONEncoder().encode(map) {
      defaults.set(data, forKey: key)
    }
  }

  public func clearAll() {
    defaults.removeObject(forKey: key)
  }

  private func loadMap() -> [String: CaptureDefaultFolder] {
    guard let data = defaults.data(forKey: key),
          let map = try? JSONDecoder().decode([String: CaptureDefaultFolder].self, from: data) else {
      return [:]
    }
    return map
  }
}

/// A destination and its choices all belong to one selection of a workspace.
/// A second visit to the same origin must also ignore the first visit's results.
public struct ShareDestinations: Sendable {
  /// Default destination folder name specified by the Capture DoR (W8eHSutmuhEdyLae#ios).
  public static let defaultCaptureFolderName = "Captures"
  public static let unfiledLabel = "Unfiled"

  public struct FolderOption: Sendable, Equatable, Identifiable {
    public let folder: Folder
    public let depth: Int
    public let pathLabel: String
    public var id: String { folder.id }

    public init(folder: Folder, depth: Int, pathLabel: String) {
      self.folder = folder
      self.depth = depth
      self.pathLabel = pathLabel
    }
  }

  public private(set) var workspace: Workspace?
  public private(set) var folders: [Folder] = []
  public private(set) var pages: [ArtifactSummary] = []
  public private(set) var folder: Folder?
  /// The workspace's active default folder (saved custom default, otherwise `Captures` or `nil`).
  public private(set) var defaultFolder: Folder?
  public private(set) var target: ArtifactSummary?
  public private(set) var revision = UUID()
  public private(set) var loaded = false
  public private(set) var foldersFailed = false
  public private(set) var pagesFailed = false

  public var newArtifact: ShareDestination? {
    guard loaded else { return nil }
    return .init(mode: .newArtifact(folderId: folder?.id))
  }

  public var attachment: ShareDestination? {
    guard loaded, let target else { return nil }
    return .init(mode: .attach(toArtifactId: target.id))
  }

  public var isDefaultFolderSelected: Bool {
    folder?.id == defaultFolder?.id
  }

  public var selectedFolderLabel: String {
    folder?.name ?? Self.unfiledLabel
  }

  public var selectedFolderPathLabel: String? {
    guard let folder else { return nil }
    return folderOptions.first(where: { $0.folder.id == folder.id })?.pathLabel
  }

  /// Folders ordered as a readable tree (top-level first, nested children indented).
  public var folderOptions: [FolderOption] {
    let byId = Dictionary(folders.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    let childrenByParent = Dictionary(grouping: folders) { folder -> String? in
      guard let parentId = folder.parentId, byId[parentId] != nil else { return nil }
      return parentId
    }
    var result: [FolderOption] = []
    var visited = Set<String>()

    func walk(parentId: String?, depth: Int, prefix: [String]) {
      let children = (childrenByParent[parentId] ?? [])
      for item in children where visited.insert(item.id).inserted {
        let trail = prefix + [item.name]
        result.append(FolderOption(folder: item, depth: depth, pathLabel: trail.joined(separator: " / ")))
        walk(parentId: item.id, depth: depth + 1, prefix: trail)
      }
    }

    walk(parentId: nil, depth: 0, prefix: [])
    // Guard against cyclic parent pointers by appending any unvisited nodes at root depth.
    for item in folders where visited.insert(item.id).inserted {
      result.append(FolderOption(folder: item, depth: 0, pathLabel: item.name))
    }
    return result
  }

  public init() {}

  public mutating func begin(_ workspace: Workspace) -> UUID {
    self = ShareDestinations()
    self.workspace = workspace
    return revision
  }

  /// A failed fetch is distinct from a successful empty list. New pages can
  /// still be saved unfiled even if the folders request failed. When a saved
  /// custom default is present and still exists, select it; otherwise select
  /// the `Captures` folder when present, or unfiled (`nil`).
  public mutating func finish(
    _ request: UUID,
    folders: [Folder]?,
    pages: [ArtifactSummary]?,
    savedDefault: CaptureDefaultFolder? = nil
  ) {
    guard request == revision, workspace != nil, !loaded else { return }
    foldersFailed = folders == nil
    pagesFailed = pages == nil
    self.folders = folders ?? []
    self.pages = pages ?? []
    let preferred: Folder?
    if foldersFailed {
      preferred = nil
    } else {
      switch savedDefault {
      case .unfiled:
        preferred = nil
      case .folder(let savedId):
        preferred = self.folders.first(where: { $0.id == savedId })
          ?? Self.findDefaultCaptureFolder(in: self.folders)
      case nil:
        preferred = Self.findDefaultCaptureFolder(in: self.folders)
      }
    }
    self.defaultFolder = preferred
    self.folder = preferred
    loaded = true
  }

  /// One-time folder override for the current capture only (does not alter `defaultFolder`).
  public mutating func select(folder: Folder?, revision: UUID) {
    guard loaded, revision == self.revision else { return }
    if let folder, !folders.contains(folder) { return }
    self.folder = folder
  }

  /// Update the active default folder (after persisting it in `CaptureDefaultsStore`)
  /// and apply it to the current capture.
  public mutating func applyDefault(folder: Folder?, revision: UUID) {
    guard loaded, !foldersFailed, revision == self.revision else { return }
    if let folder, !folders.contains(folder) { return }
    self.defaultFolder = folder
    self.folder = folder
  }

  public mutating func select(page: ArtifactSummary, revision: UUID) {
    guard loaded, revision == self.revision, pages.contains(page) else { return }
    target = page
  }

  /// Find the workspace's `Captures` folder (case-insensitive), preferring a top-level folder.
  public static func findDefaultCaptureFolder(in folders: [Folder]) -> Folder? {
    let matches = folders.filter {
      $0.name.trimmingCharacters(in: .whitespacesAndNewlines)
        .caseInsensitiveCompare(defaultCaptureFolderName) == .orderedSame
    }
    return matches.first(where: { $0.parentId == nil }) ?? matches.first
  }
}
