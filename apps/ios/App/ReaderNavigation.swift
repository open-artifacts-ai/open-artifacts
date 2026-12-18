import OpenArtifactsCore
import SwiftUI

struct ReaderNavigation: View {
  let model: ReaderModel
  let backTitle: String
  let selection: ReaderSelection
  let session: ReaderConversation
  let present: (ReaderActionSession.Step) -> Void
  @Environment(StudioEnvironment.self) private var env
  @Environment(\.dismiss) private var dismiss

  private var enabled: Bool {
    !model.offline && !model.selecting && model.actions?.page != nil && model.source != nil
  }

  var body: some View {
    HStack(spacing: 8) {
      if session.reselecting {
        Button("Cancel") { session.finishReselect(nil) }.frame(minHeight: 44)
        Spacer()
        Button("Use selection") {
          guard let quote = selection.quote else { return }
          Task { await selection.choose(quote, from: selection.source, voice: false) }
        }.frame(minHeight: 44).disabled(!session.hasSelection || !enabled)
      } else {
        Button { dismiss() } label: {
          HStack(spacing: 0) {
            ActionIcon("ChevronLeft", 18)
            Text(backTitle).lineLimit(1)
          }.frame(width: 78, height: 44, alignment: .leading).contentShape(Rectangle())
        }
        if enabled {
          Button { present(.versions) } label: { versionLabel }
            .accessibilityIdentifier("reader-versions")
        } else {
          versionLabel.accessibilityElement(children: .combine)
        }
        HStack(spacing: 0) {
          if enabled, let actions = model.actions {
            if actions.canShare {
              Button { present(.access) } label: { icon("Share") }.accessibilityLabel("Share & Access")
            } else if let url = env.pageURL(artifactId: actions.id) {
              ShareLink(item: url) { icon("Share") }.accessibilityLabel("Share")
            }
            Button { present(.menu) } label: { icon("CircleEllipsis") }
              .accessibilityLabel("More actions").accessibilityIdentifier("reader-actions")
          }
        }.frame(width: 78, alignment: .trailing)
      }
    }
    .font(.subheadline.weight(.semibold))
    .buttonStyle(.plain)
    .foregroundStyle(OA.accentFg)
    .padding(.horizontal, 10).frame(minHeight: 44)
    .background(OA.chrome).overlay(alignment: .bottom) { OAHairline() }
  }

  private var versionLabel: some View {
    VStack(spacing: 4) {
      Text(model.title).triageText(14, 700, lineHeight: 1.2).foregroundStyle(OA.text)
        .fixedSize(horizontal: false, vertical: true)
      if model.version > 0 {
        HStack(spacing: 4) {
          Text("v\(model.version) · \(model.saved != nil ? "Saved" : model.earlier ? "Earlier" : "Current")")
            .triageText(12, 500, lineHeight: 1.2)
          if enabled { ActionIcon("ChevronDown", 12) }
        }
      }
    }.frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
  }

  private func icon(_ name: String) -> some View {
    ActionIcon(name, 21).frame(width: 37, height: 44).contentShape(OAHitArea())
  }
}

struct ReaderVersionNotice: View {
  let model: ReaderModel

  @ViewBuilder var body: some View {
    if let error = model.versionError {
      HStack(spacing: 8) {
        ActionNotice(text: error, error: true)
        Button("Retry") { Task { await model.retryVersion() } }
          .buttonStyle(OAButtonStyle(minimumHitSize: 44)).disabled(model.selecting)
      }.padding(.horizontal, 19).padding(.top, 12)
    } else if let copy = model.saved {
      ActionNotice(text: "Offline · Saved at \(copy.savedAt.formatted(date: .omitted, time: .shortened)) · Read only")
        .padding(.horizontal, 19).padding(.top, 20)
    } else if !model.offline && model.earlier {
      Button {
        Task { await model.display(nil) }
      } label: {
        ActionNotice(text: "Viewing v\(model.version) · Return to current").contentShape(OAHitArea())
      }.buttonStyle(.plain).padding(.horizontal, 19).padding(.top, 20)
    }
  }
}

struct UncachedReader: View {
  let model: ReaderModel
  var body: some View {
    VStack(spacing: 11) {
      ActionIcon("WifiOff", 35).foregroundStyle(OA.muted)
      Text("This version isn’t saved").triageText(17, 700, tracking: -0.3).foregroundStyle(OA.text)
      Text("Reconnect to load \(model.title).").triageText(14).foregroundStyle(OA.text2)
      Button("Try again") { Task { await model.load() } }.buttonStyle(ActionButton()).frame(maxWidth: 215)
    }.multilineTextAlignment(.center).padding(20).padding(.top, 52)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
      .background(OA.bg.ignoresSafeArea(edges: .bottom))
  }
}
