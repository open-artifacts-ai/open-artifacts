import Foundation
import Observation

extension APIClient {
  func captureFolder(_ id: String) async throws -> Folder {
    let folder: Folder = try await get("/api/v1/folders/\(Self.pathSegment(id))")
    guard folder.id == id, folder.kind == "normal", folder.can != nil else { throw APIError.forbidden }
    return folder
  }

  func makeFolder(name: String, parent: String?) async throws -> Folder {
    var payload = ["name": name]
    if let parent { payload["parentId"] = parent }
    let (data, _) = try await authenticatedRequest(path: "/api/v1/folders", method: "POST", body: Self.json(payload))
    let folder = try Self.decode(Folder.self, data)
    guard folder.parentId == parent, folder.kind == "normal" else { throw APIError.forbidden }
    return folder
  }

  /// Send the bytes to the signed slot on this workspace. The signature is
  /// sufficient and the receiver must never get our session or personal token.
  func transmit(_ slot: UploadCreated, file: CaptureFile, progress: @escaping @Sendable (Int64) -> Void) async throws {
    let expected = "/api/v1/uploads/\(try Self.pathSegment(slot.uploadId))"
    guard let url = URL(string: slot.url), url.scheme == "https",
          url.host == workspace.host, url.port == URL(string: workspace.origin)?.port,
          url.user == nil, url.password == nil, url.fragment == nil, url.path == expected,
          !slot.artifactId.isEmpty else { throw APIError.forbidden }
    var request = URLRequest(url: url)
    request.httpMethod = "PUT"
    request.httpShouldHandleCookies = false
    request.setValue(file.contentType, forHTTPHeaderField: "Content-Type")
    request.setValue(String(file.data.count), forHTTPHeaderField: "Content-Length")
    let response = try await transport.upload(request, bytes: file.data, progress: progress)
    try mapStatusError(response.statusCode)
  }
}

public struct CaptureFile: Sendable {
  public enum Kind: String, Sendable { case photo, file, scan }
  public let kind: Kind
  public let data: Data
  public let name: String
  public let detail: String
  let format, contentType: String

  public init(kind: Kind, data: Data, name: String, pages: Int = 1) throws {
    try ShareComposer.checkSize(data.count)
    guard !data.isEmpty else { throw ShareError.empty }
    let clean = ShareComposer.sanitizeFilename(name)
    guard let format = ShareComposer.formatFor(filename: clean),
          kind != .photo || format == "image", kind != .scan || (format == "pdf" && pages > 0) else {
      throw ShareError.unsupported(ShareComposer.ext(name).nonEmpty?.uppercased() ?? "this type of")
    }
    self.kind = kind
    self.data = data
    self.name = clean
    self.format = format
    contentType = ShareComposer.contentType(for: clean)
    let label: String
    switch kind {
    case .file: label = format == "pdf" ? "PDF" : ShareComposer.kindLabel(filename: clean)
    case .photo: label = "Photo"
    case .scan: label = "Scan · \(pages) " + (pages == 1 ? "page" : "pages")
    }
    detail = label + " · " + ShareComposer.byteLabel(data.count)
  }

  func path(named input: String) -> String? {
    guard let input = input.nonEmpty, !input.contains("/"), !input.contains("\\"),
          input.count <= 120, !input.hasPrefix(".") else { return nil }
    let ext = ShareComposer.ext(name)
    let path = ShareComposer.ext(input).isEmpty ? input + "." + ext : input
    guard ShareComposer.ext(path) == ext, path.count <= 120 else { return nil }
    return ShareComposer.sanitizeFilename(path)
  }
}

@Observable @MainActor
public final class LibraryCapture {
  private let client: APIClient
  private let folders: Bool
  private var uploaded: UploadCreated?
  private var attempt = UUID()
  public private(set) var parent: Folder?
  public private(set) var file: CaptureFile?
  public private(set) var error: String?
  public private(set) var ready = false
  public private(set) var busy = false
  public private(set) var progress: Double = 0
  public var name = ""
  public var folderName = ""

  public init?(client: APIClient, me: MeResponse, parent: Folder?) {
    let features = StudioFeatures(flags: me.flags)
    guard features.libraryActions, me.auth?.readOnly != true, me.user.role != "guest",
          parent == nil || (features.folders && parent?.kind != "sealed") else { return nil }
    self.client = client
    self.folders = features.folders
    self.parent = parent
    ready = parent == nil || parent?.can != nil
  }

  public var destination: String {
    guard let parent else { return "Library" }
    return "Library / " + (parent.breadcrumb?.map(\.name).joined(separator: " / ").nonEmpty ?? parent.name)
  }

  public var canUpload: Bool { ready && (parent == nil || parent?.can?.createPage == true) }
  public var canCreateFolder: Bool { folders && ready && (parent == nil || parent?.can?.createFolder == true) }
  public var canCreate: Bool { canUpload || canCreateFolder }
  public var fileName: String? { file?.path(named: name) }
  public var validFolderName: Bool {
    guard let folderName = folderName.nonEmpty else { return false }
    return !folderName.contains("/") && folderName.unicodeScalars.count <= 120
  }

  public func prepare() async {
    guard let parent, !busy else { return }
    busy = true
    defer { busy = false }
    error = nil
    do {
      self.parent = try await client.captureFolder(parent.id)
      ready = true
    } catch {
      ready = false
      self.error = "Couldn’t load folder access. Try again."
    }
  }

  public func createFolder() async -> Folder? {
    guard canCreateFolder, !busy, validFolderName, let name = folderName.nonEmpty else { return nil }
    busy = true
    defer { busy = false }
    error = nil
    do {
      return try await client.makeFolder(name: name, parent: parent?.id)
    } catch APIError.serverError(409) {
      error = "A folder named \(name) already exists here. Choose another name."
    } catch {
      self.error = "Couldn’t create folder. Try again."
    }
    return nil
  }

  public func choose(_ file: CaptureFile?) {
    guard !busy else { return }
    self.file = file
    name = file?.name ?? ""
    if ready { error = nil }
    progress = 0
    uploaded = nil
  }

  /// A signed PUT is write-once. A lost PUT response can only orphan a slot,
  /// never a page. After PUT succeeds, always reuse its reserved artifact id
  /// and check it before retrying publish, including a lost publish response.
  public func upload() async -> ArtifactSummary? {
    guard canUpload, !busy, let file, let path = fileName else { return nil }
    busy = true
    defer { busy = false }
    let request = UUID()
    attempt = request
    error = nil
    do {
      let slot: UploadCreated
      if let uploaded {
        do { return try await client.readerDetails(uploaded.artifactId).page }
        catch APIError.notFound { /* The reservation has not published yet. */ }
        slot = uploaded
      } else {
        progress = 0
        slot = try await client.createUpload(path: path, size: file.data.count, contentType: file.contentType,
                                             attachTo: nil, label: nil)
        try Task.checkCancellation()
        let count = Double(file.data.count)
        try await client.transmit(slot, file: file) { [weak self] sent in
          Task { @MainActor [weak self] in
            guard let self, self.busy, self.attempt == request else { return }
            self.progress = max(self.progress, min(1, Double(sent) / count))
          }
        }
        progress = 1
        uploaded = slot
      }
      try Task.checkCancellation()
      let result = try await client.publish(PublishRequest(
        id: slot.artifactId, title: path, format: file.format,
        files: [path: .upload(slot.uploadId)], entry: path, visibility: "private",
        folderId: parent?.id, message: "Uploaded from iPhone"
      ))
      guard result.id == slot.artifactId else { throw APIError.notFound }
      return try await client.readerDetails(result.id).page
    } catch {
      if !Task.isCancelled {
        self.error = isDisconnected(error)
          ? "Connection lost. Your file is ready to retry."
          : "Couldn’t upload. Your file is ready to retry."
      }
      return nil
    }
  }
}
