import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit)
import UIKit

/// DoR screen 2: Native Inbox (Needs you / Updates), inline ask
/// answering, honest swipe actions (#4433).
struct InboxView: View {
  @Bindable var model: InboxModel
  @Environment(StudioEnvironment.self) private var env
  @State private var path: [StudioRoute] = []
  @State private var searchText = ""
  @State private var searchPresented = false
  @State private var searchEditing = false
  @State private var selectedChip: InboxChip = .all

  private var searchActive: Bool {
    searchPresented || searchEditing || !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private var filterChips: [InboxChip] {
    model.segment == .needsYou
      ? [.all, .live, .blocking, .approvals, .snoozed]
      : [.all, .unread, .mentions, .replies]
  }

  private var hasActiveFilter: Bool {
    selectedChip != .all || !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  private var filteredItems: [InboxItem] {
    let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return model.visibleItems.filter { item in
      let matchesChip: Bool = switch selectedChip {
      case .all: true
      case .live: item.actor?.kind == .agent
      case .blocking: ["ask", "request", "role"].contains(item.kind)
      case .approvals: item.kind == "ask"
      case .snoozed: item.snoozed == true
      case .unread: item.readAt == nil
      case .mentions: item.kind == "mention"
      case .replies: item.kind == "reply"
      }
      guard matchesChip else { return false }
      guard !query.isEmpty else { return true }
      let fields: [String] = [
        item.artifact?.title,
        item.text,
        item.excerpt,
        item.actor?.name,
        item.kind,
        model.asks[item.id]?.ask.question,
      ].compactMap { $0 }
      return fields.contains { $0.lowercased().contains(query) }
    }
  }

  var body: some View {
    if let search = env.triage?.inbox {
      TriageInbox(model: search)
    } else {
      legacyInbox
    }
  }

  private var legacyInbox: some View {
    NavigationStack(path: $path) {
      content
        .background {
          SearchStateBridge { searchEditing = $0 }
        }
        .background(OA.bg.ignoresSafeArea())
        .navigationTitle("Inbox")
        .navigationBarTitleDisplayMode(.large)
        .searchable(
          text: $searchText,
          isPresented: $searchPresented,
          placement: .navigationBarDrawer(displayMode: .always),
          prompt: "Search Inbox"
        )
        .autocorrectionDisabled()
        .textInputAutocapitalization(.never)
        .onChange(of: searchPresented) { _, active in
          searchEditing = active
        }
        .onChange(of: searchActive, initial: true) { _, active in
          env.setSearching(active, for: .inbox)
        }
        .onChange(of: model.segment) { _, _ in
          selectedChip = .all
        }
        .onAppear { env.setSearching(searchActive, for: .inbox) }
        .onDisappear { searchEditing = false }
        .toolbar {
          ToolbarItem(placement: .topBarLeading) {
            WorkspaceToolbarButton(label: env.workspaceLabel, action: env.showWorkspaces)
          }
        }
        .navigationDestination(for: StudioRoute.self) { route in
          route.destination(env: env)
        }
    }
    .task { if model.state == .idle { await model.load() } }
  }

  private var segmentControls: some View {
    VStack(alignment: .leading, spacing: 10) {
      InboxSegmentControl(
        selection: model.segment,
        needsYouCount: model.badgeCount,
        unreadUpdatesCount: model.unreadUpdatesCount
      ) { segment in
        model.segment = segment
      }
      FilterStrip(choices: filterChips, selected: selectedChip) { chip in
        selectedChip = chip
      }
    }
  }

  @ViewBuilder private var unreadUpdatesBar: some View {
    if model.segment == .updates && model.unreadUpdatesCount > 0 {
      HStack {
        Text("\(model.unreadUpdatesCount) unread")
          .font(.footnote)
          .foregroundStyle(OA.text2)
        Spacer()
        Button("Mark all read") {
          Task { await model.markAllUpdatesRead() }
        }
        .buttonStyle(.borderless)
        .font(.footnote.weight(.semibold))
        .foregroundStyle(OA.accentFg)
        .disabled(model.markingAllRead)
        .accessibilityIdentifier("inbox-mark-all-read")
      }
    }
  }

  @ViewBuilder private var content: some View {
    switch model.state {
    case .idle, .loading:
      ScrollView {
        VStack(spacing: 24) {
          segmentControls
          ProgressView().frame(maxWidth: .infinity).padding(.top, 48)
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
      }
    case .failed(let message) where model.visibleItems.isEmpty:
      ScrollView {
        VStack(spacing: 16) {
          segmentControls
          StateMessage(
            systemImage: "wifi.exclamationmark", title: "Couldn't load your inbox", message: message,
            tint: OA.danger, tintSoft: OA.dangerSoft, retry: { Task { await model.load() } }
          )
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
      }
    default:
      if filteredItems.isEmpty {
        ScrollView {
          VStack(spacing: 11) {
            segmentControls
              .padding(.horizontal, 16)
              .padding(.top, 4)
            unreadUpdatesBar
              .padding(.horizontal, 16)
            emptyState
              .padding(.top, model.segment == .needsYou && !hasActiveFilter ? 72 : 0)
          }
          .padding(.bottom, 18)
        }
        .refreshable { await model.load() }
      } else {
        list
      }
    }
  }

  private var list: some View {
    List {
      segmentControls
        .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 8, trailing: 16))
        .listRowSeparator(.hidden)
        .listRowBackground(Color.clear)
      if model.segment == .updates && model.unreadUpdatesCount > 0 {
        unreadUpdatesBar
          .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 8, trailing: 16))
          .listRowSeparator(.hidden)
          .listRowBackground(Color.clear)
      }
      if let message = model.actionError {
        ActionErrorBanner(message: message) { model.actionError = nil }
          .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 6, trailing: 16))
          .listRowSeparator(.hidden)
          .listRowBackground(Color.clear)
          .transition(.move(edge: .top).combined(with: .opacity))
      }
      ForEach(Array(filteredItems.enumerated()), id: \.element.id) { index, item in
        row(item)
          .task(id: model.inboxRevision) { await model.loadVisibleAsk(item) }
          .listRowInsets(EdgeInsets(top: index == 0 ? 4 : 5.5, leading: 16, bottom: 5.5, trailing: 16))
          .listRowSeparator(.hidden)
          .listRowBackground(Color.clear)
      }
    }
    .listStyle(.plain)
    .scrollContentBackground(.hidden)
    .scrollDismissesKeyboard(.interactively)
    .contentMargins(.bottom, 18, for: .scrollContent)
    .refreshable { await model.load() }
    .oaAnimation(.snappy(duration: 0.2), value: model.actionError)
  }

  @ViewBuilder private func row(_ item: InboxItem) -> some View {
    if item.kind == "ask" {
      AskInboxCard(
        item: item,
        ask: model.asks[item.id]?.ask,
        canDecide: model.canAnswerInline(itemId: item.id),
        picked: model.picked[item.id],
        answered: model.answered[item.id],
        onPick: { model.pick(itemId: item.id, optionId: $0) },
        onSend: {
          Task {
            if await model.sendAnswer(itemId: item.id) {
              UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            }
          }
        },
        onInspect: { open(item, sheet: false) }
      )
    } else if Presentation.allowsSwipeActions(item) {
      UpdateInboxCard(
        item: item,
        onRead: { open(item, sheet: false) },
        onReply: { open(item, sheet: false, voice: true) },
        onSnooze: { Task { await model.snooze(item) } },
        onDone: { Task { await model.markDone(item) } }
      )
      .swipeActions(edge: .trailing, allowsFullSwipe: false) {
        Button {
          Task { await model.markDone(item) }
        } label: {
          Label("Done", systemImage: "checkmark")
        }
        .tint(OA.swipeDone)
        Button {
          Task { await model.snooze(item) }
        } label: {
          Label("Snooze", systemImage: "clock")
        }
        .tint(OA.swipeSnooze)
      }
    } else {
      UpdateInboxCard(
        item: item,
        onRead: { open(item, sheet: false) },
        onReply: { open(item, sheet: false, voice: true) }
      )
    }
  }

  private func open(_ item: InboxItem, sheet: Bool, voice: Bool = false) {
    if item.kind == "machine_update" {
      env.showAgentStatus()
      return
    }
    guard let artifact = item.artifact else { return }
    path.append(.reader(ReaderTarget(
      artifactId: artifact.id, title: artifact.title, version: 0, backTitle: "Inbox", openSheet: sheet,
      openVoice: voice, replyThreadId: voice ? Presentation.threadId(fromHref: item.href) : nil
    )))
  }

  @ViewBuilder private var emptyState: some View {
    if hasActiveFilter {
      TriageEmpty(
        icon: "magnifyingglass",
        title: "No matching items",
        message: "Try another search or clear the current filters.",
        button: "Clear filters"
      ) {
        searchText = ""
        selectedChip = .all
      }
    } else {
      switch model.segment {
      case .needsYou:
        StateMessage(
          glyph: "\u{2713}", title: "All caught up",
          message: "No agents are waiting on you right now. You will get a notification when a new decision lands.",
          topPadding: 0
        )
      case .updates:
        StateMessage(
          systemImage: "tray", title: "No updates", message: "Replies, shares and mentions land here.",
          tint: OA.muted, tintSoft: OA.fill
        )
      }
    }
  }
}

// MARK: - Cards

private struct CardTopRow: View {
  let pill: Presentation.Pill
  let time: String

  var body: some View {
    HStack(spacing: 6) {
      OAPill(text: pill.text, tone: pill.tone)
      Spacer(minLength: 6)
      Text(time).oaText(11.5).foregroundStyle(OA.muted).lineLimit(1).fixedSize()
    }
  }
}

struct AskInboxCard: View {
  let item: InboxItem
  let ask: CommentAsk?
  /// Only the decider gets options and Send answer; others open the page.
  let canDecide: Bool
  let picked: String?
  let answered: String?
  let onPick: (String) -> Void
  let onSend: () -> Void
  let onInspect: () -> Void

  var body: some View {
    OACard {
      CardTopRow(pill: Presentation.inboxPill(for: item), time: Presentation.relativeTime(item.createdAt))
      Text(item.artifact?.title ?? "Untitled")
        .oaText(15, 650)
        .foregroundStyle(OA.text)
        .fixedSize(horizontal: false, vertical: true)
      Text(Presentation.inboxBody(for: item, ask: ask))
        .oaText(13)
        .foregroundStyle(OA.text2)
        .fixedSize(horizontal: false, vertical: true)

      if let answered {
        Label {
          Text("Answered: \(answered)" + (item.actor.map { " (sent to \($0.name))" } ?? ""))
        } icon: {
          Image(systemName: "checkmark")
        }
        .labelStyle(TightLabelStyle())
        .font(.oa(13, .semibold))
        .foregroundStyle(OA.success)
        .padding(.vertical, 10)
        .padding(.horizontal, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(OA.successSoft, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      } else if let ask, !ask.options.isEmpty, canDecide {
        VStack(spacing: 7) {
          ForEach(ask.options) { option in
            AskOptionRow(label: option.label, picked: picked == option.id) { onPick(option.id) }
          }
        }
        HStack(spacing: 8) {
          Button("Inspect page", action: onInspect).buttonStyle(OAButtonStyle(minimumHitSize: 44))
          Spacer(minLength: 8)
          Button("Send answer", action: onSend)
            .buttonStyle(OAButtonStyle(kind: .accent, minimumHitSize: 44))
            .disabled(picked == nil)
        }
        .padding(.top, 2)
      } else {
        if ask != nil, !canDecide {
          Text("Someone else decides this one; you can weigh in on the page.")
            .font(.oa(12.5))
            .foregroundStyle(OA.muted)
            .fixedSize(horizontal: false, vertical: true)
        }
        HStack {
          Button(ask != nil && !canDecide ? "Inspect page" : "Open page to answer", action: onInspect)
            .buttonStyle(OAButtonStyle(minimumHitSize: 44))
          Spacer()
        }
        .padding(.top, 2)
      }
    }
  }
}

struct AskOptionRow: View {
  let label: String
  let picked: Bool
  let action: () -> Void

  var body: some View {
    Button(action: action) {
      HStack(spacing: 8) {
        Text(label)
          .multilineTextAlignment(.leading)
          .fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 8)
        if picked { Image(systemName: "checkmark").font(.system(size: 12, weight: .bold)) }
      }
      .oaText(13, picked ? 600 : 500)
      .foregroundStyle(picked ? OA.accentFg : OA.text)
      .padding(.vertical, 11)
      .padding(.horizontal, 12)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(picked ? OA.accentSoft : OA.surface2, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      .overlay(
        RoundedRectangle(cornerRadius: 10, style: .continuous)
          .strokeBorder(picked ? OA.accent : OA.sep, lineWidth: 1)
      )
      .contentShape(OAHitArea())
    }
    .buttonStyle(.plain)
    .accessibilityAddTraits(picked ? .isSelected : [])
  }
}

struct UpdateInboxCard: View {
  let item: InboxItem
  let onRead: () -> Void
  let onReply: () -> Void
  var onSnooze: (() -> Void)? = nil
  var onDone: (() -> Void)? = nil
  /// `false` inside an `OASwipeRow`, which draws the card's chrome.
  var chrome = true

  var body: some View {
    OACard(chrome: chrome) {
      HStack(spacing: 6) {
        CardTopRow(pill: Presentation.inboxPill(for: item), time: Presentation.relativeTime(item.createdAt))
        if onSnooze != nil || onDone != nil {
          Menu {
            if let onSnooze {
              Button(action: onSnooze) { Label("Snooze 1 hour", systemImage: "clock") }
            }
            if let onDone {
              Button(action: onDone) { Label("Mark done", systemImage: "checkmark") }
            }
            if item.kind == "machine_update" {
              Button(action: onRead) { Label("Agents", systemImage: "dot.radiowaves.left.and.right") }
            } else if item.artifact != nil {
              Button(action: onRead) { Label("Read", systemImage: "doc.text") }
            }
          } label: {
            Image(systemName: "ellipsis")
              .font(.system(size: 13, weight: .semibold))
              .foregroundStyle(OA.muted)
              .frame(minWidth: 28, minHeight: 28)
              .contentShape(OAHitArea())
          }
          .buttonStyle(.borderless)
          .accessibilityLabel("More actions")
        }
      }
      Text(item.artifact?.title ?? item.text)
        .oaText(14.5, 650)
        .foregroundStyle(OA.text)
        .fixedSize(horizontal: false, vertical: true)
      if item.kind == "machine_update" {
        if item.artifact != nil {
          Text(Presentation.inboxBody(for: item, ask: nil))
            .oaText(13)
            .foregroundStyle(OA.text2)
            .fixedSize(horizontal: false, vertical: true)
        }
        HStack {
          Spacer()
          Button("Agents", action: onRead).buttonStyle(OAButtonStyle(kind: .accent))
        }
        .padding(.top, 2)
      } else if item.artifact != nil {
        Text(Presentation.inboxBody(for: item, ask: nil))
          .oaText(13)
          .foregroundStyle(OA.text2)
          .fixedSize(horizontal: false, vertical: true)
        HStack(spacing: 8) {
          Button("Read", action: onRead).buttonStyle(OAButtonStyle(minimumHitSize: 44))
          Button(action: onReply) {
            HStack(spacing: 8) {
              OAIcon(.mic, size: 13)
              Text("Voice reply")
            }
          }
          .buttonStyle(OAButtonStyle(minimumHitSize: 44))
        }
        .padding(.top, 2)
      }
    }
    .accessibilityActions {
      if let onSnooze { Button("Snooze 1 hour", action: onSnooze) }
      if let onDone { Button("Mark done", action: onDone) }
    }
  }
}

/// `.swipe-front`: the compact row the DoR draws beside the open swipe
/// actions. Padding 12/14, gap 5; pill and 12px time, 650 14 title, 12.5
/// body, no buttons.
struct SwipeFrontRow: View {
  let item: InboxItem

  var body: some View {
    let pill = Presentation.inboxPill(for: item)
    VStack(alignment: .leading, spacing: 5) {
      HStack(alignment: .top, spacing: 0) {
        OAPill(text: pill.text, tone: pill.tone)
        Spacer(minLength: 6)
        Text(Presentation.relativeTime(item.createdAt))
          .oaText(12)
          .foregroundStyle(OA.muted)
          .lineLimit(1)
          .fixedSize()
      }
      Text(item.artifact?.title ?? item.text)
        .oaText(14, 650)
        .foregroundStyle(OA.text)
        .fixedSize(horizontal: false, vertical: true)
      if item.artifact != nil {
        Text(Presentation.inboxBody(for: item, ask: nil))
          .oaText(12.5)
          .foregroundStyle(OA.text2)
          .fixedSize(horizontal: false, vertical: true)
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(EdgeInsets(top: 12, leading: 14, bottom: 12, trailing: 14))
  }
}

/// A failed answer, snooze or done: says what happened, dismissible.
struct ActionErrorBanner: View {
  let message: String
  let onDismiss: () -> Void

  var body: some View {
    HStack(alignment: .top, spacing: 8) {
      Image(systemName: "exclamationmark.circle")
        .font(.system(size: 13, weight: .semibold))
        .accessibilityHidden(true)
      Text(message).font(.oa(12.5, .medium)).fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 4)
      Button(action: onDismiss) {
        Image(systemName: "xmark")
          .font(.system(size: 11, weight: .bold))
          .contentShape(OAHitArea())
      }
      .buttonStyle(.plain)
      .accessibilityLabel("Dismiss")
    }
    .foregroundStyle(OA.danger)
    .padding(.vertical, 9)
    .padding(.horizontal, 11)
    .background(OA.dangerSoft, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    .accessibilityElement(children: .contain)
  }
}

struct TightLabelStyle: LabelStyle {
  var spacing: CGFloat = 5
  func makeBody(configuration: Configuration) -> some View {
    HStack(spacing: spacing) {
      configuration.icon
      configuration.title
    }
  }
}
#endif
