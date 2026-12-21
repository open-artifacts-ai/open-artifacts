import Foundation
import Testing
@testable import OpenArtifactsCore

@Suite("Library format, scope, sort and paging")
@MainActor
struct LibraryFilterTests {
  typealias F = TriageFixtures
  let transport = MockHTTPTransport()
  let folder = Folder(id: "f", name: "Team", createdAt: F.instant, updatedAt: F.instant)

  @Test func formatsAndSummary() {
    #expect(LibraryFormat.allCases.map(\.label) ==
            ["Page", "Doc", "Slides", "PDF", "Design", "Image", "Markdown", "Code", "CSV", "JSON"])
    var filters = LibraryFilters()
    #expect(filters.count == 0 && filters.formats.isEmpty)
    filters.toggle(.markdown)
    filters.toggle(.html)
    filters.scope = .shared
    #expect(filters.summary == ["Page", "Markdown", "Shared with me"])
    #expect(filters.serverFormat == nil && filters.count == 3)
    filters.remove("Markdown")
    #expect(filters.serverFormat == "html")
    filters.remove("Shared with me")
    #expect(filters.scope == .all && filters.count == 1)
    filters.toggle(.html)
    #expect(filters == LibraryFilters())
    filters.toggle(.csv)
    filters.toggle(.json)
    #expect(filters.serverFormat == "code" && filters.needsCodeEntry)
    #expect(LibraryFormat.codeFormat(entry: "a.JSON") == .json)
    #expect(LibraryFormat.codeFormat(entry: "tools/data.cSv") == .csv)
    #expect(LibraryFormat.codeFormat(entry: "tools/data.csv.swift") == .code)
  }

  @Test func formatOptionsRespectWorkspaceCapabilities() {
    #expect(StudioFeatures().libraryFormats.isEmpty)
    var flags = ["mobile.native_triage": true]
    let standard = LibraryFormat.allCases.filter { $0 != .slides && $0 != .design }
    #expect(StudioFeatures(flags: flags).libraryFormats == standard)
    for (slides, design) in [(true, false), (false, true), (true, true), (false, false)] {
      flags["slides.enabled"] = slides
      flags["design.enabled"] = design
      let options = StudioFeatures(flags: flags).libraryFormats
      #expect(options.contains(.slides) == slides && options.contains(.design) == design)
      #expect(options.filter { $0 != .slides && $0 != .design } == standard)
      if slides && design { #expect(options == LibraryFormat.allCases) }
    }
  }

  @Test func folderDisclosureAndCountsUseOnlyKnownChildren() throws {
    let files = try F.decode([ArtifactSummary].self, [F.artifact("a"), F.artifact("b")])
    let small = FolderChildren(folders: [folder], items: files, nextCursor: nil)
    let parent = FolderContentsSummary(firstPage: small)
    #expect(parent.hasSubfolders && parent.fileCount == 2)
    let partial = FolderChildren(folders: [], items: files, nextCursor: "more")
    let leaf = FolderContentsSummary(firstPage: partial)
    #expect(!leaf.hasSubfolders && leaf.fileCount == nil)
    let empty = FolderChildren(folders: [], items: [], nextCursor: nil)
    #expect(FolderContentsSummary(firstPage: empty).fileCount == 0)
  }

  @Test func multiFormatUsesOneOrderedStreamAndSkipsEmptyPages() async throws {
    let model = LibraryModel(source: try await StudioAPITests().client(transport))
    model.filters.formats = [.pdf, .markdown]
    model.query = "  Q4 + Q3  "
    transport.enqueue(.init(json: F.list([F.artifact("a")], next: "A+B")))
    transport.enqueue(.init(json: F.list([F.artifact("m", "markdown"), F.artifact("pic", "image"),
                                          F.artifact("b", "pdf")], next: "last")))
    transport.enqueue(.init(json: F.list([F.artifact("b", "pdf"), F.artifact("end", "pdf")], next: "last")))
    await model.search()
    #expect(model.recent.map(\.id) == ["m", "b"])
    #expect(model.nextCursor == "last")
    await model.loadMore()
    #expect(model.recent.map(\.id) == ["m", "b", "end"])
    #expect(model.nextCursor == nil)
    #expect(transport.requests.count == 3)
    #expect(transport.requests[1].url.absoluteString.contains("cursor=A%2BB"))
    for request in transport.requests {
      #expect(request.parameters["format"] == nil)
      #expect(request.parameters["q"] == "Q4 + Q3")
      #expect(request.parameters["sort"] == "updated")
    }
  }

  @Test func confirmedEntryOnlyAndNoFilesFetched() async throws {
    let model = LibraryModel(source: try await StudioAPITests().client(transport))
    model.filters.formats = [.csv, .json]
    let items = [F.artifact("data", "code", title: "Not a filename"), F.artifact("json", "code"),
                 F.artifact("script", "code", title: "Misleading.csv")]
    transport.respond(to: "/api/v1/artifacts", with: .init(json: F.list(items)))
    for (id, entry) in [("data", "retention.CSV"), ("json", "data.json"), ("script", "main.swift")] {
      let versions: [F.Object] = [["version": 1, "entry": "other.csv"], ["version": 2, "entry": entry]]
      transport.respond(to: "/api/v1/artifacts/\(id)/versions", with: .init(json: versions))
    }
    await model.search()
    #expect(model.recent.map(\.id) == ["data", "json"])
    #expect(model.recent.map(\.format) == ["csv", "json"])
    #expect(transport.requests[0].parameters["format"] == "code")
    #expect(transport.requests.count == 4)
    #expect(transport.requests.dropFirst().allSatisfy { $0.parameters["before"] == "3" })
    model.filters.formats = [.code]
    await model.search()
    #expect(model.recent.map(\.id) == ["script"])
    #expect(transport.requests.count == 5)
  }

  @Test func missingCurrentVersionDoesNotMislabelCode() async throws {
    let model = LibraryModel(source: try await StudioAPITests().client(transport))
    model.filters.formats = [.csv]
    transport.enqueue(.init(json: F.list([F.artifact("p", "code")])))
    transport.enqueue(.init(json: [["version": 1, "entry": "wrong.csv"] as F.Object]))
    await model.search()
    #expect(model.recent.isEmpty)
    guard case .failed = model.state else { Issue.record("Missing version presented as a successful search"); return }
  }

  @Test func sharedAndArchivedAreSeparateRootScopes() async throws {
    let model = LibraryModel(source: try await StudioAPITests().client(transport))
    model.query = "report"
    model.filters.formats = [.image]
    model.filters.scope = .shared
    transport.enqueue(.init(json: F.list([F.artifact("p", "image")], next: "old")))
    transport.enqueue(.init(json: F.list([], next: "new")))
    transport.enqueue(.init(json: F.list([F.artifact("a", "image")])))
    await model.search()
    #expect(transport.requests[0].parameters["audience"] == "shared")
    #expect(transport.requests[0].parameters["archived"] == nil)
    model.filters.scope = .archived
    await model.sort(by: .created)
    #expect(transport.requests[1].parameters["cursor"] == nil)
    #expect(transport.requests[2].parameters["cursor"] == "new")
    for request in transport.requests.dropFirst() {
      #expect(request.parameters["sort"] == "created")
      #expect(request.parameters["q"] == "report")
      #expect(request.parameters["format"] == "image")
      #expect(request.parameters["archived"] == "true" && request.parameters["audience"] == nil)
    }
  }

  @Test func filteringStaysInThisFolderThroughSortAndPagination() async throws {
    let client = try await StudioAPITests().client(transport)
    let model = LibraryModel(source: client, folder: folder)
    let child: F.Object = ["id": "sub", "name": "BoARD", "createdAt": F.instant, "updatedAt": F.instant]
    model.filters.formats = [.doc, .html]
    model.query = " bOard "
    transport.enqueue(.init(json: F.list([], folders: [child], next: "folders")))
    transport.enqueue(.init(json: F.list([F.artifact("Board", "pdf"), F.artifact("No match")], next: "pages")))
    transport.enqueue(.init(json: F.list([F.artifact("Board Plan", "html"), F.artifact("board memo")])))
    await model.load()
    #expect(model.recent.map(\.id) == ["Board Plan", "board memo"])
    #expect(model.visibleFolders.map(\.id) == ["sub"])
    model.filters.scope = .shared
    transport.enqueue(.init(json: F.list([F.artifact("Board draft")])))
    await model.sort(by: .title)
    #expect(transport.requests.count == 4)
    #expect(transport.requests.allSatisfy { $0.url.path == "/api/v1/folders/f/children" && $0.parameters["q"] == nil })
    #expect(transport.requests.last?.parameters["audience"] == "shared")
    #expect(transport.requests.last?.parameters["sort"] == "title")
    #expect(model.query == " bOard " && model.filters.formats == [.doc, .html])
    #expect(model.recent.map(\.id) == ["Board draft"])
    model.clearFilters()
    #expect(!model.isFiltering && model.sort == .title && model.folder == folder)
  }

  @Test func archivedFolderUsesDirectChildrenList() async throws {
    let model = LibraryModel(source: try await StudioAPITests().client(transport), folder: folder)
    model.query = "m"
    model.filters.scope = .archived
    model.filters.formats = [.pdf]
    transport.enqueue(.init(json: F.list([F.artifact("memo", "pdf"), F.artifact("other", "pdf")])))
    await model.load()
    let request = try #require(transport.requests.first)
    #expect(request.url.path == "/api/v1/artifacts")
    #expect(request.parameters["folderId"] == folder.id && request.parameters["archived"] == "true")
    #expect(request.parameters["format"] == "pdf" && request.parameters["q"] == nil)
    #expect(model.recent.map(\.id) == ["memo"])
  }

  @Test func titleCreatedUpdated() throws {
    var a = F.artifact("alpha")
    var z = F.artifact("Zebra")
    a["createdAt"] = "2026-03-29T10:00:00Z"
    z["updatedAt"] = "2026-03-30T10:00:00Z"
    let items = try F.decode([ArtifactSummary].self, [z, a])
    #expect(ArtifactSort.updated.ordered(items).map(\.id) == ["Zebra", "alpha"])
    #expect(ArtifactSort.created.ordered(items).map(\.id) == ["alpha", "Zebra"])
    #expect(ArtifactSort.title.ordered(items).map(\.id) == ["alpha", "Zebra"])
  }

  @Test func retrySameFailedCursorKeepsFirstGrid() async throws {
    let model = LibraryModel(source: try await StudioAPITests().client(transport))
    transport.enqueue(.init(json: F.list([F.artifact("a")], next: "next")))
    transport.enqueue(.init(json: [:], statusCode: 500))
    transport.enqueue(.init(json: F.list([F.artifact("b")])))
    await model.search()
    await model.loadMore()
    #expect(model.loadError != nil && model.recent.map(\.id) == ["a"])
    await model.loadMore()
    #expect(model.loadError == nil && model.recent.map(\.id) == ["a", "b"])
    #expect(transport.requests.suffix(2).allSatisfy { $0.parameters["cursor"] == "next" })
  }

  @Test func reenteringFolderRestoresQuerySortAndRowsWithFreshCursors() async throws {
    let client = try await StudioAPITests().client(transport)
    let initial = LibraryModel(source: client, folder: folder)
    initial.query = "report"
    initial.filters.formats = [.pdf]
    initial.filters.scope = .shared
    initial.unfilteredRow = 4
    transport.enqueue(.init(json: F.list([F.artifact("report-0", "pdf")], next: "old")))
    await initial.sort(by: .title)
    initial.row = 2
    let returned = LibraryModel(source: client, folder: folder, restoring: initial.location)
    #expect(returned.recent.isEmpty && returned.nextCursor == nil)
    #expect(returned.query == "report" && returned.filters == initial.filters && returned.sort == .title)
    #expect(returned.row == 2 && returned.unfilteredRow == 4)
    transport.enqueue(.init(json: F.list([F.artifact("report-1", "pdf")], next: "fresh")))
    transport.enqueue(.init(json: F.list([F.artifact("report-2", "pdf"), F.artifact("report-3", "pdf")], next: "more")))
    await returned.load()
    #expect(returned.recent.map(\.id) == ["report-1", "report-2", "report-3"])
    #expect(returned.nextCursor == "more")
    #expect(transport.requests.compactMap { $0.parameters["cursor"] } == ["fresh"])
    #expect(transport.requests.allSatisfy { $0.parameters["sort"] == "title" && $0.parameters["audience"] == "shared" })
    returned.clearFilters()
    transport.enqueue(.init(json: F.list([F.artifact("a"), F.artifact("b")], next: "again")))
    transport.enqueue(.init(json: F.list([F.artifact("c"), F.artifact("d"), F.artifact("e")])))
    await returned.search(through: returned.unfilteredRow)
    #expect(returned.recent.count == 5 && returned.recent.last?.id == "e")
    #expect(returned.nextCursor == nil)
  }

  @Test func emptyIntermediatePagesDoNotPublishFalseEmptyOrExposeAnotherCursor() async throws {
    let held = HeldResponse { $0.url?.query?.contains("cursor=next") == true }
    let model = LibraryModel(source: try await held.client())
    held.base.enqueue(.init(json: F.list([F.artifact("old")])))
    await model.search()
    model.filters.formats = [.markdown, .html]
    held.base.enqueue(.init(json: F.list([F.artifact("filtered")], next: "next")))
    held.base.enqueue(.init(json: F.list([F.artifact("new", "markdown")])))
    let search = Task { await model.search() }
    await held.waitForRequest()
    #expect(model.recent.map(\.id) == ["old"])
    #expect(model.nextCursor == nil)
    await model.loadMore()
    #expect(held.base.requests.count == 3)
    held.resume()
    await search.value
    #expect(model.recent.map(\.id) == ["new"] && model.state == .loaded)
  }

  @Test func staleGridCannotReplaceANewQuery() async throws {
    let held = HeldResponse { $0.url?.query?.contains("q=first") == true }
    let model = LibraryModel(source: try await held.client())
    for id in ["initial", "first", "second"] { held.base.enqueue(.init(json: F.list([F.artifact(id)]))) }
    await model.search()
    model.query = "first"
    let one = Task { await model.search() }
    await held.waitForRequest()
    #expect(model.recent.first?.id == "initial")
    model.query = "second"
    await model.search()
    held.resume()
    await one.value
    #expect(model.recent.map(\.id) == ["second"])
  }
}
