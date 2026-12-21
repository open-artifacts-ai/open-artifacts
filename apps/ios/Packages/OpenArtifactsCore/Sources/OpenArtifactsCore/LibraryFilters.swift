import Foundation

/// Folder children are ordered folders first, then files. The first page
/// proves whether a folder has subfolders, but only a complete page proves
/// the file count. Never substitute the page size for the total.
public struct FolderContentsSummary: Sendable, Equatable {
  public let hasSubfolders: Bool
  public let fileCount: Int?

  public init(firstPage: FolderChildren) {
    hasSubfolders = !firstPage.folders.isEmpty
    fileCount = firstPage.nextCursor == nil ? firstPage.items.count : nil
  }
}

public enum LibraryFormat: String, CaseIterable, Sendable {
  case html, doc, slides, pdf, design, image, markdown, code, csv, json

  public var label: String { Presentation.formatLabel(rawValue) }

  // packages/shared/src/formats.ts stores both table and JSON entries as code.
  var stored: String { self == .csv || self == .json ? "code" : rawValue }

  static func codeFormat(entry: String) -> Self {
    switch (entry as NSString).pathExtension.lowercased() {
    case "csv": .csv
    case "json": .json
    default: .code
    }
  }
}

public struct LibraryFilters: Equatable, Sendable {
  public enum Scope: String, CaseIterable, Sendable {
    case all = "All", mine = "Mine", shared = "Shared with me", archived = "Archived"
  }
  public var formats = Set<LibraryFormat>()
  public var scope = Scope.all

  public init() {}

  public var count: Int { formats.count + (scope == .all ? 0 : 1) }
  public var summary: [String] {
    LibraryFormat.allCases.filter(formats.contains).map(\.label) + (scope == .all ? [] : [scope.rawValue])
  }

  public mutating func toggle(_ format: LibraryFormat) {
    if !formats.insert(format).inserted { formats.remove(format) }
  }

  public mutating func remove(_ label: String) {
    if label == scope.rawValue { scope = .all }
    else if let choice = LibraryFormat.allCases.first(where: { $0.label == label }) { formats.remove(choice) }
  }

  /// A single stored format is pushed to the server. Multiple formats are
  /// a union over one sorted cursor stream, never separately sorted pages.
  var serverFormat: String? {
    let kinds = Set(formats.map(\.stored))
    return kinds.count == 1 ? kinds.first : nil
  }

  var needsCodeEntry: Bool { formats.contains { $0.stored == "code" } }

  func matches(_ item: ArtifactSummary) -> Bool {
    formats.isEmpty || formats.contains { $0.rawValue == item.format }
  }
}

struct LibraryRequest: Equatable, Sendable {
  let folderID: String?
  let query: String
  let filters: LibraryFilters
  let sort: ArtifactSort

  var term: String? { query.isEmpty ? nil : query }

  func page(from source: any StudioDataSource, cursor: String?) async throws -> FolderChildren {
    let result: FolderChildren
    if let client = source as? APIClient, folderID != nil || filters.scope != .all || filters.needsCodeEntry {
      result = try await client.libraryPage(self, cursor: cursor)
    } else if let folderID {
      result = try await source.folderChildren(id: folderID, cursor: cursor, sort: sort)
    } else {
      let page = try await source.recentArtifacts(query: term, format: filters.serverFormat, cursor: cursor, sort: sort)
      result = FolderChildren(folders: [], items: page.items, nextCursor: page.nextCursor)
    }
    let items = result.items.filter { item in
      // Root q is a full-text server search. Folder q must stay in the
      // folder, since /artifacts?folderId=...&q=... searches descendants.
      if folderID != nil, let term, !item.title.localizedCaseInsensitiveContains(term) { return false }
      if folderID == nil && filters.serverFormat != nil && !filters.needsCodeEntry { return true }
      return filters.matches(item)
    }
    return FolderChildren(folders: result.folders, items: items, nextCursor: result.nextCursor)
  }
}

extension APIClient {
  fileprivate func libraryPage(_ request: LibraryRequest, cursor: String?) async throws -> FolderChildren {
    var params = [URLQueryItem(name: "sort", value: request.sort.rawValue),
                  URLQueryItem(name: "limit", value: request.filters.needsCodeEntry ? "16" : "40")]
    if let cursor { params.append(URLQueryItem(name: "cursor", value: cursor)) }
    if let format = request.filters.serverFormat { params.append(URLQueryItem(name: "format", value: format)) }
    switch request.filters.scope {
    case .all: break
    case .mine: params.append(URLQueryItem(name: "owner", value: "me"))
    case .shared: params.append(URLQueryItem(name: "audience", value: "shared"))
    case .archived: params.append(URLQueryItem(name: "archived", value: "true"))
    }
    let page: FolderChildren
    if let id = request.folderID {
      if request.filters.scope == .archived || request.filters.scope == .mine {
        // /folders/:id/children is strict and rejects archived and owner=me.
        // /artifacts with folderId and no q calls listFolderChildren with full list params.
        params.append(URLQueryItem(name: "folderId", value: id))
        page = try await get("/api/v1/artifacts", queryItems: params)
      } else {
        page = try await get("/api/v1/folders/\(try Self.pathSegment(id))/children", queryItems: params)
      }
    } else {
      if let term = request.term { params.append(URLQueryItem(name: "q", value: term)) }
      let list: ArtifactListPage = try await get("/api/v1/artifacts", queryItems: params)
      page = FolderChildren(folders: [], items: list.items, nextCursor: list.nextCursor)
    }
    guard request.filters.needsCodeEntry else { return page }
    // Titles can be renamed, and an entry filename isn't part of a list
    // summary. Fetch metadata only for code candidates, four at a time.
    var items = page.items
    let indices = items.indices.filter { items[$0].format == "code" }
    for start in stride(from: 0, to: indices.count, by: 4) {
      try Task.checkCancellation()
      try await withThrowingTaskGroup(of: (Int, LibraryFormat).self) { group in
        for index in indices[start...].prefix(4) {
          let item = items[index]
          group.addTask { (index, try await self.codeEntryFormat(item)) }
        }
        for try await (index, format) in group { items[index].format = format.rawValue }
      }
    }
    return FolderChildren(folders: page.folders, items: items, nextCursor: page.nextCursor)
  }

  public func codeEntryFormat(_ item: ArtifactSummary) async throws -> LibraryFormat {
    guard item.format == "code", (1...999_999_999).contains(item.currentVersion) else {
      throw APIError.decodingError("Invalid code version")
    }
    if let cached = codeFormats[item.id], cached.version == item.currentVersion { return cached.format }
    struct Version: Decodable { let version: Int; let entry: String }
    let versions: [Version] = try await get(
      "/api/v1/artifacts/\(try Self.pathSegment(item.id))/versions",
      queryItems: item.currentVersion == 999_999_999 ? [] :
        [URLQueryItem(name: "before", value: String(item.currentVersion + 1))]
    )
    guard let version = versions.first(where: { $0.version == item.currentVersion }) else {
      throw APIError.decodingError("Current version unavailable")
    }
    let format = LibraryFormat.codeFormat(entry: version.entry)
    if codeFormats.count >= 256 { codeFormats.removeAll(keepingCapacity: true) }
    codeFormats[item.id] = (version: item.currentVersion, format: format)
    return format
  }
}
