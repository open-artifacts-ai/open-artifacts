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
  @State private var editing = false
  @State private var sheet: Sheet?
  @State private var checking: InboxItem?

  private var searchActive: Bool {
    editing || !model.filters.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  var body: some View {
    NavigationStack(path: $path) {
      VStack(spacing: 0) {
        controls
        if let message = model.error {
          ActionErrorBanner(message: message) { model.error = nil }.padding(.horizontal, 16)
        }
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 11) {
            if editing { suggestions }
            results
          }
          .padding(.horizontal, 16).padding(.top, 4).padding(.bottom, 18)
        }
        .scrollDismissesKeyboard(.interactively)
        .refreshable { await reload() }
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
      }
      .background(OA.bg.ignoresSafeArea())
      .navigationTitle("Inbox")
      .navigationBarTitleDisplayMode(.large)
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
        Text("Updates")
          .tag(Optional(InboxModel.Segment.updates))
      }
      .pickerStyle(.segmented)
      .labelsHidden()
      .accessibilityLabel("Inbox section")

      SearchField(
        text: Binding(get: { model.filters.text }, set: { model.filters.search($0) }),
        prompt: "Search Inbox",
        live: true,
        onFocus: { editing = $0 }
      )
      FilterStrip(choices: model.filters.chips, selected: model.filters.chip) { model.filters.select($0) }
    }
    .padding(.horizontal, 16)
    .padding(.top, 4)
    .padding(.bottom, 10)
  }

  private var suggestions: some View {
    VStack(alignment: .leading, spacing: 11) {
      HStack {
        Text("Search by").oaText(15, 700).foregroundStyle(OA.text)
        Spacer()
        Button { present(.saved) } label: {
          Text("Save filter").font(.subheadline).foregroundStyle(OA.accentFg).contentShape(OAHitArea())
        }
      }
      OAFlowLayout(spacing: 8) {
        ForEach(model.suggestions, id: \.self) { value in
          FilterChip(title: value, wrapped: true) { model.filters.insert(value) }
        }
      }
    }
  }

  private var actions: Bool { env.workspace?.features.inboxSkeleton == true }

  @ViewBuilder private var results: some View {
    switch model.state {
    case .idle, .loading:
      if actions { StudioSkeleton(surface: .inbox) }
      else { ProgressView().frame(maxWidth: .infinity, minHeight: 100) }
    case .failed(let reason):
      if actions {
        ActionEmpty(icon: "CircleAlert", title: "Couldn’t load Inbox", message: "Check your connection, then try again.") {
          Task { await reload() }
        }
      } else {
        TriageEmpty(icon: "exclamationmark.circle", title: "Couldn’t load Inbox", message: reason,
                    button: "Try again") { Task { await reload() } }
      }
    case .loaded:
      let sections = model.sections
      if sections.isEmpty && model.nextPage == nil {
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
      ForEach(sections) { section in
        if let title = section.title { TriageCaption(text: title) }
        ForEach(section.items) { item in
          InboxResult(item: item, model: model, checking: checking?.id == item.id,
                      open: { open(item) }, snooze: { present(.snooze(item)) },
                      wake: { perform(.wake, item) }, done: { perform(.done, item) },
                      withdraw: { checking = item })
        }
      }
      if let page = model.nextPage {
        if model.error != nil {
          Button("Try again") { model.error = nil }.buttonStyle(OAButtonStyle(minimumHitSize: 44))
        } else {
          ProgressView().frame(maxWidth: .infinity).task(id: page) { await model.loadMore() }
        }
      }
    }
  }

  private func present(_ next: Sheet) {
    if editing {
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
