import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
import UIKit

/// One account in one workspace. Never reuse results after a workspace switch.
@MainActor
final class NativeTriage {
  let client: APIClient
  let features: StudioFeatures
  let inbox: InboxSearchModel?
  let agents: AgentsModel
  let libraryFormats: [LibraryFormat]
  var folderLocations: [String: LibraryModel.Location] = [:]

  init?(client: APIClient, origin: String, me: MeResponse) {
    let features = StudioFeatures(flags: me.flags)
    guard features.nativeTriage else { return nil }
    self.client = client
    self.features = features
    libraryFormats = features.libraryFormats
    inbox = features.inboxSearch ? InboxSearchModel(
      client: client, account: origin + "|" + me.user.id, badge: me.inbox?.needsYou ?? 0
    ) : nil
    agents = AgentsModel(client: client, features: features)
  }
}

/// What every Slice 3 screen shares: the data source, the active workspace,
/// the tab bar's state, and the thumbnail loader.
@MainActor
@Observable
final class StudioEnvironment {
  let source: any StudioDataSource
  let settingsSource: any SettingsDataSource
  /// The workspace capsule's text: always the host, as the DoR draws it.
  let workspaceLabel: String
  let workspaceOrigin: String
  /// This iPhone's name on the Settings screen ("On for ...").
  let deviceLabel: String
  let thumbnailLoader: ThumbnailLoader
  var triage: NativeTriage?
  var workspace: ReaderWorkspace?
  var libraryRevision = 0
  var confirmation: String?
  private var toastTimer: Timer?

  func confirm(_ text: String) {
    toastTimer?.invalidate()
    confirmation = text
    toastTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: false) { [weak self] _ in
      Task { @MainActor in self?.confirmation = nil }
    }
  }
  /// The selected tab, shared by the tab roots' `StudioTabBar`.
  var tab: OATab = .inbox
  var agentsPath: [StudioRoute] = []
  /// The amber count on the Inbox tab (kept current by `TabShell`).
  var inboxBadge = 0
  /// Opens the workspace switcher; the app root presents it.
  var showWorkspacesAction: () -> Void = {}

  init(
    source: any StudioDataSource & SettingsDataSource, workspaceLabel: String, workspaceOrigin: String,
    deviceLabel: String = UIDevice.current.name, thumbnailLoader: ThumbnailLoader
  ) {
    self.source = source
    self.settingsSource = source
    self.workspaceLabel = workspaceLabel
    self.workspaceOrigin = workspaceOrigin
    self.deviceLabel = deviceLabel
    self.thumbnailLoader = thumbnailLoader
  }

  func showWorkspaces() { showWorkspacesAction() }

  /// A failed machine check in Updates must reach the roster even if a
  /// folder or a page was still open on the Agents tab.
  func showAgentStatus() {
    agentsPath.removeAll()
    tab = .agents
  }

  /// The page's web address, for the share sheet.
  func pageURL(artifactId: String) -> URL? {
    guard let encoded = artifactId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) else { return nil }
    return URL(string: "\(workspaceOrigin)/a/\(encoded)")
  }
}

/// The DoR tab bar as the last row of a tab root (Inbox, Library, Settings,
/// Agents, and a pushed folder). A pushed Reader has none, as drawn. Like
/// the system bar, it stays under the keyboard instead of riding above it.
struct StudioTabBar: View {
  @Environment(StudioEnvironment.self) private var env
  @State private var keyboardUp = false

  var body: some View {
    Group {
      if !keyboardUp {
        OATabBar(active: env.tab, inboxBadge: env.inboxBadge) { env.tab = $0 }
      }
    }
    .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
      keyboardUp = true
    }
    .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
      keyboardUp = false
    }
  }
}

struct ReaderTarget: Hashable {
  let artifactId: String
  let title: String
  let version: Int
  let backTitle: String
  let openSheet: Bool
  var openVoice = false
  /// The page text a voice comment opened here is anchored to.
  var voiceAnchor: String? = nil
  var replyThreadId: String?
  var linkedComment: CommentLink?
}

enum StudioRoute: Hashable {
  case folder(Folder, backTitle: String = "Library")
  case reader(ReaderTarget)

  /// Inbox is the tab root. Folder and Reader are pushed on Library.
  init?(_ destination: WorkspaceNavigation.Destination) {
    switch destination {
    case .inbox: return nil
    case .folder(let folder): self = .folder(folder)
    case .reader(let page, let comment):
      self = .reader(ReaderTarget(
        artifactId: page.id, title: page.title, version: page.currentVersion, backTitle: "Library",
        openSheet: comment != nil, linkedComment: comment
      ))
    }
  }

  @MainActor @ViewBuilder
  func destination(env: StudioEnvironment) -> some View {
    switch self {
    case .folder(let folder, let backTitle):
      if let studio = env.triage {
        LibraryBrowser(model: LibraryModel(source: studio.client, folder: folder,
                                            restoring: studio.folderLocations[folder.id]), backTitle: backTitle)
      } else {
        FolderView(model: FolderModel(folder: folder, source: env.source), backTitle: backTitle)
      }
    case .reader(let t):
      ReaderView(
        model: Self.readerModel(t, source: env.source),
        backTitle: t.backTitle,
        openSheet: t.openSheet,
        openVoice: t.openVoice, replyThreadId: t.replyThreadId
      )
    }
  }

  @MainActor
  private static func readerModel(_ t: ReaderTarget, source: any StudioDataSource) -> ReaderModel {
    let model = ReaderModel(artifactId: t.artifactId, title: t.title, version: t.version, source: source)
    model.voiceAnchor = t.voiceAnchor
    model.linkedComment = t.linkedComment
    return model
  }
}

// MARK: - Thumbnails

/// Each signed-in workspace owns a separate in-memory cache and transport.
@MainActor
final class ThumbnailLoader {
  private let cache = NSCache<NSString, UIImage>()
  private let client: APIClient?

  init(client: APIClient?) {
    self.client = client
  }

  func image(for item: ArtifactSummary) async -> UIImage? {
    guard let client, let url = item.thumbnailUrl else { return nil }
    let key = "\(item.id):\(url)" as NSString
    if let hit = cache.object(forKey: key) { return hit }
    guard let data = try? await client.thumbnail(artifactId: item.id),
          let image = UIImage(data: data), !Task.isCancelled else { return nil }
    cache.setObject(image, forKey: key)
    return image
  }
}

struct ArtifactThumbnail: View {
  let item: ArtifactSummary
  let loader: ThumbnailLoader
  var inFolder = false
  var triage = false
  @State private var image: UIImage?

  var body: some View {
    Group {
      if let image {
        Image(uiImage: image).resizable().aspectRatio(contentMode: .fill)
      } else if LaunchOptions.demoMode, let raw = item.thumbnailUrl, raw.hasPrefix("demo-thumb://") {
        DemoThumbnail(kind: String(raw.dropFirst("demo-thumb://".count)), item: item)
      } else if inFolder && !triage {
        Text(Presentation.formatLabel(item.format)).oaText(12).foregroundStyle(OA.muted)
      } else {
        PlaceholderThumbnail(item: item, triage: triage)
      }
    }
    .task(id: item.thumbnailUrl) {
      image = nil
      let loaded = await loader.image(for: item)
      if !Task.isCancelled { image = loaded }
    }
  }
}

/// No thumbnail yet: the title and description on the card's surface.
struct PlaceholderThumbnail: View {
  let item: ArtifactSummary
  var triage = false

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(item.title).oaText(triage ? 11.5 : 10.5, 700, lineHeight: triage ? 1.25 : OA.lineHeight)
        .foregroundStyle(OA.text).lineLimit(1)
        .padding(.trailing, item.pinned == true ? 14 : 0)
      if triage, item.format == "pdf" {
        Image(systemName: "doc.text").font(.oa(26)).foregroundStyle(OA.danger)
          .frame(maxWidth: .infinity).accessibilityHidden(true)
      } else if let d = item.description, !d.isEmpty {
        Text(d).oaText(triage ? 10 : 9, lineHeight: triage ? 1.25 : OA.lineHeight)
          .foregroundStyle(OA.text2).lineLimit(3)
      }
      Spacer(minLength: 0)
    }
    .padding(9)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
  }
}

/// Demo-mode thumbnails drawn from the DoR's Library cards.
struct DemoThumbnail: View {
  let kind: String
  let item: ArtifactSummary

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      switch kind {
      case "memo":
        Text(item.title).oaText(10.5, 700).foregroundStyle(OA.text).lineLimit(1).padding(.trailing, 14)
        Text(item.description ?? "").oaText(9).foregroundStyle(OA.text2).lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
        // The DoR's flex column squeezes these bars under the two-line excerpt.
        Bars(heights: [0.4, 0.6, 0.94], hi: 2, height: 11)
      case "checklist":
        Text("Launch Checklist").oaText(10.5, 700).foregroundStyle(OA.text)
        Text("\u{2611} Hero visual\n\u{2611} Pricing FAQ\n\u{2610} Smoke check")
          .oaText(9).foregroundStyle(OA.text2)
        Spacer(minLength: 0)
      case "deck":
        Text("QBR Slides (5)").oaText(10.5, 700).foregroundStyle(OA.text)
        Spacer(minLength: 0)
        Bars(heights: [0.5, 0.82, 0.64, 0.9], hi: 1)
      default:
        HStack {
          Text("ROI Model").oaText(10, 700).foregroundStyle(OA.text)
          Spacer()
          Text("$48k").oaText(10, 700).foregroundStyle(OA.accentFg)
        }
        Meter(fraction: 0.72).padding(.top, 8)
        Meter(fraction: 0.48).padding(.top, 6)
        Spacer(minLength: 0)
      }
    }
    .padding(9)
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
  }

  struct Bars: View {
    let heights: [CGFloat]
    let hi: Int
    var height: CGFloat = 30
    var body: some View {
      HStack(alignment: .bottom, spacing: 4) {
        ForEach(heights.indices, id: \.self) { i in
          UnevenRoundedRectangle(topLeadingRadius: 2, topTrailingRadius: 2)
            .fill(i == hi ? OA.accent : OA.accentSoft)
            .frame(height: height * heights[i])
        }
      }
      .frame(height: height, alignment: .bottom)
    }
  }

  struct Meter: View {
    let fraction: CGFloat
    var body: some View {
      GeometryReader { g in
        ZStack(alignment: .leading) {
          Capsule().fill(OA.fill)
          Capsule().fill(OA.accent).frame(width: g.size.width * fraction)
        }
      }
      .frame(height: 5)
    }
  }
}
#endif
