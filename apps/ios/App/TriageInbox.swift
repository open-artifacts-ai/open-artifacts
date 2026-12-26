import OpenArtifactsCore
import SwiftUI

struct TriageInbox: View {
  private enum Sheet {
    case filters, saved, snooze(InboxItem), withdraw(InboxItem, CommentAsk)
  }

  @Bindable var model: InboxSearchModel
  @Environment(StudioEnvironment.self) private var env
  @Environment(\.openURL) private var openURL
  @State private var path: [StudioRoute] = []
  @State private var searchPresented = false
  @State private var editing = false
  @State private var sheet: Sheet?
  @State private var checking: InboxItem?

  private var searchActive: Bool {
    searchPresented || editing || !model.filters.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    NavigationStack(path: $path) {
      inboxList
        .overlay(alignment: .bottom) {
          if let notice = model.notice {
            Button(notice) { model.notice = nil }
              .font(.oa(13, .semibold)).padding(12)
              .foregroundStyle(OA.success).background(OA.successSoft, in: Capsule())
              .padding(.bottom, 8).accessibilityHint("Dismiss")
              .task(id: notice) {
                do { try await Task.sleep(for: .seconds(3)) } catch { return }
                model.notice = nil
              }
          }
        }
        .background {
          SearchStateBridge { editing = $0 }
        }
      .background(OA.bg.ignoresSafeArea())
      .navigationTitle("Inbox")
      .navigationBarTitleDisplayMode(.large)
      .searchable(
        text: Binding(get: { model.filters.text }, set: { model.filters.search($0) }),
        isPresented: $searchPresented,
        placement: .navigationBarDrawer(displayMode: .always),
        prompt: "Search Inbox"
      )
      .autocorrectionDisabled()
      .textInputAutocapitalization(.never)
      .onChange(of: searchPresented) { _, active in
        editing = active
      }
      .toolbar {
        ToolbarItem(placement: .topBarLeading) {
          WorkspaceToolbarButton(label: env.workspaceLabel, action: env.showWorkspaces)
        }
        ToolbarItemGroup(placement: .topBarTrailing) {
          Button { present(.saved) } label: {
            Image(systemName: "bookmark")
          }
          .accessibilityLabel("Saved searches")

          Button { present(.filters) } label: {
            Image(systemName: "slider.horizontal.3")
          }
          .accessibilityLabel("Filters")
        }
      }
      .onChange(of: searchActive, initial: true) { _, active in
        env.setSearching(active, for: .inbox)
      }
      .onAppear { env.setSearching(searchActive, for: .inbox) }
      .onDisappear { editing = false }
      .announceChanges(model.error ?? model.state.triageFailure)
      .announceChanges(model.notice)
      .announceChanges(checking == nil ? nil : "Checking the current ask")
      .navigationDestination(for: StudioRoute.self) { $0.destination(env: env) }
      .task(id: model.filters) { await reload(debounce: true) }
      .task(id: checking?.id) {
        guard let item = checking else { return }
        let ask = await model.withdrawalDetails(item)
        guard !Task.isCancelled else { return }
        checking = nil
        if let ask { present(.withdraw(item, ask)) }
      }
      .oaSheet(isPresented: Binding(get: { sheet != nil }, set: { if !$0 { sheet = nil } }), triage: true) {
        switch sheet {
        case .filters:
          InboxFilterSheet(model: model) { sheet = nil }
        case .saved:
          SavedSearchSheet(model: model) { sheet = nil }
        case .snooze(let item):
          SnoozeSheet(item: item, close: { sheet = nil }) { date in perform(.snooze(date), item) }
        case .withdraw(let item, let ask):
          WithdrawSheet(item: item, ask: ask, close: { sheet = nil }) { perform(.withdraw, item) }
        case nil: EmptyView()
        }
      }
    }
  }

  private func reload(debounce: Bool = false) async {
    await model.load(debounce: debounce)
    if !Task.isCancelled, !editing { await model.refreshBadge() }
  }

  private var controls: some View {
    VStack(alignment: .leading, spacing: 10) {
      Picker("Inbox section", selection: Binding<InboxModel.Segment?>(
        get: { model.filters.history ? nil : model.filters.segment },
        set: { value in
          if let value { model.filters.select(value) }
        }
      )) {
        Text(model.badge > 0 ? "Needs you (\(model.badge))" : "Needs you")
          .tag(Optional(InboxModel.Segment.needsYou))
        Text(model.unreadUpdates > 0 ? "Updates (\(model.unreadUpdates))" : "Updates")
          .tag(Optional(InboxModel.Segment.updates))
      }
      .pickerStyle(.segmented)
      .labelsHidden()
      .accessibilityLabel("Inbox section")

      FilterStrip(choices: model.filters.chips, selected: model.filters.chip) { model.filters.select($0) }

      if model.filters.segment == .updates && !model.filters.history && model.unreadUpdates > 0 {
        HStack {
          Text("\(model.unreadUpdates) unread")
            .triageText(13)
            .foregroundStyle(OA.text2)
          Spacer()
          Button("Mark all read") {
            Task { await model.markAllUpdatesRead() }
          }
          .buttonStyle(.borderless)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(OA.accentFg)
          .contentShape(OAHitArea())
          .disabled(model.markingAllRead)
          .accessibilityIdentifier("inbox-mark-all-read")
        }
      }
    }
  }

  private var suggestions: some View {
    VStack(alignment: .leading, spacing: 11) {
      HStack {
        Text("Search by").oaText(15, 700).foregroundStyle(OA.text)
        Spacer()
        Button { present(.saved) } label: {
          Text("Save filter").font(.subheadline).foregroundStyle(OA.accentFg).contentShape(OAHitArea())
        }
        .buttonStyle(.borderless)
      }
      OAFlowLayout(spacing: 8) {
        ForEach(model.suggestions, id: \.self) { value in
          FilterChip(title: value, wrapped: true) { model.filters.insert(value) }
        }
      }
    }
  }

  private var actions: Bool { env.workspace?.features.inboxSkeleton == true }

  private var inboxList: some View {
    List {
      controls
        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 8, trailing: 16))
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
      if let message = model.error {
        ActionErrorBanner(message: message) { model.error = nil }
          .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 6, trailing: 16))
          .listRowSeparator(.hidden)
          .listRowBackground(Color.clear)
      }
      if editing {
        suggestions
          .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 8, trailing: 16))
          .listRowSeparator(.hidden)
          .listRowBackground(Color.clear)
      }
      results
    }
    .listStyle(.plain)
    .scrollContentBackground(.hidden)
    .scrollDismissesKeyboard(.interactively)
    .contentMargins(.bottom, 18, for: .scrollContent)
    .refreshable { await reload() }
  }

  @ViewBuilder private var results: some View {
    switch model.state {
    case .idle, .loading:
      Group {
        if actions { StudioSkeleton(surface: .inbox) }
        else { ProgressView().frame(maxWidth: .infinity, minHeight: 100) }
      }
      .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 10, trailing: 16))
      .listRowSeparator(.hidden)
      .listRowBackground(Color.clear)
    case .failed(let reason):
      Group {
        if actions {
          ActionEmpty(icon: "CircleAlert", title: "Couldn’t load Inbox", message: "Check your connection, then try again.") {
            Task { await reload() }
          }
        } else {
          TriageEmpty(icon: "exclamationmark.circle", title: "Couldn’t load Inbox", message: reason,
                      button: "Try again") { Task { await reload() } }
        }
      }
      .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 10, trailing: 16))
      .listRowSeparator(.hidden)
      .listRowBackground(Color.clear)
    case .loaded:
      let sections = model.sections
      if sections.isEmpty && model.nextPage == nil {
        Group {
          if model.filters.hasFilters {
            TriageEmpty(icon: "magnifyingglass", title: "No matching items",
                        message: "Try another search or clear the current filters.", button: "Clear filters") {
              model.filters.reset()
            }
          } else if actions {
            ActionEmpty(icon: "CheckCheck", title: "You’re caught up",
                        message: model.filters.segment == .updates ? "New updates will appear here." : "New requests will appear here.")
          } else {
            TriageEmpty(icon: "checkmark", title: "You’re caught up",
                        message: model.filters.segment == .updates ? "New updates will appear here." : "New requests will appear here.")
          }
        }
        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 10, trailing: 16))
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
      }
      ForEach(sections) { section in
        if let title = section.title {
          TriageCaption(text: title)
            .listRowInsets(EdgeInsets(top: 8, leading: 16, bottom: 4, trailing: 16))
            .listRowSeparator(.hidden)
            .listRowBackground(Color.clear)
        }
        ForEach(section.items) { item in
          InboxResult(
            item: item,
            model: model,
            checking: checking?.id == item.id,
            open: { open(item) },
            snooze: { present(.snooze(item)) },
            wake: { perform(.wake, item) },
            done: { perform(.done, item) },
            withdraw: { checking = item }
          )
          .task(id: "\(item.id):\(model.loadedRevision)") { await model.loadInlineAsk(for: item) }
          .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            if item.canSnooze && model.inlinePhases[item.id] == nil {
              Button {
                present(.snooze(item))
              } label: {
                Label("Snooze", systemImage: "clock")
              }
              .tint(OA.swipeSnooze)
            }
            if item.canMarkDone {
              Button {
                perform(.done, item)
              } label: {
                Label("Done", systemImage: "checkmark")
              }
              .tint(OA.swipeDone)
            }
          }
          .listRowInsets(EdgeInsets(top: 5, leading: 16, bottom: 6, trailing: 16))
          .listRowSeparator(.hidden)
          .listRowBackground(Color.clear)
        }
      }
      if let page = model.nextPage {
        Group {
          if model.error != nil {
            Button("Try again") { model.error = nil }.buttonStyle(OAButtonStyle(minimumHitSize: 44))
          } else {
            ProgressView().frame(maxWidth: .infinity).task(id: page) { await model.loadMore() }
          }
        }
        .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 12, trailing: 16))
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
      }
    }
  }

  private func present(_ next: Sheet) {
    if editing {
      searchPresented = false
      UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
    model.revealedID = nil
    sheet = next
  }

  private func perform(_ action: InboxAction, _ item: InboxItem) {
    sheet = nil
    let message = switch action {
    case .snooze: "Snoozing item"
    case .wake: "Waking item"
    case .withdraw: "Withdrawing ask"
    case .done: "Marking update done"
    }
    UIAccessibility.post(notification: .announcement, argument: message)
    Task { await model.perform(action, on: item) }
  }

  private func open(_ item: InboxItem) {
    model.revealedID = nil
    if item.kind == "machine_update" { env.showAgentStatus(); return }
    // The existing handover confirmation is a workspace page, not an
    // artifact. Only follow the server's same-origin role proposal route.
    if item.kind == "role", item.href.hasPrefix("/agents/roles?proposal="),
       let url = URL(string: env.workspaceOrigin + item.href) {
      openURL(url)
      return
    }
    if item.kind == "away" { model.filters.select(InboxChip.unread); return }
    guard let artifact = item.artifact else { return }
    let discussion = item.decision?.status != "decided" && ["ask", "request", "mention", "comment", "reply"].contains(item.kind)
      && !(model.filters.segment == .updates && item.isOwnOpenAsk)
    path.append(.reader(ReaderTarget(
      artifactId: artifact.id, title: artifact.title, version: 0, backTitle: "Inbox",
      openSheet: discussion, linkedComment: discussion ? item.commentLink : nil
    )))
    Task { await model.opened(item) }
  }
}
