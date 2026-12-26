import OpenArtifactsCore
import SwiftUI

/// The root and each pushed folder own separate drafts, queries, cursors,
/// ordering and scroll positions. The navigation stack survives filtering.
struct LibraryBrowser: View {
  private struct Selection: Equatable {
    let query: String
    let filters: LibraryFilters
    let offline: Bool
    let revision: Int
  }

  @State var model: LibraryModel
  @Environment(StudioEnvironment.self) private var env
  let backTitle: String
  @State private var searchPresented = false
  @State private var showingFilters = false
  @State private var capture: LibraryCapture?
  @State private var flow: CaptureSession?
  @State private var created: Folder?
  @State private var hiddenUpload: ArtifactSummary?
  @State private var displayed: Selection?
  @State private var requested: Selection?
  @State private var searchFocused = false

  private var title: String { model.folder?.name ?? "Library" }
  private var searchActive: Bool {
    searchPresented || searchFocused || !model.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }
  private var actions: Bool { env.workspace?.features.libraryActions == true }
  private var selection: Selection {
    Selection(query: model.query, filters: model.filters,
              offline: actions && env.workspace?.offline == true && model.folder == nil,
              revision: actions ? env.libraryRevision : 0)
  }
  private var skeleton: Bool {
    actions && !selection.offline && (model.state == .idle || model.state == .loading)
  }
  private var addAvailable: Bool {
    guard let capture, actions, env.workspace?.offline != true, !model.disconnected else { return false }
    return capture.canCreate || (!capture.ready && capture.error != nil)
  }

  private func add() {
    guard let capture else { return }
    capture.choose(nil)
    capture.folderName = ""
    flow = CaptureSession(capture)
  }

  private var visiblePinned: [ArtifactSummary] {
    model.rootPinned.filter { env.workspace?.blocks($0.id) != true }
  }

  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 11) {
        if actions && model.folder != nil && (model.disconnected || env.workspace?.offline == true) {
          HStack(spacing: 8) {
            ActionNotice(text: "Offline · Read only")
            if model.disconnected && model.state == .loaded {
              Button("Retry") { Task { await retry() } }.buttonStyle(OAButtonStyle(minimumHitSize: 44))
            }
          }
        } else if model.offline, let latest = env.workspace?.saved.first {
          ActionNotice(text: "Offline · Saved at \(latest.savedAt.formatted(date: .omitted, time: .shortened)) · Read only")
          TriageCaption(text: "Saved on this device")
        }
        if let message = model.loadError {
          ActionErrorBanner(message: message) { model.loadError = nil }
          Button("Try again") { Task { await retry() } }.buttonStyle(OAButtonStyle(minimumHitSize: 44))
        }
        if !skeleton && !visiblePinned.isEmpty {
          TriageCaption(text: "Pinned")
          VStack(spacing: 0) {
            ForEach(visiblePinned) { item in
              let last = item.id == visiblePinned.last?.id
              NavigationLink(value: StudioRoute.reader(ReaderTarget(
                artifactId: item.id, title: item.title, version: item.currentVersion,
                backTitle: title, openSheet: false
              ))) {
                HStack(spacing: 12) {
                  OAIcon(.pin, size: 16).foregroundStyle(OA.accentFg).frame(width: 19)
                  Text(item.title).triageText(15).foregroundStyle(OA.text)
                    .lineLimit(1).truncationMode(.tail)
                  Spacer(minLength: 8)
                  Text(Presentation.formatLabel(item.format)).triageText(13).foregroundStyle(OA.muted)
                  Image(systemName: "chevron.right").font(.oa(12)).foregroundStyle(OA.muted)
                }
                .frame(minHeight: 48)
                .contentShape(Rectangle())
                .overlay(alignment: .bottom) { if !last { OAHairline() } }
                .padding(.horizontal, 13)
              }
              .buttonStyle(.plain)
              .accessibilityIdentifier("pinned-\(item.id)")
            }
          }
          .background(OA.surface2, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        }
        let folders = model.recent.isEmpty && model.visibleFolders.isEmpty ? model.folders : model.visibleFolders
        if skeleton {
          TriageCaption(text: "Folders").accessibilityHidden(true)
          SkeletonBar(0.9, 36)
        } else if !folders.isEmpty {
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
    .refreshable { await refresh() }
    .background {
      SearchStateBridge { searchFocused = $0 }
    }
    .background(OA.bg.ignoresSafeArea())
    .navigationTitle(title)
    .navigationBarTitleDisplayMode(model.folder == nil ? .large : .inline)
    .searchable(
      text: $model.query,
      isPresented: $searchPresented,
      placement: .navigationBarDrawer(displayMode: .always),
      prompt: model.folder == nil ? "Search artifacts and folders" : "Search \(title)"
    )
    .autocorrectionDisabled()
    .textInputAutocapitalization(.never)
    .toolbar {
      if model.folder == nil {
        ToolbarItem(placement: .topBarLeading) {
          WorkspaceToolbarButton(label: env.workspaceLabel, action: env.showWorkspaces)
        }
      }
      ToolbarItemGroup(placement: .topBarTrailing) {
        Button { showingFilters = true } label: {
          HStack(spacing: 4) {
            Image(systemName: "line.3.horizontal.decrease")
            if model.filters.count > 0 {
              Text("\(model.filters.count)")
                .font(.footnote.weight(.semibold))
            }
          }
        }
        .accessibilityLabel(model.filters.count == 0 ? "Filter" : "Filter (\(model.filters.count))")
        .accessibilityIdentifier("library-filters")

        if addAvailable {
          Button(action: add) {
            Image(systemName: "plus")
          }
          .accessibilityLabel("Add")
          .accessibilityIdentifier("library-add")
        }
      }
    }
    .overlay(alignment: .bottom) {
      if let page = hiddenUpload {
        ActionToast(text: "Uploaded " + page.title) {
          _ = model.recordUpload(page, reveal: true)
          hiddenUpload = nil
        }
      }
    }
    .navigationDestination(item: $created) { folder in
      StudioRoute.folder(folder, backTitle: title).destination(env: env)
    }
    .announceChanges(model.loadError ?? model.state.triageFailure)
    .task(id: selection) { await update(selection) }
    .task(id: actions && env.workspace?.offline == false) {
      guard actions, let session = env.workspace, !session.offline else { capture = nil; return }
      let destination = LibraryCapture(client: session.client, me: session.me, parent: model.folder)
      capture = destination
      if model.folder != nil { await destination?.prepare() }
    }
    .onChange(of: model.disconnected) { _, disconnected in
      if actions, disconnected, env.workspace?.features.readerActions == true { env.workspace?.disconnected() }
    }
    .onChange(of: env.workspace?.offline) { _, offline in
      if actions, offline == false, model.folder != nil, model.disconnected { Task { await model.load() } }
    }
    .onChange(of: env.workspace?.saved.map(\.id)) { _, _ in
      if model.offline { model.useSavedPages(env.workspace?.recent ?? []) }
    }
    .onChange(of: searchActive, initial: true) { _, active in
      env.setSearching(active, for: model.folder == nil ? .library : env.tab)
    }
    .onAppear { env.setSearching(searchActive, for: model.folder == nil ? .library : env.tab) }
    .onDisappear {
      searchFocused = false
      if let folder = model.folder { env.triage?.folderLocations[folder.id] = model.location }
    }
    .oaSheet(isPresented: $showingFilters, triage: true) {
      LibraryFilterSheet(model: model) { showingFilters = false }
    }
    .oaSheet(isPresented: Binding(get: { flow != nil }, set: { if !$0 { flow = nil } }),
             dismissOnScrimTap: flow?.step == .menu, triage: true) {
      if let flow {
        CaptureSheet(flow: flow, close: { self.flow = nil }, created: { folder in
          self.flow = nil
          created = folder
          env.libraryRevision += 1
        }, uploaded: { page in
          self.flow = nil
          hiddenUpload = model.recordUpload(page) ? nil : page
          env.libraryRevision += 1
        })
      }
    }
  }

  private func update(_ next: Selection) async {
    guard displayed != next || requested != next else { return }
    requested = next
    model.retainFolderOnDisconnect = actions
    if next.offline {
      model.useSavedPages(env.workspace?.recent ?? [])
      displayed = next
      return
    }
    if model.offline {
      model.useSavedPages(nil)
      displayed = nil
      guard next == selection else { return }
    }
    if let displayed, displayed.query.isEmpty, displayed.filters.count == 0 { model.unfilteredRow = model.row }
    let refreshing = displayed?.revision != next.revision
    let target = refreshing ? model.row : (model.isFiltering ? nil : model.unfilteredRow)
    if refreshing {
      await model.load(debounce: !next.query.isEmpty)
      await model.loadPinned(enabled: env.workspace?.features.pins == true)
    } else {
      await model.search(debounce: displayed?.query != next.query, through: target)
    }
    guard !Task.isCancelled, next == selection else { return }
    displayed = next
    model.row = target
  }

  private func refresh() async {
    if model.offline || (actions && model.folder != nil && env.workspace?.offline == true) {
      await env.workspace?.reconnect()
      return
    }
    await model.load()
    await model.loadPinned(enabled: env.workspace?.features.pins == true)
  }

  private func retry() async {
    if model.offline || (actions && model.folder != nil && env.workspace?.offline == true) {
      await env.workspace?.reconnect()
      return
    }
    if model.nextCursor != nil { await model.loadMore() } else { await model.load() }
  }

  @ViewBuilder private var results: some View {
    switch model.state {
    case .idle, .loading:
      if skeleton { StudioSkeleton(surface: .library) }
      else { ProgressView().frame(maxWidth: .infinity, minHeight: 100) }
    case .failed:
      if actions {
        ActionEmpty(icon: "CircleAlert", title: model.folder == nil ? "Can’t load Library" : "Couldn’t open this folder",
                    message: "Your search and folder are still here.") { Task { await model.load() } }
      } else {
        TriageEmpty(icon: "exclamationmark.circle", title: model.folder == nil ? "Can’t load Library" : "Couldn’t open this folder",
                    message: "Your search and folder are still here.", button: "Try again") { Task { await model.load() } }
      }
    case .loaded:
      let visible = model.recent.filter { env.workspace?.blocks($0.id) != true }
      if !visible.isEmpty {
        ArtifactGrid(items: visible, backTitle: title, cursor: model.nextCursor, more: model.loadMore,
                     inFolder: model.folder != nil, trackPosition: true)
      } else if model.offline && env.workspace?.saved.isEmpty == true {
        ActionEmpty(icon: "CircleAlert", title: "No pages saved offline",
                    message: "Reconnect to load your Library.", button: "Retry") { Task { await retry() } }
      } else if model.isFiltering {
        TriageEmpty(icon: "magnifyingglass", title: "No matching files",
                    message: "Try removing a format or clearing your search.", button: "Clear search & filters",
                    action: model.clearFilters)
      } else if model.visibleFolders.isEmpty, model.folder != nil, addAvailable {
        ActionEmpty(icon: "Folder", title: "No artifacts in this folder yet.",
                    message: "Upload a photo or file to get started.", button: "Add to folder", action: add)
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
    if model.offline {
      FilterChip(title: "Saved on this device", selected: true) {}.disabled(true)
    } else {
      FilterStrip(choices: LibraryFilters.Scope.allCases, selected: draft.scope) { draft.scope = $0 }
    }
    FilterButtons(label: "Show results") {
      model.clearFilters()
      close()
    } apply: {
      model.filters = draft
      close()
    }
  }
}
