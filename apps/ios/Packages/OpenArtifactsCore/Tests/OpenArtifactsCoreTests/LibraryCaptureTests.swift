import Foundation
import Testing
@testable import OpenArtifactsCore

@Suite("M3 Library capture and filing")
@MainActor
struct LibraryCaptureTests {
  let fx = ActionFixture()

  private var slot: [String: String] {
    ["artifactId": "memo", "uploadId": "slot", "expiresAt": "2099-12-17T00:00:00Z",
     "url": fx.address.origin + "/api/v1/uploads/slot?exp=1&sig=example"]
  }
  private let pdf = Data("%PDF-1.6".utf8)

  private func capture(parent: Folder? = nil) async throws -> LibraryCapture {
    let me = try JSONDecoder().decode(MeResponse.self, from: APIClient.json(fx.me))
    let client = try await fx.client()
    return try #require(LibraryCapture(client: client, me: me, parent: parent))
  }

  private func preview(_ token: String = "current") -> [String: Any] {
    let counts = ["people": 1, "folders": 1, "pages": 2]
    let gain: [String: Any] = ["role": "viewer", "people": 2, "pages": 1, "folders": 0]
    let shift: [String: Any] = ["from": "viewer", "to": "commenter", "people": 1, "pages": 2, "folders": 0]
    return ["preview": true, "confirmToken": token, "expiresAt": "2099-01-01T00:00:00Z",
            "gains": [gain], "losses": counts, "trashedOpens": counts, "roleChanges": [shift],
            "publicLinksLost": ["lost": true, "pages": 1], "guestReactivated": true,
            "commentReadChanges": ["lost": ["people": 1, "pages": 1], "gained": ["people": 1, "pages": 3]]]
  }

  @Test func localRecentAndUploadRestoreOnlinePosition() async throws {
    let model = LibraryModel(source: try await fx.client())
    let memo = try JSONDecoder().decode(ArtifactSummary.self, from: APIClient.json(fx.page))
    var notes = fx.page
    notes["id"] = "notes"
    notes["title"] = "Board notes.pdf"
    notes["format"] = "pdf"
    let page = try JSONDecoder().decode(ArtifactSummary.self, from: APIClient.json(notes))
    model.query = "Board"
    model.row = 16
    model.unfilteredRow = 28
    model.filters.scope = .shared
    model.filters.formats = [.html]
    let online = model.location
    model.useSavedPages([memo, page])
    #expect(model.recent.map(\.id) == ["memo"])
    #expect(model.filters.scope == .all && model.offline)
    model.clearFilters()
    await model.sort(by: .title)
    #expect(model.recent.map(\.id) == ["notes", "memo"])
    model.query = "absent"
    await model.search()
    #expect(model.state == .loaded && model.recent.isEmpty)
    model.query = "NOTES"
    await model.search()
    #expect(model.recent.map(\.id) == ["notes"])
    model.useSavedPages(nil)
    #expect(!model.offline && model.query == online.query && model.filters == online.filters)
    #expect(model.sort == online.sort && model.row == online.row && model.unfilteredRow == online.unfilteredRow)
    #expect(!model.recordUpload(page))
    #expect(model.row == 16 && model.filters.scope == .shared)
    #expect(model.recordUpload(page, reveal: true))
    #expect(model.row == 0 && !model.isFiltering && model.recent.map(\.id) == ["notes"])
    #expect(model.recordUpload(page))
    #expect(model.recent.count == 1 && fx.requests.isEmpty)
  }

  @Test func keepFolderGridOnDisconnectOnlyWhenEnabled() async throws {
    let folder = try JSONDecoder().decode(Folder.self, from: APIClient.json(fx.folder("board")))
    for enabled in [false, true] {
      let model = LibraryModel(source: try await fx.client(), folder: folder)
      model.retainFolderOnDisconnect = enabled
      model.query = "Board"
      model.filters.formats = [.html]
      fx.response(["folders": [], "items": [fx.page]])
      await model.load()
      #expect(model.state == .loaded && model.recent.count == 1)
      model.row = 0
      fx.drop()
      await model.load()
      #expect(model.disconnected && (model.state == .loaded) == enabled)
      #expect(model.recent.count == 1 && model.row == 0 && model.query == "Board")
      model.useSavedPages([])
      #expect(!model.offline && model.recent.count == 1)
      fx.response(["folders": [], "items": [fx.page]])
      await model.load()
      #expect(!model.disconnected && model.state == .loaded && model.recent.count == 1)
    }
  }

  @Test func rootIsOfferedOnlyToRemoveAnExistingFiling() async throws {
    let actions = try await fx.actions()
    let move = ReaderMove(actions: actions)
    fx.response(["items": []])
    await move.load()
    #expect(move.options.isEmpty)
    #expect(!move.canMove(at: Date()))
    var page = fx.page
    page["folder"] = fx.folder("board")
    fx.response(page)
    try await actions.refresh()
    fx.response(["items": []])
    await move.load()
    let root = try #require(move.options.first)
    #expect(root.id == nil && root.path == "Library")
    fx.response(preview())
    await move.select(root)
    #expect(move.canMove(at: Date()))
    #expect(fx.body()["folderId"] is NSNull)
  }

  @Test func unfilingKeepsTheSharedSpace() async throws {
    var page = fx.page
    page["space"] = ["id": "space-a", "kind": "shared", "name": "Acme"]
    page["folder"] = fx.folder("board")
    page["access"] = "manager"
    let actions = try await fx.actions(page)
    let move = ReaderMove(actions: actions)
    var otherSpace = fx.folder("other")
    otherSpace["spaceId"] = "space-b"
    fx.response(["items": [otherSpace]])
    await move.load()
    #expect(move.options.map(\.path) == ["Acme"])
    #expect(fx.requests.last?.url?.query?.contains("spaceId=space-a") == true)
    let root = try #require(move.options.first)
    fx.response(preview())
    await move.select(root)
    #expect(move.canMove(at: Date()))
    page["folder"] = nil
    fx.response(page)
    #expect(await move.commit())
    #expect(fx.body()["folderId"] is NSNull && fx.body()["spaceId"] == nil)
    #expect(actions.page?.space?.id == "space-a" && move.currentPath == "Acme")
  }

  @Test func moveChecksNestedPathsPreviewAndStaleness() async throws {
    var page = fx.page
    page["folder"] = fx.folder("board")
    let actions = try await fx.actions(page)
    #expect(actions.canMove)
    let move = ReaderMove(actions: actions)
    fx.response(["items": [fx.folder("finance"), fx.folder("memory", kind: "sealed")], "nextCursor": "next"])
    fx.response(["items": [fx.folder("board")]])
    fx.response(["folders": [fx.folder("forecasts", "finance")], "items": []])
    fx.response(["folders": [], "items": []])
    fx.response(["folders": [], "items": []])
    await move.load()
    #expect(move.options.map(\.path) == ["Library", "Finance", "Finance / Forecasts", "Board"])
    let current = try #require(move.options.first { $0.id == "board" })
    await move.select(current)
    #expect(!move.canMove(at: Date()))
    let finance = try #require(move.options.first { $0.id == "finance" })
    fx.response(preview("old"))
    await move.select(finance)
    #expect(fx.body()["confirmToken"] == nil)
    #expect(move.lines.count == 8)
    #expect(move.lines.first == "2 people will gain Viewer access to 1 page.")
    #expect(move.lines.contains("1 person will change from Viewer to Commenter on 2 pages."))
    #expect(move.canMove(at: Date()))
    #expect(!move.canMove(at: Date.distantFuture))
    fx.response([:], status: 409)
    #expect(await move.commit() == false)
    #expect(!move.canMove(at: Date()))
    #expect(fx.body()["confirmToken"] as? String == "old")
    fx.response(fx.page)
    fx.response(preview())
    #expect(await move.retry() == false)
    #expect(move.canMove(at: Date()))
    #expect(fx.body()["confirmToken"] == nil)
    var moved = fx.page
    moved["folder"] = fx.folder("finance")
    fx.response(moved)
    #expect(await move.commit())
    #expect(fx.body()["confirmToken"] as? String == "current")
    #expect(actions.page?.folder?.name == "Finance")
  }

  @Test func newFolderRequiresRightsAndPreservesInvalidName() async throws {
    var parent = fx.folder("board", "finance")
    let folder = try JSONDecoder().decode(Folder.self, from: APIClient.json(parent))
    let capture = try await capture(parent: folder)
    #expect(!capture.canCreate)
    parent["can"] = ["createPage": false, "createFolder": true]
    parent["breadcrumb"] = [fx.folder("finance"), parent]
    fx.response(parent)
    await capture.prepare()
    #expect(capture.destination == "Library / Finance / Board")
    #expect(capture.canCreateFolder && !capture.canUpload)
    for invalid in ["   ", "a/b", String(repeating: "a", count: 121)] {
      capture.folderName = invalid
      #expect(await capture.createFolder() == nil)
    }
    capture.folderName = "  Design   "
    fx.response([:], status: 409)
    #expect(await capture.createFolder() == nil)
    #expect(capture.error == "A folder named Design already exists here. Choose another name.")
    #expect(capture.folderName == "  Design   ")
    #expect(fx.body() as? [String: String] == ["name": "Design", "parentId": "board"])
    fx.response(fx.folder("reviews", "board"))
    capture.folderName = "Reviews"
    #expect(await capture.createFolder()?.id == "reviews")
  }

  @Test func unsupportedFilesAndSizeLimit() throws {
    #expect(throws: ShareError.empty) { try CaptureFile(kind: .file, data: Data(), name: "x.pdf") }
    #expect(throws: ShareError.unsupported("ZIP")) { try CaptureFile(kind: .file, data: pdf, name: "x.zip") }
    #expect(throws: ShareError.tooLarge(limitMB: 25)) {
      try CaptureFile(kind: .file, data: Data(count: 25 * 1024 * 1024 + 1), name: "big.pdf")
    }
    let scan = try CaptureFile(kind: .scan, data: pdf, name: "Board scan.pdf", pages: 3)
    #expect(scan.detail == "Scan · 3 pages · 1 KB")
    #expect(scan.path(named: "  Board  ") == "Board.pdf")
    #expect(scan.path(named: "Board.html") == nil)
    #expect(scan.path(named: "../Board.pdf") == nil)
    #expect(scan.path(named: "") == nil)
  }

  @Test func failedPutKeepsBytesAndDoesNotPublish() async throws {
    let capture = try await capture()
    let file = try CaptureFile(kind: .file, data: pdf, name: "Board.pdf")
    capture.choose(file)
    capture.name = "Board notes.pdf"
    fx.response(slot)
    fx.drop()
    #expect(await capture.upload() == nil)
    #expect(fx.requests.map(\.httpMethod) == ["POST", "PUT"])
    #expect(fx.requests.last?.value(forHTTPHeaderField: "Cookie") == nil)
    #expect(fx.requests.last?.value(forHTTPHeaderField: "Authorization") == nil)
    #expect(fx.requests.last?.httpBody == pdf)
    #expect(capture.fileName == "Board notes.pdf")
    #expect(capture.file?.data == pdf)
    #expect(capture.error == "Connection lost. Your file is ready to retry.")
    fx.response(slot)
    fx.bytes(Data())
    fx.response(["id": "memo", "version": 1, "url": fx.address.origin + "/a/memo"])
    fx.response(fx.page)
    #expect(await capture.upload()?.id == "memo")
    #expect(capture.progress == 1)
    #expect(fx.body(-2)["visibility"] as? String == "private")
    #expect(fx.body(-2)["files"] as? [String: [String: String]] == ["Board notes.pdf": ["uploadId": "slot"]])
  }

  @Test func lostPublishReceiptChecksReservedIDBeforeRetry() async throws {
    var folder = fx.folder("board")
    folder["can"] = ["createPage": true, "createFolder": false]
    let capture = try await capture(parent: JSONDecoder().decode(Folder.self, from: APIClient.json(folder)))
    let photo = try CaptureFile(kind: .photo, data: Data([1, 2, 3]), name: "Revenue.jpg")
    capture.choose(photo)
    fx.response(slot)
    fx.bytes(Data())
    fx.drop(.networkConnectionLost)
    #expect(await capture.upload() == nil)
    #expect(fx.body()["folderId"] as? String == "board")
    var page = fx.page
    page["folder"] = folder
    fx.response(page)
    #expect(await capture.upload()?.id == "memo")
    #expect(fx.requests.map(\.httpMethod) == ["POST", "PUT", "POST", "GET"])
    #expect(fx.requests.last?.url?.path == "/api/v1/artifacts/memo")
  }

  @Test func aDifferentHostCannotReceiveTheUpload() async throws {
    let capture = try await capture()
    capture.choose(try CaptureFile(kind: .scan, data: pdf, name: "Scan.pdf"))
    var bad = slot
    bad["url"] = "https://other.example.com/api/v1/uploads/slot?sig=example"
    fx.response(bad)
    #expect(await capture.upload() == nil)
    #expect(fx.requests.count == 1)
  }
}
