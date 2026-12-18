import Testing
@testable import OpenArtifactsCore

@Suite("Share workspace selection")
struct ShareDestinationsTests {
  @Test("Delayed responses and menu callbacks cannot cross workspace selections")
  func staleResults() async throws {
    let source = DemoDataSource()
    let folder = try #require(try await source.topFolders().items.first)
    let page = try #require(try await source.recentArtifacts(query: nil, format: nil).items.first)
    let a = Workspace(address: try WorkspaceAddress(raw: "acme"))
    let b = Workspace(address: try WorkspaceAddress(raw: "artifacts.example.com"))
    var choices = ShareDestinations()
    let first = choices.begin(a)
    let second = choices.begin(b)
    choices.finish(first, folders: [folder], pages: [page])
    #expect(choices.workspace == b)
    #expect(!choices.loaded && choices.pages.isEmpty && choices.folders.isEmpty)
    choices.finish(second, folders: [folder], pages: [page])
    choices.select(folder: folder, revision: second)
    choices.select(page: page, revision: second)
    #expect(choices.folder == folder && choices.target == page)

    let third = choices.begin(a)
    #expect(choices.folder == nil && choices.target == nil)
    choices.finish(first, folders: [], pages: [])
    #expect(!choices.loaded)
    choices.finish(third, folders: [folder], pages: [page])
    choices.select(folder: folder, revision: second)
    choices.select(page: page, revision: first)
    #expect(choices.folder == nil && choices.target == nil)
    #expect(choices.loaded && choices.workspace == a)
  }
}
