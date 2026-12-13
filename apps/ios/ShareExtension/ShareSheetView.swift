import SwiftUI
import OpenArtifactsCore

@MainActor
@Observable
final class ShareModel {
  enum Phase: Equatable {
    case loading
    case signedOut
    case nothing
    case ready
    case saving
    case saved(ShareOutcome)
    case failed(String)
    /// The item itself can't be saved (too large, unreadable).
    case refused(String)
  }

  enum Mode: Hashable { case newArtifact, attach }

  var phase: Phase = .loading
  var item: SharedItem?
  var workspaces: [Workspace] = []
  var choices = ShareDestinations()
  var workspace: Workspace? { choices.workspace }
  var folder: Folder? { choices.folder }
  var target: ArtifactSummary? { choices.target }
  var mode: Mode = .newArtifact
  var note = ""
  /// The app the item was shared from ("Mail"), when it is really known.
  /// iOS has no public way for a share extension to learn its host app, so
  /// the extension leaves this nil and the row shows two segments.
  var sourceApp: String?
  /// Opens the saved page in the app. The saved state draws "Open in app"
  /// only when this is set; the extension does not set it yet (launching
  /// the app from a share extension has no supported API).
  var openInApp: ((ShareOutcome) -> Void)?

  let close: () -> Void
  private let credentials = AppGroup.credentialStore()
  private let store: WorkspaceStore
  private var destinationTask: Task<([Folder]?, [ArtifactSummary]?), Never>?
  private(set) var postingNote = false
  private(set) var noteRetried = false

  init(close: @escaping () -> Void) {
    self.close = close
    store = WorkspaceStore(credentialStore: credentials, persistence: UserDefaultsWorkspaceListPersistence())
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
    for ws in await store.all {
      guard let credential = try? await credentials.load(for: ws.address.origin),
            credential.webSession?.isValid(for: ws.address) == true else { continue }
      signedIn.append(ws)
    }
    workspaces = signedIn
    guard item != nil else { phase = .nothing; return }
    guard !signedIn.isEmpty else { phase = .signedOut; return }
    let active = await store.active
    await pick(signedIn.first { $0.id == active?.id } ?? signedIn[0])
    phase = .ready
  }

  func pick(_ ws: Workspace) async {
    guard phase != .saving, workspaces.contains(ws) else { return }
    if case .saved = phase { return }
    destinationTask?.cancel()
    let request = choices.begin(ws)
    let api = client(for: ws)
    let task = Task {
      async let folders = try? api.folders(cursor: nil).items
      async let pages = try? api.artifacts(cursor: nil, limit: 25).items
      return await (folders, pages)
    }
    destinationTask = task
    let result = await withTaskCancellationHandler {
      await task.value
    } onCancel: {
      task.cancel()
    }
    guard request == choices.revision else { return }
    destinationTask = nil
    guard !task.isCancelled else { return }
    choices.finish(request, folders: result.0, pages: result.1)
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
    if mode == .attach { return target.map { "Attach to \($0.title)" } ?? "Attach" }
    if choices.foldersFailed { return "Save to Unfiled" }
    return "Save to Open Artifacts"
  }

  func save() async {
    guard let item, let ws = workspace, canSave, let destination else { return }
    phase = .saving
    do {
      let outcome = try await ShareService.save(item, to: destination, note: note, using: client(for: ws))
      phase = .saved(outcome)
    } catch let error as ShareError {
      phase = .failed(error.errorDescription ?? "Couldn't save this.")
    } catch {
      phase = .failed("Couldn't save to \(ws.address.host). Check your connection and try again.")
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
      let posted = try await outcome.retryNote(using: client(for: workspace))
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
  /// The DoR's share states, for simulator screenshots (the extension itself
  /// can't be driven from a script).
  static func demo(_ screen: String) -> ShareModel {
    let m = ShareModel(close: {})
    let ws = Workspace(address: try! WorkspaceAddress(raw: "https://artifacts.leourbina.com"))
    m.workspaces = [ws]
    let request = m.choices.begin(ws)
    m.item = .file(data: Data(count: 1_468_006), filename: "Q4-Vendor-Contract.pdf", contentType: "application/pdf")
    // The DoR's row reads "... · From Mail" and its saved state has "Open in app".
    m.sourceApp = "Mail"
    m.openInApp = { _ in }
    let board = Folder(id: "f-q4", name: "Q4 Board", createdAt: "", updatedAt: "", itemCount: 6)
    let memo = ArtifactSummary(
      id: "a-q4-memo", title: "Q4 Board Memo", format: "doc", owner: ArtifactOwner(id: "u-leo", name: "Leo"),
      currentVersion: 4, createdAt: "", updatedAt: ""
    )
    m.choices.finish(request, folders: [board], pages: [memo])
    m.choices.select(folder: board, revision: request)
    switch screen {
    case "share-attach":
      m.mode = .attach
      m.choices.select(page: memo, revision: request)
      m.phase = .ready
    case "share-saved":
      m.phase = .saved(ShareOutcome(artifactId: "a-contract", title: "Q4-Vendor-Contract.pdf", url: ""))
    default:
      m.phase = .ready
    }
    return m
  }
  #endif
}

/// DoR screen 6: the Open Artifacts share sheet.
struct ShareSheetView: View {
  @Bindable var model: ShareModel

  var body: some View {
    GeometryReader { geo in
      VStack(spacing: 0) {
        Spacer(minLength: 0)
        // `.ios-sheet`: grabber, padding, 11pt gap, top hairline and shadow.
        OASheet(maxHeight: geo.size.height * 0.78) {
          HStack {
            HStack(spacing: 7) {
              OAMark(size: 17)
              Text("Open Artifacts").font(.oa(15, .bold)).foregroundStyle(OA.text)
            }
            Spacer()
            Button("Cancel", action: model.close).buttonStyle(OAButtonStyle())
          }
          content
        }
      }
    }
  }

  @ViewBuilder private var content: some View {
    switch model.phase {
    case .loading:
      ProgressView().frame(maxWidth: .infinity).padding(.vertical, 30)
    case .signedOut:
      StateMessage(
        systemImage: "person.crop.circle.badge.questionmark", title: "Sign in first",
        message: "Open the Open Artifacts app and sign in to a workspace, then share again.",
        tint: OA.muted, tintSoft: OA.fill
      )
      .padding(.top, -30)
      .padding(.bottom, 12)
    case .nothing:
      StateMessage(
        systemImage: "questionmark.square.dashed", title: "Nothing to save",
        message: "Share a link, text, a photo, a PDF, or a Markdown or HTML file.", tint: OA.muted, tintSoft: OA.fill
      )
      .padding(.top, -30)
      .padding(.bottom, 12)
    case .refused(let message):
      StateMessage(
        systemImage: "exclamationmark.triangle", title: "Can't save this", message: message,
        tint: OA.danger, tintSoft: OA.dangerSoft
      )
      .padding(.top, -30)
      .padding(.bottom, 12)
    case .saved(let outcome):
      saved(outcome)
    case .ready, .saving, .failed:
      form.disabled(model.phase == .saving)
    }
  }

  @ViewBuilder private var form: some View {
    let revision = model.choices.revision
    if let item = model.item { ItemRow(item: item, source: model.sourceApp) }
    OASegmented(
      items: [.init(tag: ShareModel.Mode.newArtifact, title: "New artifact"), .init(tag: .attach, title: "Attach to page")],
      selection: $model.mode
    )
    VStack(spacing: 7) {
      ShareRow(label: "Workspace") {
        Menu {
          ForEach(model.workspaces) { ws in
            Button(ws.displayName ?? ws.address.host) { Task { await model.pick(ws) } }
          }
        } label: {
          RowValue(text: model.workspace?.address.host ?? "Choose")
        }
      }
      if model.mode == .attach {
        ShareRow(label: "Target page") {
          Menu {
            ForEach(model.choices.pages) { page in
              Button(page.title) { model.choices.select(page: page, revision: revision) }
            }
          } label: {
            RowValue(text: model.target?.title ?? "Choose a page", accent: true)
          }
        }
      } else {
        ShareRow(label: "Folder") {
          Menu {
            Button("Library (no folder)") { model.choices.select(folder: nil, revision: revision) }
            ForEach(model.choices.folders) { f in
              Button(f.name) { model.choices.select(folder: f, revision: revision) }
            }
          } label: {
            RowValue(text: model.folder?.name ?? "Library")
          }
        }
        ShareRow(label: "Access") {
          // Shares start private; who can see it is changed in the app.
          Menu {
            Button("Only me") {}
          } label: {
            RowValue(text: "Only me")
          }
        }
      }
    }
    TextField("Optional note (e.g. @Product summarize terms)", text: $model.note)
      .font(.oa(13.5))
      .foregroundStyle(OA.text)
      .padding(.horizontal, 12)
      .frame(height: 38)
      .background(OA.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(OA.sep, lineWidth: 1))
    if case .failed(let message) = model.phase {
      Text(message)
        .font(.oa(12))
        .foregroundStyle(OA.danger)
        .padding(.vertical, 9)
        .padding(.horizontal, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(OA.dangerSoft, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
    }
    Button {
      Task { await model.save() }
    } label: {
      if model.phase == .saving {
        ProgressView().tint(OA.accentText)
      } else {
        Text(model.saveTitle).lineLimit(1).truncationMode(.tail)
      }
    }
    .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
    .disabled(!model.canSave)
  }

  private func saved(_ outcome: ShareOutcome) -> some View {
    VStack(spacing: 10) {
      Image(systemName: "checkmark")
        .font(.system(size: 22, weight: .bold))
        .foregroundStyle(OA.success)
        .frame(width: 52, height: 52)
        .background(OA.successSoft, in: Circle())
      Text("Saved to Open Artifacts").font(.oa(17, .bold)).foregroundStyle(OA.text)
      Text(savedLine(outcome))
        .font(.oa(13))
        .foregroundStyle(OA.text2)
        .multilineTextAlignment(.center)
      // `grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 6px`.
      HStack(spacing: 8) {
        Button("Done", action: model.close).buttonStyle(OAButtonStyle(fullWidth: true))
        if let openInApp = model.openInApp {
          Button("Open in app") { openInApp(outcome) }
            .buttonStyle(OAButtonStyle(kind: .accent, fullWidth: true))
        }
      }
      .padding(.top, 6)
    }
    .frame(maxWidth: .infinity)
    .padding(EdgeInsets(top: 26, leading: 8, bottom: 18, trailing: 8))
  }

  /// Built from runs, so `*` or backticks in names are shown as typed.
  private func savedLine(_ outcome: ShareOutcome) -> AttributedString {
    func code(_ s: String) -> AttributedString {
      var a = AttributedString(s)
      a.font = .system(size: 12.5, design: .monospaced)
      return a
    }
    func bold(_ s: String) -> AttributedString {
      var a = AttributedString(s)
      a.font = .oa(13, .semibold)
      return a
    }
    var line = code(model.item?.displayName ?? outcome.title)
    if model.mode == .attach, let target = model.target {
      line += AttributedString(" is attached to ") + bold(target.title)
    } else {
      line += AttributedString(" is now in ") + bold(model.folder?.name ?? "Library")
    }
    line += AttributedString(" on ") + code(model.workspace?.address.host ?? "") + AttributedString(".")
    return line
  }
}

private struct ItemRow: View {
  let item: SharedItem
  var source: String? = nil

  var body: some View {
    HStack(spacing: 10) {
      Image(systemName: icon)
        .font(.system(size: 16, weight: .medium))
        .foregroundStyle(OA.accentFg)
        .frame(width: 36, height: 36)
        .background(OA.accentSoft, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
      VStack(alignment: .leading, spacing: 1) {
        Text(item.displayName).font(.oa(13.5, .semibold)).foregroundStyle(OA.text).lineLimit(1).truncationMode(.middle)
        Text(item.detail(source: source)).font(.oa(11.5)).foregroundStyle(OA.muted).lineLimit(1)
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 10)
    .background(OA.surface2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(OA.sep, lineWidth: OA.hairline))
  }

  private var icon: String {
    switch item {
    case .url: "link"
    case .text: "text.alignleft"
    case .file(_, let name, _):
      switch ShareComposer.kindLabel(filename: name) {
      case "Image": "photo"
      case "PDF Document": "doc"
      default: "doc.text"
      }
    }
  }
}

private struct ShareRow<Value: View>: View {
  let label: String
  @ViewBuilder var value: Value

  var body: some View {
    HStack(spacing: 8) {
      Text(label).font(.oa(13.5)).foregroundStyle(OA.text2)
      Spacer(minLength: 8)
      value
    }
    .padding(.horizontal, 12)
    .padding(.vertical, 10)
    .background(OA.surface2, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(OA.sep, lineWidth: OA.hairline))
  }
}

private struct RowValue: View {
  let text: String
  var accent = false

  var body: some View {
    Text("\(text) \u{25BE}")
      .font(.oa(13.5, .semibold))
      .foregroundStyle(accent ? OA.accentFg : OA.text)
      .lineLimit(1)
      .truncationMode(.middle)
  }
}
