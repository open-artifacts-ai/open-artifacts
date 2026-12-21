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
    #if DEBUG
    if let fixture {
      choices.finish(request, folders: [fixture.folder], pages: [fixture.page])
      choices.select(folder: fixture.folder, revision: request)
      return
    }
    #endif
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
    #if DEBUG
    if fixture != nil {
      phase = .saved(ShareOutcome(artifactId: "a-contract", title: item.displayName, url: ""))
      return
    }
    #endif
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
  /// The DoR's share states, for simulator screenshots (the extension itself
  /// can't be driven from a script).
  private var fixture: (folder: Folder, page: ArtifactSummary)?

  static func demo(
    _ screen: String, close: @escaping () -> Void, openInApp: @escaping (ShareOutcome) -> Void
  ) -> ShareModel {
    let m = ShareModel(close: close)
    let ws = Workspace(address: try! WorkspaceAddress(raw: "https://acme.open-artifacts.app"))
    m.workspaces = [ws]
    let request = m.choices.begin(ws)
    m.item = .file(data: Data(count: 1_468_006), filename: "Q4-Vendor-Contract.pdf", contentType: "application/pdf")
    m.openInApp = openInApp
    let board = Folder(id: "f-q4", name: "Q4 Board", createdAt: "", updatedAt: "", itemCount: 6)
    let memo = ArtifactSummary(
      id: "a-q4-memo", title: "Q4 Board Memo", format: "doc", owner: ArtifactOwner(id: "u-leo", name: "Leo"),
      currentVersion: 4, createdAt: "", updatedAt: ""
    )
    m.fixture = (board, memo)
    let failed = screen == "share-dest-error"
    m.choices.finish(request, folders: failed ? nil : [board], pages: failed ? nil : [memo])
    m.choices.select(folder: board, revision: request)
    switch screen {
    case "share-attach":
      m.mode = .attach
      m.choices.select(page: memo, revision: request)
      m.phase = .ready
    case "share-note-error":
      m.note = "@Product summarize key renewal terms"
      m.phase = .saved(ShareOutcome(
        artifactId: "a-contract", title: "Q4-Vendor-Contract.pdf", url: "",
        pendingNote: .init(targetId: "a-contract", text: m.note)
      ))
    case "share-save-error":
      m.phase = .failed("Couldn't save to acme.open-artifacts.app. Check your connection and try again.")
    case "share-saved":
      m.phase = .saved(ShareOutcome(artifactId: "a-contract", title: "Q4-Vendor-Contract.pdf", url: ""))
    default:
      m.phase = .ready
    }
    return m
  }
  #endif
}

/// DoR Share Extension sheet: native NavigationStack, toolbar chrome (Liquid
/// Glass on iOS 26+, system bars on iOS 17/18), semantic grouped surfaces, and
/// shared App Group appearance parity (#4657 / #5493).
struct ShareSheetView: View {
  @Bindable var model: ShareModel
  @Environment(\.colorSchemeContrast) private var contrast
  @Environment(\.accessibilityReduceTransparency) private var reduceTransparency

  private var isCompletedCleanly: Bool {
    if case .saved(let outcome) = model.phase {
      return outcome.pendingNote == nil
    }
    return false
  }

  var body: some View {
    NavigationStack {
      ScrollView {
        VStack(alignment: .leading, spacing: 12) {
          content
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 20)
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      .scrollBounceBehavior(.basedOnSize)
      .background(sheetBackground.ignoresSafeArea())
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .principal) {
          HStack(spacing: 7) {
            OAMark(size: 16)
            Text("Open Artifacts")
              .font(.headline)
              .foregroundStyle(OA.text)
          }
          .accessibilityElement(children: .combine)
          .accessibilityAddTraits(.isHeader)
        }
        ToolbarItem(placement: isCompletedCleanly ? .confirmationAction : .cancellationAction) {
          Button(isCompletedCleanly ? "Done" : "Cancel", action: model.close)
            .disabled(model.phase == .saving || model.postingNote)
        }
      }
      .oaAnimation(.snappy(duration: 0.2), value: model.phase)
    }
  }

  private var sheetBackground: Color {
    reduceTransparency ? OA.surface : OA.bg
  }

  @ViewBuilder private var content: some View {
    switch model.phase {
    case .loading:
      ProgressView("Loading shared item\u{2026}")
        .frame(maxWidth: .infinity)
        .padding(.vertical, 36)
    case .signedOut:
      StateMessage(
        systemImage: "person.crop.circle.badge.questionmark", title: "Sign in first",
        message: "Open the Open Artifacts app and sign in to a workspace, then share again.",
        tint: OA.muted, tintSoft: OA.fill, topPadding: 18
      )
      .padding(.bottom, 12)
    case .nothing:
      StateMessage(
        systemImage: "questionmark.square.dashed", title: "Nothing to save",
        message: "Share a link, text, a photo, a PDF, or a Markdown or HTML file.",
        tint: OA.muted, tintSoft: OA.fill, topPadding: 18
      )
      .padding(.bottom, 12)
    case .refused(let message):
      StateMessage(
        systemImage: "exclamationmark.triangle", title: "Can't save this", message: message,
        tint: OA.danger, tintSoft: OA.dangerSoft, topPadding: 18
      )
      .padding(.bottom, 12)
    case .saved(let outcome):
      if outcome.pendingNote != nil || model.noteRetried {
        noteRecovery(outcome)
      } else {
        saved(outcome)
      }
    case .ready, .saving, .failed:
      form.disabled(model.phase == .saving)
    }
  }

  @ViewBuilder private var form: some View {
    let revision = model.choices.revision
    let border = OA.dividerColor(for: contrast)
    let borderWidth = OA.dividerWidth(for: contrast)

    if let item = model.item { ItemRow(item: item, source: model.sourceApp) }

    Picker("Destination mode", selection: $model.mode) {
      Text("New artifact").tag(ShareModel.Mode.newArtifact)
      Text("Attach to page").tag(ShareModel.Mode.attach)
    }
    .pickerStyle(.segmented)
    .labelsHidden()

    VStack(spacing: 0) {
      ShareRow(label: "Workspace") {
        Menu {
          ForEach(model.workspaces) { ws in
            Button {
              Task { await model.pick(ws) }
            } label: {
              if ws.id == model.workspace?.id {
                Label(ws.displayName ?? ws.address.host, systemImage: "checkmark")
              } else {
                Text(ws.displayName ?? ws.address.host)
              }
            }
          }
        } label: {
          RowValue(text: model.workspace?.address.host ?? "Choose")
        }
      }
      OAHairline()
        .padding(.leading, 14)
      if model.mode == .attach {
        ShareRow(label: "Target page") {
          if model.choices.pagesFailed || model.choices.pages.isEmpty {
            Text("Choose a page")
              .font(.subheadline.weight(.medium))
              .foregroundStyle(OA.muted)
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
              RowValue(text: model.target?.title ?? "Choose a page", accent: true)
            }
            .accessibilityIdentifier("share-target-page")
          }
        }
      } else {
        ShareRow(label: "Folder") {
          if model.choices.foldersFailed {
            Text("Unfiled (folders unavailable)")
              .font(.subheadline.weight(.medium))
              .foregroundStyle(OA.muted)
              .lineLimit(1)
              .truncationMode(.tail)
          } else {
            Menu {
              Button {
                model.choices.select(folder: nil, revision: revision)
              } label: {
                if model.folder == nil {
                  Label("Unfiled", systemImage: "checkmark")
                } else {
                  Text("Unfiled")
                }
              }
              ForEach(model.choices.folders) { f in
                Button {
                  model.choices.select(folder: f, revision: revision)
                } label: {
                  if f.id == model.folder?.id {
                    Label(f.name, systemImage: "checkmark")
                  } else {
                    Text(f.name)
                  }
                }
              }
            } label: {
              RowValue(text: model.folder?.name ?? "Unfiled")
            }
            .disabled(!model.choices.loaded)
          }
        }
      }
    }
    .background(OA.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(border, lineWidth: borderWidth))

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
      .background(OA.dangerSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .strokeBorder(OA.danger.opacity(contrast == .increased ? 0.6 : 0.25), lineWidth: borderWidth)
      )
    }

    let prompt = "Optional note (e.g. @Product summarize terms)"
    TextField(prompt, text: $model.note, prompt: OA.prompt(prompt), axis: .vertical)
      .lineLimit(1...4)
      .font(.subheadline)
      .foregroundStyle(OA.text)
      .tint(OA.accent)
      .padding(.horizontal, 14)
      .padding(.vertical, 11)
      .frame(minHeight: 44)
      .background(OA.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(border, lineWidth: borderWidth))

    if model.mode == .newArtifact || model.target != nil {
      HStack(alignment: .top, spacing: 6) {
        Image(systemName: "lock")
          .font(.caption)
          .padding(.top, 2)
          .accessibilityHidden(true)
        if model.mode == .attach, let target = model.target {
          Text("Inherits access from \(target.title).")
            .font(.caption)
            .fixedSize(horizontal: false, vertical: true)
        } else {
          Text("Saved privately (Only me). Share anytime in Open Artifacts.")
            .font(.caption)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      .foregroundStyle(OA.muted)
      .padding(.horizontal, 4)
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
      .background(OA.dangerSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .strokeBorder(OA.danger.opacity(contrast == .increased ? 0.6 : 0.25), lineWidth: borderWidth)
      )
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
    .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true, minimumHitSize: 44))
    .disabled(!model.canSave)
  }

  private func savedActions(_ outcome: ShareOutcome) -> some View {
    HStack(spacing: 10) {
      Button("Done", action: model.close)
        .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true, minimumHitSize: 44))
      if let openInApp = model.openInApp {
        Button("Open in app") { openInApp(outcome) }
          .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true, minimumHitSize: 44))
      }
    }
  }

  private func noteRecovery(_ outcome: ShareOutcome) -> some View {
    let border = OA.dividerColor(for: contrast)
    let borderWidth = OA.dividerWidth(for: contrast)
    return VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 10) {
        Image(systemName: "checkmark")
          .font(.system(size: 16, weight: .bold))
          .foregroundStyle(OA.success)
          .frame(width: 36, height: 36)
          .background(OA.successSoft, in: Circle())
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 2) {
          let destination = model.mode == .attach ? model.target?.title : model.folder?.name
          Text("File saved to \(destination ?? "Unfiled")")
            .font(.headline)
            .foregroundStyle(OA.text)
            .fixedSize(horizontal: false, vertical: true)
          let name = Text(model.item?.displayName ?? outcome.title).font(.oaMono(12))
          Text("\(name) uploaded safely.")
            .font(.footnote)
            .foregroundStyle(OA.text2)
            .fixedSize(horizontal: false, vertical: true)
        }
      }
      if let pending = outcome.pendingNote {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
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
            .background(OA.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(border, lineWidth: borderWidth))
          HStack(spacing: 8) {
            Button("Retry note") { Task { await model.retryNote() } }
              .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true, minimumHitSize: 44))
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
          .background(OA.successSoft, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        savedActions(outcome)
      }
    }
    .padding(.top, 6)
  }

  private func saved(_ outcome: ShareOutcome) -> some View {
    VStack(spacing: 12) {
      Image(systemName: "checkmark")
        .font(.system(size: 22, weight: .bold))
        .foregroundStyle(OA.success)
        .frame(width: 52, height: 52)
        .background(OA.successSoft, in: Circle())
        .accessibilityHidden(true)
      Text("Saved to Open Artifacts")
        .font(.headline)
        .foregroundStyle(OA.text)
      Text(savedLine(outcome))
        .font(.subheadline)
        .foregroundStyle(OA.text2)
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
      savedActions(outcome)
        .padding(.top, 6)
    }
    .frame(maxWidth: .infinity)
    .padding(EdgeInsets(top: 24, leading: 8, bottom: 16, trailing: 8))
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
      line += AttributedString(" is now in ") + bold(model.folder?.name ?? "Unfiled")
    }
    line += AttributedString(" on ") + code(model.workspace?.address.host ?? "") + AttributedString(".")
    return line
  }
}

private struct ItemRow: View {
  let item: SharedItem
  var source: String? = nil
  @Environment(\.colorSchemeContrast) private var contrast

  var body: some View {
    HStack(spacing: 12) {
      Image(systemName: icon)
        .font(.system(size: 17, weight: .semibold))
        .foregroundStyle(OA.accentFg)
        .frame(width: 38, height: 38)
        .background(OA.accentSoft, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(item.displayName)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(OA.text)
          .lineLimit(2)
          .truncationMode(.middle)
        Text(item.detail(source: source))
          .font(.caption)
          .foregroundStyle(OA.muted)
          .lineLimit(1)
      }
      Spacer(minLength: 0)
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 12)
    .background(OA.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 14, style: .continuous)
        .strokeBorder(OA.dividerColor(for: contrast), lineWidth: OA.dividerWidth(for: contrast))
    )
  }

  private var icon: String {
    switch item {
    case .url: "link"
    case .text: "text.alignleft"
    case .file(_, let name, _):
      switch ShareComposer.kindLabel(filename: name) {
      case "Image": "photo"
      case "PDF Document": "doc.richtext"
      default: "doc.text"
      }
    }
  }
}

private struct ShareRow<Value: View>: View {
  let label: String
  @ViewBuilder var value: Value

  var body: some View {
    HStack(spacing: 10) {
      Text(label)
        .font(.subheadline)
        .foregroundStyle(OA.text2)
      Spacer(minLength: 8)
      value
    }
    .padding(.horizontal, 14)
    .frame(minHeight: 44)
  }
}

private struct RowValue: View {
  let text: String
  var accent = false

  var body: some View {
    HStack(spacing: 5) {
      Text(text)
        .font(.subheadline.weight(.semibold))
        .lineLimit(1)
        .truncationMode(.middle)
      Image(systemName: "chevron.up.chevron.down")
        .font(.caption2.weight(.semibold))
        .accessibilityHidden(true)
    }
    .foregroundStyle(accent ? OA.accentFg : OA.text)
    .frame(minHeight: 44, alignment: .trailing)
    .contentShape(Rectangle())
  }
}
