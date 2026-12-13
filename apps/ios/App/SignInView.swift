import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit) && canImport(AuthenticationServices)
import AuthenticationServices

/// DoR screen 1: Universal Sign-In.
///
/// PLACEHOLDER BODY (sign-in surface): the routing and state hooks below are
/// final; the body is still the pre-DoR scaffold and is redrawn from the
/// DoR's signin-entry / signin-error markup by the sign-in surface work.
/// What that work can rely on:
///   - `initial` opens the screen in a drawn state (demo screens `signin`
///     and `signin-error`, and nothing else sets it);
///   - `credentialStore` is where a finished sign-in saves its token;
///   - `WorkspaceAddress.resolve(_:)` is the field's rule, with the DoR's
///     kind labels and messages;
///   - shared chrome: `OACard`, `oaInput(error:)`, `OAButtonStyle(kind:
///     .accent / .apple / .plain, size: .regular, fullWidth: true)`,
///     `OAIcon(.lock, size: 12)`, `OAMark(size: 34)`, `OA.logoShadow`,
///     `Font.oaMono`, `oaText`;
///   - the workspace switcher is presented by the app root over this screen
///     (`signin-switcher`), not from here.
struct SignInView: View {
  /// The state the screen opens in.
  struct InitialState: Equatable {
    var address = ""
    var failure: Failure? = nil
  }

  enum Failure: Equatable {
    /// "Could not reach an Open Artifacts workspace at <url>. Check the address or VPN and try again."
    case unreachable(url: String)

    var message: String {
      switch self {
      case .unreachable(let url):
        "Could not reach an Open Artifacts workspace at \(url). Check the address or VPN and try again."
      }
    }
  }

  let workspaceStore: WorkspaceStore
  let credentialStore: any CredentialStore
  let onSignIn: () -> Void

  @State private var addressText: String
  @State private var failure: Failure?
  @State private var isLoading = false

  init(
    workspaceStore: WorkspaceStore, credentialStore: any CredentialStore,
    initial: InitialState = InitialState(), onSignIn: @escaping () -> Void
  ) {
    self.workspaceStore = workspaceStore
    self.credentialStore = credentialStore
    self.onSignIn = onSignIn
    _addressText = State(initialValue: initial.address)
    _failure = State(initialValue: initial.failure)
  }

  private var resolution: WorkspaceAddress.Resolution { WorkspaceAddress.resolve(addressText) }

  var body: some View {
    VStack(spacing: 24) {
      Spacer()

      Text("Open Artifacts")
        .font(.largeTitle.bold())

      Text("Enter your workspace slug or self-hosted domain to sign in.")
        .font(.subheadline)
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.center)
        .padding(.horizontal)

      VStack(spacing: 16) {
        // No focus on appear: the DoR draws the screen without a keyboard.
        TextField("hq or artifacts.yourco.com", text: $addressText)
          .textFieldStyle(.roundedBorder)
          .keyboardType(.URL)
          .textInputAutocapitalization(.never)
          .autocorrectionDisabled()
          .padding(.horizontal)
          .onChange(of: addressText) { failure = nil }

        if let failure {
          Text(failure.message)
            .font(.caption)
            .foregroundStyle(OA.danger)
            .padding(.horizontal)
        } else {
          switch resolution {
          case .valid(let address, let kind):
            Text("\(address.origin)  \(kind.rawValue)")
              .font(.caption)
              .foregroundStyle(OA.accentFg)
              .padding(.horizontal)
          case .invalid(let message):
            Text(message)
              .font(.caption)
              .foregroundStyle(OA.danger)
              .padding(.horizontal)
          }
        }

        Button(action: signIn) {
          if isLoading {
            ProgressView()
              .frame(maxWidth: .infinity)
          } else {
            Text(failure == nil ? "Continue" : "Try again")
              .frame(maxWidth: .infinity)
          }
        }
        .buttonStyle(.borderedProminent)
        .disabled(isLoading)
        .padding(.horizontal)
      }

      Spacer()
      Spacer()
    }
    .background(OA.bg.ignoresSafeArea())
  }

  private func signIn() {
    guard case .valid = resolution else { return }
    // PLACEHOLDER (sign-in surface): the OAuth 2.1 PKCE flow
    // (ASWebAuthenticationSession, then `credentialStore.save`,
    // `workspaceStore.add` and `onSignIn()`) is not wired yet.
    failure = nil
  }
}
#endif
