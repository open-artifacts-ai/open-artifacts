import OpenArtifactsCore
import SwiftUI

struct ReaderHistory: View {
  let actions: ReaderActions
  let displayed: Int
  let close: () -> Void
  let select: (Int) -> Void

  var body: some View {
    TriageSheetTitle(title: "Versions", button: "Done", close: close)
    ActionPanel {
      ForEach(actions.versions) { row in
        let latest = row.id == actions.current
        let checked = row.id == displayed
        ActionLine(icon: "History", title: "v\(row.version)" + (latest ? " · Current" : ""),
                   hint: label(row), checked: checked, next: !checked, divided: row.id != actions.versions.first?.id) {
          if checked { close() } else { select(row.version) }
        }.accessibilityIdentifier("reader-version-\(row.version)")
      }
    }.task { await actions.loadHistory(restart: true) }
    if actions.loadingHistory {
      ProgressView().frame(maxWidth: .infinity).accessibilityLabel("Loading versions")
    } else if let error = actions.error {
      ActionNotice(text: error, error: true)
      Button("Retry") { Task { await actions.loadHistory(restart: actions.versions.isEmpty) } }
        .buttonStyle(ActionButton())
    } else if actions.moreHistory {
      Button("Load more") { Task { await actions.loadHistory() } }.buttonStyle(ActionButton())
    }
  }

  private func label(_ row: ReaderVersion) -> String {
    guard let date = Presentation.parseISO(row.createdAt) else { return row.author }
    let age = Date.now.timeIntervalSince(date)
    let stamp: String
    if age < 86400 { stamp = Presentation.relativeTime(row.createdAt).replacingOccurrences(of: " ago", with: "") }
    else if age < 604800 { stamp = date.formatted(.dateTime.weekday(.abbreviated)) }
    else { stamp = date.formatted(date: .abbreviated, time: .omitted) }
    return row.author + " · " + stamp
  }
}

struct ReaderMoveSheet: View {
  let model: ReaderMove
  let title: String
  let cancel: () -> Void
  let moved: () -> Void

  var body: some View {
    TriageSheetTitle(title: "Move to folder", close: cancel).disabled(model.saving)
    ActionNote("\(title) · Currently in \(model.currentPath)")
    ActionPanel {
      ForEach(model.options) { folder in
        let current = folder.id == model.current
        ActionLine(icon: "Folder", title: folder.path, hint: current ? "Current" : nil,
                   checked: model.selected == folder, divided: folder != model.options.first) {
          Task { await model.select(folder) }
        }.disabled(current || model.saving)
      }
    }.task { if model.options.isEmpty { await model.load() } }
    if model.loading || model.checking {
      ProgressView().frame(maxWidth: .infinity).accessibilityLabel(model.loading ? "Loading folders" : "Checking access")
    } else if let error = model.error {
      ActionNotice(text: error, error: true)
      Button("Retry") { Task { if await model.retry() { moved() } } }.buttonStyle(ActionButton())
    } else if !model.options.contains(where: { $0.id != model.current }) {
      ActionNote("No other folders")
    }
    if !model.lines.isEmpty {
      VStack(alignment: .leading, spacing: 8) {
        Text("Access changes").triageText(15, 700).foregroundStyle(OA.text)
        ForEach(Array(model.lines.enumerated()), id: \.offset) { _, line in ActionNote(line) }
      }.actionCard()
    }
    TimelineView(.explicit([Date.now] + [model.expires].compactMap { $0 })) { context in
      if let expires = model.expires, context.date >= expires {
        ActionNotice(text: "Access may have changed. Check again.", error: true)
        Button("Retry") { Task { if await model.retry() { moved() } } }.buttonStyle(ActionButton())
      }
      Button("Move here") { Task { if await model.commit() { moved() } } }
        .buttonStyle(ActionButton(primary: true))
        .disabled(!model.canMove(at: context.date))
    }
  }
}

struct ReaderAgentSheet: View {
  let actions: ReaderActions
  let displayed: Int
  @Binding var choosing: Bool
  let close: () -> Void
  @State var key: String?

  var body: some View {
    TriageSheetTitle(title: choosing ? "Change linked agent" : "Linked agent",
                     button: choosing ? "Cancel" : "Done") {
      if choosing { choosing = false; actions.error = nil } else { close() }
    }.disabled(actions.busy)
    if choosing { choices } else { linked }
    if let error = actions.error {
      ActionNotice(text: error, error: true)
      Button("Retry") { Task { await actions.loadAgents(version: displayed) } }.buttonStyle(ActionButton())
    }
  }

  @ViewBuilder private var linked: some View {
    ActionNote("This agent receives new requests on the \(actions.pageNoun).")
      .task { await actions.loadAgents(version: displayed) }
    if let linked = actions.linked { MentionRow(target: linked, identity: true) }
    else { ActionNote("No linked agent") }
    VStack(alignment: .leading, spacing: 0) {
      Text("Published by").triageText(15, 700).foregroundStyle(OA.text)
      ActionNote("This agent created v\(displayed). Relinking leaves this record unchanged.")
    }.padding(.top, 10).frame(maxWidth: .infinity, alignment: .leading)
      .overlay(alignment: .top) { OAHairline() }
    if let publisher = actions.publisher(displayed) { MentionRow(target: publisher, identity: true) }
    else { ActionNote("Publisher unavailable") }
    if actions.canRelink {
      Button("Change linked agent") { key = actions.linked?.key; choosing = true }
        .buttonStyle(ActionButton())
    }
  }

  @ViewBuilder private var choices: some View {
    ActionNote("Future requests will go to the selected agent.")
    ForEach(actions.agents) { candidate in
      let selected = candidate.key == key
      Button { key = candidate.key } label: {
        HStack(spacing: 8) {
          MentionRow(target: candidate, identity: true)
          if selected { ActionIcon("Check", 20).foregroundStyle(OA.accentFg) }
        }.actionCard(selected: selected).contentShape(Rectangle())
      }.buttonStyle(.plain)
        .disabled(!candidate.reachable || actions.busy)
        .opacity(candidate.reachable ? 1 : 0.55)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
    let reachable = actions.agents.filter(\.reachable)
    if reachable.isEmpty && actions.error == nil {
      ActionNote("No reachable agents")
      Button("Retry") { Task { await actions.loadAgents(version: displayed) } }.buttonStyle(ActionButton())
    }
    Button("Confirm change") {
      guard let key else { return }
      Task { if await actions.changeAgent(to: key) { choosing = false } }
    }.buttonStyle(ActionButton(primary: true))
      .disabled(actions.busy || key == actions.linked?.key || !reachable.contains(where: { $0.key == key }))
  }
}
