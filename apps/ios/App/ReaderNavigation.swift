import OpenArtifactsCore
import SwiftUI

struct ReaderNavigationToolbar: ViewModifier {
  let model: ReaderModel
  let selection: ReaderSelection
  let session: ReaderConversation
  let present: (ReaderActionSession.Step) -> Void
  @Environment(StudioEnvironment.self) private var env

  private var hasActions: Bool {
    model.actions != nil && model.workspace?.features.readerActions == true
  }

  private var enabled: Bool {
    !model.offline && !model.selecting && model.actions?.page != nil && model.source != nil
  }

  func body(content: Content) -> some View {
    content
      .navigationBarTitleDisplayMode(.inline)
      .navigationBarBackButtonHidden(session.reselecting)
      .toolbar {
        if session.reselecting {
          ToolbarItem(placement: .topBarLeading) {
            Button("Cancel") { session.finishReselect(nil) }
          }
          ToolbarItem(placement: .topBarTrailing) {
            Button("Use selection") {
              guard let quote = selection.quote else { return }
              Task { await selection.choose(quote, from: selection.source, voice: false) }
            }
            .disabled(!session.hasSelection || !enabled)
          }
        } else {
          ToolbarItem(placement: .principal) {
            if hasActions, enabled {
              Button { present(.versions) } label: {
                versionLabel
                  .frame(minHeight: 44)
                  .contentShape(Rectangle())
              }
              .buttonStyle(.plain)
              .accessibilityIdentifier("reader-versions")
            } else {
              versionLabel.accessibilityElement(children: .combine)
            }
          }
          if hasActions, enabled, let actions = model.actions {
            ToolbarItemGroup(placement: .topBarTrailing) {
              if actions.canShare {
                Button { present(.access) } label: {
                  Image(systemName: "square.and.arrow.up")
                }
                .accessibilityLabel("Share & Access")
              } else if let url = env.pageURL(artifactId: actions.id) {
                ShareLink(item: url) {
                  Image(systemName: "square.and.arrow.up")
                }
                .accessibilityLabel("Share")
              }
              Button { present(.menu) } label: {
                Image(systemName: "ellipsis.circle")
              }
              .accessibilityLabel("More actions")
              .accessibilityIdentifier("reader-actions")
            }
          } else if !hasActions, let page = env.pageURL(artifactId: model.artifactId) {
            ToolbarItem(placement: .topBarTrailing) {
              ShareLink(item: page) {
                Image(systemName: "square.and.arrow.up")
              }
              .accessibilityLabel("Share")
            }
          }
        }
      }
  }

  private var versionLabel: some View {
    VStack(spacing: 1) {
      Text(model.title)
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(OA.text)
        .lineLimit(1)
        .truncationMode(.tail)
      if model.version > 0 {
        HStack(spacing: 3) {
          Text(hasActions
               ? "v\(model.version) · \(model.saved != nil ? "Saved" : model.earlier ? "Earlier" : "Current")"
               : Presentation.versionLabel(model.version))
            .font(.caption2)
            .foregroundStyle(hasActions && enabled ? OA.accentFg : OA.muted)
            .lineLimit(1)
          if hasActions, enabled {
            Image(systemName: "chevron.down")
              .font(.system(size: 9, weight: .semibold))
              .foregroundStyle(OA.accentFg)
          }
        }
      }
    }
    .accessibilityAddTraits(.isHeader)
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
