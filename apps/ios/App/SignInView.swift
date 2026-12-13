import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit) && canImport(AuthenticationServices)
import AuthenticationServices

/// DoR screen 1: Universal Sign-In.
///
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

    var message: String {
      switch self {
      case .message(let text): text
      case .unreachable(let url):
        "Could not reach an Open Artifacts workspace at \(url). Check the address or VPN and try again."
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

        Button(action: { signIn(.workspace) }) {
          if isLoading {
            ProgressView()
              .frame(maxWidth: .infinity)
          } else {
            Text(failure == nil ? "Continue" : "Try again")
              .frame(maxWidth: .infinity)
          }
        }
        .buttonStyle(.borderedProminent)
        .disabled(!canSignIn)
        .padding(.horizontal)
      }

      Spacer()
      Spacer()
    }
    .background(OA.bg.ignoresSafeArea())
    .interactiveDismissDisabled(isLoading)
    .disabled(isLoading)
  }

  private var canSignIn: Bool {
    guard case .valid = resolution else { return false }
    return !isLoading
  }

  private func signIn(_ entry: WorkspaceSignIn.Entry) {
    guard !isLoading, case .valid(let address, _) = resolution else { return }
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
