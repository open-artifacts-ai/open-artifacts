import OpenArtifactsCore
import SwiftUI
import UIKit

/// One resolved recipient shown in the composer's "Who is notified" row and
/// native participant checklist (`t1ia9hczm6Ud8YjC#notify`, `#5649`).
struct ComposerNotifyRecipient: Equatable, Identifiable, Sendable {
  enum Kind: Equatable, Sendable {
    /// Implicit page agent on a new note or anchored comment (toggled locally on `CommentDraft`).
    case pageAgent
    /// Participating agent on an existing thread (toggled via `ReaderModel.setThreadAgent`).
    case threadAgent(threadID: String, key: String, canToggle: Bool, owner: String?)
    /// Explicitly `@`-mentioned agent or person in the current draft (stays labeled "Mentioned" until removed).
    case explicitMention(isAgent: Bool)
    /// Human participant in an existing thread (ordinary human notifications unchanged).
    case threadPerson
  }

  let id: String
  let name: String
  let displayHandle: String
  let isNotified: Bool
  let subtitle: String
  let kind: Kind

  var isToggleable: Bool {
    switch kind {
    case .pageAgent: true
    case .threadAgent(_, _, let canToggle, _): canToggle
    case .explicitMention, .threadPerson: false
    }
  }
}

/// Deterministic notification state for a new thread, anchored comment, reply, or open thread.
struct ComposerNotifyState: Equatable, Sendable {
  enum Resolution: Equatable, Sendable {
    case resolved
    case loadingRecipients
    case unresolvedReply(message: String)
  }

  let recipients: [ComposerNotifyRecipient]
  let resolution: Resolution

  init(recipients: [ComposerNotifyRecipient], resolution: Resolution = .resolved) {
    self.recipients = recipients
    self.resolution = resolution
  }

  var isUnresolvedReply: Bool { resolution != .resolved }
  var isLoadingRecipients: Bool { resolution == .loadingRecipients }
  var unresolvedErrorMessage: String? {
    if case .unresolvedReply(let message) = resolution { return message }
    return nil
  }
  /// True when reply recipients are still loading or failed to resolve and posting must stay blocked.
  var blocksSend: Bool { isUnresolvedReply }

  var isEmpty: Bool { resolution == .resolved && recipients.isEmpty }
  var activeRecipients: [ComposerNotifyRecipient] { recipients.filter(\.isNotified) }
  var hasActiveRecipients: Bool { !activeRecipients.isEmpty }

  /// Primary directly-toggleable agent shown inline in the Notify row, preferring hosted `@Assistant`.
  var primaryToggle: ComposerNotifyRecipient? {
    if let hosted = recipients.first(where: {
      $0.isToggleable && $0.id == MentionTarget.hostedAssistantKey
    }) {
      return hosted
    }
    return recipients.first(where: \.isToggleable)
  }

  /// Static leading recipient when no agent is toggleable (explicit `@`-mention or view-only participants).
  var primaryStatic: ComposerNotifyRecipient? {
    primaryToggle == nil ? recipients.first : nil
  }

  /// Remaining recipients beside the primary inline recipient.
  var secondaryRecipients: [ComposerNotifyRecipient] {
    if let primary = primaryToggle {
      return recipients.filter { $0.id != primary.id }
    }
    return Array(recipients.dropFirst())
  }

  /// Active (currently notified) recipients beside the primary inline recipient.
  var activeSecondaryRecipients: [ComposerNotifyRecipient] {
    secondaryRecipients.filter(\.isNotified)
  }

  /// Show "No one" ONLY when recipients are verified resolved and zero recipients remain active.
  var showsNoOne: Bool {
    resolution == .resolved && primaryToggle != nil && !hasActiveRecipients
  }

  /// Show a remaining name, `+N`, or "Manage" button that opens the native participant checklist.
  var showsChecklistTrigger: Bool {
    !secondaryRecipients.isEmpty
  }

  /// Compact label for the secondary pill beside the primary toggle/recipient.
  /// Counts only active secondary recipients; falls back to "Manage" when muted
  /// secondary entries exist so the checklist stays reachable without misreporting a count.
  var secondaryTriggerLabel: String? {
    guard !secondaryRecipients.isEmpty else { return nil }
    let active = activeSecondaryRecipients
    switch active.count {
    case 0:
      return "Manage"
    case 1:
      return active[0].displayHandle
    default:
      return "+\(active.count)"
    }
  }

  /// VoiceOver label for the secondary checklist trigger, announcing only active secondary recipients.
  var secondaryTriggerAccessibilityLabel: String? {
    guard !secondaryRecipients.isEmpty else { return nil }
    let active = activeSecondaryRecipients
    switch active.count {
    case 0:
      return "Manage thread participants"
    case 1:
      return "1 more recipient, \(active[0].displayHandle). Show all recipients"
    default:
      let names = active.map(\.displayHandle).joined(separator: ", ")
      return "\(active.count) more recipients, \(names). Show all recipients"
    }
  }

  static func resolve(
    pageAgent: MentionTarget?,
    thread: CommentThread?,
    replyThreadID: String? = nil,
    commentsState: LoadState = .loaded,
    draft: CommentDraft,
    canWriteComments: Bool = true
  ) -> ComposerNotifyState {
    if let thread {
      return resolveReply(thread: thread, draft: draft, canWriteComments: canWriteComments)
    }
    if replyThreadID != nil {
      switch commentsState {
      case .idle, .loading:
        return ComposerNotifyState(recipients: [], resolution: .loadingRecipients)
      case .failed(let message):
        return ComposerNotifyState(
          recipients: [],
          resolution: .unresolvedReply(message: "Couldn’t load recipients. \(message)")
        )
      case .loaded:
        return ComposerNotifyState(
          recipients: [],
          resolution: .unresolvedReply(message: "Couldn’t verify who will be notified on this thread.")
        )
      }
    }
    return resolveNewThread(pageAgent: pageAgent, draft: draft)
  }

  static func resolveLegacy(
    pageAgent: MentionTarget?,
    notifyPageAgent: Bool
  ) -> ComposerNotifyState {
    guard let pageAgent else { return ComposerNotifyState(recipients: []) }
    let item = ComposerNotifyRecipient(
      id: pageAgent.key ?? pageAgent.id,
      name: pageAgent.name,
      displayHandle: "@\(pageAgent.name)",
      isNotified: notifyPageAgent,
      subtitle: notifyPageAgent ? "Page agent" : "Not notified",
      kind: .pageAgent
    )
    return ComposerNotifyState(recipients: [item])
  }

  private static func resolveNewThread(
    pageAgent: MentionTarget?,
    draft: CommentDraft
  ) -> ComposerNotifyState {
    let mentionedAgents = draft.recipients.filter { $0.key != nil }
    let mentionedPeople = draft.recipients.filter { $0.key == nil }
    var items: [ComposerNotifyRecipient] = []

    // When any agent is explicitly @-mentioned on a new thread, the server does not
    // add the implicit page agent (matching notifyChip.tsx and resolvedNotifyPageAgent).
    if mentionedAgents.isEmpty, let agent = pageAgent {
      items.append(ComposerNotifyRecipient(
        id: agent.key ?? agent.id,
        name: agent.name,
        displayHandle: "@\(agent.name)",
        isNotified: draft.notifyPageAgent,
        subtitle: draft.notifyPageAgent ? "Page agent" : "Not notified",
        kind: .pageAgent
      ))
    }

    for target in mentionedAgents {
      items.append(ComposerNotifyRecipient(
        id: target.key ?? target.id,
        name: target.name,
        displayHandle: "@\(target.name)",
        isNotified: true,
        subtitle: "Mentioned",
        kind: .explicitMention(isAgent: true)
      ))
    }

    for person in mentionedPeople {
      items.append(ComposerNotifyRecipient(
        id: person.id,
        name: person.name,
        displayHandle: "@\(person.name)",
        isNotified: true,
        subtitle: "Mentioned",
        kind: .explicitMention(isAgent: false)
      ))
    }

    return ComposerNotifyState(recipients: items)
  }

  private static func resolveReply(
    thread: CommentThread,
    draft: CommentDraft,
    canWriteComments: Bool
  ) -> ComposerNotifyState {
    let mentionedAgentKeys = Set(draft.mentionedAgentKeys)
    let mentionedPersonIDs = Set(draft.recipients.filter { $0.key == nil }.compactMap(\.userID))
    let mentionedPersonNames = Set(draft.recipients.filter { $0.key == nil }.map(\.name))

    var items: [ComposerNotifyRecipient] = []
    var seen = Set<String>()

    for agent in thread.agents ?? [] {
      guard seen.insert(agent.key).inserted else { continue }
      if mentionedAgentKeys.contains(agent.key) {
        items.append(ComposerNotifyRecipient(
          id: agent.key,
          name: agent.name,
          displayHandle: "@\(agent.name)",
          isNotified: true,
          subtitle: "Mentioned",
          kind: .explicitMention(isAgent: true)
        ))
      } else {
        items.append(ComposerNotifyRecipient(
          id: agent.key,
          name: agent.name,
          displayHandle: "@\(agent.name)",
          isNotified: agent.isNotified,
          subtitle: agent.isNotified ? "Gets replies" : "Not notified",
          kind: .threadAgent(
            threadID: thread.id,
            key: agent.key,
            canToggle: canWriteComments && agent.canRemove,
            owner: agent.owner
          )
        ))
      }
    }

    for target in draft.recipients {
      let keyOrID = target.key ?? target.id
      guard seen.insert(keyOrID).inserted else { continue }
      items.append(ComposerNotifyRecipient(
        id: keyOrID,
        name: target.name,
        displayHandle: "@\(target.name)",
        isNotified: true,
        subtitle: "Mentioned",
        kind: .explicitMention(isAgent: target.key != nil)
      ))
    }

    for comment in thread.comments {
      guard comment.author.kind != .agent, comment.author.me != true else { continue }
      if let uid = comment.author.id, mentionedPersonIDs.contains(uid) { continue }
      if comment.author.id == nil, mentionedPersonNames.contains(comment.author.name) { continue }
      let personKey = "thread-person:" + (comment.author.id ?? comment.author.name)
      guard seen.insert(personKey).inserted else { continue }
      items.append(ComposerNotifyRecipient(
        id: personKey,
        name: comment.author.name,
        displayHandle: comment.author.name,
        isNotified: true,
        subtitle: "In thread",
        kind: .threadPerson
      ))
    }

    return ComposerNotifyState(recipients: items)
  }
}

enum NotifyRowStyle {
  /// Embedded inside the `OA.surface2` composer card between the draft editor and toolbar.
  case embedded
  /// Standalone semantic card (used before voice posting and inside an open thread).
  case standalone
}

/// One-tap "Who is notified" row matching `t1ia9hczm6Ud8YjC#notify`.
struct ComposerNotifyRow: View {
  @Bindable var session: ReaderConversation
  var threadOverride: CommentThread? = nil
  var style: NotifyRowStyle = .embedded
  @State private var showChecklist = false

  private var activeThread: CommentThread? {
    threadOverride ?? session.thread(session.threadID)
  }

  private var activeReplyThreadID: String? {
    threadOverride?.id ?? session.threadID
  }

  private var activeDraft: CommentDraft {
    threadOverride != nil ? CommentDraft() : session.draft
  }

  private var state: ComposerNotifyState {
    ComposerNotifyState.resolve(
      pageAgent: session.reader.pageAgent,
      thread: activeThread,
      replyThreadID: activeReplyThreadID,
      commentsState: session.reloadingRecipients ? .loading : session.reader.commentsState,
      draft: activeDraft,
      canWriteComments: session.reader.canWriteComments && session.reader.discussion != nil
    )
  }

  var body: some View {
    if !state.isEmpty {
      NotifyRowContent(
        state: state,
        style: style,
        updatingKey: session.updatingAgentKey,
        disabled: session.reader.sending || session.isUpdatingRecipients || session.reloadingRecipients,
        onToggle: { handleToggle($0) },
        onOpenChecklist: { showChecklist = true },
        onRetryResolve: {
          Task { await session.reloadRecipients() }
        }
      )
      .sheet(isPresented: $showChecklist) {
        NotifyRecipientsSheet(
          state: state,
          updatingKey: session.updatingAgentKey,
          disabled: session.reader.sending || session.isUpdatingRecipients,
          errorMessage: session.failedAgentUpdate != nil ? session.reader.actionError : nil,
          onToggle: { handleToggle($0) },
          onRetry: {
            Task { await session.retryFailedAgentUpdate() }
          }
        )
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
      }
    }
  }

  private func handleToggle(_ recipient: ComposerNotifyRecipient) {
    switch recipient.kind {
    case .pageAgent:
      session.draft.notifyPageAgent.toggle()
      let announcement = session.draft.notifyPageAgent
        ? "Notifying \(recipient.displayHandle)"
        : (ComposerNotifyState.resolve(
            pageAgent: session.reader.pageAgent,
            thread: activeThread,
            replyThreadID: activeReplyThreadID,
            commentsState: session.reloadingRecipients ? .loading : session.reader.commentsState,
            draft: activeDraft,
            canWriteComments: session.reader.canWriteComments && session.reader.discussion != nil
          ).showsNoOne ? "No one will be notified" : "Not notifying \(recipient.displayHandle)")
      UIAccessibility.post(notification: .announcement, argument: announcement)
    case .threadAgent(let threadID, let key, let canToggle, _):
      guard canToggle else { return }
      Task {
        await session.toggleThreadAgent(
          key: key,
          name: recipient.name,
          in: threadID,
          currentlyNotified: recipient.isNotified
        )
      }
    case .explicitMention, .threadPerson:
      break
    }
  }
}

/// Coordinates "Who is notified" resolution, thread-agent mute/restore confirmation,
/// and recipient reload retries for legacy composers (`VoiceComposerSheet` and `CommentsSheet`).
@MainActor
@Observable
final class LegacyNotifyController {
  struct FailedAgentUpdate: Equatable, Sendable {
    let threadID: String
    let agentKey: String
    let agentName: String
    let removed: Bool
  }

  let model: ReaderModel
  let replyThreadID: String?
  var draft = CommentDraft()
  var updatingAgentKey: String?
  var failedAgentUpdate: FailedAgentUpdate?
  var reloadingRecipients = false

  init(model: ReaderModel, replyThreadID: String? = nil) {
    self.model = model
    self.replyThreadID = replyThreadID
  }

  var isUpdatingRecipients: Bool { updatingAgentKey != nil }

  var activeThread: CommentThread? {
    guard let replyThreadID else { return nil }
    return model.threads.first { $0.id == replyThreadID }
  }

  /// True when replying to a thread whose participants have not resolved yet.
  var hasUnresolvedReplyTarget: Bool {
    guard replyThreadID != nil else { return false }
    return activeThread == nil
  }

  /// Blocks posting while a thread-agent mute/restore is awaiting server confirmation
  /// or while reply recipients remain unresolved.
  var blocksSend: Bool {
    isUpdatingRecipients || hasUnresolvedReplyTarget
  }

  var state: ComposerNotifyState {
    var effectiveDraft = draft
    effectiveDraft.notifyPageAgent = model.notifyPageAgent
    if let replyThreadID {
      return ComposerNotifyState.resolve(
        pageAgent: model.pageAgent,
        thread: activeThread,
        replyThreadID: replyThreadID,
        commentsState: reloadingRecipients ? .loading : model.commentsState,
        draft: effectiveDraft,
        canWriteComments: model.canWriteComments && model.discussion != nil
      )
    }
    if !effectiveDraft.recipients.isEmpty {
      return ComposerNotifyState.resolve(
        pageAgent: model.pageAgent,
        thread: nil,
        replyThreadID: nil,
        commentsState: model.commentsState,
        draft: effectiveDraft,
        canWriteComments: model.canWriteComments && model.discussion != nil
      )
    }
    return ComposerNotifyState.resolveLegacy(
      pageAgent: model.pageAgent,
      notifyPageAgent: model.notifyPageAgent
    )
  }

  func toggle(_ recipient: ComposerNotifyRecipient) async {
    switch recipient.kind {
    case .pageAgent:
      model.notifyPageAgent.toggle()
      let announcement = model.notifyPageAgent
        ? "Notifying \(recipient.displayHandle)"
        : "No one will be notified"
      UIAccessibility.post(notification: .announcement, argument: announcement)
    case .threadAgent(let threadID, let key, let canToggle, _):
      guard canToggle, !isUpdatingRecipients,
            let thread = model.threads.first(where: { $0.id == threadID }) else { return }
      let nextRemoved = recipient.isNotified
      updatingAgentKey = key
      failedAgentUpdate = nil
      defer { updatingAgentKey = nil }
      let ok = await model.setThreadAgent(key, in: thread, removed: nextRemoved)
      if ok {
        let updated = state
        let announcement = nextRemoved
          ? (updated.showsNoOne ? "No one will be notified" : "Not notifying \(recipient.displayHandle)")
          : "Notifying \(recipient.displayHandle)"
        UIAccessibility.post(notification: .announcement, argument: announcement)
      } else {
        failedAgentUpdate = FailedAgentUpdate(
          threadID: threadID,
          agentKey: key,
          agentName: recipient.name,
          removed: nextRemoved
        )
      }
    case .explicitMention, .threadPerson:
      break
    }
  }

  func retryFailedAgentUpdate() async {
    guard let failed = failedAgentUpdate, !isUpdatingRecipients,
          let thread = model.threads.first(where: { $0.id == failed.threadID }) else { return }
    updatingAgentKey = failed.agentKey
    defer { updatingAgentKey = nil }
    let ok = await model.setThreadAgent(failed.agentKey, in: thread, removed: failed.removed)
    if ok {
      failedAgentUpdate = nil
    }
  }

  func reloadRecipients() async {
    guard !reloadingRecipients, !model.offline else { return }
    reloadingRecipients = true
    defer { reloadingRecipients = false }
    await model.loadComments()
  }

  /// Sends a legacy voice comment or reply only after recipient resolution and any
  /// in-flight thread-agent mute/restore have confirmed.
  @discardableResult
  func send(text: String) async -> Bool {
    await send(draft: CommentDraft(text, notifyPageAgent: model.notifyPageAgent))
  }

  /// Sends a legacy voice comment or reply while preserving committed mention
  /// identities (`MentionTarget` keys and member IDs) on the outgoing request.
  @discardableResult
  func send(draft: CommentDraft) async -> Bool {
    let trimmed = draft.text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, !model.sending, !blocksSend else { return false }
    var outgoing = draft
    if replyThreadID == nil {
      outgoing.notifyPageAgent = model.notifyPageAgent
    }
    let original = model.draft
    model.draft = trimmed
    if await model.sendDraft(outgoing, replyTo: replyThreadID) {
      failedAgentUpdate = nil
      return true
    }
    if replyThreadID != nil { model.draft = original }
    return false
  }
}

/// Legacy composer variant (used when `nativeComments == false`) supporting both new notes
/// (`ReaderModel.notifyPageAgent`) and voice replies with actual thread-agent opt-out controls.
struct LegacyNotifyRow: View {
  private let externalController: LegacyNotifyController?
  @State private var ownedController: LegacyNotifyController?
  var style: NotifyRowStyle = .embedded
  @State private var showChecklist = false

  init(controller: LegacyNotifyController, style: NotifyRowStyle = .embedded) {
    self.externalController = controller
    self._ownedController = State(initialValue: nil)
    self.style = style
  }

  init(model: ReaderModel, style: NotifyRowStyle = .embedded) {
    self.externalController = nil
    self._ownedController = State(initialValue: LegacyNotifyController(model: model))
    self.style = style
  }

  private var controller: LegacyNotifyController? {
    externalController ?? ownedController
  }

  var body: some View {
    if let controller {
      let state = controller.state
      if !state.isEmpty {
        NotifyRowContent(
          state: state,
          style: style,
          updatingKey: controller.updatingAgentKey,
          disabled: controller.model.sending || controller.isUpdatingRecipients || controller.reloadingRecipients,
          onToggle: { recipient in
            Task { await controller.toggle(recipient) }
          },
          onOpenChecklist: { showChecklist = true },
          onRetryResolve: {
            Task { await controller.reloadRecipients() }
          }
        )
        .sheet(isPresented: $showChecklist) {
          NotifyRecipientsSheet(
            state: controller.state,
            updatingKey: controller.updatingAgentKey,
            disabled: controller.model.sending || controller.isUpdatingRecipients,
            errorMessage: controller.failedAgentUpdate != nil ? controller.model.actionError : nil,
            onToggle: { recipient in
              Task { await controller.toggle(recipient) }
            },
            onRetry: {
              Task { await controller.retryFailedAgentUpdate() }
            }
          )
          .presentationDetents([.medium, .large])
          .presentationDragIndicator(.visible)
        }
      }
    }
  }
}

/// Shared visual presentation of the "Who is notified" row (`t1ia9hczm6Ud8YjC#notify`):
/// 13pt semibold capsule (28pt tall inside a 48pt hit target so `.medium` sheet scaling
/// still clears 44pt) with `checkmark.circle.fill` / `circle`, wrapping cleanly at larger text sizes.
private struct NotifyRowContent: View {
  let state: ComposerNotifyState
  let style: NotifyRowStyle
  let updatingKey: String?
  let disabled: Bool
  let onToggle: @MainActor (ComposerNotifyRecipient) -> Void
  let onOpenChecklist: @MainActor () -> Void
  var onRetryResolve: (@MainActor () -> Void)? = nil
  @Environment(\.dynamicTypeSize) private var dynamicTypeSize
  @Environment(\.colorSchemeContrast) private var contrast

  var body: some View {
    Group {
      if style == .embedded {
        VStack(spacing: 0) {
          OAHairline()
            .padding(.top, 4)
          rowBody
        }
      } else {
        rowBody
          .padding(.horizontal, 12)
          .padding(.vertical, 2)
          .background(OA.surface2, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
          .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
              .strokeBorder(OA.dividerColor(for: contrast), lineWidth: max(1, OA.dividerWidth(for: contrast)))
          )
      }
    }
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("composer-notify-row")
  }

  @ViewBuilder private var rowBody: some View {
    switch state.resolution {
    case .resolved:
      rowLayout
    case .loadingRecipients:
      loadingLayout
    case .unresolvedReply(let message):
      unresolvedLayout(message)
    }
  }

  @ViewBuilder private var loadingLayout: some View {
    if dynamicTypeSize.isAccessibilitySize {
      VStack(alignment: .leading, spacing: 4) {
        labelText
        loadingIndicator
      }
      .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
      .padding(.vertical, 6)
    } else {
      HStack(alignment: .center, spacing: 8) {
        labelText
        Spacer(minLength: 4)
        loadingIndicator
      }
      .frame(minHeight: 48)
    }
  }

  private var loadingIndicator: some View {
    HStack(spacing: 6) {
      ProgressView()
        .controlSize(.small)
        .tint(OA.accentFg)
        .accessibilityHidden(true)
      Text("Loading…")
        .font(.footnote.weight(.medium))
        .foregroundStyle(OA.text2)
    }
    .frame(minHeight: 48)
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier("notify-recipients-loading")
  }

  @ViewBuilder private func unresolvedLayout(_ message: String) -> some View {
    if dynamicTypeSize.isAccessibilitySize {
      VStack(alignment: .leading, spacing: 6) {
        labelText
        Text(message)
          .font(.footnote)
          .foregroundStyle(OA.danger)
          .fixedSize(horizontal: false, vertical: true)
        if let onRetryResolve {
          Button("Retry") { onRetryResolve() }
            .buttonStyle(OAButtonStyle(minimumHitSize: 48, minimumHitFrameHeight: 48))
            .disabled(disabled)
            .accessibilityIdentifier("notify-recipients-retry")
        }
      }
      .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
      .padding(.vertical, 6)
      .accessibilityElement(children: .contain)
      .accessibilityIdentifier("notify-recipients-unresolved")
    } else {
      HStack(alignment: .center, spacing: 8) {
        VStack(alignment: .leading, spacing: 2) {
          labelText
          Text(message)
            .font(.footnote)
            .foregroundStyle(OA.danger)
            .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        if let onRetryResolve {
          Button("Retry") { onRetryResolve() }
            .buttonStyle(OAButtonStyle(minimumHitSize: 48, minimumHitFrameHeight: 48))
            .disabled(disabled)
            .accessibilityIdentifier("notify-recipients-retry")
        }
      }
      .padding(.vertical, 6)
      .frame(minHeight: 48)
      .accessibilityElement(children: .contain)
      .accessibilityIdentifier("notify-recipients-unresolved")
    }
  }

  @ViewBuilder private var rowLayout: some View {
    if dynamicTypeSize.isAccessibilitySize {
      VStack(alignment: .leading, spacing: 2) {
        labelText
        OAFlowLayout(spacing: 6) {
          trailingControls
        }
      }
      .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
      .padding(.vertical, 4)
    } else {
      ViewThatFits(in: .horizontal) {
        HStack(alignment: .center, spacing: 6) {
          labelText
          Spacer(minLength: 4)
          HStack(spacing: 6) {
            trailingControls
          }
        }
        .frame(minHeight: 48)

        VStack(alignment: .leading, spacing: 2) {
          labelText
          OAFlowLayout(spacing: 6) {
            trailingControls
          }
        }
        .frame(maxWidth: .infinity, minHeight: 48, alignment: .leading)
        .padding(.vertical, 4)
      }
    }
  }

  private var labelText: some View {
    Text("Who is notified")
      .font(.caption)
      .foregroundStyle(OA.text2)
      .fixedSize(horizontal: false, vertical: true)
  }

  @ViewBuilder private var trailingControls: some View {
    if let primary = state.primaryToggle {
      primaryToggleButton(primary)
    } else if let staticItem = state.primaryStatic {
      staticRecipientBadge(staticItem)
    }

    if state.showsChecklistTrigger,
       let triggerText = state.secondaryTriggerLabel,
       let accessibilityTitle = state.secondaryTriggerAccessibilityLabel
    {
      secondaryChecklistButton(triggerText, accessibilityLabel: accessibilityTitle)
    }
  }

  private func primaryToggleButton(_ recipient: ComposerNotifyRecipient) -> some View {
    let isUpdating = updatingKey == recipient.id
    let caption = state.showsNoOne ? "No one" : recipient.displayHandle
    let valueLabel = state.showsNoOne ? "Off, No one" : (recipient.isNotified ? "On" : "Off")

    return Button {
      onToggle(recipient)
    } label: {
      HStack(spacing: 5) {
        if isUpdating {
          ProgressView()
            .controlSize(.mini)
            .tint(OA.accentFg)
            .accessibilityHidden(true)
        } else {
          Image(systemName: recipient.isNotified ? "checkmark.circle.fill" : "circle")
            .font(.footnote.weight(.semibold))
            .accessibilityHidden(true)
        }
        Text(caption)
          .font(.footnote.weight(.semibold))
          .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
          .truncationMode(.tail)
      }
      .foregroundStyle(recipient.isNotified ? OA.accentFg : OA.text2)
      .padding(.horizontal, 9)
      .padding(.vertical, 4)
      .frame(minHeight: 28)
      .background(OA.surface2, in: Capsule())
      .overlay(
        Capsule()
          .strokeBorder(OA.dividerColor(for: contrast), lineWidth: 1)
      )
      .frame(minHeight: 48)
      .contentShape(Rectangle())
    }
    .buttonStyle(OAPressStyle())
    .disabled(disabled)
    .accessibilityIdentifier("notify-primary-toggle")
    .accessibilityLabel("Notify \(recipient.displayHandle)")
    .accessibilityValue(isUpdating ? "Updating" : valueLabel)
    .accessibilityHint(
      recipient.isNotified
        ? "Double tap to stop notifying \(recipient.displayHandle)"
        : "Double tap to notify \(recipient.displayHandle)"
    )
    .accessibilityAddTraits(recipient.isNotified ? .isSelected : [])
  }

  private func staticRecipientBadge(_ recipient: ComposerNotifyRecipient) -> some View {
    HStack(spacing: 5) {
      Text(recipient.displayHandle)
        .font(.footnote.weight(.semibold))
        .foregroundStyle(OA.text)
        .lineLimit(dynamicTypeSize.isAccessibilitySize ? 2 : 1)
        .truncationMode(.tail)
      Text(recipient.subtitle)
        .font(.caption2)
        .foregroundStyle(OA.text2)
    }
    .frame(minHeight: 48)
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier("notify-static-recipient")
  }

  private func secondaryChecklistButton(_ label: String, accessibilityLabel: String) -> some View {
    Button {
      onOpenChecklist()
    } label: {
      HStack(spacing: 4) {
        Text(label)
          .font(.footnote.weight(.semibold))
          .lineLimit(1)
          .truncationMode(.tail)
        Image(systemName: "chevron.down")
          .font(.system(size: 10, weight: .semibold))
          .accessibilityHidden(true)
      }
      .foregroundStyle(OA.text2)
      .padding(.horizontal, 9)
      .padding(.vertical, 4)
      .frame(minHeight: 28)
      .background(OA.fill, in: Capsule())
      .overlay(
        Capsule()
          .strokeBorder(OA.dividerColor(for: contrast), lineWidth: 1)
      )
      .frame(minHeight: 48)
      .contentShape(Rectangle())
    }
    .buttonStyle(OAPressStyle())
    .disabled(disabled)
    .accessibilityIdentifier("notify-recipients-more")
    .accessibilityLabel(accessibilityLabel)
  }
}

/// Native participant checklist opened from the remaining-name or `+N` button (`t1ia9hczm6Ud8YjC#notify`).
/// Uses the system iOS 26 glass sheet and standard iOS 17/18 sheet presentation.
struct NotifyRecipientsSheet: View {
  let state: ComposerNotifyState
  let updatingKey: String?
  let disabled: Bool
  let errorMessage: String?
  let onToggle: @MainActor (ComposerNotifyRecipient) -> Void
  let onRetry: @MainActor () -> Void
  @Environment(\.dismiss) private var dismiss

  var body: some View {
    NavigationStack {
      List {
        if let errorMessage {
          Section {
            HStack(spacing: 8) {
              Text(errorMessage)
                .font(.footnote)
                .foregroundStyle(OA.danger)
                .frame(maxWidth: .infinity, alignment: .leading)
              Button("Retry") { onRetry() }
                .buttonStyle(OAButtonStyle(minimumHitSize: 44))
                .disabled(disabled)
            }
          }
        }

        Section {
          ForEach(state.recipients) { recipient in
            recipientRow(recipient)
          }
        } footer: {
          Text("Type @ in your comment to add someone.")
            .font(.caption)
            .foregroundStyle(OA.muted)
        }
      }
      .navigationTitle("Who is notified")
      .navigationBarTitleDisplayMode(.inline)
      .toolbar {
        ToolbarItem(placement: .confirmationAction) {
          Button("Done") { dismiss() }
        }
      }
    }
  }

  @ViewBuilder private func recipientRow(_ recipient: ComposerNotifyRecipient) -> some View {
    if recipient.isToggleable {
      let isUpdating = updatingKey == recipient.id
      Button {
        onToggle(recipient)
      } label: {
        HStack(spacing: 10) {
          if isUpdating {
            ProgressView()
              .controlSize(.small)
              .tint(OA.accentFg)
              .frame(width: 22)
              .accessibilityHidden(true)
          } else {
            Image(systemName: recipient.isNotified ? "checkmark.circle.fill" : "circle")
              .font(.body.weight(.semibold))
              .foregroundStyle(recipient.isNotified ? OA.accentFg : OA.muted)
              .frame(width: 22)
              .accessibilityHidden(true)
          }
          VStack(alignment: .leading, spacing: 2) {
            Text(recipient.displayHandle)
              .font(.body.weight(.semibold))
              .foregroundStyle(OA.text)
            Text(recipient.subtitle)
              .font(.caption)
              .foregroundStyle(OA.text2)
          }
          Spacer(minLength: 0)
        }
        .frame(minHeight: 44)
        .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .disabled(disabled)
      .accessibilityIdentifier("notify-checklist-" + recipient.id)
      .accessibilityLabel("Notify \(recipient.displayHandle)")
      .accessibilityValue(isUpdating ? "Updating" : (recipient.isNotified ? "On" : "Off"))
      .accessibilityAddTraits(recipient.isNotified ? .isSelected : [])
    } else {
      HStack(spacing: 10) {
        Image(systemName: recipient.isNotified ? "checkmark.circle.fill" : "circle")
          .font(.body.weight(.semibold))
          .foregroundStyle(OA.muted)
          .frame(width: 22)
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 2) {
          Text(recipient.displayHandle)
            .font(.body.weight(.semibold))
            .foregroundStyle(OA.text)
          Text(staticDetail(for: recipient))
            .font(.caption)
            .foregroundStyle(OA.text2)
        }
        Spacer(minLength: 0)
      }
      .frame(minHeight: 44)
      .accessibilityElement(children: .combine)
      .accessibilityIdentifier("notify-checklist-" + recipient.id)
    }
  }

  private func staticDetail(for recipient: ComposerNotifyRecipient) -> String {
    if case .threadAgent(_, _, false, let owner) = recipient.kind {
      let ownership = owner.map { "\($0)'s agent" } ?? "View only"
      return "\(recipient.subtitle) · \(ownership)"
    }
    return recipient.subtitle
  }
}
