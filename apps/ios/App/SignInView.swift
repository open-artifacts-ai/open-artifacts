import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit) && canImport(AuthenticationServices)
import AuthenticationServices

/// DoR screen 1: Universal Sign-In.
struct SignInView: View {
  /// The state the screen opens in.
  struct InitialState: Equatable {
    var address = ""
    var failure: Failure? = nil
  }

  enum Failure: Equatable {
    /// "Could not reach an Open Artifacts workspace at <url>. Check the address or VPN and try again."
    case unreachable(url: String)
    case message(String)

    var description: AttributedString {
      switch self {
      case .message(let text): return AttributedString(text)
      case .unreachable(let url):
        var code = AttributedString(url)
        code.font = .oaMono(12)
        return AttributedString("Could not reach an Open Artifacts workspace at ") + code
          + AttributedString(". Check the address or VPN and try again.")
      }
    }
  }

  let workspaceStore: WorkspaceStore
  @Environment(\.webAuthenticationSession) private var browser
  let onSignIn: () -> Void

  @State private var addressText: String
  @State private var failure: Failure?
  @State private var isLoading = false

  init(
    workspaceStore: WorkspaceStore,
    initial: InitialState = InitialState(), onSignIn: @escaping () -> Void
  ) {
    self.workspaceStore = workspaceStore
    self.onSignIn = onSignIn
    _addressText = State(initialValue: initial.address)
    _failure = State(initialValue: initial.failure)
  }

  private var resolution: WorkspaceAddress.Resolution { WorkspaceAddress.resolve(addressText) }

  var body: some View {
    GeometryReader { geometry in
      ScrollView {
        VStack(spacing: 0) {
          VStack(spacing: 16) {
            VStack(spacing: 10) {
              let tile = RoundedRectangle(cornerRadius: 16)
              OAMark(size: 34)
                .frame(width: 62, height: 62)
                .background(OA.surface, in: tile)
                .overlay(tile.strokeBorder(OA.sep, lineWidth: OA.hairline))
                .shadow(OA.logoShadow)
              Text("Open Artifacts")
                .oaText(24, 700, tracking: -0.6)
                .accessibilityAddTraits(.isHeader)
              Text("Enter your workspace slug or self-hosted domain to sign in.")
                .oaText(14).foregroundStyle(OA.text2).frame(maxWidth: 290)
            }
            .multilineTextAlignment(.center)
            .padding(.top, 12)
            addressCard
            HStack(spacing: 10) {
              OA.sep.frame(height: OA.hairline)
              Text("or sign in directly").oaText(12).foregroundStyle(OA.muted).fixedSize()
              OA.sep.frame(height: OA.hairline)
            }
            VStack(spacing: 8) {
              Button("\u{F8FF} Sign in with Apple") { signIn(.apple) }
                .buttonStyle(OAButtonStyle(kind: .apple, size: .regular, fullWidth: true))
                .accessibilityLabel("Sign in with Apple")
              Button("Continue with Google or Email") { signIn(.googleOrEmail) }
                .buttonStyle(OAButtonStyle(size: .regular, fullWidth: true))
            }
            .disabled(!canSignIn)
          }
          Spacer(minLength: 10)
          Text("Need an account? Ask your team admin or visit **open-artifacts.com**.")
            .oaText(12.5).foregroundStyle(OA.muted).multilineTextAlignment(.center)
        }
        .padding(EdgeInsets(top: 26, leading: 22, bottom: 18, trailing: 22))
        .frame(minHeight: geometry.size.height)
      }
      .scrollBounceBehavior(.basedOnSize)
      .scrollDismissesKeyboard(.interactively)
    }
    .foregroundStyle(OA.text)
    .background(OA.bg.ignoresSafeArea())
    .interactiveDismissDisabled(isLoading)
    .disabled(isLoading)
  }

  private var addressCard: some View {
    OACard(spacing: 10) {
      HStack {
        Text("Workspace address").oaText(12, 600).foregroundStyle(OA.text2)
        Spacer()
        Text("Slug or HTTPS domain").oaText(12, 500).foregroundStyle(OA.muted)
      }
      TextField("Workspace address", text: $addressText, prompt: OA.prompt("acme or artifacts.example.com"))
        .keyboardType(.URL)
        .textContentType(.URL)
        .submitLabel(.go)
        .textInputAutocapitalization(.never)
        .autocorrectionDisabled()
        .onSubmit {
          if canSignIn { signIn(.workspace) }
        }
        .oaInput(error: failure != nil || (!addressText.isEmpty && !canSignIn && !isLoading))
        .onChange(of: addressText) { failure = nil }

      if let failure {
        Text(failure.description)
          .oaText(12).foregroundStyle(OA.danger)
          .padding(.vertical, 9).padding(.horizontal, 10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(OA.dangerSoft, in: RoundedRectangle(cornerRadius: 9))
      } else {
        switch resolution {
        case .valid(let address, let kind):
          HStack(spacing: 5) {
            OAIcon(.lock, size: 12)
            Text(address.origin).font(.oaMono(11, .semibold)).oaLineHeight(11, css: 600).lineLimit(1)
            Spacer(minLength: 3)
            Text(kind.rawValue).oaText(10.5, 600).opacity(0.88).fixedSize()
          }
          .foregroundStyle(OA.accentFg)
          .padding(.vertical, 7).padding(.horizontal, 10)
          .background(OA.accentSoft, in: RoundedRectangle(cornerRadius: 8))
        case .invalid(let message):
          if !addressText.isEmpty { Text(message).oaText(12).foregroundStyle(OA.danger) }
        }
      }
      Button { signIn(.workspace) } label: {
        if isLoading {
          ProgressView().tint(OA.accentText)
        } else {
          Text(failure == nil ? "Continue" : "Try again")
        }
      }
      .buttonStyle(OAButtonStyle(kind: .accent, size: .regular, fullWidth: true))
      .disabled(!canSignIn)
    }
  }

  private var canSignIn: Bool {
    guard case .valid = resolution else { return false }
    return !isLoading
  }

  private func signIn(_ entry: WorkspaceSignIn.Entry) {
    guard !isLoading, case .valid(let address, _) = resolution else { return }
    #if DEBUG
    if LaunchOptions.demoMode { onSignIn(); return }
    #endif
    isLoading = true
    failure = nil
    Task {
      defer { isLoading = false }
      do {
        let attempt = WorkspaceSignIn(address: address)
        let url = try await attempt.startURL(for: entry)
        let callback = try await browser.authenticate(using: url, callbackURLScheme: "open-artifacts")
        try await attempt.complete(callback: callback, store: workspaceStore)
        onSignIn()
      } catch ASWebAuthenticationSessionError.canceledLogin {
        return
      } catch SignInError.unreachable {
        failure = .unreachable(url: address.origin)
      } catch is OAuthClientError {
        failure = .message("Couldn’t connect. Check that this workspace supports app sign-in and try again.")
      } catch {
        failure = .message(error.localizedDescription)
      }
    }
  }
}
#endif
