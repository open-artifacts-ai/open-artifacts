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
      VStack(spacing: 0) {
        StudioHeader(title: "Library", workspace: env.workspaceLabel, onWorkspace: env.showWorkspaces) {
          FilterMenu(format: $model.format) { Task { await model.search() } }
        } bottom: {
          SearchField(text: $model.query, prompt: "Search artifacts and folders") {
            Task { await model.search() }
          }
        }
        content
        StudioTabBar()
      }
      .background(OA.bg.ignoresSafeArea())
      .toolbar(.hidden, for: .navigationBar)
      .navigationDestination(for: StudioRoute.self) { route in
        route.destination(env: env)
      }
    }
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
            Text("Updated \u{25BE}").font(.oa(12)).foregroundStyle(OA.muted)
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

/// A folder's direct children: subfolders, then pages (#4374).
struct FolderView: View {
  @State var model: FolderModel
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    VStack(spacing: 0) {
      ReaderStyleNav(backTitle: "Library", title: model.folder.name, subtitle: nil, onBack: { dismiss() }) {
        Color.clear.frame(width: 28, height: 28)
      }
      Group {
        switch model.state {
        case .idle, .loading:
          ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
        case .failed(let message):
          ScrollView {
            StateMessage(
              systemImage: "folder.badge.questionmark", title: "Couldn't open this folder", message: message,
              tint: OA.danger, tintSoft: OA.dangerSoft, retry: { Task { await model.load() } }
            )
          }
        case .loaded:
          ScrollView {
            VStack(alignment: .leading, spacing: 11) {
              if !model.subfolders.isEmpty {
                SectionLabel(text: "Folders")
                FolderStrip(folders: model.subfolders)
              }
              if !model.items.isEmpty {
                SectionLabel(text: "Pages")
                ArtifactGrid(items: model.items, backTitle: model.folder.name, cursor: model.nextCursor, more: model.loadMore)
              }
              if model.subfolders.isEmpty && model.items.isEmpty {
                StateMessage(
                  systemImage: "folder", title: "This folder is empty",
                  message: "Pages moved here show up in this folder.", tint: OA.muted, tintSoft: OA.fill
                )
              }
            }
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 18)
          }
          .refreshable { await model.load() }
        }
      }
      StudioTabBar()
    }
    .background(OA.bg.ignoresSafeArea())
    .toolbar(.hidden, for: .navigationBar)
    .task { if model.state == .idle { await model.load() } }
  }
}

// MARK: - Pieces

struct SearchField: View {
  @Binding var text: String
  let prompt: String
  let onSubmit: () -> Void

  var body: some View {
    HStack(spacing: 7) {
      Image(systemName: "magnifyingglass").font(.system(size: 14, weight: .medium))
      TextField(prompt, text: $text)
        .font(.oa(14))
        .foregroundStyle(OA.text)
        .submitLabel(.search)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .onSubmit(onSubmit)
      if !text.isEmpty {
        Button {
          text = ""
          onSubmit()
        } label: {
          Image(systemName: "xmark.circle.fill")
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Clear search")
      }
    }
    .foregroundStyle(OA.muted)
    .padding(.horizontal, 10)
    .frame(height: 36)
    .background(OA.fill, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
  }
}

/// The zero-row Filter control (#4391): a menu, no filter rows on the page.
struct FilterMenu: View {
  @Binding var format: String?
  let onChange: () -> Void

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
        .foregroundStyle(OA.text)
        .padding(.horizontal, 12)
        .frame(height: 28)
        .background(OA.surface, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(OA.sep, lineWidth: OA.hairline))
    }
    .onChange(of: format) { onChange() }
    .accessibilityLabel("Filter")
  }
}

struct FolderStrip: View {
  let folders: [Folder]

  var body: some View {
    ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 8) {
        ForEach(Array(folders.enumerated()), id: \.element.id) { index, folder in
          NavigationLink(value: StudioRoute.folder(folder)) {
            HStack(spacing: 7) {
              Image(systemName: "folder")
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(index == 0 ? OA.accent : OA.muted)
              Text(folder.name).lineLimit(1)
              if let count = folder.itemCount {
                Text("\(count)").font(.oa(13, .medium)).foregroundStyle(OA.muted)
              }
            }
            .font(.oa(13, .semibold))
            .foregroundStyle(OA.text)
            .padding(.horizontal, 11)
            .padding(.vertical, 8)
            .background(OA.surface, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay(
              RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(OA.sep, lineWidth: OA.hairline)
            )
          }
          .buttonStyle(.plain)
        }
      }
      .padding(.bottom, 2)
    }
    .scrollClipDisabled()
  }
}

struct ArtifactGrid: View {
  let items: [ArtifactSummary]
  let backTitle: String
  let cursor: String?
  let more: @MainActor () async -> Void

  var body: some View {
    LazyVGrid(columns: [GridItem(.flexible(), spacing: 10), GridItem(.flexible(), spacing: 10)], spacing: 10) {
      ForEach(items) { item in
        NavigationLink(value: StudioRoute.reader(ReaderTarget(
          artifactId: item.id, title: item.title, version: item.currentVersion, backTitle: backTitle, openSheet: false
        ))) {
          ArtifactCard(item: item)
        }
        .buttonStyle(.plain)
        .task(id: item.id == items.last?.id ? cursor : nil) {
          if cursor != nil, item.id == items.last?.id { await more() }
        }
      }
    }
  }
}

/// `.mini-art`: thumbnail (82pt) over title and meta.
struct ArtifactCard: View {
  let item: ArtifactSummary
  @Environment(StudioEnvironment.self) private var env

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      ZStack(alignment: .topTrailing) {
        ArtifactThumbnail(item: item, loader: env.thumbnailLoader)
          .frame(maxWidth: .infinity)
          .frame(height: 82)
          .clipped()
          .background(OA.surface2)
        if item.pinned == true {
          // #3929: a quiet monochrome pin, no highlight border.
          Image(systemName: "pin")
            .font(.system(size: 10, weight: .medium))
            .foregroundStyle(OA.muted)
            .padding(9)
            .accessibilityLabel("Pinned")
        }
      }
      Rectangle().fill(OA.sep).frame(height: OA.hairline)
      VStack(alignment: .leading, spacing: 2) {
        Text(item.title).font(.oa(12.5, .semibold)).foregroundStyle(OA.text).lineLimit(1)
        Text(Presentation.artifactMeta(item)).font(.oa(11)).foregroundStyle(OA.muted).lineLimit(1)
      }
      .padding(.horizontal, 9)
      .padding(.vertical, 8)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .background(OA.surface)
    .clipShape(RoundedRectangle(cornerRadius: 13, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 13, style: .continuous).strokeBorder(OA.sep, lineWidth: OA.hairline))
    .contentShape(Rectangle())
    .accessibilityElement(children: .combine)
  }
}
#endif
