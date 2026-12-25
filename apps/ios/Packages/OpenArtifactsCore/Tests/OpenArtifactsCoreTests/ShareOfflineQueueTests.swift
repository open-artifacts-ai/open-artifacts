import Foundation
import Testing
@testable import OpenArtifactsCore

private func makeTempQueueDir() -> URL {
  FileManager.default.temporaryDirectory
    .appendingPathComponent("oa-share-queue-\(UUID().uuidString)", isDirectory: true)
}

private func makeClient(_ transport: MockHTTPTransport, origin: String = "https://acme.open-artifacts.app") async throws -> (APIClient, WorkspaceAddress) {
  let creds = InMemoryCredentialStore()
  let ws = try WorkspaceAddress(raw: origin)
  try await creds.save(interactiveCredential(for: ws), for: ws.origin)
  return (APIClient(workspace: ws, credentialStore: creds, transport: transport), ws)
}

private func okPublishJSON(_ id: String = "a-saved") -> [String: Any] {
  ["id": id, "version": 1, "url": "https://acme.open-artifacts.app/a/\(id)", "title": "Saved"]
}

@Suite("Share Captures default and folder hierarchy")
struct ShareCapturesDefaultTests {
  @Test("Auto-selects top-level Captures folder case-insensitively")
  func defaultsToTopLevelCaptures() throws {
    let ws = Workspace(address: try WorkspaceAddress(raw: "https://acme.open-artifacts.app"))
    let nested = Folder(id: "f-nested-cap", name: "captures", parentId: "f-proj", createdAt: "", updatedAt: "")
    let topLevel = Folder(id: "f-cap", name: "Captures", parentId: nil, createdAt: "", updatedAt: "")
    let projects = Folder(id: "f-proj", name: "Projects", parentId: nil, createdAt: "", updatedAt: "")

    var destinations = ShareDestinations()
    let req = destinations.begin(ws)
    destinations.finish(req, folders: [projects, nested, topLevel], pages: [])

    #expect(destinations.loaded)
    #expect(destinations.defaultFolder?.id == "f-cap")
    #expect(destinations.folder?.id == "f-cap")
    #expect(destinations.isDefaultFolderSelected)
    #expect(destinations.selectedFolderLabel == "Captures")
    #expect(destinations.newArtifact?.mode == .newArtifact(folderId: "f-cap"))

    // Changing folder clears isDefaultFolderSelected; selecting nil picks Unfiled.
    destinations.select(folder: projects, revision: req)
    #expect(!destinations.isDefaultFolderSelected)
    #expect(destinations.selectedFolderLabel == "Projects")

    destinations.select(folder: nil, revision: req)
    #expect(!destinations.isDefaultFolderSelected)
    #expect(destinations.selectedFolderLabel == "Unfiled")
    #expect(destinations.newArtifact?.mode == .newArtifact(folderId: nil))
  }

  @Test("Falls back to Unfiled when no Captures folder exists")
  func unfiledFallback() throws {
    let ws = Workspace(address: try WorkspaceAddress(raw: "https://research.open-artifacts.app"))
    let notes = Folder(id: "f-notes", name: "Notes", createdAt: "", updatedAt: "")
    var destinations = ShareDestinations()
    let req = destinations.begin(ws)
    destinations.finish(req, folders: [notes], pages: [])

    #expect(destinations.defaultFolder == nil)
    #expect(destinations.folder == nil)
    #expect(destinations.selectedFolderLabel == "Unfiled")
    #expect(destinations.isDefaultFolderSelected)
  }

  @Test("Orders nested folders hierarchically with paths and tolerates cycles")
  func folderOptionsTree() throws {
    let ws = Workspace(address: try WorkspaceAddress(raw: "https://acme.open-artifacts.app"))
    let root = Folder(id: "f-cap", name: "Captures", createdAt: "", updatedAt: "")
    let child = Folder(id: "f-res", name: "Research notes", parentId: "f-cap", createdAt: "", updatedAt: "")
    let cycleA = Folder(id: "f-a", name: "Alpha", parentId: "f-b", createdAt: "", updatedAt: "")
    let cycleB = Folder(id: "f-b", name: "Beta", parentId: "f-a", createdAt: "", updatedAt: "")

    var destinations = ShareDestinations()
    let req = destinations.begin(ws)
    destinations.finish(req, folders: [child, root, cycleA, cycleB], pages: [])

    let options = destinations.folderOptions
    #expect(options.count == 4)
    #expect(options[0].folder.id == "f-cap" && options[0].depth == 0)
    #expect(options[1].folder.id == "f-res" && options[1].depth == 1 && options[1].pathLabel == "Captures / Research notes")
  }
}

@Suite("Safari URL excerpt and private-by-default payloads")
struct ShareExcerptTests {
  @Test("Safari URL with selected text renders blockquote excerpt privately")
  func urlWithExcerpt() throws {
    let item = SharedItem.url(
      URL(string: "https://example.org/field-notes")!,
      title: "A quieter way to launch",
      excerpt: "Start with a smaller audience.\nReview feedback Friday."
    )
    #expect(item.displayName == "A quieter way to launch")
    #expect(item.detail.contains("example.org"))
    #expect(item.detail.contains("Start with a smaller audience."))

    let plan = try ShareComposer.plan(item, destination: ShareDestination(mode: .newArtifact(folderId: "f-cap")))
    guard case .inline(let request) = plan else {
      Issue.record("expected inline markdown publish")
      return
    }
    #expect(request.visibility == "private")
    #expect(request.folderId == "f-cap")
    #expect(request.format == "markdown")
    #expect(request.content == "# A quieter way to launch\n\n<https://example.org/field-notes>\n\n> Start with a smaller audience.\n> Review feedback Friday.\n")
  }

  @Test("Image and PDF share payloads stay private by default in Captures")
  func imageAndPDFPrivateByDefault() throws {
    let png = Data(repeating: 0x89, count: 1024)
    let imgPlan = try ShareComposer.plan(
      .file(data: png, filename: "Launch-board.png", contentType: "image/png"),
      destination: ShareDestination(mode: .newArtifact(folderId: "f-cap"))
    )
    guard case .upload(_, let imgType, _, _, _, let imgReq) = imgPlan else {
      Issue.record("expected image upload")
      return
    }
    #expect(imgType == "image/png")
    #expect(imgReq.visibility == "private")
    #expect(imgReq.folderId == "f-cap")
    #expect(imgReq.format == "image")

    let pdf = Data(repeating: 0x25, count: 2048)
    let pdfPlan = try ShareComposer.plan(
      .file(data: pdf, filename: "Launch brief.pdf", contentType: "application/pdf"),
      destination: ShareDestination(mode: .newArtifact(folderId: "f-cap"))
    )
    guard case .upload(_, let pdfType, _, _, _, let pdfReq) = pdfPlan else {
      Issue.record("expected pdf upload")
      return
    }
    #expect(pdfType == "application/pdf")
    #expect(pdfReq.visibility == "private")
    #expect(pdfReq.folderId == "f-cap")
    #expect(pdfReq.format == "pdf")
  }
}

@Suite("Offline share queue")
struct OfflineShareQueueTests {
  @Test("Persists URL, image, and PDF payloads across queue instances and deduplicates")
  func persistAndDeduplicate() async throws {
    let dir = makeTempQueueDir()
    defer { try? FileManager.default.removeItem(at: dir) }
    let ws = try WorkspaceAddress(raw: "https://acme.open-artifacts.app")
    let dest = ShareDestination(mode: .newArtifact(folderId: "f-cap"))

    let writer = OfflineShareQueue(directory: dir)
    let urlItem = SharedItem.url(URL(string: "https://example.org/a")!, title: "Alpha", excerpt: "Key quote")
    let first = try await writer.enqueue(urlItem, workspace: ws, destination: dest, folderName: "Captures", note: nil)
    let dup = try await writer.enqueue(urlItem, workspace: ws, destination: dest, folderName: "Captures", note: nil)
    #expect(first.id == dup.id)

    let pdfData = Data(repeating: 42, count: 4096)
    let pdfItem = SharedItem.file(data: pdfData, filename: "Launch brief.pdf", contentType: "application/pdf")
    let pdfEntry = try await writer.enqueue(pdfItem, workspace: ws, destination: dest, folderName: "Captures", note: "@Product review")

    let imgData = Data(repeating: 7, count: 512)
    let imgItem = SharedItem.file(data: imgData, filename: "Screenshot.png", contentType: "image/png")
    _ = try await writer.enqueue(imgItem, workspace: ws, destination: dest, folderName: "Captures", note: nil)

    // A fresh instance (main app launching later) reads the exact same queued entries and payloads.
    let reader = OfflineShareQueue(directory: dir)
    #expect(await reader.count(forOrigin: ws.origin) == 3)
    #expect(await reader.loadItem(for: first) == urlItem)
    #expect(await reader.loadItem(for: pdfEntry) == pdfItem)
  }

  @Test("Drains queued captures in FIFO order and stops cleanly when offline or unauthorized")
  func drainLifecycle() async throws {
    let dir = makeTempQueueDir()
    defer { try? FileManager.default.removeItem(at: dir) }
    let transport = MockHTTPTransport()
    let (api, ws) = try await makeClient(transport)
    let dest = ShareDestination(mode: .newArtifact(folderId: "f-cap"))
    let queue = OfflineShareQueue(directory: dir)

    let urlEntry = try await queue.enqueue(
      .url(URL(string: "https://example.org/one")!, title: "One"),
      workspace: ws, destination: dest, folderName: "Captures", note: nil
    )
    let pdfEntry = try await queue.enqueue(
      .file(data: Data([1, 2, 3]), filename: "Doc.pdf", contentType: "application/pdf"),
      workspace: ws, destination: dest, folderName: "Captures", note: nil
    )

    // First drain: URL succeeds, PDF hits upload reservation OK then PUT OK then publish OK.
    transport.enqueue(.init(json: okPublishJSON("a1"), statusCode: 201))
    transport.enqueue(.init(json: [
      "uploadId": "u1", "artifactId": "a2", "url": "https://acme.open-artifacts.app/api/v1/uploads/u1", "expiresAt": "x"
    ], statusCode: 201))
    transport.enqueue(.init(data: Data(), statusCode: 204))
    transport.enqueue(.init(json: okPublishJSON("a2"), statusCode: 201))

    let report = await queue.drain(for: ws, using: api)
    #expect(report.uploaded == [urlEntry.id, pdfEntry.id])
    #expect(report.remaining == 0)
    #expect(report.skippedUnauthorized.isEmpty)
    #expect(await queue.count(forOrigin: ws.origin) == 0)
  }

  @Test("Unauthorized response leaves queued capture intact for sign-in recovery")
  func unauthorizedPreservesQueue() async throws {
    let dir = makeTempQueueDir()
    defer { try? FileManager.default.removeItem(at: dir) }
    let transport = MockHTTPTransport()
    let (api, ws) = try await makeClient(transport)
    let queue = OfflineShareQueue(directory: dir)

    let entry = try await queue.enqueue(
      .text("Private thought"),
      workspace: ws,
      destination: ShareDestination(mode: .newArtifact(folderId: "f-cap")),
      folderName: "Captures",
      note: nil
    )
    transport.enqueue(.init(json: ["error": "unauthorized"], statusCode: 401))

    let report = await queue.drain(for: ws, using: api)
    #expect(report.uploaded.isEmpty)
    #expect(report.skippedUnauthorized == [entry.id])
    #expect(report.remaining == 1)
  }

  @Test("removeAll isolates sign-out cleanup to one workspace origin")
  func originIsolationOnSignOut() async throws {
    let dir = makeTempQueueDir()
    defer { try? FileManager.default.removeItem(at: dir) }
    let queue = OfflineShareQueue(directory: dir)
    let wsA = try WorkspaceAddress(raw: "https://a.open-artifacts.app")
    let wsB = try WorkspaceAddress(raw: "https://b.open-artifacts.app")
    let dest = ShareDestination(mode: .newArtifact(folderId: nil))

    _ = try await queue.enqueue(.text("Secret A"), workspace: wsA, destination: dest, folderName: "Unfiled", note: nil)
    _ = try await queue.enqueue(.text("Secret B"), workspace: wsB, destination: dest, folderName: "Unfiled", note: nil)

    await queue.removeAll(forOrigin: wsA.origin)
    #expect(await queue.count(forOrigin: wsA.origin) == 0)
    #expect(await queue.count(forOrigin: wsB.origin) == 1)
  }

  @Test("Enforces item count and byte size caps cleanly")
  func enforcesLimits() async throws {
    let dir = makeTempQueueDir()
    defer { try? FileManager.default.removeItem(at: dir) }
    let queue = OfflineShareQueue(directory: dir)
    let ws = try WorkspaceAddress(raw: "https://acme.open-artifacts.app")
    let dest = ShareDestination(mode: .newArtifact(folderId: "f-cap"))

    let oversized = Data(count: ShareComposer.maxUploadBytes + 1)
    await #expect(throws: OfflineShareQueueError.itemTooLarge(limitMB: 25)) {
      try await queue.enqueue(
        .file(data: oversized, filename: "huge.pdf", contentType: "application/pdf"),
        workspace: ws, destination: dest, folderName: "Captures", note: nil
      )
    }

    for i in 0..<OfflineShareQueue.maxItems {
      _ = try await queue.enqueue(.text("Item \(i)"), workspace: ws, destination: dest, folderName: "Captures", note: nil)
    }
    await #expect(throws: OfflineShareQueueError.queueFull(maxItems: OfflineShareQueue.maxItems)) {
      try await queue.enqueue(.text("Overflow"), workspace: ws, destination: dest, folderName: "Captures", note: nil)
    }
  }

  @Test("Connectivity classification matches offline errors only")
  func offlineClassification() {
    #expect(ShareNetwork.isOffline(URLError(.notConnectedToInternet)))
    #expect(ShareNetwork.isOffline(URLError(.networkConnectionLost)))
    #expect(ShareNetwork.isOffline(URLError(.timedOut)))
    #expect(!ShareNetwork.isOffline(APIError.unauthorized))
    #expect(!ShareNetwork.isOffline(APIError.serverError(500)))
  }
}
