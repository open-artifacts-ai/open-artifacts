import OpenArtifactsCore
import SwiftUI

@MainActor @Observable
final class ReaderActionSession {
  enum Step { case menu, versions, access, pdf, move, agent, trash }
  let actions: ReaderActions
  let access: ReaderAccess
  let move: ReaderMove
  var step: Step {
    didSet { actions.error = nil }
  }
  var relinking = false
  var locked: Bool { actions.busy || move.saving || access.busy }

  init(actions: ReaderActions, step: Step) {
    self.actions = actions
    self.step = step
    access = ReaderAccess(actions: actions)
    move = ReaderMove(actions: actions)
    actions.error = nil
  }
}

struct ReaderActionSheet: View {
  @Bindable var flow: ReaderActionSession
  let model: ReaderModel
  let close: () -> Void
  let trashed: () -> Void
  @Environment(StudioEnvironment.self) private var env
  private var actions: ReaderActions { flow.actions }

  @ViewBuilder var body: some View {
    switch flow.step {
    case .menu: menu
    case .versions:
      ReaderHistory(actions: actions, displayed: model.version, close: close) { version in
        close()
        Task { await model.display(version == actions.current ? nil : version) }
      }
    case .access:
      ReaderAccessSheet(access: flow.access, copy: copy, cancel: close) {
        env.libraryRevision += 1
        if let warning = flow.access.warning {
          env.confirm(warning)
        } else {
          env.confirm("Access saved")
          close()
        }
        Task { try? await actions.refresh() }
      }
    case .pdf:
      ReaderPDF(actions: actions, version: model.version, title: model.title, close: close)
    case .move:
      ReaderMoveSheet(model: flow.move, title: model.title, cancel: { flow.step = .menu }) {
        env.libraryRevision += 1
        env.confirm("Moved to " + (flow.move.selected?.path ?? flow.move.currentPath))
        close()
      }
    case .agent:
      ReaderAgentSheet(actions: actions, displayed: model.version, choosing: $flow.relinking, close: close)
    case .trash: trash
    }
  }

  private func copy() {
    guard let url = env.pageURL(artifactId: actions.id) else { return }
    UIPasteboard.general.url = url
    env.confirm("Link copied")
  }

  @ViewBuilder private var menu: some View {
    TriageSheetTitle(title: model.title, button: "Done", close: close)
    ActionNote("v\(model.version) · \(model.earlier ? "Earlier" : "Current") · \(actions.role)")
    if let error = actions.error { ActionNotice(text: error, error: true) }
    ActionPanel {
      if actions.canShare {
        ActionLine(icon: "Share", title: "Share & Access", next: true, divided: false) { flow.step = .access }
      } else {
        ActionLine(icon: "Link2", title: "Copy link", divided: false, tap: copy)
      }
      ActionLine(icon: "History", title: "Versions", hint: "v\(model.version)", next: true) { flow.step = .versions }
      if actions.canExport(model.version) {
        ActionLine(icon: "FileText", title: "Export PDF", next: true) { flow.step = .pdf }
      }
    }
    ActionPanel {
      if actions.canPin {
        ActionLine(icon: "Pin", title: actions.pinned ? "Unpin" : "Pin", checked: actions.pinned, divided: false) {
          Task { if await actions.togglePin() { env.libraryRevision += 1 } }
        }
      }
      if actions.canMove {
        ActionLine(icon: "Folder", title: "Move to folder", next: true, divided: actions.canPin) { flow.step = .move }
      }
      ActionLine(icon: "Link2", title: "Linked agent", hint: actions.linked?.name, next: true,
                 divided: actions.canPin || actions.canMove) { flow.step = .agent }
    }.disabled(actions.busy)
    if actions.canTrash {
      ActionPanel {
        ActionLine(icon: "Trash2", title: "Move to Trash", next: true, red: true, divided: false) { flow.step = .trash }
      }.disabled(actions.busy)
    }
  }

  @ViewBuilder private var trash: some View {
    TriageSheetTitle(title: "Move to Trash?") { flow.step = .menu }.disabled(actions.busy)
    Text(model.title).triageText(15, 700).foregroundStyle(OA.text)
    Text("People with the link will lose access. You can restore the \(actions.pageNoun) from Trash.")
      .triageText(15).foregroundStyle(OA.text2).fixedSize(horizontal: false, vertical: true)
    if let error = actions.error { ActionNotice(text: error, error: true) }
    Button("Move to Trash", role: .destructive) {
      Task {
        guard await actions.moveToTrash() else { return }
        await model.workspace?.forget(model.artifactId)
        env.libraryRevision += 1
        env.confirm("Moved to Trash")
        trashed()
      }
    }.buttonStyle(ActionButton(red: true)).disabled(actions.busy)
  }
}

struct ActionToast: View {
  let text: String
  var view: (() -> Void)? = nil

  var body: some View {
    HStack(spacing: 8) {
      Text(text).triageText(14).frame(maxWidth: .infinity, alignment: .leading)
      if let view {
        Button("View in folder", action: view).font(.footnote.weight(.semibold))
          .buttonStyle(.plain).contentShape(OAHitArea())
      }
    }.padding(.horizontal, 15).padding(.vertical, 13)
      .foregroundStyle(OA.surface).background(OA.text, in: RoundedRectangle(cornerRadius: 12))
      .padding(.horizontal, 16).padding(.bottom, 61)
      .onAppear { UIAccessibility.post(notification: .announcement, argument: text) }
  }
}
