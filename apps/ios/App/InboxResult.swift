import OpenArtifactsCore
import SwiftUI

struct InboxResult: View {
  let item: InboxItem
  let model: InboxSearchModel
  let checking: Bool
  let open: () -> Void
  let snooze: () -> Void
  let wake: () -> Void
  let done: () -> Void
  let withdraw: () -> Void
  @State private var own: CommentAsk?

  var body: some View {
    if item.decision?.status == "decided" {
      history
    } else if item.isOwnOpenAsk && model.filters.segment == .updates {
      ownAsk
    } else if item.snoozed == true {
      snoozed
    } else if !actions.isEmpty {
      OASwipeRow(isOpen: Binding(get: { model.revealedID == item.id },
                                 set: { model.revealedID = $0 ? item.id : nil }), actions: actions) { _ in
        card(chrome: false)
      }
    } else {
      card(chrome: true)
    }
  }

  /// A pending question cannot be dismissed with Done. The bulk API
  /// supports snoozing asks/requests and completing stored Updates.
  private var actions: [OASwipeAction] {
    if item.canSnooze {
      return [.init(id: "snooze", title: "Snooze", subtitle: "", color: Color(UIColor(hex: 0xAE6205)),
                    label: "Snooze", symbol: "clock", action: snooze)]
    }
    if item.canMarkDone {
      return [.init(id: "done", title: "Done", subtitle: "", color: OA.swipeDone,
                    label: "Done", symbol: "checkmark", action: done)]
    }
    return []
  }

  private var tag: String {
    switch item.kind {
    case "ask": item.urgency == "approval" ? "Approval" : "Ask"
    case "share": "Share"
    case "machine_update": "Machine"
    default: Presentation.inboxPill(for: item).text.components(separatedBy: " · ").first ?? "Update"
    }
  }

  private var buttonTitle: String {
    switch item.kind {
    case "ask": "Review ask"
    case "role", "request": "Review"
    case "mention", "comment", "reply": "Reply"
    case "machine_update": "Agents"
    default: "Read"
    }
  }

  private var pageTitle: String {
    item.artifact?.title ?? item.machineLabel ?? tag
  }

  private func top(_ label: String, amber: Bool) -> some View {
    HStack {
      OAPill(text: label, tone: amber ? .amber : .accent)
      Spacer(minLength: 4)
      Text(Presentation.relativeTime(item.createdAt).replacingOccurrences(of: " ago", with: ""))
        .font(.oa(12)).foregroundStyle(OA.muted).fixedSize()
    }
  }

  private var title: some View {
    Button(action: open) {
      Text(pageTitle).triageText(15, 700).foregroundStyle(OA.text)
        .fixedSize(horizontal: false, vertical: true).multilineTextAlignment(.leading)
        .contentShape(OAHitArea())
    }.buttonStyle(.plain)
  }

  private func card(chrome: Bool) -> some View {
    OACard(spacing: 10, chrome: chrome) {
      top([tag, item.actor?.name].compactMap { $0 }.joined(separator: " · "), amber: item.isPending)
      title
      Text(item.decision?.question ?? item.excerpt ?? item.text)
        .triageText(14, lineHeight: 1.35).foregroundStyle(OA.text2).fixedSize(horizontal: false, vertical: true)
      HStack {
        if item.canSnooze {
          Button(action: snooze) {
            HStack(spacing: 8) { Image(systemName: "clock"); Text("Snooze") }
          }.buttonStyle(OAButtonStyle(minimumHitSize: 44))
        }
        Spacer()
        Button(buttonTitle, action: open).buttonStyle(OAButtonStyle(kind: .accent, minimumHitSize: 44))
      }
    }
  }

  private var history: some View {
    OACard(spacing: 10) {
      title
      if let decision = item.decision {
        Text(decision.question).triageText(15).foregroundStyle(OA.text2)
        if let answer = decision.answer {
          Text("✓ Decided: \(answer)").triageText(15, 700).foregroundStyle(OA.success)
        }
        if decision.changed {
          HStack {
            OAPill(text: "Changed", tone: .amber)
            if let was = decision.was { Text("Was: \(was.label)").triageText(13).foregroundStyle(OA.text2) }
          }
        }
      }
    }
  }

  private var snoozed: some View {
    OACard(spacing: 10) {
      OAPill(text: ["Snoozed", item.actor?.name].compactMap { $0 }.joined(separator: " · "), tone: .accent, fillRow: true)
      title
      Text(item.decision?.question ?? item.text).triageText(15).foregroundStyle(OA.text)
      if let until = item.snoozedUntil.flatMap(Presentation.parseISO) {
        HStack(spacing: 8) {
          Image(systemName: "clock")
          Text(whenDue(until))
        }.font(.oa(13)).foregroundStyle(OA.text2)
      }
      Button("Wake now", action: wake).buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
    }
  }

  private func whenDue(_ due: Date) -> String {
    let time = due.formatted(date: .omitted, time: .shortened)
    if Calendar.current.isDateInToday(due) { return "Today at \(time)" }
    if Calendar.current.isDateInTomorrow(due) { return "Tomorrow at \(time)" }
    return due.formatted(date: .abbreviated, time: .shortened)
  }

  private var ownAsk: some View {
    OACard(spacing: 10) {
      top("You asked · Open", amber: true)
      Text(own?.question ?? item.decision?.question ?? item.text)
        .triageText(17, 700, tracking: -0.3).foregroundStyle(OA.text)
      if let recipients = own?.waitingFor, !recipients.isEmpty {
        Text("Waiting for \(recipients.formatted())").triageText(13).foregroundStyle(OA.text2)
      }
      HStack(spacing: 9) {
        Button(pageTitle.localizedCaseInsensitiveContains("memo") ? "Open memo" : "Open page", action: open)
          .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
          .accessibilityLabel("Open \(pageTitle)")
        // The authorized row is enough to offer the action. Tapping always
        // checks the full, fresh comment before opening the confirmation.
        Button(action: withdraw) { Text(checking ? "Checking…" : "Withdraw").foregroundStyle(OA.danger) }
          .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true)).disabled(checking)
      }
    }
    .task(id: item.id) { own = await model.ownQuestion(item) }
  }
}
