import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
import UIKit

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
  /// The selected tab, shared by the tab roots' `StudioTabBar`.
  var tab: OATab = .inbox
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
}

enum StudioRoute: Hashable {
  case folder(Folder)
  case reader(ReaderTarget)

  @MainActor @ViewBuilder
  func destination(env: StudioEnvironment) -> some View {
    switch self {
    case .folder(let folder):
      FolderView(model: FolderModel(folder: folder, source: env.source))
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
    return model
  }
}

// MARK: - Thumbnails

/// Loads server thumbnails with the workspace token (same origin only) and
/// caches them in memory.
@MainActor
final class ThumbnailLoader {
  private let cache = NSCache<NSURL, UIImage>()
  private let origin: String
  private let token: @Sendable () async -> String?

  init(origin: String, token: @escaping @Sendable () async -> String?) {
    self.origin = origin.lowercased()
    self.token = token
  }

  func resolve(_ raw: String) -> URL? {
    // "//host/x" is protocol-relative (another host), never a path here.
    if raw.hasPrefix("//") { return nil }
    if raw.hasPrefix("/") { return URL(string: origin + raw) }
    guard let url = URL(string: raw), url.scheme == "https" else { return nil }
    return url
  }

  func image(for raw: String) async -> UIImage? {
    guard let url = resolve(raw) else { return nil }
    if let hit = cache.object(forKey: url as NSURL) { return hit }
    var request = URLRequest(url: url)
    // The token goes only to the workspace's own origin (scheme, host and port).
    let sameOrigin = ArtifactWebView.Coordinator.origin(of: url) == origin
    if sameOrigin, let bearer = await token() {
      request.setValue("Bearer \(bearer)", forHTTPHeaderField: "Authorization")
    }
    guard let (data, response) = try? await URLSession.shared.data(for: request),
          (response as? HTTPURLResponse)?.statusCode == 200,
          let image = UIImage(data: data) else { return nil }
    cache.setObject(image, forKey: url as NSURL)
    return image
  }
}

struct ArtifactThumbnail: View {
  let item: ArtifactSummary
  let loader: ThumbnailLoader
  @State private var image: UIImage?

  var body: some View {
    Group {
      if let image {
        Image(uiImage: image).resizable().aspectRatio(contentMode: .fill)
      } else if let raw = item.thumbnailUrl, raw.hasPrefix("demo-thumb://") {
        DemoThumbnail(kind: String(raw.dropFirst("demo-thumb://".count)), item: item)
      } else {
        PlaceholderThumbnail(item: item)
      }
    }
    .task(id: item.thumbnailUrl) {
      guard let raw = item.thumbnailUrl, !raw.hasPrefix("demo-thumb://") else { return }
      image = await loader.image(for: raw)
    }
  }
}

/// No thumbnail yet: the title and description on the card's surface.
struct PlaceholderThumbnail: View {
  let item: ArtifactSummary

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(item.title).font(.oa(10.5, .bold)).foregroundStyle(OA.text).lineLimit(1)
        .padding(.trailing, item.pinned == true ? 14 : 0)
      if let d = item.description, !d.isEmpty {
        Text(d).font(.oa(9)).foregroundStyle(OA.text2).lineLimit(3)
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
        Text(item.title).font(.oa(10.5, .bold)).foregroundStyle(OA.text).lineLimit(1).padding(.trailing, 14)
        Text(item.description ?? "").font(.oa(9)).foregroundStyle(OA.text2).lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
        // The DoR's flex column squeezes these bars under the two-line excerpt.
        Bars(heights: [0.4, 0.6, 0.94], hi: 2, height: 11)
      case "checklist":
        Text("Launch Checklist").font(.oa(10.5, .bold)).foregroundStyle(OA.text)
        Text("\u{2611} Hero visual\n\u{2611} Pricing FAQ\n\u{2610} Smoke check")
          .font(.oa(9)).foregroundStyle(OA.text2).lineSpacing(1)
        Spacer(minLength: 0)
      case "deck":
        Text("QBR Slides (5)").font(.oa(10.5, .bold)).foregroundStyle(OA.text)
        Spacer(minLength: 0)
        Bars(heights: [0.5, 0.82, 0.64, 0.9], hi: 1)
      default:
        HStack {
          Text("ROI Model").font(.oa(10, .bold)).foregroundStyle(OA.text)
          Spacer()
          Text("$48k").font(.oa(10, .bold)).foregroundStyle(OA.accentFg)
        }
        Meter(fraction: 0.72).padding(.top, 4)
        Meter(fraction: 0.48).padding(.top, 2)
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
