import OpenArtifactsCore
import SwiftUI

struct ReaderAccessSheet: View {
  @Bindable var access: ReaderAccess
  let copy: () -> Void
  let cancel: () -> Void
  let saved: () -> Void
  @State var inviting = false

  var body: some View {
    Group {
      if inviting {
        invite
      } else {
        TriageSheetTitle(title: "Share & Access", close: cancel)
        if let message = access.error {
          ActionNotice(text: message, error: true)
          if !access.loaded { Button("Retry") { Task { await access.load() } }.buttonStyle(ActionButton()) }
        }
        if let warning = access.warning { ActionNotice(text: warning) }
        if access.loaded { policy; people; buttons }
        else if access.busy { ProgressView().frame(maxWidth: .infinity).accessibilityLabel("Loading access") }
      }
    }
    .foregroundStyle(OA.text)
    .disabled(access.busy)
    .task { if !access.loaded { await access.load() } }
  }

  @ViewBuilder private var policy: some View {
    Text("Who can open this \(access.pageNoun)?").triageText(15, 700)
    ActionPanel {
      ForEach(ReaderVisibility.allCases, id: \.self) { option in
        let icon = option == .restricted ? "Lock" : option == .workspace ? "Users" : "Globe"
        ActionLine(icon: icon, title: option.label, checked: option == access.visibility, divided: option != .restricted) {
          access.visibility = option
        }
        .disabled(!access.canSetVisibility || (option == .anyone && !access.publicLinks))
      }
    }
    Text("Who can comment?").triageText(15, 700)
    HStack(spacing: 7) {
      ForEach(ReaderCommentPolicy.allCases, id: \.self) { option in
        FilterChip(title: option.label, selected: option == access.comments) { access.comments = option }
      }
    }.padding(.vertical, 2).disabled(!access.canSetComments)
  }

  @ViewBuilder private var people: some View {
    HStack(spacing: 8) {
      Text("People with access").triageText(15, 700)
      Spacer(minLength: 0)
      if access.canInvite {
        Button {
          access.email = ""
          access.role = .viewer
          inviting = true
        } label: {
          HStack(spacing: 8) { ActionIcon("Plus", 15); Text("Invite").triageText(15, 600) }
            .foregroundStyle(OA.accentFg).frame(minHeight: 36).contentShape(OAHitArea())
        }.buttonStyle(.plain)
      }
    }
    if access.grants.isEmpty && access.newAddresses.isEmpty && access.inherited.isEmpty {
      ActionNote("No other people")
    } else {
      ActionPanel {
        ForEach(access.grants) { row in
          grant(row.id, label: row.name ?? row.email, role: row.role, restricted: row.restricted,
                divided: row.id != access.grants.first?.id)
        }
        ForEach(access.newAddresses, id: \.self) { address in
          if let role = access.pending[address] {
            grant(address, label: address, role: role, restricted: false,
                  divided: !access.grants.isEmpty || address != access.newAddresses.first)
          }
        }
      }
      if !access.inherited.isEmpty {
        Text("Inherited access").triageText(15, 700)
        ActionPanel {
          ForEach(Array(access.inherited.enumerated()), id: \.offset) { index, row in
            grantLine(label: row.name ?? row.email, role: row.role, pending: false, note: row.from?.name, divided: index > 0)
          }
        }
      }
    }
  }

  @ViewBuilder private func grant(_ address: String, label: String, role: ReaderRole, restricted: Bool,
                                 divided: Bool) -> some View {
    let pending = access.pending[address]
    grantLine(label: label, role: pending ?? role, pending: pending != nil,
              note: restricted ? "Can only view" : nil, divided: divided)
    if access.failed.contains(address) {
      Text("Not saved").triageText(13).foregroundStyle(OA.danger)
        .padding(.bottom, 8).frame(maxWidth: .infinity, alignment: .leading)
    }
  }

  private func grantLine(label: String, role: ReaderRole, pending: Bool, note: String?, divided: Bool) -> some View {
    HStack(spacing: 12) {
      ActionIcon("Users").foregroundStyle(OA.accentFg)
      VStack(alignment: .leading, spacing: 2) {
        Text(label).triageText(15.5)
        if let note { ActionNote(note) }
      }.frame(maxWidth: .infinity, alignment: .leading)
      Text(role.rawValue.capitalized + (pending ? " · Pending" : "")).triageText(13).foregroundStyle(OA.muted)
    }
    .fixedSize(horizontal: false, vertical: true).padding(.vertical, 9).frame(minHeight: 48)
    .overlay(alignment: .top) { if divided { OA.sep.frame(height: 1) } }
    .accessibilityElement(children: .combine)
  }

  private var buttons: some View {
    HStack(spacing: 9) {
      Button("Copy link", action: copy).buttonStyle(ActionButton(paired: true))
      Button("Save changes") {
        Task { if await access.save() { saved() } }
      }.buttonStyle(ActionButton(primary: true, paired: true)).disabled(!access.canSave)
    }
  }

  @ViewBuilder private var invite: some View {
    TriageSheetTitle(title: "Invite someone") { inviting = false }
    ActionField(label: "Email", text: $access.email, email: true)
      .onChange(of: access.address) { _, value in
        if let value, let known = access.pending[value] ?? access.grants.first(where: { $0.id == value })?.role {
          access.role = known
        }
      }
    Text("Role").triageText(15, 700)
    HStack(spacing: 7) {
      ForEach(ReaderRole.allCases, id: \.self) { role in
        FilterChip(title: role.rawValue.capitalized, selected: role == access.role) { access.role = role }
      }
    }.padding(.vertical, 2)
    let restricted = access.grants.contains { $0.id == access.address && $0.restricted }
    if restricted { ActionNote("Can only view") }
    Button("Add to list") {
      guard let address = access.address else { return }
      access.stage(address, role: access.role)
      inviting = false
    }.buttonStyle(ActionButton(primary: true)).disabled(access.address == nil || restricted)
  }
}
