import OpenArtifactsCore
import SwiftUI

struct InboxFilterSheet: View {
  let model: InboxSearchModel
  let close: () -> Void
  @State private var draft: InboxFilters

  init(model: InboxSearchModel, close: @escaping () -> Void) {
    self.model = model
    self.close = close
    _draft = State(initialValue: model.filters)
  }

  var body: some View {
    TriageSheetTitle(title: "Inbox filters", close: close)
    Text("Quick view").triageText(15, 700).foregroundStyle(OA.text)
    OAFlowLayout(spacing: 8) {
      ForEach(draft.chips, id: \.self) { chip in
        FilterChip(title: chip.rawValue, selected: draft.chip == chip, wrapped: true) { draft.select(chip) }
      }
    }
    Text("Search").triageText(15, 700).foregroundStyle(OA.text)
    SearchField(text: Binding(get: { draft.text }, set: { draft.search($0) }),
                prompt: "project:acme from:Product", live: true)
    Text("Sort").triageText(15, 700).foregroundStyle(OA.text)
    FilterStrip(choices: InboxFilters.Order.allCases, selected: draft.order) { draft.order = $0 }
    Text("Group by").triageText(15, 700).foregroundStyle(OA.text)
    FilterStrip(choices: InboxFilters.Group.allCases, selected: draft.group) { draft.group = $0 }
    FilterButtons(label: "Apply") {
      model.filters.reset()
      close()
    } apply: {
      model.filters = draft
      close()
    }
  }
}

struct SavedSearchSheet: View {
  let model: InboxSearchModel
  let close: () -> Void
  @State var name: String
  @State private var renaming: SavedSearch?
  @State private var renameDraft: String
  @State private var localDeleting: SavedSearch?
  private let externalDeleting: Binding<SavedSearch?>?
  @FocusState private var focused: Bool

  init(
    model: InboxSearchModel,
    close: @escaping () -> Void,
    name: String = "",
    renaming: SavedSearch? = nil,
    renameDraft: String = "",
    deleting: Binding<SavedSearch?>? = nil
  ) {
    self.model = model
    self.close = close
    _name = State(initialValue: name)
    _renaming = State(initialValue: renaming)
    _renameDraft = State(initialValue: renameDraft)
    self.externalDeleting = deleting
  }

  private var deleting: Binding<SavedSearch?> {
    externalDeleting ?? $localDeleting
  }

  var body: some View {
    if let target = renaming {
      TriageSheetTitle(title: "Rename saved search", button: "Cancel") {
        renaming = nil
        renameDraft = ""
      }
      Text(target.query).triageText(13).foregroundStyle(OA.text2)
      TextField("Name", text: $renameDraft, prompt: OA.prompt("Search name"))
        .focused($focused).oaInput(focused: focused, error: renameDraft.utf16.count > 64)
      if let error = model.saveError {
        ActionErrorBanner(message: error) { model.saveError = nil }
      }
      Button("Save") {
        Task {
          if await model.renameSaved(target, to: renameDraft) {
            renaming = nil
            renameDraft = ""
          }
        }
      }
      .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
      .disabled(model.saving || renameDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || renameDraft.utf16.count > 64)
      .announceChanges(model.saving ? "Renaming search" : model.saveError)
    } else {
      TriageSheetTitle(title: "Saved searches", button: "Done", close: close)
      if !model.saved.isEmpty {
        VStack(spacing: 0) {
          ForEach(model.saved) { search in
            let last = search.id == model.saved.last?.id
            HStack(spacing: 8) {
              Button {
                model.restore(search)
                close()
              } label: {
                HStack(spacing: 12) {
                  Image(systemName: "bookmark").foregroundStyle(OA.accentFg).frame(width: 19)
                  Text(search.name).triageText(15).foregroundStyle(OA.text).multilineTextAlignment(.leading)
                  Spacer(minLength: 0)
                }
                .frame(minHeight: 48).contentShape(Rectangle())
              }
              .buttonStyle(.plain)

              Menu {
                Button {
                  model.saveError = nil
                  renameDraft = search.name
                  renaming = search
                } label: {
                  Label("Rename", systemImage: "pencil")
                }
                Button(role: .destructive) {
                  deleting.wrappedValue = search
                } label: {
                  Label("Delete", systemImage: "trash")
                }
              } label: {
                Image(systemName: "ellipsis")
                  .font(.system(size: 14, weight: .semibold))
                  .foregroundStyle(OA.muted)
                  .frame(minWidth: 32, minHeight: 44)
                  .contentShape(OAHitArea())
              }
              .accessibilityLabel("Actions for \(search.name)")
            }
            .padding(.horizontal, 13)
            .overlay(alignment: .bottom) { if !last { OAHairline() } }
            .contextMenu {
              Button {
                model.saveError = nil
                renameDraft = search.name
                renaming = search
              } label: {
                Label("Rename", systemImage: "pencil")
              }
              Button(role: .destructive) {
                deleting.wrappedValue = search
              } label: {
                Label("Delete", systemImage: "trash")
              }
            }
          }
        }
        .background(OA.surface2, in: RoundedRectangle(cornerRadius: 14))
        .confirmationDialog(
          "Delete saved search?",
          isPresented: Binding(get: { deleting.wrappedValue != nil }, set: { if !$0 { deleting.wrappedValue = nil } }),
          titleVisibility: .visible,
          presenting: deleting.wrappedValue
        ) { target in
          Button("Delete saved search", role: .destructive) {
            deleting.wrappedValue = nil
            Task { _ = await model.deleteSaved(target) }
          }
          Button("Cancel", role: .cancel) { deleting.wrappedValue = nil }
        } message: { target in
          Text("Remove “\(target.name)” from saved searches. Your Inbox stays unchanged.")
        }
      }
      Text("Save this view").triageText(15, 700).foregroundStyle(OA.text)
      let view = model.filters
      Text([view.text.isEmpty ? "All items" : view.text, view.chip.rawValue, view.order.rawValue,
            view.group == .none ? nil : view.group.rawValue].compactMap { $0 }.joined(separator: " · "))
        .triageText(13).foregroundStyle(OA.text2)
      TextField("Search name", text: $name, prompt: OA.prompt("Search name"))
        .focused($focused).oaInput(focused: focused, error: name.utf16.count > 64)
      if let error = model.saveError {
        ActionErrorBanner(message: error) { model.saveError = nil }
      }
      Button("Save search") {
        Task { if await model.save(name: name) { close() } }
      }
      .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
      .disabled(model.saving || name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || name.utf16.count > 64)
      .announceChanges(model.saving ? "Saving search" : model.saveError)
      .task { await model.loadSaved() }
    }
  }
}

struct SnoozeSheet: View {
  let item: InboxItem
  let close: () -> Void
  let choose: (Date) -> Void
  @State var custom = false
  @State private var picked = SnoozePreset.tomorrow.date(from: .now) ?? Date.now.addingTimeInterval(3600)

  var body: some View {
    if custom {
      TriageSheetTitle(title: "Pick time", button: "Back") { custom = false }
      Text("Return to Inbox").triageText(15).foregroundStyle(OA.text)
      DatePicker("Return to Inbox", selection: $picked, in: Date.now...SnoozePreset.latest(from: .now),
                 displayedComponents: [.date, .hourAndMinute])
        .labelsHidden().frame(maxWidth: .infinity, alignment: .leading).oaInput()
      let zone = TimeZone.current
      Text("Local time · \(zone.localizedName(for: .generic, locale: .current) ?? zone.identifier)")
        .triageText(13).foregroundStyle(OA.text2)
      TimelineView(.everyMinute) { tick in
        Button("Snooze") { if picked > .now { choose(picked) } }
          .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
          .disabled(picked <= tick.date)
      }
    } else {
      TriageSheetTitle(title: "Snooze until", close: close)
      Text([item.artifact?.title, "Local time"].compactMap { $0 }.joined(separator: " · "))
        .triageText(13).foregroundStyle(OA.text2)
      TimelineView(.everyMinute) { tick in
        VStack(spacing: 0) {
          ForEach(SnoozePreset.allCases, id: \.self) { preset in
            if let date = preset.date(from: tick.date) {
              TriageSheetLine(icon: "clock", title: preset.rawValue, detail: detail(preset, date)) {
                if let until = preset.date(from: .now) { choose(until) }
              }
            }
          }
          TriageSheetLine(icon: "calendar", title: "Pick time", last: true, chevron: true) { custom = true }
        }
        .background(OA.surface2, in: RoundedRectangle(cornerRadius: 14))
      }
    }
  }

  private func detail(_ preset: SnoozePreset, _ date: Date) -> String {
    switch preset {
    case .hour, .laterToday: date.formatted(date: .omitted, time: .shortened)
    case .tomorrow: date.formatted(.dateTime.weekday(.abbreviated).month(.abbreviated).day())
    case .nextWeek: date.formatted(.dateTime.weekday(.abbreviated).hour())
    }
  }
}

struct WithdrawSheet: View {
  let item: InboxItem
  let ask: CommentAsk
  let close: () -> Void
  let confirm: () -> Void

  var body: some View {
    TriageSheetTitle(title: "Withdraw this ask?", close: close)
    Text(ask.question).triageText(15, 700).foregroundStyle(OA.text).fixedSize(horizontal: false, vertical: true)
    let recipients = ask.waitingFor
    let who = recipients.isEmpty ? "Recipients" : recipients.formatted()
    let page = item.artifact?.title ?? "the page"
    Text("\(who) will no longer be able to answer. The conversation stays in \(page).")
      .triageText(15).foregroundStyle(OA.text2).fixedSize(horizontal: false, vertical: true)
    Button(action: confirm) { Text("Withdraw ask").foregroundStyle(OA.danger) }
      .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
  }
}
