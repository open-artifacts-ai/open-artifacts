import OpenArtifactsCore
import SwiftUI

/// The root and each pushed folder own separate drafts, queries, cursors,
/// ordering and scroll positions. The navigation stack survives filtering.
struct LibraryBrowser: View {
  private struct Selection: Equatable {
    let query: String
    let filters: LibraryFilters
  }

  @State var model: LibraryModel
  let backTitle: String
  @State private var draft = LibraryFilters()
  @State private var showingFilters = false
  @State private var displayed: Selection?
  @State private var requested: Selection?
  @State private var position: String?
  @State private var browsePosition: String?

  private var title: String { model.folder?.name ?? "Library" }
  private var selection: Selection { Selection(query: model.query, filters: model.filters) }

  var body: some View {
    VStack(spacing: 0) {
      TriageHeader(title: title, backTitle: model.folder == nil ? nil : backTitle) {
        Button {
          draft = model.filters
          showingFilters = true
        } label: {
          HStack(spacing: 8) {
            Image(systemName: "line.3.horizontal.decrease")
            Text(model.filters.count == 0 ? "Filter" : "Filter (\(model.filters.count))")
          }
        }
        .buttonStyle(OAButtonStyle()).fixedSize().accessibilityIdentifier("library-filters")
      } bottom: {
        SearchField(text: $model.query, prompt: model.folder == nil ? "Search artifacts and folders" : "Search \(title)",
                    live: true)
      }
      ScrollView {
        VStack(alignment: .leading, spacing: 11) {
          if let message = model.loadError {
            ActionErrorBanner(message: message) { model.loadError = nil }
            Button("Try again") { Task { await retry() } }.buttonStyle(OAButtonStyle())
          }
          if !model.visibleFolders.isEmpty {
            TriageCaption(text: "Folders")
            FolderStrip(folders: model.visibleFolders, parent: title, compact: true)
          }
          if model.filters.count > 0 {
            OAFlowLayout(spacing: 8) {
              ForEach(model.filters.summary, id: \.self) { label in
                Button { model.filters.remove(label) } label: {
                  HStack(spacing: 4) {
                    Text(label)
                    Image(systemName: "xmark")
                  }.font(.oa(12)).foregroundStyle(OA.accentFg)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Remove \(label) filter")
              }
            }
          }
          HStack {
            TriageCaption(text: model.folder == nil ? "Recent" : "In this folder")
            Spacer()
            SortMenu(order: model.sort, select: model.sort(by:), highlighted: true)
          }
          results
        }
        .padding(.horizontal, 16).padding(.top, 4).padding(.bottom, 18)
      }
      .scrollDismissesKeyboard(.interactively)
      .scrollPosition(id: $position)
      .refreshable { await model.load() }
      StudioTabBar()
    }
    .background(OA.bg.ignoresSafeArea())
    .toolbar(.hidden, for: .navigationBar)
    .task(id: selection) { await update(selection) }
    .oaSheet(isPresented: $showingFilters) { filterSheet }
  }

  private func update(_ next: Selection) async {
    guard displayed != next || requested != next else { return }
    requested = next
    if let displayed, displayed.query.isEmpty, displayed.filters.count == 0 { browsePosition = position }
    if displayed == nil {
      await model.load(debounce: !next.query.isEmpty)
    } else {
      await model.search(debounce: displayed?.query != next.query)
    }
    guard !Task.isCancelled, next == selection else { return }
    displayed = next
    position = model.isFiltering ? nil : browsePosition
  }

  private func retry() async {
    if model.nextCursor != nil { await model.loadMore() } else { await model.load() }
  }

  @ViewBuilder private var results: some View {
    switch model.state {
    case .idle, .loading:
      ProgressView().frame(maxWidth: .infinity, minHeight: 100)
    case .failed:
      TriageEmpty(icon: "exclamationmark.circle", title: model.folder == nil ? "Can’t load Library" : "Couldn’t open this folder",
                  message: "Your search and folder are still here.", button: "Try again") { Task { await model.load() } }
    case .loaded:
      if !model.recent.isEmpty {
        ArtifactGrid(items: model.recent, backTitle: title, cursor: model.nextCursor, more: model.loadMore,
                     inFolder: model.folder != nil, trackPosition: true)
      } else if model.isFiltering {
        TriageEmpty(icon: "magnifyingglass", title: "No matching files",
                    message: "Try removing a format or clearing your search.", button: "Clear search & filters",
                    action: model.clearFilters)
      } else if model.visibleFolders.isEmpty {
        TriageEmpty(icon: "folder", title: model.folder == nil ? "No artifacts yet." : "No artifacts in this folder yet.",
                    message: "")
      }
    }
  }

  @ViewBuilder private var filterSheet: some View {
    TriageSheetTitle(title: "Filter Library") { showingFilters = false }
    Text("Format").oaText(15, 700).foregroundStyle(OA.text)
    OAFlowLayout(spacing: 8) {
      FilterChip(title: "All", selected: draft.formats.isEmpty, wrapped: true) { draft.formats.removeAll() }
      ForEach(LibraryFormat.allCases, id: \.self) { format in
        FilterChip(title: format.label, selected: draft.formats.contains(format), wrapped: true) { draft.toggle(format) }
      }
    }
    Text("Scope").oaText(15, 700).foregroundStyle(OA.text)
    FilterStrip(choices: LibraryFilters.Scope.allCases, selected: draft.scope) { draft.scope = $0 }
    FilterButtons(label: "Show results") {
      model.clearFilters()
      showingFilters = false
    } apply: {
      model.filters = draft
      showingFilters = false
    }
  }
}
