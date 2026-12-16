import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)

/// DoR screen 3: Library with search, Filter, a Folders strip and a
/// two-column grid of recent artifacts.
struct LibraryView: View {
  @Bindable var model: LibraryModel
  @Environment(StudioEnvironment.self) private var env
  @State private var path: [StudioRoute]

  init(model: LibraryModel, initialPath: [StudioRoute] = []) {
    self.model = model
    _path = State(initialValue: initialPath)
  }

  var body: some View {
    NavigationStack(path: $path) {
      Group {
        if env.triage != nil {
          LibraryBrowser(model: model, backTitle: "Library")
        } else {
          legacyLibrary
        }
      }
      .toolbar(.hidden, for: .navigationBar)
      .navigationDestination(for: StudioRoute.self) { route in
        route.destination(env: env)
      }
    }
  }

  private var legacyLibrary: some View {
    VStack(spacing: 0) {
      StudioHeader(title: "Library", workspace: env.workspaceLabel, onWorkspace: env.showWorkspaces) {
        FilterMenu(format: $model.format) { Task { await model.search() } }
      } bottom: {
        SearchField(text: $model.query, prompt: "Search artifacts and folders",
                    onSubmit: { Task { await model.search() } })
      }
      content
      StudioTabBar()
    }
    .background(OA.bg.ignoresSafeArea())
    .task { if model.state == .idle { await model.load() } }
  }

  @ViewBuilder private var content: some View {
    switch model.state {
    case .idle, .loading:
      ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
    case .failed(let message) where model.recent.isEmpty && model.folders.isEmpty:
      ScrollView {
        StateMessage(
          systemImage: "wifi.exclamationmark", title: "Couldn't load your library", message: message,
          tint: OA.danger, tintSoft: OA.dangerSoft, retry: { Task { await model.load() } }
        )
      }
    default:
      ScrollView {
        VStack(alignment: .leading, spacing: 11) {
          if !model.visibleFolders.isEmpty {
            SectionLabel(text: "Folders")
            FolderStrip(folders: model.visibleFolders)
          }
          HStack {
            SectionLabel(text: model.query.isEmpty ? "Recent" : "Results")
            Spacer()
            SortMenu(order: model.sort, select: model.sort(by:))
          }
          if model.recent.isEmpty {
            Text(model.query.isEmpty ? "No artifacts yet." : "No artifacts match \u{201C}\(model.query)\u{201D}.")
              .font(.oa(13.5))
              .foregroundStyle(OA.text2)
              .padding(.top, 8)
          } else {
            ArtifactGrid(items: model.recent, backTitle: "Library", cursor: model.nextCursor, more: model.loadMore)
          }
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
        .padding(.bottom, 18)
      }
      .refreshable { await model.load() }
    }
  }
}

/// A folder's direct children. Each stack entry owns its filters and scroll position.
struct FolderView: View {
  @State var model: FolderModel
  let backTitle: String
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(spacing: 0) {
      navigation
      HStack(spacing: 10) {
        SearchField(text: $model.query, prompt: "Search this folder")
        FilterMenu(format: $model.format, inFolder: true)
      }
      .padding(.horizontal, 16)
      .padding(.top, 12)
      .padding(.bottom, 8)
      .disabled(model.state != .loaded)
      ScrollView {
        VStack(alignment: .leading, spacing: 11) {
          switch model.state {
          case .idle, .loading:
            message {
              FolderLoadingRing()
              Text("Loading folder")
            }
          case .failed:
            message {
              OAIcon(.folder, size: 15).foregroundStyle(OA.muted)
              Text("Couldn't open this folder").bold().foregroundStyle(OA.text)
              Text("Check your connection and try again.")
              Button("Try again") { Task { await model.load() } }.buttonStyle(OAButtonStyle(size: .small))
            }
          case .loaded:
            children
          }
        }
        .padding(.horizontal, 16)
        .padding(.top, 10)
        .padding(.bottom, 18)
      }
      .refreshable { await model.load() }
      StudioTabBar()
    }
    .background(OA.bg.ignoresSafeArea())
    .toolbar(.hidden, for: .navigationBar)
    .task {
      guard model.state == .idle else { return }
      if LaunchOptions.demoMode && model.folder.id == "f-oa" && !model.isFiltering {
        switch LaunchOptions.demoScreen {
        case "folder-loading": return
        case "folder-search": model.query = "poll"
        case "folder-none": model.query = "budget"
        case "folder-filtered": model.format = "html"
        default: break
        }
      }
      await model.load()
    }
  }

  private var navigation: some View {
    GeometryReader { proxy in
      let width = max(0, proxy.size.width - 40)
      let side = width / (backTitle == "Library" ? 3.8 : 3)
      HStack(spacing: 8) {
        Button { dismiss() } label: {
          ViewThatFits(in: .horizontal) {
            Text("‹ " + backTitle).fixedSize()
            Text("‹")
          }
          .oaText(13, 550)
          .foregroundStyle(OA.accentFg)
          .frame(width: side, height: 44, alignment: .leading)
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Back to " + backTitle)
        Text(model.folder.name).oaText(14, 700).foregroundStyle(OA.text)
          .lineLimit(1).frame(width: width - 2 * side)
          .accessibilityAddTraits(.isHeader)
          .contextMenu { Text(model.folder.name) }
      }
      .padding(.horizontal, 12)
    }
    .frame(height: 44)
    .background(OA.chrome, ignoresSafeAreaEdges: [])
    .overlay(alignment: .bottom) { OAHairline() }
  }

  @ViewBuilder private var children: some View {
    let folders = model.visibleFolders
    let items = model.visibleItems
    if !folders.isEmpty {
      SectionLabel(text: "Folders")
      FolderStrip(folders: folders, parent: model.folder.name)
    }
    if !items.isEmpty {
      HStack {
        SectionLabel(text: model.searchTerm.isEmpty ? "Pages" : "Results")
        Spacer()
        SortMenu(order: model.sort, select: model.sort(by:))
      }
      ArtifactGrid(items: items, backTitle: model.folder.name, cursor: model.nextCursor,
                   more: model.loadMore, inFolder: true)
    } else if let cursor = model.nextCursor {
      // A filter can hide the grid's last cell, which normally requests the next page.
      ProgressView().frame(maxWidth: .infinity).task(id: cursor) { await model.loadMore() }
    } else if folders.isEmpty || model.format != nil {
      message {
        if model.isFiltering {
          Text("No matching artifacts").bold().foregroundStyle(OA.text)
          Button("Clear search and filters") { model.clearFilters() }
            .buttonStyle(OAButtonStyle(size: .small))
        } else {
          OAIcon(.folder, size: 32).foregroundStyle(OA.muted)
          Text("No artifacts in this folder yet.")
        }
      }
    }
  }

  private func message<Content: View>(@ViewBuilder content: () -> Content) -> some View {
    VStack(spacing: 10, content: content)
      .oaText(14).foregroundStyle(OA.text2).multilineTextAlignment(.center)
      .frame(maxWidth: .infinity).padding(.top, 94).padding(.bottom, 30)
  }
}

// MARK: - Pieces

struct SortMenu: View {
  let order: ArtifactSort
  let select: @MainActor (ArtifactSort) async -> Void
  var highlighted = false

  var body: some View {
    Menu {
      Picker("Sort by", selection: Binding(get: { order }, set: { choice in
        Task { await select(choice) }
      })) {
        ForEach(ArtifactSort.allCases, id: \.self) { choice in
          Text(choice.rawValue.capitalized).tag(choice)
        }
      }
    } label: {
      if highlighted {
        HStack(spacing: 4) {
          Text(order.rawValue.capitalized)
          Image(systemName: "chevron.down")
        }.font(.caption).foregroundStyle(OA.accentFg).contentShape(OAHitArea())
      } else {
        Text("\(order.rawValue.capitalized) \u{25BE}").oaText(12).foregroundStyle(OA.muted)
      }
    }
    .buttonStyle(.plain)
    .accessibilityLabel("Sort by")
    .accessibilityValue(order.rawValue.capitalized)
    .accessibilityIdentifier("artifact-sort")
  }
}

struct SearchField: View {
  @Binding var text: String
  let prompt: String
  var live = false
  var onFocus: ((Bool) -> Void)? = nil
  var onSubmit: (() -> Void)? = nil
  @FocusState private var editing: Bool

  var body: some View {
    HStack(spacing: 7) {
      Image(systemName: "magnifyingglass").font(.system(size: 14, weight: .medium))
      TextField(prompt, text: $text, prompt: Text(prompt).foregroundStyle(OA.muted))
        .focused($editing)
        .contentShape(OAHitArea(minimum: live ? 44 : 0))
        .onChange(of: editing) { _, focused in onFocus?(focused) }
        .font(.oa(live ? 15 : 14))
        .foregroundStyle(OA.text)
        .submitLabel(.search)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .onSubmit { onSubmit?() }
      if !text.isEmpty && (live || editing || onSubmit != nil) {
        Button {
          text = ""
          onSubmit?()
        } label: {
          Image(systemName: "xmark.circle.fill")
            .contentShape(OAHitArea(minimum: live ? 44 : 0))
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Clear search")
      }
    }
    .foregroundStyle(OA.muted)
    .padding(.horizontal, 10)
    .frame(height: 36)
    .background(OA.fill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .overlay {
      if live && editing { RoundedRectangle(cornerRadius: 10).strokeBorder(OA.accentFg, lineWidth: 1) }
    }
  }
}

/// The zero-row Filter control (#4391): a menu, no filter rows on the page.
struct FilterMenu: View {
  @Binding var format: String?
  var inFolder = false
  var onChange: (() -> Void)? = nil

  var body: some View {
    Menu {
      Picker("Format", selection: $format) {
        ForEach(LibraryModel.formatFilters, id: \.self) { f in
          Text(f.map(Presentation.formatLabel) ?? "All formats").tag(f)
        }
      }
    } label: {
      Text(format.map { "\(Presentation.formatLabel($0)) \u{25BE}" } ?? "Filter \u{25BE}")
        .font(.oa(12, .semibold))
        .foregroundStyle(inFolder && format != nil ? OA.accentFg : OA.text)
        .padding(.horizontal, inFolder ? 10 : 12)
        .frame(height: inFolder ? 30 : 28)
        .background(inFolder && format != nil ? OA.accentSoft : OA.surface,
                    in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(OA.sep, lineWidth: OA.hairline))
    }
    .onChange(of: format) { onChange?() }
    .accessibilityLabel("Filter")
  }
}

struct FolderStrip: View {
  let folders: [Folder]
  var parent = "Library"
  var compact = false
  @Environment(StudioEnvironment.self) private var env
  @State private var summaries = [Folder: FolderContentsSummary]()

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      Group {
        if compact {
          // Fetch child information only for the chips entering the viewport.
          LazyHStack(spacing: 8) { chips }.frame(height: 44)
        } else {
          HStack(spacing: 8) { chips }
        }
      }.padding(.vertical, compact ? -4 : 0).padding(.bottom, 2)
    }
    .scrollClipDisabled()
  }

  private var chips: some View {
    ForEach(Array(folders.enumerated()), id: \.element.id) { index, folder in
      let summary = summaries[folder]
      NavigationLink(value: StudioRoute.folder(folder, backTitle: parent)) {
        HStack(spacing: 7) {
          OAIcon(.folder, size: compact ? 16 : 13)
            .foregroundStyle(compact ? OA.text : (index == 0 ? OA.accent : OA.muted))
          Text(folder.name).oaText(13, 600).lineLimit(1).frame(maxWidth: 216)
          if let count = summary?.fileCount ?? folder.itemCount {
            Text("\(count)").font(.oa(13, .medium)).foregroundStyle(OA.muted)
          }
          if summary?.hasSubfolders == true {
            Image(systemName: "chevron.right").font(.oa(10)).foregroundStyle(OA.muted)
          }
        }
        .font(.oa(13, .semibold))
        .foregroundStyle(OA.text)
        .padding(.horizontal, 11 + OA.hairline)
        .padding(.vertical, compact ? 8 : 8 + OA.hairline)
        .background(OA.surface, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
        .overlay(
          RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(OA.sep, lineWidth: OA.hairline)
        )
        .contentShape(OAHitArea(minimum: compact ? 44 : 0))
      }
      .buttonStyle(.plain)
      .contextMenu { Text(folder.name) }
      .task(id: folder) {
        guard compact, summary == nil, let client = env.triage?.client,
              let first = try? await client.folderChildren(id: folder.id), !Task.isCancelled else { return }
        summaries[folder] = FolderContentsSummary(firstPage: first)
      }
    }
  }
}

private struct FolderLoadingRing: View {
  @Environment(\.accessibilityReduceMotion) private var reduceMotion

  var body: some View {
    TimelineView(.animation(paused: reduceMotion)) { tick in
      let turn = tick.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1)
      Circle().strokeBorder(OA.sep, lineWidth: 3)
        .overlay {
          Circle().inset(by: 1.5).trim(from: 0, to: 0.25)
            .stroke(OA.muted, lineWidth: 3)
            .rotationEffect(.degrees(-135 + (reduceMotion ? 0 : turn * 360)))
        }
    }
    .frame(width: 22, height: 22)
    .accessibilityHidden(true)
  }
}

struct ArtifactGrid: View {
  let items: [ArtifactSummary]
  let backTitle: String
  let cursor: String?
  let more: @MainActor () async -> Void
  var inFolder = false
  var trackPosition = false

  var body: some View {
    if trackPosition { rows.scrollTargetLayout() } else { rows }
  }

  // Use the row offsets as our only scroll IDs. Attaching the leading
  // artifact's ID as well leaves stale accessibility nodes after a sort.
  private var rows: some View {
    LazyVStack(spacing: 10) {
      ForEach(Array(stride(from: 0, to: items.count, by: 2)), id: \.self) { start in
        // Size each row to its tallest title, leaving metadata directly under each title.
        HStack(spacing: 10) {
          ForEach(items[start..<min(start + 2, items.count)]) { item in
            NavigationLink(value: StudioRoute.reader(ReaderTarget(
              artifactId: item.id, title: item.title, version: item.currentVersion, backTitle: backTitle, openSheet: false
            ))) {
              ArtifactCard(item: item, inFolder: inFolder)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("artifact-\(item.id)")
            .contextMenu { Text(item.title) }
            .task(id: item.id == items.last?.id ? cursor : nil) {
              if cursor != nil, item.id == items.last?.id { await more() }
            }
          }
          if start + 1 == items.count { Color.clear.frame(maxWidth: .infinity) }
        }
        .fixedSize(horizontal: false, vertical: true)
      }
    }
  }
}

/// `.mini-art`: thumbnail (82pt) over title and meta.
struct ArtifactCard: View {
  let item: ArtifactSummary
  let inFolder: Bool
  @Environment(StudioEnvironment.self) private var env
  @Environment(\.dynamicTypeSize) private var typeSize
  @State private var entry: LibraryFormat?

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      ZStack(alignment: .topTrailing) {
        ArtifactThumbnail(item: item, loader: env.thumbnailLoader, inFolder: inFolder, triage: env.triage != nil)
          .frame(maxWidth: .infinity)
          .frame(height: 82 - OA.hairline)
          .clipped()
          .background(OA.surface2)
        if item.pinned == true {
          // #3929: a quiet monochrome pin, no highlight border.
          OAIcon(.pin, size: 11)
            .foregroundStyle(OA.muted)
            .padding(9)
            .accessibilityLabel("Pinned")
        }
      }
      Rectangle().fill(OA.sep).frame(height: OA.hairline)
      VStack(alignment: .leading, spacing: 2) {
        if env.triage != nil {
          Text(item.title).triageText(13.5, 700).foregroundStyle(OA.text).lineLimit(typeSize > .large ? nil : 2)
          let time = Presentation.relativeTime(item.updatedAt).replacingOccurrences(of: " ago", with: "")
          Text([entry?.label ?? Presentation.formatLabel(item.format), time].filter { !$0.isEmpty }.joined(separator: " · "))
            .triageText(11.5).foregroundStyle(OA.muted).lineLimit(typeSize > .large ? nil : 1)
            .task(id: item.currentVersion) {
              entry = nil
              if item.format == "code", let client = env.triage?.client {
                entry = try? await client.codeEntryFormat(item)
              }
            }
        } else {
          Text(item.title).oaText(12.5, 650).foregroundStyle(OA.text).lineLimit(inFolder ? 2 : 1)
          Text(Presentation.artifactMeta(item)).oaText(11).foregroundStyle(OA.muted).lineLimit(1)
        }
      }
      .padding(.horizontal, 9)
      .padding(.vertical, 8)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    .padding(OA.hairline)
    .background(OA.surface)
    .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 13, style: .continuous).strokeBorder(OA.sep, lineWidth: OA.hairline))
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
  }
}
#endif
