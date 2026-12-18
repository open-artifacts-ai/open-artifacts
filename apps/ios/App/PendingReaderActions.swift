import OpenArtifactsCore
import SwiftUI

extension ReaderConversation {
  func pending(_ id: String) -> PendingAction? {
    reader.pending.first { $0.pickID == id }
  }

  /// Page notes and unavailable targets have no parent row to render under.
  var unfiled: [PendingAction] {
    reader.pending.filter { item in
      if item.pickID != nil { return item.state == .conflict("Ask unavailable") }
      return item.threadID == nil || item.state == .missingThread || thread(item.threadID) == nil
    }
  }

  func discard(_ item: PendingAction) async -> Bool {
    guard await reader.workspace?.discard(item) == true else {
      notice = "Couldn’t cancel. Try again."
      return false
    }
    return true
  }

  func edit(_ item: PendingAction) async {
    guard case .comment(let draft, let quote) = item.payload, await discard(item) else { return }
    begin(quote, thread: item.threadID)
    self.draft = draft
    review = item.state == .staleQuote || item.state == .missingThread ? item.state : nil
    if item.threadID == nil, let quote, quote.version != reader.version { review = .staleQuote }
  }

  func finishReselect(_ selection: ReaderQuote?) {
    if let selection {
      quote = selection
      review = nil
    }
    reselecting = false
    hasSelection = false
    sheet = .compose
  }
}

struct PendingComment: View {
  let item: PendingAction
  let session: ReaderConversation
  private var missing: Bool { item.state == .missingThread }

  @ViewBuilder var body: some View {
    if case .comment(let draft, _) = item.payload, let workspace = session.reader.workspace {
      VStack(alignment: .leading, spacing: 12) {
        HStack(alignment: .top, spacing: 8) {
          ReaderFace(name: workspace.me.user.name ?? "You", animal: nil)
          VStack(alignment: .leading, spacing: 3) {
            HStack {
              Text("You").triageText(15, 700).foregroundStyle(OA.text)
              Spacer()
              Text(item.state == .waiting ? "Pending" : "Not sent").triageText(12).foregroundStyle(OA.muted)
            }
            Text(draft.text).triageText(14).foregroundStyle(OA.text2).fixedSize(horizontal: false, vertical: true)
          }
        }
        switch item.state {
        case .waiting:
          ActionNotice(text: item.threadID == nil
                       ? "Offline. This comment will send when you reconnect."
                       : "Offline. This reply will send when you reconnect.")
          edit
        case .staleQuote:
          ActionNotice(text: "This passage changed. Review the draft.", error: true)
          edit
        case .missingThread:
          ActionNotice(text: "Reply not sent · Thread unavailable", error: true)
          HStack(spacing: 9) {
            edit
            Button("Discard") { Task { _ = await session.discard(item) } }.buttonStyle(ActionButton(red: true, paired: true))
          }
        case .failed, .conflict:
          RetryAction(item: item, session: session)
        }
      }.disabled(workspace.sending.contains(item.id))
    }
  }

  private var edit: some View {
    Button("Cancel & edit") { Task { await session.edit(item) } }.buttonStyle(ActionButton(paired: missing))
  }
}

struct PendingPick: View {
  let item: PendingAction
  let session: ReaderConversation

  @ViewBuilder var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      switch item.state {
      case .waiting:
        ActionNotice(text: "Waiting for connection. No answer sent yet.")
        Button("Cancel pending answer") {
          Task { if await session.discard(item) { session.choice = nil } }
        }.buttonStyle(ActionButton())
      case .conflict(let reason):
        ActionNotice(text: reason, error: true)
        if let thread = session.thread(item.threadID), reason != "Ask unavailable" {
          Button("View conversation") {
            Task { if await session.discard(item) { session.sheet = .thread(thread.id) } }
          }.buttonStyle(ActionButton())
        } else {
          Button("Dismiss") {
            Task { if await session.discard(item) { session.sheet = .comments } }
          }.buttonStyle(ActionButton())
        }
      default: RetryAction(item: item, session: session)
      }
    }.disabled(session.reader.workspace?.sending.contains(item.id) == true)
  }
}

private struct RetryAction: View {
  let item: PendingAction
  let session: ReaderConversation

  var body: some View {
    ActionNotice(text: "Not sent", error: true)
    HStack(spacing: 9) {
      Button("Retry") {
        Task { await session.reader.workspace?.reconnect(retry: item) }
      }.buttonStyle(ActionButton(primary: true, paired: true))
      Button("Cancel") {
        Task {
          if item.pickID == nil { await session.edit(item) }
          else if await session.discard(item) { session.choice = nil }
        }
      }.buttonStyle(ActionButton(paired: true))
    }
  }
}

struct ReviewAnchor: View {
  let session: ReaderConversation
  let selection: ReaderSelection

  var body: some View {
    HStack(spacing: 9) {
      if session.review == .staleQuote {
        Button("Reselect text") {
          session.hasSelection = false
          session.reselecting = true
          selection.reselecting = true
          session.sheet = nil
          Task { await session.reader.display(nil) }
        }.buttonStyle(ActionButton(paired: true))
      }
      Button("Make page note") {
        session.threadID = nil
        session.quote = nil
        session.review = nil
      }.buttonStyle(ActionButton(paired: true))
    }
  }
}
