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

private final class SequenceTransport: HTTPTransport, @unchecked Sendable {
  private let lock = NSLock()
  private var results: [Result<(Data, HTTPURLResponse), Error>]
  private var _requestCount = 0
  var requestCount: Int { lock.withLock { _requestCount } }

  init(_ results: [Result<(Data, HTTPURLResponse), Error>]) {
    self.results = results
  }

  func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
    let next: Result<(Data, HTTPURLResponse), Error> = lock.withLock {
      _requestCount += 1
      guard !results.isEmpty else {
        return .failure(URLError(.badServerResponse))
      }
      return results.removeFirst()
    }
    return try next.get()
  }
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
    #expect(destinations.selectedFolderPathLabel == "Captures")
    #expect(destinations.newArtifact?.mode == .newArtifact(folderId: "f-cap"))

    destinations.select(folder: projects, revision: req)
    #expect(!destinations.isDefaultFolderSelected)
    #expect(destinations.selectedFolderLabel == "Projects")

    destinations.select(folder: nil, revision: req)
    #expect(!destinations.isDefaultFolderSelected)
    #expect(destinations.selectedFolderLabel == "Unfiled")
    #expect(destinations.selectedFolderPathLabel == nil)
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

  @Test("Orders nested folders hierarchically with paths and tolerates cycles and duplicate IDs")
  func folderOptionsTree() throws {
    let ws = Workspace(address: try WorkspaceAddress(raw: "https://acme.open-artifacts.app"))
    let root = Folder(id: "f-cap", name: "Captures", createdAt: "", updatedAt: "")
    let dup = Folder(id: "f-cap", name: "Captures duplicate", createdAt: "", updatedAt: "")
    let child = Folder(id: "f-res", name: "Research notes", parentId: "f-cap", createdAt: "", updatedAt: "")
    let cycleA = Folder(id: "f-a", name: "Alpha", parentId: "f-b", createdAt: "", updatedAt: "")
    let cycleB = Folder(id: "f-b", name: "Beta", parentId: "f-a", createdAt: "", updatedAt: "")

    var destinations = ShareDestinations()
    let req = destinations.begin(ws)
    destinations.finish(req, folders: [child, root, dup, cycleA, cycleB], pages: [])

    let options = destinations.folderOptions
    #expect(options.count == 4)
    #expect(options[0].folder.id == "f-cap" && options[0].depth == 0)
    #expect(options[1].folder.id == "f-res" && options[1].depth == 1 && options[1].pathLabel == "Captures / Research notes")

    destinations.select(folder: child, revision: req)
    #expect(destinations.selectedFolderPathLabel == "Captures / Research notes")
  }

  @Test("Saved default folder persists across shares while one-time folder override does not")
  func savedDefaultPersistsAcrossSharesWhileOneTimePickDoesNot() throws {
    let suite = "oa.test.capture-defaults.\(UUID().uuidString)"
    defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
    let store = CaptureDefaultsStore(suiteName: suite)

    let ws = Workspace(address: try WorkspaceAddress(raw: "https://acme.open-artifacts.app"))
    let captures = Folder(id: "f-cap", name: "Captures", createdAt: "", updatedAt: "")
    let board = Folder(id: "f-q4", name: "Q4 Board", createdAt: "", updatedAt: "")
    let research = Folder(id: "f-res", name: "Research notes", parentId: "f-cap", createdAt: "", updatedAt: "")
    let allFolders = [captures, board, research]

    // 1. First share starts on Captures by default, then user saves Q4 Board as the new default.
    var firstShare = ShareDestinations()
    let req1 = firstShare.begin(ws)
    firstShare.finish(req1, folders: allFolders, pages: [], savedDefault: store.defaultFolder(forOrigin: ws.address.origin))
    #expect(firstShare.defaultFolder?.id == "f-cap")
    #expect(firstShare.folder?.id == "f-cap")
    #expect(firstShare.isDefaultFolderSelected)

    store.setDefaultFolder(.folder(board.id), forOrigin: ws.address.origin)
    firstShare.applyDefault(folder: board, revision: req1)
    #expect(firstShare.defaultFolder?.id == "f-q4")
    #expect(firstShare.folder?.id == "f-q4")
    #expect(firstShare.isDefaultFolderSelected)

    // One-time override in the first share changes only this capture.
    firstShare.select(folder: research, revision: req1)
    #expect(firstShare.folder?.id == "f-res")
    #expect(firstShare.defaultFolder?.id == "f-q4")
    #expect(!firstShare.isDefaultFolderSelected)

    // 2. Subsequent share (new store instance reading same suite) opens on Q4 Board, not Research notes.
    let reloadedStore = CaptureDefaultsStore(suiteName: suite)
    var secondShare = ShareDestinations()
    let req2 = secondShare.begin(ws)
    secondShare.finish(
      req2,
      folders: allFolders,
      pages: [],
      savedDefault: reloadedStore.defaultFolder(forOrigin: ws.address.origin)
    )
    #expect(secondShare.defaultFolder?.id == "f-q4")
    #expect(secondShare.folder?.id == "f-q4")
    #expect(secondShare.isDefaultFolderSelected)

    // 3. Explicit Unfiled default persists even when Captures exists.
    reloadedStore.setDefaultFolder(.unfiled, forOrigin: ws.address.origin)
    var thirdShare = ShareDestinations()
    let req3 = thirdShare.begin(ws)
    thirdShare.finish(
      req3,
      folders: allFolders,
      pages: [],
      savedDefault: CaptureDefaultsStore(suiteName: suite).defaultFolder(forOrigin: ws.address.origin)
    )
    #expect(thirdShare.defaultFolder == nil)
    #expect(thirdShare.folder == nil)
    #expect(thirdShare.selectedFolderLabel == "Unfiled")
    #expect(thirdShare.isDefaultFolderSelected)

    // 4. Missing saved folder falls back cleanly to Captures.
    reloadedStore.setDefaultFolder(.folder("f-deleted"), forOrigin: ws.address.origin)
    var fourthShare = ShareDestinations()
    let req4 = fourthShare.begin(ws)
    fourthShare.finish(
      req4,
      folders: allFolders,
      pages: [],
      savedDefault: CaptureDefaultsStore(suiteName: suite).defaultFolder(forOrigin: ws.address.origin)
    )
    #expect(fourthShare.defaultFolder?.id == "f-cap")
    #expect(fourthShare.folder?.id == "f-cap")
    #expect(fourthShare.isDefaultFolderSelected)

    // 5. clearAll removes persisted defaults across store instances.
    reloadedStore.setDefaultFolder(.folder(board.id), forOrigin: ws.address.origin)
    #expect(CaptureDefaultsStore(suiteName: suite).defaultFolder(forOrigin: ws.address.origin) == .folder(board.id))
    reloadedStore.clearAll()
    #expect(CaptureDefaultsStore(suiteName: suite).defaultFolder(forOrigin: ws.address.origin) == nil)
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
    let owner = OfflineShareQueue.ownerKey(origin: ws.origin, userId: "u-1")

    let writer = OfflineShareQueue(directory: dir)
    let urlItem = SharedItem.url(URL(string: "https://example.org/a")!, title: "Alpha", excerpt: "Key quote")
    let first = try await writer.enqueue(urlItem, workspace: ws, destination: dest, folderName: "Captures", note: nil, ownerKey: owner)
    let dup = try await writer.enqueue(urlItem, workspace: ws, destination: dest, folderName: "Captures", note: nil, ownerKey: owner)
    #expect(first.id == dup.id)

    let pdfData = Data(repeating: 42, count: 4096)
    let pdfItem = SharedItem.file(data: pdfData, filename: "Launch brief.pdf", contentType: "application/pdf")
    let pdfEntry = try await writer.enqueue(pdfItem, workspace: ws, destination: dest, folderName: "Captures", note: "@Product review", ownerKey: owner)

    let imgData = Data(repeating: 7, count: 512)
    let imgItem = SharedItem.file(data: imgData, filename: "Screenshot.png", contentType: "image/png")
    _ = try await writer.enqueue(imgItem, workspace: ws, destination: dest, folderName: "Captures", note: nil, ownerKey: owner)

    let reader = OfflineShareQueue(directory: dir)
    #expect(await reader.count(forOrigin: ws.origin) == 3)
    #expect(await reader.loadItem(for: first) == urlItem)
    #expect(await reader.loadItem(for: pdfEntry) == pdfItem)
  }

  @Test("Drains queued captures in FIFO order and returns real server outcomes")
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

    transport.enqueue(.init(json: okPublishJSON("a1"), statusCode: 201))
    transport.enqueue(.init(json: [
      "uploadId": "u1", "artifactId": "a2", "url": "https://acme.open-artifacts.app/api/v1/uploads/u1", "expiresAt": "x"
    ], statusCode: 201))
    transport.enqueue(.init(data: Data(), statusCode: 204))
    transport.enqueue(.init(json: okPublishJSON("a2"), statusCode: 201))

    let report = await queue.drain(for: ws, using: api)
    #expect(report.uploaded == [urlEntry.id, pdfEntry.id])
    #expect(report.outcomes[urlEntry.id]?.artifactId == "a1")
    #expect(report.outcomes[pdfEntry.id]?.artifactId == "a2")
    #expect(report.remaining == 0)
    #expect(report.skippedUnauthorized.isEmpty)
    #expect(await queue.count(forOrigin: ws.origin) == 0)

    let payloadURL = dir.appendingPathComponent("payloads/\(pdfEntry.id.uuidString).bin")
    #expect(!FileManager.default.fileExists(atPath: payloadURL.path))
  }

  @Test("Offline error during drain stops cleanly without incrementing attempts")
  func offlineStopsWithoutBurningAttempts() async throws {
    let dir = makeTempQueueDir()
    defer { try? FileManager.default.removeItem(at: dir) }
    let creds = InMemoryCredentialStore()
    let ws = try WorkspaceAddress(raw: "https://acme.open-artifacts.app")
    try await creds.save(interactiveCredential(for: ws), for: ws.origin)
    let seq = SequenceTransport([
      .failure(URLError(.notConnectedToInternet))
    ])
    let api = APIClient(workspace: ws, credentialStore: creds, transport: seq)
    let queue = OfflineShareQueue(directory: dir)

    let first = try await queue.enqueue(
      .text("First offline item"),
      workspace: ws, destination: ShareDestination(mode: .newArtifact(folderId: "f-cap")),
      folderName: "Captures", note: nil
    )
    let second = try await queue.enqueue(
      .text("Second offline item"),
      workspace: ws, destination: ShareDestination(mode: .newArtifact(folderId: "f-cap")),
      folderName: "Captures", note: nil
    )

    let report = await queue.drain(for: ws, using: api)
    #expect(report.uploaded.isEmpty)
    #expect(report.offlineIds == [first.id])
    #expect(report.remaining == 2)
    #expect(seq.requestCount == 1)

    let stored = await queue.items(forOrigin: ws.origin)
    #expect(stored.first(where: { $0.id == first.id })?.attempts == 0)
    #expect(stored.first(where: { $0.id == second.id })?.attempts == 0)
    #expect(stored.first(where: { $0.id == first.id })?.status == .pending)
  }

  @Test("Repeated server errors flip entry to failed after maxAttempts and skip unless includeFailed")
  func maxAttemptsAndIncludeFailed() async throws {
    let dir = makeTempQueueDir()
    defer { try? FileManager.default.removeItem(at: dir) }
    let creds = InMemoryCredentialStore()
    let ws = try WorkspaceAddress(raw: "https://acme.open-artifacts.app")
    try await creds.save(interactiveCredential(for: ws), for: ws.origin)
    let queue = OfflineShareQueue(directory: dir)

    let entry = try await queue.enqueue(
      .text("Flaky server item"),
      workspace: ws, destination: ShareDestination(mode: .newArtifact(folderId: "f-cap")),
      folderName: "Captures", note: nil
    )

    for _ in 0..<OfflineShareQueue.maxAttempts {
      let t = MockHTTPTransport()
      t.enqueue(.init(json: ["error": "boom"], statusCode: 500))
      let api = APIClient(workspace: ws, credentialStore: creds, transport: t)
      let report = await queue.drain(for: ws, using: api)
      #expect(report.failedErrors[entry.id] != nil)
    }

    let failedItem = await queue.items(forOrigin: ws.origin).first
    #expect(failedItem?.attempts == OfflineShareQueue.maxAttempts)
    #expect(failedItem?.status == .failed)

    let skipTransport = MockHTTPTransport()
    let skipAPI = APIClient(workspace: ws, credentialStore: creds, transport: skipTransport)
    let skippedReport = await queue.drain(for: ws, using: skipAPI, includeFailed: false)
    #expect(skippedReport.uploaded.isEmpty)
    #expect(skipTransport.requests.isEmpty)

    let retryTransport = MockHTTPTransport()
    retryTransport.enqueue(.init(json: okPublishJSON("a-recovered"), statusCode: 201))
    let retryAPI = APIClient(workspace: ws, credentialStore: creds, transport: retryTransport)
    let retryReport = await queue.drain(for: ws, using: retryAPI, includeFailed: true)
    #expect(retryReport.uploaded == [entry.id])
    #expect(retryReport.outcomes[entry.id]?.artifactId == "a-recovered")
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

  @Test("Mismatched ownerKey drops entry without uploading to another user's account")
  func mismatchedOwnerDropsEntry() async throws {
    let dir = makeTempQueueDir()
    defer { try? FileManager.default.removeItem(at: dir) }
    let transport = MockHTTPTransport()
    let (api, ws) = try await makeClient(transport)
    let queue = OfflineShareQueue(directory: dir)
    let ownerA = OfflineShareQueue.ownerKey(origin: ws.origin, userId: "user-a")
    let ownerB = OfflineShareQueue.ownerKey(origin: ws.origin, userId: "user-b")

    let entry = try await queue.enqueue(
      .text("User A private note"),
      workspace: ws,
      destination: ShareDestination(mode: .newArtifact(folderId: "f-cap")),
      folderName: "Captures",
      note: nil,
      ownerKey: ownerA
    )

    let report = await queue.drain(for: ws, using: api, ownerKey: ownerB)
    #expect(report.uploaded.isEmpty)
    #expect(report.removedMismatchedOwner == [entry.id])
    #expect(report.remaining == 0)
    #expect(transport.requests.isEmpty)
  }

  @Test("remove and removeAll delete binary payloads and prune orphans")
  func deletesBinariesAndPrunesOrphans() async throws {
    let dir = makeTempQueueDir()
    defer { try? FileManager.default.removeItem(at: dir) }
    let queue = OfflineShareQueue(directory: dir)
    let wsA = try WorkspaceAddress(raw: "https://a.open-artifacts.app")
    let wsB = try WorkspaceAddress(raw: "https://b.open-artifacts.app")
    let dest = ShareDestination(mode: .newArtifact(folderId: nil))

    let a1 = try await queue.enqueue(.file(data: Data([1, 2]), filename: "a1.pdf", contentType: "application/pdf"),
                                     workspace: wsA, destination: dest, folderName: "Unfiled", note: nil)
    let a2 = try await queue.enqueue(.file(data: Data([3, 4]), filename: "a2.pdf", contentType: "application/pdf"),
                                     workspace: wsA, destination: dest, folderName: "Unfiled", note: nil)
    let b1 = try await queue.enqueue(.file(data: Data([5, 6]), filename: "b1.pdf", contentType: "application/pdf"),
                                     workspace: wsB, destination: dest, folderName: "Unfiled", note: nil)

    let payloadsDir = dir.appendingPathComponent("payloads", isDirectory: true)
    let orphan = payloadsDir.appendingPathComponent("\(UUID().uuidString).bin")
    try Data([9]).write(to: orphan)

    await queue.remove(id: a1.id)
    #expect(!FileManager.default.fileExists(atPath: payloadsDir.appendingPathComponent("\(a1.id.uuidString).bin").path))
    #expect(!FileManager.default.fileExists(atPath: orphan.path))

    await queue.removeAll(forOrigin: wsA.origin)
    #expect(!FileManager.default.fileExists(atPath: payloadsDir.appendingPathComponent("\(a2.id.uuidString).bin").path))
    #expect(FileManager.default.fileExists(atPath: payloadsDir.appendingPathComponent("\(b1.id.uuidString).bin").path))
    #expect(await queue.count(forOrigin: wsA.origin) == 0)
    #expect(await queue.count(forOrigin: wsB.origin) == 1)
  }

  @Test("Corrupt queue.json refuses overwrite instead of wiping queued items")
  func corruptQueueFailsClosed() async throws {
    let dir = makeTempQueueDir()
    defer { try? FileManager.default.removeItem(at: dir) }
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let indexURL = dir.appendingPathComponent("queue.json")
    let corrupt = Data("{not valid json".utf8)
    try corrupt.write(to: indexURL)

    let queue = OfflineShareQueue(directory: dir)
    let ws = try WorkspaceAddress(raw: "https://acme.open-artifacts.app")
    await #expect(throws: OfflineShareQueueError.unreadableQueue) {
      try await queue.enqueue(
        .text("Must not overwrite"),
        workspace: ws, destination: ShareDestination(mode: .newArtifact(folderId: nil)),
        folderName: "Unfiled", note: nil
      )
    }
    #expect(try Data(contentsOf: indexURL) == corrupt)
  }

  @Test("Rejects symlinked payload files outside payloads directory")
  func rejectsSymlinkPayload() async throws {
    let dir = makeTempQueueDir()
    defer { try? FileManager.default.removeItem(at: dir) }
    let secretFile = dir.appendingPathComponent("secret.txt")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    try Data("top-secret".utf8).write(to: secretFile)

    let queue = OfflineShareQueue(directory: dir)
    let ws = try WorkspaceAddress(raw: "https://acme.open-artifacts.app")
    let entry = try await queue.enqueue(
      .file(data: Data([1, 2, 3]), filename: "safe.pdf", contentType: "application/pdf"),
      workspace: ws, destination: ShareDestination(mode: .newArtifact(folderId: nil)),
      folderName: "Unfiled", note: nil
    )

    let payloadURL = dir.appendingPathComponent("payloads/\(entry.id.uuidString).bin")
    try FileManager.default.removeItem(at: payloadURL)
    try FileManager.default.createSymbolicLink(at: payloadURL, withDestinationURL: secretFile)

    #expect(await queue.loadItem(for: entry) == nil)
  }

  @Test("Enforces item count, single-file size, and total 50 MB queue storage limits")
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

    // Fill 50 MB with two 25 MB files, then verify a 3rd item hits queueStorageLimit.
    let chunk = Data(count: ShareComposer.maxUploadBytes)
    _ = try await queue.enqueue(
      .file(data: chunk, filename: "part1.pdf", contentType: "application/pdf"),
      workspace: ws, destination: dest, folderName: "Captures", note: nil
    )
    _ = try await queue.enqueue(
      .file(data: chunk, filename: "part2.pdf", contentType: "application/pdf"),
      workspace: ws, destination: dest, folderName: "Captures", note: nil
    )
    await #expect(throws: OfflineShareQueueError.queueStorageLimit(limitMB: 50)) {
      try await queue.enqueue(
        .text("Over 50 MB cap"),
        workspace: ws, destination: dest, folderName: "Captures", note: nil
      )
    }

    // Clear and verify 25-item count cap independently.
    await queue.removeAll(forOrigin: ws.origin)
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

  @Test("Cancelled drain task stops cleanly without uploading remaining queued entries")
  func cancelledDrainStopsCleanly() async throws {
    let dir = makeTempQueueDir()
    defer { try? FileManager.default.removeItem(at: dir) }
    let creds = InMemoryCredentialStore()
    let ws = try WorkspaceAddress(raw: "https://acme.open-artifacts.app")
    try await creds.save(interactiveCredential(for: ws), for: ws.origin)

    final class CancellingTransport: HTTPTransport, @unchecked Sendable {
      private let lock = NSLock()
      private var _count = 0
      private var _onFirst: (@Sendable () -> Void)?
      private let ready = AsyncStream<Void>.makeStream()
      var count: Int { lock.withLock { _count } }

      func arm(_ action: @escaping @Sendable () -> Void) {
        lock.withLock { _onFirst = action }
        ready.continuation.finish()
      }

      func send(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        for await _ in ready.stream { break }
        let (idx, callback): (Int, (@Sendable () -> Void)?) = lock.withLock {
          _count += 1
          return (_count, _count == 1 ? _onFirst : nil)
        }
        let data = try JSONSerialization.data(withJSONObject: okPublishJSON("a-\(idx)"))
        let response = HTTPURLResponse(url: request.url!, statusCode: 201, httpVersion: "HTTP/1.1", headerFields: nil)!
        callback?()
        return (data, response)
      }
    }

    let transport = CancellingTransport()
    let api = APIClient(workspace: ws, credentialStore: creds, transport: transport)
    let queue = OfflineShareQueue(directory: dir)
    let dest = ShareDestination(mode: .newArtifact(folderId: "f-cap"))

    let first = try await queue.enqueue(.text("First item"), workspace: ws, destination: dest, folderName: "Captures", note: nil)
    let second = try await queue.enqueue(.text("Second item"), workspace: ws, destination: dest, folderName: "Captures", note: nil)

    let drainTask = Task {
      await queue.drain(for: ws, using: api)
    }
    transport.arm { drainTask.cancel() }

    let report = await drainTask.value
    #expect(report.uploaded == [first.id])
    #expect(report.remaining == 1)
    #expect(transport.count == 1)
    #expect(await queue.items(forOrigin: ws.origin).map(\.id) == [second.id])
  }
}
