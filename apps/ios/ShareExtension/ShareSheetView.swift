import ImageIO
import SwiftUI
import UIKit
import OpenArtifactsCore

@MainActor
@Observable
final class ShareModel {
  enum Phase: Equatable {
    case loading
    case signedOut
    case reauth(String)
    case nothing
    case ready
    case saving
    case queued(QueuedShare)
    case saved(ShareOutcome)
    case failed(String)
    /// The item itself can't be saved (too large, unreadable).
    case refused(String)
  }

  enum Mode: Hashable { case newArtifact, attach }

  var phase: Phase = .loading
  var item: SharedItem? {
    didSet {
      cachedThumbnail = Self.makeThumbnail(for: item)
    }
  }
  /// Downsampled preview thumbnail (~200px) generated once via ImageIO so
  /// SwiftUI never decodes full-resolution images during view body renders.
  private(set) var cachedThumbnail: UIImage?
  var workspaces: [Workspace] = []
  var choices = ShareDestinations()
  var workspace: Workspace? { choices.workspace }
  var folder: Folder? { choices.folder }
  var target: ArtifactSummary? { choices.target }
  var mode: Mode = .newArtifact
  var note = ""
  var editingDefaults = false
  var defaultDraftFolderId: String? = nil
  var queuedCount = 0
  var queueStatusMessage: String?
  /// The app the item was shared from ("Mail"), when it is really known.
  /// iOS has no public way for a share extension to learn its host app, so
  /// the extension leaves this nil.
  var sourceApp: String?
  /// Opens the saved page in the app. The saved state draws "Open page"
  /// only when this is set; the extension does not set it yet (launching
  /// the app from a share extension has no supported public API).
  var openInApp: ((ShareOutcome) -> Void)?
  /// Opens the main app for sign-in recovery when provided by the host.
  var openApp: (() -> Void)?

  let close: () -> Void
  private let credentials = AppGroup.credentialStore()
  private let store: WorkspaceStore
  private let queue: OfflineShareQueue
  private let captureDefaults: CaptureDefaultsStore
  private var destinationTask: Task<([Folder]?, [ArtifactSummary]?, String?), Never>?
  private var ownerKeysByOrigin: [String: String] = [:]
  private(set) var postingNote = false
  private(set) var noteRetried = false
  private(set) var retryingQueue = false

  init(
    close: @escaping () -> Void,
    queue: OfflineShareQueue = .shared,
    captureDefaults: CaptureDefaultsStore = CaptureDefaultsStore()
  ) {
    self.close = close
    self.queue = queue
    self.captureDefaults = captureDefaults
    store = WorkspaceStore(credentialStore: credentials, persistence: UserDefaultsWorkspaceListPersistence())
  }

  var defaultDraftDirty: Bool {
    defaultDraftFolderId != choices.defaultFolder?.id
  }

  var defaultDraftFolderLabel: String {
    guard let id = defaultDraftFolderId else { return ShareDestinations.unfiledLabel }
    return choices.folders.first(where: { $0.id == id })?.name ?? ShareDestinations.unfiledLabel
  }

  func openCaptureDefaults() {
    defaultDraftFolderId = choices.defaultFolder?.id
    editingDefaults = true
  }

  func cancelCaptureDefaults() {
    editingDefaults = false
  }

  func saveCaptureDefaults() {
    guard let ws = workspace, choices.loaded, !choices.foldersFailed else { return }
    let chosen = defaultDraftFolderId.flatMap { id in
      choices.folders.first(where: { $0.id == id })
    }
    let persisted: CaptureDefaultFolder = chosen.map { .folder($0.id) } ?? .unfiled
    captureDefaults.setDefaultFolder(persisted, forOrigin: ws.address.origin)
    choices.applyDefault(folder: chosen, revision: choices.revision)
    editingDefaults = false
  }

  /// Cancel in-flight destination queries when the Share Extension is dismissed.
  func cancelPendingWork() {
    destinationTask?.cancel()
    destinationTask = nil
  }

  static func displayName(for workspace: Workspace) -> String {
    if let name = workspace.displayName?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
      return name
    }
    return workspace.address.host
  }

  var workspaceDisplayName: String {
    guard let workspace else { return "your workspace" }
    return Self.displayName(for: workspace)
  }

  var destinationFolderLabel: String {
    if choices.foldersFailed { return ShareDestinations.unfiledLabel }
    return choices.selectedFolderLabel
  }

  var targetPageLabel: String {
    target?.title ?? "Selected page"
  }

  var destinationSubtitle: String {
    if mode == .attach {
      return "\(workspaceDisplayName) \u{00B7} \(targetPageLabel)"
    }
    return "\(workspaceDisplayName) \u{00B7} \(destinationFolderLabel)"
  }

  var savedHeading: String {
    if mode == .attach {
      return target.map { "Attached to \($0.title)" } ?? "Attached to page"
    }
    return "Saved to \(destinationFolderLabel)"
  }

  /// Downsample image bytes once via ImageIO (~200px max dimension) to keep
  /// Share Extension memory usage low and avoid decoding inside SwiftUI `body`.
  private static func makeThumbnail(for item: SharedItem?) -> UIImage? {
    guard case .file(let data, let name, _) = item,
          ShareComposer.kindLabel(filename: name) == "Image",
          !data.isEmpty else { return nil }
    let sourceOptions: [CFString: Any] = [kCGImageSourceShouldCache: false]
    guard let source = CGImageSourceCreateWithData(data as CFData, sourceOptions as CFDictionary) else {
      return nil
    }
    let thumbnailOptions: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceShouldCacheImmediately: true,
      kCGImageSourceThumbnailMaxPixelSize: 200,
    ]
    guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbnailOptions as CFDictionary) else {
      return nil
    }
    return UIImage(cgImage: cgImage)
  }

  /// `load` reads the shared item (the extension passes SharedItemLoader).
  func start(load: () async throws -> SharedItem?) async {
    do {
      item = try await load()
    } catch {
      phase = .refused((error as? ShareError)?.errorDescription ?? "This item can't be read.")
      return
    }
    await store.load()
    var signedIn: [Workspace] = []
    var expiredWorkspaceName: String?
    for ws in await store.all {
      guard let credential = try? await credentials.load(for: ws.address.origin) else { continue }
      if credential.webSession?.isValid(for: ws.address) == true {
        signedIn.append(ws)
      } else if expiredWorkspaceName == nil {
        expiredWorkspaceName = Self.displayName(for: ws)
      }
    }
    workspaces = signedIn
    guard item != nil else { phase = .nothing; return }
    if signedIn.isEmpty {
      if let expiredWorkspaceName {
        phase = .reauth(expiredWorkspaceName)
      } else {
        phase = .signedOut
      }
      return
    }
    let active = await store.active
    await pick(signedIn.first { $0.id == active?.id } ?? signedIn[0])
    phase = .ready
  }

  func pick(_ ws: Workspace) async {
    guard phase != .saving, workspaces.contains(ws) else { return }
    if case .saved = phase { return }
    if case .queued = phase { return }
    if case .failed = phase { phase = .ready }
    destinationTask?.cancel()
    queueStatusMessage = nil
    let request = choices.begin(ws)
    let savedDefault = captureDefaults.defaultFolder(forOrigin: ws.address.origin)
    #if DEBUG
    if let fixture {
      choices.finish(request, folders: fixture.folders, pages: fixture.pages, savedDefault: savedDefault)
      return
    }
    #endif
    let api = client(for: ws)
    let task = Task {
      async let folders = try? api.folders(cursor: nil).items
      async let pages = try? api.artifacts(cursor: nil, limit: 25).items
      async let userId = try? api.me().user.id
      return await (folders, pages, userId)
    }
    destinationTask = task
    let queued = await queue.count(forOrigin: ws.address.origin)
    let result = await withTaskCancellationHandler {
      await task.value
    } onCancel: {
      task.cancel()
    }
    guard request == choices.revision else { return }
    destinationTask = nil
    guard !task.isCancelled else { return }
    if let userId = result.2, !userId.isEmpty {
      ownerKeysByOrigin[ws.address.origin] = OfflineShareQueue.ownerKey(origin: ws.address.origin, userId: userId)
    }
    queuedCount = queued
    choices.finish(request, folders: result.0, pages: result.1, savedDefault: savedDefault)
  }

  var destinationFailed: Bool {
    mode == .newArtifact ? choices.foldersFailed : choices.pagesFailed
  }

  func retryDestinations() async {
    guard destinationFailed, let workspace else { return }
    await pick(workspace)
  }

  private var destination: ShareDestination? {
    mode == .newArtifact ? choices.newArtifact : choices.attachment
  }

  /// Save works from ready and again after a failure (retry).
  var canSave: Bool {
    let retryable: Bool
    switch phase {
    case .ready, .failed: retryable = true
    default: retryable = false
    }
    return retryable && destination != nil
  }

  var saveTitle: String {
    mode == .attach ? "Attach" : "Save"
  }

  var saveAccessibilityLabel: String {
    if mode == .attach { return target.map { "Attach to \($0.title)" } ?? "Attach to page" }
    if choices.foldersFailed { return "Save to Unfiled" }
    return "Save to Open Artifacts"
  }

  func save() async {
    guard let item, let ws = workspace, canSave, let destination else { return }
    #if DEBUG
    if let fixture {
      if fixture.simulateOffline {
        let entry = QueuedShare(
          workspaceOrigin: ws.address.origin,
          workspaceHost: ws.address.host,
          kind: .file,
          displayName: item.displayName,
          detailLabel: item.detail,
          byteCount: 245_760,
          folderId: mode == .attach ? nil : folder?.id,
          folderName: mode == .attach ? targetPageLabel : destinationFolderLabel,
          attachToArtifactId: mode == .attach ? target?.id : nil,
          note: note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : note,
          fingerprint: "demo-\(item.displayName)"
        )
        phase = .queued(entry)
        return
      }
      phase = .saved(ShareOutcome(artifactId: "a-contract", title: item.displayName, url: ""))
      return
    }
    #endif
    phase = .saving
    queueStatusMessage = nil
    do {
      let outcome = try await ShareService.save(item, to: destination, note: note, using: client(for: ws))
      phase = .saved(outcome)
    } catch APIError.unauthorized {
      phase = .reauth(workspaceDisplayName)
    } catch let error where ShareNetwork.isOffline(error) {
      await enqueueOffline(item: item, workspace: ws, destination: destination)
    } catch let error as ShareError {
      phase = .failed(error.errorDescription ?? "Couldn't save this.")
    } catch {
      phase = .failed("Couldn't save to \(ws.address.host). Check your connection and try again.")
    }
  }

  private func enqueueOffline(item: SharedItem, workspace ws: Workspace, destination: ShareDestination) async {
    do {
      let entry = try await queue.enqueue(
        item,
        workspace: ws.address,
        destination: destination,
        folderName: mode == .attach ? targetPageLabel : destinationFolderLabel,
        note: note,
        ownerKey: ownerKeysByOrigin[ws.address.origin]
      )
      queuedCount = await queue.count(forOrigin: ws.address.origin)
      phase = .queued(entry)
    } catch let error as OfflineShareQueueError {
      phase = .failed(error.errorDescription ?? "You're offline. Your draft is here. Reconnect and try again.")
    } catch {
      phase = .failed("You're offline. Your draft is here. Reconnect and try again.")
    }
  }

  func retryQueued() async {
    guard case .queued(let entry) = phase, let ws = workspace, !retryingQueue else { return }
    #if DEBUG
    if fixture != nil {
      phase = .saved(ShareOutcome(artifactId: "a-contract", title: entry.displayName, url: ""))
      return
    }
    #endif
    retryingQueue = true
    queueStatusMessage = nil
    defer { retryingQueue = false }
    let api = client(for: ws)
    let ownerKey: String?
    if let cached = ownerKeysByOrigin[ws.address.origin] {
      ownerKey = cached
    } else if let me = try? await api.me(), !me.user.id.isEmpty {
      let key = OfflineShareQueue.ownerKey(origin: ws.address.origin, userId: me.user.id)
      ownerKeysByOrigin[ws.address.origin] = key
      ownerKey = key
    } else {
      ownerKey = nil
    }
    let report = await queue.drain(for: ws.address, using: api, ownerKey: ownerKey, includeFailed: true)
    queuedCount = report.remaining
    if report.uploaded.contains(entry.id), let outcome = report.outcomes[entry.id] {
      phase = .saved(outcome)
    } else if report.skippedUnauthorized.contains(entry.id) {
      phase = .reauth(workspaceDisplayName)
    } else if report.removedMismatchedOwner.contains(entry.id) {
      phase = .reauth(workspaceDisplayName)
    } else if let errorMessage = report.failedErrors[entry.id] {
      queueStatusMessage = errorMessage
    } else if report.offlineIds.contains(entry.id) {
      queueStatusMessage = "Still offline. Your capture stays queued on this device."
    } else {
      queueStatusMessage = "Your capture is still queued on this device. Open Open Artifacts to finish uploading."
    }
  }

  /// Remain in the saved state even if the note fails repeatedly. Neither
  /// the upload nor the destination picker can run again in this phase.
  func retryNote() async {
    guard case .saved(let outcome) = phase, outcome.pendingNote != nil,
          !postingNote, let workspace else { return }
    postingNote = true
    defer { postingNote = false }
    do {
      let posted: ShareOutcome
      #if DEBUG
      if fixture != nil {
        posted = ShareOutcome(artifactId: outcome.artifactId, title: outcome.title, url: outcome.url)
      } else {
        posted = try await outcome.retryNote(using: client(for: workspace))
      }
      #else
      posted = try await outcome.retryNote(using: client(for: workspace))
      #endif
      note = ""
      noteRetried = true
      phase = .saved(posted)
    } catch {
      // Keep the original text, target and retry action.
      phase = .saved(outcome)
    }
  }

  private func client(for ws: Workspace) -> APIClient {
    APIClient(workspace: ws.address, credentialStore: credentials)
  }

  #if DEBUG
  /// Small valid PNG bytes for simulator screenshots so the screenshot preview
  /// renders a real image thumbnail instead of a zero-filled buffer.
  private static func sampleScreenshotPNG() -> Data {
    let size = CGSize(width: 112, height: 96)
    let renderer = UIGraphicsImageRenderer(size: size)
    return renderer.pngData { ctx in
      UIColor(hex: 0xE7EDFC).setFill()
      ctx.fill(CGRect(origin: .zero, size: size))
      UIColor(hex: 0xFFFFFF).setFill()
      let card = UIBezierPath(roundedRect: CGRect(x: 10, y: 14, width: 92, height: 68), cornerRadius: 8)
      card.fill()
      UIColor(hex: 0x2350D0).setFill()
      UIBezierPath(roundedRect: CGRect(x: 18, y: 24, width: 42, height: 8), cornerRadius: 4).fill()
      UIColor(hex: 0xCBD1DA).setFill()
      UIBezierPath(roundedRect: CGRect(x: 18, y: 40, width: 72, height: 6), cornerRadius: 3).fill()
      UIBezierPath(roundedRect: CGRect(x: 18, y: 52, width: 58, height: 6), cornerRadius: 3).fill()
      UIBezierPath(roundedRect: CGRect(x: 18, y: 64, width: 44, height: 6), cornerRadius: 3).fill()
    }
  }

  /// The DoR's share states, for simulator screenshots (the extension itself
  /// can't be driven from a script).
  private struct DemoFixture {
    let folders: [Folder]?
    let pages: [ArtifactSummary]?
    let simulateOffline: Bool
  }
  private var fixture: DemoFixture?

  static func demo(
    _ screen: String, close: @escaping () -> Void, openInApp: ((ShareOutcome) -> Void)? = nil
  ) -> ShareModel {
    let m = ShareModel(close: close)
    let ws = Workspace(address: try! WorkspaceAddress(raw: "https://acme.open-artifacts.app"), displayName: "Studio")
    m.workspaces = [ws]
    let request = m.choices.begin(ws)
    m.openInApp = openInApp
    m.openApp = nil

    let captures = Folder(id: "f-captures", name: "Captures", createdAt: "", updatedAt: "", itemCount: 12)
    let research = Folder(id: "f-research", name: "Research notes", parentId: "f-captures", createdAt: "", updatedAt: "", itemCount: 3)
    let board = Folder(id: "f-q4", name: "Q4 Board", createdAt: "", updatedAt: "", itemCount: 6)
    let memo = ArtifactSummary(
      id: "a-q4-memo", title: "Q4 Board Memo", format: "doc", owner: ArtifactOwner(id: "u-leo", name: "Leo"),
      currentVersion: 4, createdAt: "", updatedAt: ""
    )

    switch screen {
    case "share-screenshot":
      m.item = .file(data: sampleScreenshotPNG(), filename: "Launch-board.png", contentType: "image/png")
    case "share-pdf", "share-dest-error", "share-note-error", "share-save-error", "share-saved", "share-queued",
         "share-attach", "share-attach-saving", "share-attach-saved", "share-attach-queued":
      m.item = .file(data: Data(count: 245_760), filename: "Launch brief.pdf", contentType: "application/pdf")
    case "share-selection":
      m.item = .url(
        URL(string: "https://example.org/field-notes")!,
        title: "A quieter way to launch",
        excerpt: "Invite a smaller group first and review feedback every Friday."
      )
    default:
      m.item = .url(URL(string: "https://example.org/field-notes")!, title: "A quieter way to launch")
    }

    let failed = screen == "share-dest-error"
    let offlineSave = screen == "share-offline-save"
    let savedDefault = m.captureDefaults.defaultFolder(forOrigin: ws.address.origin)
    m.fixture = DemoFixture(
      folders: [captures, research, board],
      pages: [memo],
      simulateOffline: offlineSave
    )
    m.choices.finish(
      request,
      folders: failed ? nil : [captures, research, board],
      pages: failed ? nil : [memo],
      savedDefault: savedDefault
    )

    switch screen {
    case "share-attach":
      m.mode = .attach
      m.choices.select(page: memo, revision: request)
      m.phase = .ready
    case "share-attach-saving":
      m.mode = .attach
      m.choices.select(page: memo, revision: request)
      m.phase = .saving
    case "share-attach-saved":
      m.mode = .attach
      m.choices.select(page: memo, revision: request)
      m.phase = .saved(ShareOutcome(artifactId: "a-contract", title: "Launch brief.pdf", url: ""))
    case "share-attach-queued":
      m.mode = .attach
      m.choices.select(page: memo, revision: request)
      let entry = QueuedShare(
        workspaceOrigin: ws.address.origin,
        workspaceHost: ws.address.host,
        kind: .file,
        displayName: "Launch brief.pdf",
        detailLabel: "PDF Document · 240 KB",
        byteCount: 245_760,
        folderId: nil,
        folderName: memo.title,
        attachToArtifactId: memo.id,
        fingerprint: "demo-attach-queued"
      )
      m.phase = .queued(entry)
    case "share-nested-folder":
      m.choices.select(folder: research, revision: request)
      m.phase = .ready
    case "share-note-error":
      m.note = "@Product summarize key renewal terms"
      m.phase = .saved(ShareOutcome(
        artifactId: "a-contract", title: "Launch brief.pdf", url: "",
        pendingNote: .init(targetId: "a-contract", text: m.note)
      ))
    case "share-save-error":
      m.phase = .failed("Couldn't save to acme.open-artifacts.app. Check your connection and try again.")
    case "share-saved":
      m.phase = .saved(ShareOutcome(artifactId: "a-contract", title: "Launch brief.pdf", url: ""))
    case "share-queued":
      let entry = QueuedShare(
        workspaceOrigin: ws.address.origin,
        workspaceHost: ws.address.host,
        kind: .file,
        displayName: "Launch brief.pdf",
        detailLabel: "PDF Document · 240 KB",
        byteCount: 245_760,
        folderId: captures.id,
        folderName: captures.name,
        fingerprint: "demo-queued"
      )
      m.phase = .queued(entry)
    case "share-signed-out":
      m.workspaces = []
      m.phase = .signedOut
    case "share-reauth":
      m.workspaces = []
      m.phase = .reauth("Studio")
    default:
      m.phase = .ready
    }
    return m
  }
  #endif
}

/// Share Extension sheet matching the approved Capture DoR (W8eHSutmuhEdyLae v7#ios)
/// with Design's approved tall-sheet fallback (#5990#issuecomment-8095242873, #6010):
/// native grabber, Cancel / Open Artifacts / Save header, shared item preview card,
/// Workspace + Folder destination card defaulting to `Captures` with `Only me` private
/// badge and inline `Edit defaults`, offline queue state, auth-missing recovery,
/// top-aligned content inside the tall system sheet, and shared App Group appearance parity.
struct ShareSheetView: View {
  @Bindable var model: ShareModel
  @Environment(\.colorSchemeContrast) private var contrast
  @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

  private var borderColor: Color { OA.dividerColor(for: contrast) }
  private var borderWidth: CGFloat { OA.dividerWidth(for: contrast) }
  private var sheetBackground: Color { reduceTransparency ? OA.surface : OA.bg }
  private var cardBackground: Color { OA.surface }

  var body: some View {
    VStack(spacing: 0) {
      grabber
      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          content
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
        .padding(.bottom, 20)
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      .scrollBounceBehavior(.basedOnSize)
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
    .background(sheetBackground.ignoresSafeArea())
    .oaAnimation(.snappy(duration: 0.2), value: model.phase)
    .oaAnimation(.snappy(duration: 0.2), value: model.mode)
    .oaAnimation(.snappy(duration: 0.2), value: model.editingDefaults)
  }

  private var grabber: some View {
    Capsule()
      .fill(OA.muted.opacity(0.4))
      .frame(width: 36, height: 5)
      .padding(.top, 8)
      .padding(.bottom, 4)
      .accessibilityHidden(true)
  }

  @ViewBuilder private var content: some View {
    switch model.phase {
    case .loading:
      header(title: "Open Artifacts", trailing: .cancel)
      ProgressView("Loading shared item\u{2026}")
        .frame(maxWidth: .infinity)
        .padding(.vertical, 36)
    case .signedOut:
      authRecovery(
        title: "Sign in to save",
        message: "Open the app and sign in to a workspace, then share again."
      )
    case .reauth(let workspaceName):
      authRecovery(
        title: "Sign in again",
        message: "Open the app and sign in to \(workspaceName). Then share the item again."
      )
    case .nothing:
      header(title: "Open Artifacts", trailing: .cancel)
      StateMessage(
        systemImage: "questionmark.square.dashed",
        title: "Nothing to save",
        message: "Share a link, text, a photo, a PDF, or a Markdown or HTML file.",
        tint: OA.muted,
        tintSoft: OA.fill,
        topPadding: 18
      )
      .padding(.bottom, 12)
    case .refused(let message):
      header(title: "Can't save this", trailing: .cancel)
      StateMessage(
        systemImage: "exclamationmark.triangle",
        title: "Can't save this",
        message: message,
        tint: OA.danger,
        tintSoft: OA.dangerSoft,
        topPadding: 18
      )
      .padding(.bottom, 12)
    case .saving:
      savingView
    case .queued(let entry):
      queuedView(entry)
    case .saved(let outcome):
      if outcome.pendingNote != nil || model.noteRetried {
        noteRecovery(outcome)
      } else {
        savedView(outcome)
      }
    case .ready, .failed:
      if model.editingDefaults {
        captureDestinationsView
      } else {
        form
      }
    }
  }

  // MARK: - Header

  private enum HeaderTrailing {
    case cancel
    case done
    case save
  }

  @ViewBuilder
  private func header(title: String, icon: String? = nil, trailing: HeaderTrailing) -> some View {
    HStack(spacing: 10) {
      if trailing == .save {
        Button("Cancel", action: model.close)
          .font(.oa(15, .medium))
          .foregroundStyle(OA.muted)
          .frame(minWidth: 44, minHeight: 44, alignment: .leading)
          .contentShape(Rectangle())
          .disabled(model.phase == .saving || model.postingNote)
          .accessibilityIdentifier("share-cancel")
        Spacer(minLength: 4)
        Text(title)
          .font(.oa(15.5, .bold))
          .foregroundStyle(OA.text)
          .lineLimit(1)
          .accessibilityAddTraits(.isHeader)
        Spacer(minLength: 4)
        Button {
          Task { await model.save() }
        } label: {
          Text(model.saveTitle)
            .font(.oa(14, .semibold))
            .foregroundStyle(OA.appleFg)
            .padding(.horizontal, 16)
            .frame(minHeight: 32)
            .background(OA.appleBg, in: Capsule())
            .opacity(model.canSave ? 1 : 0.45)
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .disabled(!model.canSave)
        .accessibilityLabel(model.saveAccessibilityLabel)
        .accessibilityIdentifier("share-save")
      } else {
        if let icon {
          Image(systemName: icon)
            .font(.system(size: 16, weight: .semibold))
            .foregroundStyle(OA.accentFg)
            .frame(width: 34, height: 34)
            .background(OA.accentSoft, in: RoundedRectangle(cornerRadius: 10, style: .circular))
            .accessibilityHidden(true)
        }
        Text(title)
          .font(.oa(17, .bold))
          .foregroundStyle(OA.text)
          .lineLimit(2)
          .fixedSize(horizontal: false, vertical: true)
          .accessibilityAddTraits(.isHeader)
        Spacer(minLength: 8)
        let label = trailing == .done ? "Done" : "Cancel"
        Button(label, action: model.close)
          .font(.oa(15, .medium))
          .foregroundStyle(OA.muted)
          .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
          .contentShape(Rectangle())
          .disabled(model.phase == .saving || model.postingNote)
          .accessibilityIdentifier(trailing == .done ? "share-done" : "share-cancel")
      }
    }
    .frame(minHeight: 44)
    .debugShareHeaderProbe()
  }

  // MARK: - Form (Ready / Failed)

  @ViewBuilder private var form: some View {
    let revision = model.choices.revision

    header(title: "Open Artifacts", trailing: .save)

    if let item = model.item {
      ItemCard(item: item, thumbnail: model.cachedThumbnail, source: model.sourceApp)
    }

    if model.queuedCount > 0 {
      HStack(spacing: 6) {
        Image(systemName: "arrow.triangle.2.circlepath")
          .font(.caption.weight(.semibold))
          .accessibilityHidden(true)
        Text("\(model.queuedCount) \(model.queuedCount == 1 ? "capture" : "captures") queued on this device")
          .font(.caption.weight(.medium))
      }
      .foregroundStyle(OA.accentFg)
      .padding(.horizontal, 10)
      .padding(.vertical, 6)
      .background(OA.accentSoft, in: Capsule())
      .accessibilityIdentifier("share-queue-badge")
    }

    VStack(alignment: .leading, spacing: 0) {
      ShareRow(label: "Workspace") {
        Menu {
          ForEach(model.workspaces) { ws in
            Button {
              Task { await model.pick(ws) }
            } label: {
              let name = ShareModel.displayName(for: ws)
              if ws.id == model.workspace?.id {
                Label(name, systemImage: "checkmark")
              } else {
                Text(name)
              }
            }
          }
        } label: {
          RowValue(text: model.workspaceDisplayName)
        }
        .accessibilityIdentifier("share-workspace-picker")
      }

      OAHairline()
        .padding(.horizontal, 14)

      if model.mode == .attach {
        VStack(alignment: .leading, spacing: 4) {
          HStack {
            Text("Target page")
              .font(.oa(14, .semibold))
              .foregroundStyle(OA.text)
            Spacer()
            if model.target != nil {
              AccessBadge(text: "Inherits page access", privateOnly: false)
            }
          }
          if model.choices.pagesFailed || model.choices.pages.isEmpty {
            Text("Choose a page")
              .font(.subheadline.weight(.medium))
              .foregroundStyle(OA.muted)
              .frame(minHeight: 36, alignment: .leading)
          } else {
            Menu {
              ForEach(model.choices.pages) { page in
                Button {
                  model.choices.select(page: page, revision: revision)
                } label: {
                  if page.id == model.target?.id {
                    Label(page.title, systemImage: "checkmark")
                  } else {
                    Text(page.title)
                  }
                }
              }
            } label: {
              HStack {
                Text(model.target?.title ?? "Choose a page")
                  .font(.oa(16, .regular))
                  .foregroundStyle(OA.accentFg)
                  .lineLimit(1)
                  .truncationMode(.tail)
                Spacer(minLength: 8)
                Image(systemName: "chevron.down")
                  .font(.caption.weight(.semibold))
                  .foregroundStyle(OA.muted)
                  .accessibilityHidden(true)
              }
              .frame(minHeight: 40)
              .contentShape(Rectangle())
            }
            .accessibilityIdentifier("share-target-page")
          }
          destinationFooterRow
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
      } else {
        VStack(alignment: .leading, spacing: 6) {
          HStack(spacing: 8) {
            Text("Folder")
              .font(.oa(14, .semibold))
              .foregroundStyle(OA.text)
            Spacer()
            AccessBadge(text: "Only me", privateOnly: true)
          }

          if model.choices.foldersFailed {
            Text("Unfiled (folders unavailable)")
              .font(.oa(15, .medium))
              .foregroundStyle(OA.muted)
              .lineLimit(1)
              .truncationMode(.tail)
              .frame(minHeight: 36, alignment: .leading)
          } else {
            Menu {
              Button {
                model.choices.select(folder: nil, revision: revision)
              } label: {
                if model.folder == nil {
                  Label(ShareDestinations.unfiledLabel, systemImage: "checkmark")
                } else {
                  Text(ShareDestinations.unfiledLabel)
                }
              }
              Divider()
              ForEach(model.choices.folderOptions) { option in
                Button {
                  model.choices.select(folder: option.folder, revision: revision)
                } label: {
                  let prefix = String(repeating: "  ", count: min(option.depth, 4))
                  let labelText = option.depth > 0 ? "\(prefix)\(option.folder.name)" : option.folder.name
                  if option.folder.id == model.folder?.id {
                    Label(labelText, systemImage: "checkmark")
                  } else {
                    Text(labelText)
                  }
                }
              }
              Divider()
              Button {
                model.mode = .attach
              } label: {
                Label("Attach to page", systemImage: "paperclip")
              }
            } label: {
              HStack {
                Text(model.choices.selectedFolderLabel)
                  .font(.oa(16, .regular))
                  .foregroundStyle(OA.text)
                  .lineLimit(1)
                  .truncationMode(.tail)
                Spacer(minLength: 8)
                Image(systemName: "chevron.down")
                  .font(.caption.weight(.semibold))
                  .foregroundStyle(OA.muted)
                  .accessibilityHidden(true)
              }
              .frame(minHeight: 40)
              .contentShape(Rectangle())
            }
            .disabled(!model.choices.loaded)
            .accessibilityLabel(model.choices.selectedFolderLabel)
            .accessibilityIdentifier("share-folder-picker")

            if let pathLabel = model.choices.selectedFolderPathLabel,
               pathLabel != model.choices.selectedFolderLabel {
              Text(pathLabel)
                .font(.caption)
                .foregroundStyle(OA.muted)
                .lineLimit(2)
                .accessibilityIdentifier("share-folder-trail")
            }
          }

          destinationFooterRow
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
      }
    }
    .background(cardBackground, in: RoundedRectangle(cornerRadius: 15, style: .circular))
    .overlay(
      RoundedRectangle(cornerRadius: 15, style: .circular)
        .strokeBorder(borderColor, lineWidth: borderWidth)
    )

    optionalNoteField

    if model.destinationFailed, let workspace = model.workspace {
      HStack(spacing: 10) {
        let kind = model.mode == .attach ? "pages" : "folders"
        Image(systemName: "exclamationmark.triangle.fill")
          .font(.subheadline)
          .foregroundStyle(OA.danger)
          .accessibilityHidden(true)
        Text("Couldn't load \(kind) from \(workspace.address.host).")
          .font(.footnote)
          .foregroundStyle(OA.danger)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
        Button("Retry") { Task { await model.retryDestinations() } }
          .buttonStyle(OAButtonStyle(size: .retry, hPadding: 10, minimumHitSize: 44))
      }
      .padding(.vertical, 10)
      .padding(.horizontal, 12)
      .background(OA.dangerSoft, in: RoundedRectangle(cornerRadius: 12, style: .circular))
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .circular)
          .strokeBorder(OA.danger.opacity(contrast == .increased ? 0.6 : 0.25), lineWidth: borderWidth)
      )
    }

    if case .failed(let message) = model.phase {
      HStack(alignment: .top, spacing: 10) {
        Image(systemName: "exclamationmark.triangle.fill")
          .font(.subheadline)
          .foregroundStyle(OA.danger)
          .padding(.top, 1)
          .accessibilityHidden(true)
        Text(message)
          .font(.footnote)
          .foregroundStyle(OA.danger)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
      .padding(.vertical, 10)
      .padding(.horizontal, 12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(OA.dangerSoft, in: RoundedRectangle(cornerRadius: 12, style: .circular))
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .circular)
          .strokeBorder(OA.danger.opacity(contrast == .increased ? 0.6 : 0.25), lineWidth: borderWidth)
      )
      .accessibilityIdentifier("share-error-banner")
    }

    privacyFooter
  }

  private var destinationFooterLabel: String {
    if model.mode == .attach { return "Attach to page" }
    if model.choices.foldersFailed { return ShareDestinations.unfiledLabel }
    return model.choices.isDefaultFolderSelected ? "Default folder" : "This capture only"
  }

  private var optionalNoteField: some View {
    let prompt = "Optional note (e.g. @Product summarize terms)"
    return TextField(prompt, text: $model.note, prompt: OA.prompt(prompt), axis: .vertical)
      .lineLimit(1...4)
      .font(.subheadline)
      .foregroundStyle(OA.text)
      .tint(OA.accent)
      .padding(.horizontal, 12)
      .padding(.vertical, 10)
      .frame(minHeight: 44)
      .background(cardBackground, in: RoundedRectangle(cornerRadius: 12, style: .circular))
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .circular)
          .strokeBorder(borderColor, lineWidth: borderWidth)
      )
      .accessibilityIdentifier("share-note-field")
  }

  private var destinationFooterRow: some View {
    HStack(spacing: 8) {
      Text(destinationFooterLabel)
        .font(.caption)
        .foregroundStyle(OA.muted)
      if model.mode == .newArtifact && model.choices.foldersFailed {
        Button("Attach to page") {
          model.mode = .attach
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(OA.accentFg)
        .buttonStyle(.plain)
        .accessibilityIdentifier("share-mode-attach")
      }
      Spacer(minLength: 8)
      if model.mode == .attach {
        Button {
          model.mode = .newArtifact
        } label: {
          Text("New artifact")
            .font(.caption.weight(.medium))
            .foregroundStyle(OA.accentFg)
            .contentShape(OAHitArea())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("share-mode-new")
      } else {
        Button {
          model.openCaptureDefaults()
        } label: {
          Text("Edit defaults")
            .font(.caption.weight(.medium))
            .foregroundStyle(OA.accentFg)
            .contentShape(OAHitArea())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("share-edit-defaults")
      }
    }
    .padding(.top, 6)
  }

  /// Capture v7 (`W8eHSutmuhEdyLae` v7) "Capture destinations" defaults editor:
  /// changes persist across future shares via `CaptureDefaultsStore`, whereas
  /// picking a folder in the main share sheet only overrides the current capture.
  @ViewBuilder private var captureDestinationsView: some View {
    HStack(spacing: 10) {
      Button("Back") {
        model.cancelCaptureDefaults()
      }
      .font(.oa(15, .medium))
      .foregroundStyle(OA.muted)
      .frame(minWidth: 44, minHeight: 44, alignment: .leading)
      .contentShape(Rectangle())
      .accessibilityIdentifier("share-defaults-back")
      Spacer(minLength: 4)
      Text("Capture destinations")
        .font(.oa(15.5, .bold))
        .foregroundStyle(OA.text)
        .lineLimit(1)
        .accessibilityAddTraits(.isHeader)
      Spacer(minLength: 4)
      AccessBadge(text: "Only me", privateOnly: true)
    }
    .frame(minHeight: 44)

    Text("Existing captures stay where they are.")
      .font(.footnote)
      .foregroundStyle(OA.muted)
      .padding(.horizontal, 2)

    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 10) {
        Image(systemName: "folder")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(OA.accentFg)
          .frame(width: 28, height: 28)
          .background(OA.accentSoft, in: RoundedRectangle(cornerRadius: 8, style: .circular))
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 2) {
          Text("Default folder")
            .font(.oa(14, .semibold))
            .foregroundStyle(OA.text)
          Text("For new captures")
            .font(.caption)
            .foregroundStyle(OA.muted)
        }
        Spacer(minLength: 8)
        if model.choices.foldersFailed {
          Text("Unavailable")
            .font(.oa(14, .medium))
            .foregroundStyle(OA.muted)
        } else {
          Menu {
            Button {
              model.defaultDraftFolderId = nil
            } label: {
              if model.defaultDraftFolderId == nil {
                Label(ShareDestinations.unfiledLabel, systemImage: "checkmark")
              } else {
                Text(ShareDestinations.unfiledLabel)
              }
            }
            if !model.choices.folderOptions.isEmpty {
              Divider()
              ForEach(model.choices.folderOptions) { option in
                Button {
                  model.defaultDraftFolderId = option.folder.id
                } label: {
                  let prefix = String(repeating: "  ", count: min(option.depth, 4))
                  let labelText = option.depth > 0 ? "\(prefix)\(option.folder.name)" : option.folder.name
                  if option.folder.id == model.defaultDraftFolderId {
                    Label(labelText, systemImage: "checkmark")
                  } else {
                    Text(labelText)
                  }
                }
              }
            }
          } label: {
            HStack(spacing: 5) {
              Text(model.defaultDraftFolderLabel)
                .font(.oa(14, .medium))
                .foregroundStyle(OA.text)
                .lineLimit(1)
              Image(systemName: "chevron.down")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(OA.muted)
                .accessibilityHidden(true)
            }
            .padding(.horizontal, 10)
            .frame(minHeight: 36)
            .background(OA.surface2, in: RoundedRectangle(cornerRadius: 10, style: .circular))
            .overlay(
              RoundedRectangle(cornerRadius: 10, style: .circular)
                .strokeBorder(borderColor, lineWidth: borderWidth)
            )
            .contentShape(OAHitArea())
          }
          .disabled(!model.choices.loaded || model.choices.folders.isEmpty)
          .accessibilityLabel("Default folder, \(model.defaultDraftFolderLabel)")
          .accessibilityIdentifier("share-default-folder-picker")
        }
      }

      if !model.choices.foldersFailed && model.choices.folders.isEmpty {
        Text("No private folders yet. New captures go to the Library root.")
          .font(.caption)
          .foregroundStyle(OA.muted)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(cardBackground, in: RoundedRectangle(cornerRadius: 15, style: .circular))
    .overlay(
      RoundedRectangle(cornerRadius: 15, style: .circular)
        .strokeBorder(borderColor, lineWidth: borderWidth)
    )

    ViewThatFits(in: .horizontal) {
      HStack(spacing: 10) {
        captureDefaultsStatusLabel
          .lineLimit(1)
          .fixedSize(horizontal: true, vertical: false)
        Spacer(minLength: 8)
        captureDefaultsButtons
      }
      VStack(alignment: .leading, spacing: 8) {
        captureDefaultsStatusLabel
        HStack(spacing: 10) {
          Spacer(minLength: 0)
          captureDefaultsButtons
        }
      }
    }
    .padding(.top, 2)
  }

  private var captureDefaultsStatusLabel: some View {
    Text(model.defaultDraftDirty ? "Unsaved changes" : "Only for you")
      .font(.caption)
      .foregroundStyle(OA.muted)
  }

  private var captureDefaultsButtons: some View {
    HStack(spacing: 10) {
      Button {
        model.defaultDraftFolderId = model.choices.defaultFolder?.id
      } label: {
        Text("Reset")
          .lineLimit(1)
          .fixedSize(horizontal: true, vertical: false)
      }
      .buttonStyle(OAButtonStyle(size: .regular, minimumHitSize: 44))
      .disabled(!model.defaultDraftDirty)
      .accessibilityIdentifier("share-defaults-reset")
      Button {
        model.saveCaptureDefaults()
      } label: {
        Text("Save changes")
          .font(.oa(14, .semibold))
          .lineLimit(1)
          .fixedSize(horizontal: true, vertical: false)
          .foregroundStyle(OA.appleFg)
          .padding(.horizontal, 16)
          .frame(minHeight: 36)
          .background(OA.appleBg, in: Capsule())
          .opacity(model.defaultDraftDirty && model.choices.loaded && !model.choices.foldersFailed ? 1 : 0.45)
          .frame(minHeight: 44)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(!model.defaultDraftDirty || !model.choices.loaded || model.choices.foldersFailed)
      .accessibilityIdentifier("share-defaults-save")
    }
  }

  private var privacyFooter: some View {
    HStack(alignment: .top, spacing: 6) {
      Image(systemName: model.mode == .attach ? "person.2" : "lock")
        .font(.caption)
        .padding(.top, 1)
        .accessibilityHidden(true)
      if model.mode == .attach {
        if let target = model.target {
          Text("Inherits access from \(target.title). No AI credits used.")
            .font(.caption)
            .fixedSize(horizontal: false, vertical: true)
        } else {
          Text("Inherits page access. No AI credits used.")
            .font(.caption)
            .fixedSize(horizontal: false, vertical: true)
        }
      } else {
        Text("Private to you. No AI credits used.")
          .font(.caption)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .foregroundStyle(OA.muted)
    .padding(.horizontal, 4)
    .padding(.top, 2)
    .accessibilityIdentifier("share-privacy-footer")
  }

  // MARK: - Saving State

  private var savingView: some View {
    VStack(alignment: .leading, spacing: 14) {
      if model.mode == .attach {
        header(title: "Attaching\u{2026}", icon: "paperclip", trailing: .cancel)
      } else {
        header(title: "Saving privately\u{2026}", icon: "arrow.up.circle", trailing: .cancel)
      }
      VStack(alignment: .leading, spacing: 10) {
        ProgressView()
          .progressViewStyle(.linear)
          .tint(OA.accent)
          .accessibilityLabel("Working")
        if model.mode == .attach {
          Text("\(model.workspaceDisplayName) \u{00B7} \(model.targetPageLabel)")
            .font(.subheadline)
            .foregroundStyle(OA.text2)
          AccessBadge(text: "Inherits page access", privateOnly: false)
        } else {
          Text("\(model.destinationFolderLabel) \u{00B7} Only me")
            .font(.subheadline)
            .foregroundStyle(OA.muted)
        }
      }
      .padding(14)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(cardBackground, in: RoundedRectangle(cornerRadius: 15, style: .circular))
      .overlay(
        RoundedRectangle(cornerRadius: 15, style: .circular)
          .strokeBorder(borderColor, lineWidth: borderWidth)
      )
    }
  }

  // MARK: - Queued Offline State

  private func queuedView(_ entry: QueuedShare) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      header(title: "Queued on this device", icon: "iphone", trailing: .done)

      HStack(spacing: 12) {
        previewBadge(forKind: entry.kind, filename: entry.filename, thumbnail: model.cachedThumbnail)
        VStack(alignment: .leading, spacing: 2) {
          Text(entry.displayName)
            .font(.oa(15, .semibold))
            .foregroundStyle(OA.text)
            .lineLimit(2)
          Text("\(model.workspaceDisplayName) \u{00B7} \(entry.folderName)")
            .font(.caption)
            .foregroundStyle(OA.muted)
            .lineLimit(1)
        }
        Spacer(minLength: 0)
      }
      .padding(12)
      .background(cardBackground, in: RoundedRectangle(cornerRadius: 15, style: .circular))
      .overlay(
        RoundedRectangle(cornerRadius: 15, style: .circular)
          .strokeBorder(borderColor, lineWidth: borderWidth)
      )

      if entry.isAttachment {
        AccessBadge(text: "Inherits page access", privateOnly: false)
          .padding(.horizontal, 2)
      } else {
        AccessBadge(text: "Only me", privateOnly: true)
          .padding(.horizontal, 2)
      }

      Text(model.queueStatusMessage ?? "You can close this sheet. Upload resumes when you reconnect.")
        .font(.footnote)
        .foregroundStyle(OA.muted)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 2)

      HStack {
        Spacer()
        Button {
          Task { await model.retryQueued() }
        } label: {
          Group {
            if model.retryingQueue {
              ProgressView()
                .tint(OA.appleFg)
                .padding(.horizontal, 20)
                .frame(minHeight: 40)
            } else {
              Text("Retry upload")
                .font(.oa(14, .semibold))
                .foregroundStyle(OA.appleFg)
                .padding(.horizontal, 18)
                .frame(minHeight: 40)
            }
          }
          .background(OA.appleBg, in: Capsule())
          .contentShape(OAHitArea())
        }
        .buttonStyle(.plain)
        .disabled(model.retryingQueue)
        .accessibilityIdentifier("share-retry-queued")
      }
      .padding(.top, 4)
    }
  }

  // MARK: - Saved State

  private func savedView(_ outcome: ShareOutcome) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      header(title: model.savedHeading, icon: "checkmark.circle", trailing: .done)

      VStack(alignment: .leading, spacing: 6) {
        if model.mode == .attach {
          let label = model.target.map { "Inherits access from \($0.title)" } ?? "Inherits page access"
          AccessBadge(text: label, privateOnly: false)
        } else {
          AccessBadge(text: "Only me", privateOnly: true)
        }
        Text(model.destinationSubtitle)
          .font(.subheadline)
          .foregroundStyle(OA.text2)
        Text("No AI credits used.")
          .font(.footnote)
          .foregroundStyle(OA.muted)
      }
      .padding(14)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(cardBackground, in: RoundedRectangle(cornerRadius: 15, style: .circular))
      .overlay(
        RoundedRectangle(cornerRadius: 15, style: .circular)
          .strokeBorder(borderColor, lineWidth: borderWidth)
      )

      if let openInApp = model.openInApp {
        HStack {
          Spacer()
          Button {
            openInApp(outcome)
          } label: {
            Text("Open page")
              .font(.oa(14, .semibold))
              .foregroundStyle(OA.appleFg)
              .padding(.horizontal, 18)
              .frame(minHeight: 40)
              .background(OA.appleBg, in: Capsule())
              .contentShape(OAHitArea())
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("share-open-page")
        }
        .padding(.top, 2)
      }
    }
  }

  // MARK: - Auth Recovery State

  private func authRecovery(title: String, message: String) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      header(title: title, icon: "iphone", trailing: .cancel)

      Text(message)
        .font(.subheadline)
        .foregroundStyle(OA.text2)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 2)

      if let openApp = model.openApp {
        HStack {
          Spacer()
          Button(action: openApp) {
            Text("Open app")
              .font(.oa(14, .semibold))
              .foregroundStyle(OA.appleFg)
              .padding(.horizontal, 18)
              .frame(minHeight: 40)
              .background(OA.appleBg, in: Capsule())
              .contentShape(OAHitArea())
          }
          .buttonStyle(.plain)
          .accessibilityIdentifier("share-open-app")
        }
        .padding(.top, 4)
      }
    }
  }

  // MARK: - Note Recovery State (file already uploaded safely)

  private func noteRecovery(_ outcome: ShareOutcome) -> some View {
    VStack(alignment: .leading, spacing: 12) {
      header(
        title: "File saved to \(model.mode == .attach ? model.targetPageLabel : model.destinationFolderLabel)",
        icon: "checkmark.circle",
        trailing: outcome.pendingNote == nil ? .done : .cancel
      )

      let name = Text(model.item?.displayName ?? outcome.title).font(.oaMono(12))
      Text("\(name) uploaded safely.")
        .font(.footnote)
        .foregroundStyle(OA.text2)
        .fixedSize(horizontal: false, vertical: true)

      if let pending = outcome.pendingNote {
        let shape = RoundedRectangle(cornerRadius: 14, style: .circular)
        VStack(alignment: .leading, spacing: 8) {
          Text("Your note wasn't posted")
            .font(.subheadline.weight(.bold))
            .foregroundStyle(OA.amber)
          Text("The file is already saved and won't be uploaded again. Retry posting your note below:")
            .font(.footnote)
            .foregroundStyle(OA.text2)
            .fixedSize(horizontal: false, vertical: true)
          Text(pending.text)
            .font(.subheadline)
            .foregroundStyle(OA.text)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.vertical, 10)
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(cardBackground, in: RoundedRectangle(cornerRadius: 10, style: .circular))
            .overlay(
              RoundedRectangle(cornerRadius: 10, style: .circular)
                .strokeBorder(borderColor, lineWidth: borderWidth)
            )
          HStack(spacing: 8) {
            Button("Retry note") { Task { await model.retryNote() } }
              .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true, minimumHitSize: 44))
              .debugShareBottomActionProbe()
            Button("Skip & Done", action: model.close)
              .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true, minimumHitSize: 44))
          }
          .disabled(model.postingNote)
          .padding(.top, 2)
        }
        .padding(.vertical, 12)
        .padding(.horizontal, 14)
        .background(OA.amberSoft, in: shape)
        .overlay(shape.strokeBorder(OA.amberDot.opacity(contrast == .increased ? 0.65 : 0.34), lineWidth: 1))
      } else {
        Text(model.mode == .attach ? "Note posted to the page." : "Note posted to the new page.")
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(OA.success)
          .padding(.vertical, 11)
          .padding(.horizontal, 12)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(OA.successSoft, in: RoundedRectangle(cornerRadius: 12, style: .circular))
        if let openInApp = model.openInApp {
          HStack {
            Spacer()
            Button("Open page") { openInApp(outcome) }
              .buttonStyle(OAButtonStyle(kind: .apple, size: .regular, minimumHitSize: 44))
          }
        }
      }
    }
  }

  @ViewBuilder
  private func previewBadge(forKind kind: QueuedShare.PayloadKind, filename: String?, thumbnail: UIImage?) -> some View {
    switch kind {
    case .url:
      ItemThumbnailTile(style: .link)
    case .text:
      ItemThumbnailTile(style: .text)
    case .file:
      if let filename {
        switch ShareComposer.kindLabel(filename: filename) {
        case "PDF Document":
          ItemThumbnailTile(style: .pdf)
        case "Image":
          if let thumbnail {
            ItemThumbnailTile(style: .image(thumbnail))
          } else {
            ItemThumbnailTile(style: .photoPlaceholder)
          }
        default:
          ItemThumbnailTile(style: .file)
        }
      } else {
        ItemThumbnailTile(style: .file)
      }
    }
  }
}

private struct AccessBadge: View {
  let text: String
  let privateOnly: Bool

  var body: some View {
    HStack(spacing: 4) {
      Image(systemName: privateOnly ? "lock" : "person.2")
        .font(.system(size: 11, weight: .semibold))
        .accessibilityHidden(true)
      Text(text)
        .font(.oa(12, .medium))
    }
    .foregroundStyle(privateOnly ? OA.success : OA.muted)
    .accessibilityElement(children: .combine)
    .accessibilityAddTraits(.isStaticText)
    .accessibilityIdentifier(privateOnly ? "share-only-me-badge" : "share-inherited-access-badge")
  }
}

private struct ItemCard: View {
  let item: SharedItem
  let thumbnail: UIImage?
  var source: String? = nil
  @Environment(\.colorSchemeContrast) private var contrast

  var body: some View {
    HStack(spacing: 12) {
      ItemThumbnailTile(style: thumbnailStyle)
      VStack(alignment: .leading, spacing: 3) {
        Text(item.displayName)
          .font(.oa(15, .semibold))
          .foregroundStyle(OA.text)
          .lineLimit(2)
          .truncationMode(.middle)
        Text(item.detail(source: source))
          .font(.caption)
          .foregroundStyle(OA.muted)
          .lineLimit(2)
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 12)
    .background(OA.surface, in: RoundedRectangle(cornerRadius: 15, style: .circular))
    .overlay(
      RoundedRectangle(cornerRadius: 15, style: .circular)
        .strokeBorder(OA.dividerColor(for: contrast), lineWidth: OA.dividerWidth(for: contrast))
    )
  }

  private var thumbnailStyle: ItemThumbnailTile.Style {
    switch item {
    case .url:
      return .link
    case .text:
      return .text
    case .file(_, let name, _):
      switch ShareComposer.kindLabel(filename: name) {
      case "PDF Document":
        return .pdf
      case "Image":
        if let thumbnail {
          return .image(thumbnail)
        }
        return .photoPlaceholder
      default:
        return .file
      }
    }
  }
}

private struct ItemThumbnailTile: View {
  enum Style {
    case link
    case text
    case pdf
    case image(UIImage)
    case photoPlaceholder
    case file
  }

  let style: Style
  @Environment(\.colorSchemeContrast) private var contrast

  var body: some View {
    Group {
      switch style {
      case .image(let uiImage):
        Image(uiImage: uiImage)
          .resizable()
          .scaledToFill()
      case .pdf:
        VStack(spacing: 5) {
          Text("PDF")
            .font(.system(size: 11, weight: .bold))
            .foregroundStyle(OA.danger)
          VStack(spacing: 2.5) {
            ForEach(0..<4, id: \.self) { _ in
              Capsule()
                .fill(OA.muted.opacity(0.45))
                .frame(width: 28, height: 2)
            }
          }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(OA.surface2)
      case .link:
        Image(systemName: "arrow.up.right")
          .font(.system(size: 18, weight: .semibold))
          .foregroundStyle(OA.accentFg)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .background(OA.accentSoft)
      case .text:
        Image(systemName: "text.alignleft")
          .font(.system(size: 17, weight: .semibold))
          .foregroundStyle(OA.accentFg)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .background(OA.accentSoft)
      case .photoPlaceholder:
        Image(systemName: "photo")
          .font(.system(size: 17, weight: .semibold))
          .foregroundStyle(OA.accentFg)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .background(OA.accentSoft)
      case .file:
        Image(systemName: "doc.text")
          .font(.system(size: 17, weight: .semibold))
          .foregroundStyle(OA.accentFg)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          .background(OA.accentSoft)
      }
    }
    .frame(width: 56, height: 48)
    .clipShape(RoundedRectangle(cornerRadius: 10, style: .circular))
    .overlay(
      RoundedRectangle(cornerRadius: 10, style: .circular)
        .strokeBorder(OA.dividerColor(for: contrast), lineWidth: OA.dividerWidth(for: contrast))
    )
    .accessibilityHidden(true)
  }
}

private struct ShareRow<Value: View>: View {
  let label: String
  @ViewBuilder var value: Value

  var body: some View {
    HStack(spacing: 10) {
      Text(label)
        .font(.oa(14, .regular))
        .foregroundStyle(OA.text2)
      Spacer(minLength: 8)
      value
    }
    .padding(.horizontal, 14)
    .frame(minHeight: 46)
  }
}

private struct RowValue: View {
  let text: String
  var accent = false

  var body: some View {
    HStack(spacing: 5) {
      Text(text)
        .font(.oa(15, .medium))
        .lineLimit(1)
        .truncationMode(.middle)
      Image(systemName: "chevron.down")
        .font(.caption.weight(.semibold))
        .foregroundStyle(OA.muted)
        .accessibilityHidden(true)
    }
    .foregroundStyle(accent ? OA.accentFg : OA.text)
    .frame(minHeight: 44, alignment: .trailing)
    .contentShape(Rectangle())
  }
}

#if DEBUG
@MainActor
@Observable
final class ShareSheetLayoutProbe {
  @ObservationIgnored var headerFrame: CGRect?
  @ObservationIgnored var bottomActionFrame: CGRect?
}

private struct ShareSheetFrameProbeModifier: ViewModifier {
  let update: @MainActor (ShareSheetLayoutProbe, CGRect) -> Void
  @Environment(ShareSheetLayoutProbe.self) private var probe: ShareSheetLayoutProbe?

  func body(content: Content) -> some View {
    if let probe {
      content.background {
        GeometryReader { geo in
          let rect = geo.frame(in: .global)
          Color.clear
            .onAppear { update(probe, rect) }
            .onChange(of: rect) { _, newRect in update(probe, newRect) }
        }
      }
    } else {
      content
    }
  }
}
#endif

private extension View {
  @ViewBuilder
  func debugShareHeaderProbe() -> some View {
    #if DEBUG
    modifier(ShareSheetFrameProbeModifier { $0.headerFrame = $1 })
    #else
    self
    #endif
  }

  @ViewBuilder
  func debugShareBottomActionProbe() -> some View {
    #if DEBUG
    modifier(ShareSheetFrameProbeModifier { $0.bottomActionFrame = $1 })
    #else
    self
    #endif
  }
}
