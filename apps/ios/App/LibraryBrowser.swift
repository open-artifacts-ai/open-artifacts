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
  @Environment(StudioEnvironment.self) private var env
  let backTitle: String
  @State private var showingFilters = false
  @State private var displayed: Selection?
  @State private var requested: Selection?

  private var title: String { model.folder?.name ?? "Library" }
  private var selection: Selection { Selection(query: model.query, filters: model.filters) }

  var body: some View {
    VStack(spacing: 0) {
      TriageHeader(title: title, backTitle: model.folder == nil ? nil : backTitle) {
        Button { showingFilters = true } label: {
          HStack(spacing: 8) {
            Image(systemName: "line.3.horizontal.decrease")
            Text(model.filters.count == 0 ? "Filter" : "Filter (\(model.filters.count))")
          }
        }
        .buttonStyle(OAButtonStyle(minimumHitSize: 44)).fixedSize().frame(minHeight: 44)
        .accessibilityIdentifier("library-filters")
      } bottom: {
        SearchField(text: $model.query, prompt: model.folder == nil ? "Search artifacts and folders" : "Search \(title)",
                    live: true)
      }
      ScrollView {
        VStack(alignment: .leading, spacing: 11) {
          if let message = model.loadError {
            ActionErrorBanner(message: message) { model.loadError = nil }
            Button("Try again") { Task { await retry() } }.buttonStyle(OAButtonStyle(minimumHitSize: 44))
          }
          let folders = model.recent.isEmpty && model.visibleFolders.isEmpty ? model.folders : model.visibleFolders
          if !folders.isEmpty {
            TriageCaption(text: "Folders")
            TriageFolderStrip(folders: folders, parent: title)
          }
          if model.filters.count > 0 {
            OAFlowLayout(spacing: 4) {
              ForEach(model.filters.summary, id: \.self) { label in
                if label != model.filters.summary.first { Text("·").accessibilityHidden(true) }
                Button { model.filters.remove(label) } label: {
                  Text(label).frame(minWidth: 32).contentShape(OAHitArea())
                }.accessibilityLabel("Remove \(label) filter")
              }
              Button { model.clearFilters() } label: {
                Image(systemName: "xmark").font(.oa(11)).frame(width: 44).contentShape(OAHitArea())
              }.accessibilityLabel("Clear search and filters")
            }
            .font(.oa(12)).foregroundStyle(OA.accentFg).buttonStyle(.plain)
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
      .scrollPosition(id: $model.row)
      .refreshable { await model.load() }
      StudioTabBar()
    }
    .background(OA.bg.ignoresSafeArea())
    .toolbar(.hidden, for: .navigationBar)
    .announceChanges(model.loadError ?? model.state.triageFailure)
    .task(id: selection) { await update(selection) }
    .onDisappear {
      if let folder = model.folder { env.triage?.folderLocations[folder.id] = model.location }
    }
    .oaSheet(isPresented: $showingFilters, triage: true) {
      LibraryFilterSheet(model: model) { showingFilters = false }
    }
  }

  private func update(_ next: Selection) async {
    guard displayed != next || requested != next else { return }
    requested = next
    if let displayed, displayed.query.isEmpty, displayed.filters.count == 0 { model.unfilteredRow = model.row }
    let target = displayed == nil ? model.row : (model.isFiltering ? nil : model.unfilteredRow)
    if displayed == nil {
      await model.load(debounce: !next.query.isEmpty)
    } else {
      await model.search(debounce: displayed?.query != next.query, through: target)
    }
    guard !Task.isCancelled, next == selection else { return }
    displayed = next
    model.row = target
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
}

/// Load summaries only for chips entering the viewport. The root list
/// doesn't include either the children or their count.
private struct TriageFolderStrip: View {
  let folders: [Folder]
  let parent: String
  @Environment(StudioEnvironment.self) private var env
  @State private var summaries = [Folder: FolderContentsSummary]()

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      LazyHStack(spacing: 8) {
        ForEach(folders) { folder in
          let summary = summaries[folder]
          NavigationLink(value: StudioRoute.folder(folder, backTitle: parent)) {
            HStack(spacing: 7) {
              OAIcon(.folder, size: 16)
              Text(folder.name).oaText(13, 600).lineLimit(1).frame(maxWidth: 216)
              if let count = summary?.fileCount ?? folder.itemCount {
                Text("\(count)").font(.oa(13, .medium)).foregroundStyle(OA.muted)
              }
              if summary?.hasSubfolders == true {
                Image(systemName: "chevron.right").font(.oa(10)).foregroundStyle(OA.muted)
              }
            }
            .fixedSize(horizontal: true, vertical: false)
            .foregroundStyle(OA.text)
            .padding(.horizontal, 11 + OA.hairline)
            .padding(.vertical, 8)
            .background(OA.surface, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay {
              RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(OA.sep, lineWidth: OA.hairline)
            }
            .contentShape(OAHitArea())
          }
          .buttonStyle(.plain)
          .contextMenu { Text(folder.name) }
          .task(id: folder) {
            guard summaries[folder] == nil, let client = env.triage?.client,
                  let first = try? await client.folderChildren(id: folder.id), !Task.isCancelled else { return }
            summaries[folder] = FolderContentsSummary(firstPage: first)
          }
        }
      }
      .frame(height: 44).padding(.vertical, -4).padding(.bottom, 2)
    }
    .scrollClipDisabled()
  }
}

struct LibraryFilterSheet: View {
  let model: LibraryModel
  let close: () -> Void
  @Environment(StudioEnvironment.self) private var env
  @State private var draft: LibraryFilters

  init(model: LibraryModel, close: @escaping () -> Void) {
    self.model = model
    self.close = close
    _draft = State(initialValue: model.filters)
  }

  var body: some View {
    TriageSheetTitle(title: "Filter Library", close: close)
    Text("Format").oaText(15, 700).foregroundStyle(OA.text)
    OAFlowLayout(spacing: 8) {
      FilterChip(title: "All", selected: draft.formats.isEmpty, wrapped: true) { draft.formats.removeAll() }
      ForEach(env.triage?.libraryFormats ?? [], id: \.self) { format in
        FilterChip(title: format.label, selected: draft.formats.contains(format), wrapped: true) { draft.toggle(format) }
      }
    }
    Text("Scope").oaText(15, 700).foregroundStyle(OA.text)
    FilterStrip(choices: LibraryFilters.Scope.allCases, selected: draft.scope) { draft.scope = $0 }
    FilterButtons(label: "Show results") {
      model.clearFilters()
      close()
    } apply: {
      model.filters = draft
      close()
    }
  }
}
