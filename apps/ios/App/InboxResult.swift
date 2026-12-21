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

  private var inlineAsk: CommentAsk? { model.inlineAsks[item.id]?.ask }
  private var inlinePhase: InlineAskPhase? { model.inlinePhases[item.id] }
  private var showsInlineChoices: Bool { inlineAsk?.isEligibleForInlineChoice == true }
  private var routesSensitiveToPage: Bool {
    guard let ask = inlineAsk else { return false }
    return ask.isOpen && ask.role == "decide" && !ask.isEligibleForInlineChoice
  }

  var body: some View {
    if item.decision?.status == "decided" {
      history
    } else if item.isOwnOpenAsk && model.filters.segment == .updates {
      ownAsk
    } else if item.snoozed == true {
      snoozed
    } else {
      card
    }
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
    if showsInlineChoices { return "Open page" }
    return switch item.kind {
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

  private func top(_ label: String, amber: Bool, showMenu: Bool = true) -> some View {
    HStack(spacing: 6) {
      OAPill(text: label, tone: amber ? .amber : .accent)
      Spacer(minLength: 4)
      Text(Presentation.relativeTime(item.createdAt).replacingOccurrences(of: " ago", with: ""))
        .font(.oa(12)).foregroundStyle(OA.muted).fixedSize()
      if showMenu && hasAccessibleMenuActions {
        Menu {
          if item.canSnooze && inlinePhase == nil {
            Button(action: snooze) { Label("Snooze", systemImage: "clock") }
          }
          if item.canMarkDone {
            Button(action: done) { Label("Mark done", systemImage: "checkmark") }
          }
          if item.snoozed == true {
            Button(action: wake) { Label("Wake now", systemImage: "bell") }
          }
          Button(action: open) { Label(buttonTitle, systemImage: "arrow.up.right.square") }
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
  }

  private var hasAccessibleMenuActions: Bool {
    (item.canSnooze && inlinePhase == nil) || item.canMarkDone || item.snoozed == true
  }

  private var title: some View {
    Button(action: open) {
      Text(pageTitle).triageText(15, 700).foregroundStyle(OA.text)
        .fixedSize(horizontal: false, vertical: true).multilineTextAlignment(.leading)
        .contentShape(OAHitArea())
    }.buttonStyle(.plain)
  }

  private var card: some View {
    OACard(spacing: 10) {
      top([tag, item.actor?.name].compactMap { $0 }.joined(separator: " · "), amber: item.isPending)
      title
      Text(inlineAsk?.question ?? item.decision?.question ?? item.excerpt ?? item.text)
        .triageText(14, lineHeight: 1.35).foregroundStyle(OA.text2).fixedSize(horizontal: false, vertical: true)

      if let ask = inlineAsk, showsInlineChoices {
        inlineChoiceBlock(ask)
      } else if routesSensitiveToPage {
        Text("Requires full page context to confirm.")
          .triageText(12.5)
          .foregroundStyle(OA.muted)
          .fixedSize(horizontal: false, vertical: true)
      }

      HStack {
        if item.canSnooze {
          Button(action: snooze) {
            HStack(spacing: 8) { Image(systemName: "clock"); Text("Snooze") }
          }
          .buttonStyle(OAButtonStyle(minimumHitSize: 44))
          .disabled(inlinePhase != nil)
        }
        Spacer()
        Button(buttonTitle, action: open)
          .buttonStyle(OAButtonStyle(kind: showsInlineChoices ? .plain : .accent, minimumHitSize: 44))
      }
    }
    .accessibilityActions {
      if item.canSnooze && inlinePhase == nil { Button("Snooze", action: snooze) }
      if item.canMarkDone { Button("Mark done", action: done) }
    }
  }

  /// Inline choices for eligible Asks with the 5-second web grace period.
  /// Pending selections have NO success checkmark and NO redundant amber warning.
  private func inlineChoiceBlock(_ ask: CommentAsk) -> some View {
    let locked = inlinePhase != nil
    let selectedId = inlinePhase?.selectedOptionId
    return VStack(alignment: .leading, spacing: 7) {
      ForEach(ask.options) { option in
        let isSelected = selectedId == option.id
        Button {
          model.chooseInlineOption(itemId: item.id, optionId: option.id)
        } label: {
          HStack(spacing: 8) {
            Text(option.label)
              .triageText(14, isSelected ? 600 : 500)
              .multilineTextAlignment(.leading)
              .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
          }
          .foregroundStyle(isSelected ? OA.accentFg : OA.text)
          .padding(.horizontal, 12)
          .padding(.vertical, 10)
          .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
          .background(
            isSelected ? OA.accentSoft : OA.surface2,
            in: RoundedRectangle(cornerRadius: 11, style: .continuous)
          )
          .overlay(
            RoundedRectangle(cornerRadius: 11, style: .continuous)
              .strokeBorder(isSelected ? OA.accent : OA.sep, lineWidth: 1)
          )
        }
        .buttonStyle(.plain)
        .disabled(locked)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
      }

      switch inlinePhase {
      case .grace(_, _, let seconds, _):
        HStack(spacing: 10) {
          Text("Sending in \(seconds)s")
            .triageText(13)
            .foregroundStyle(OA.text2)
            .monospacedDigit()
          Spacer(minLength: 4)
          Button("Send now") {
            Task { await model.sendInlineChoiceNow(itemId: item.id) }
          }
          .buttonStyle(.borderless)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(OA.accentFg)
          .frame(minHeight: 44)
          .contentShape(OAHitArea())
          .accessibilityIdentifier("inline-ask-send-now")

          Button("Undo send") {
            model.undoInlineChoice(itemId: item.id)
          }
          .buttonStyle(.borderless)
          .font(.subheadline.weight(.semibold))
          .foregroundStyle(OA.text)
          .frame(minHeight: 44)
          .contentShape(OAHitArea())
          .accessibilityIdentifier("inline-ask-undo")
        }
        .padding(.top, 2)
      case .sending:
        HStack(spacing: 8) {
          ProgressView().controlSize(.small)
          Text("Waiting for confirmation…")
            .triageText(13)
            .foregroundStyle(OA.text2)
        }
        .frame(minHeight: 32, alignment: .leading)
        .accessibilityElement(children: .combine)
      case .uncertain(_, _, _, let message):
        Text(message)
          .triageText(13)
          .foregroundStyle(OA.danger)
          .fixedSize(horizontal: false, vertical: true)
          .padding(10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(OA.dangerSoft, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
      case nil:
        EmptyView()
      }
    }
    .padding(10)
    .background(OA.surface2, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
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
    .accessibilityActions {
      Button("Wake now", action: wake)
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
      top("You asked · Open", amber: true, showMenu: false)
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
