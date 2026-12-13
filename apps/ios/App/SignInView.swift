import SwiftUI
import OpenArtifactsCore

#if canImport(UIKit) && canImport(AuthenticationServices)
import AuthenticationServices

struct SignInView: View {
  let workspaceStore: WorkspaceStore
  let onSignIn: () -> Void

  @Environment(\.webAuthenticationSession) private var browser
  @State private var addressText = ""
  @State private var errorMessage: String?
  @State private var isLoading = false

  var body: some View {
    NavigationStack {
      VStack(spacing: 24) {
        Spacer()

        Text("Open Artifacts")
          .font(.largeTitle.bold())

        Text("Enter your workspace address to sign in.")
          .font(.subheadline)
          .foregroundStyle(.secondary)
          .multilineTextAlignment(.center)
          .padding(.horizontal)

        VStack(spacing: 16) {
          TextField("team.open-artifacts.app", text: $addressText)
            .textFieldStyle(.roundedBorder)
            .keyboardType(.URL)
            .disabled(isLoading)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .padding(.horizontal)

          if let errorMessage {
            Text(errorMessage)
              .font(.caption)
              .foregroundStyle(.red)
              .padding(.horizontal)
          }

          Button(action: signIn) {
            if isLoading {
              ProgressView()
                .frame(maxWidth: .infinity)
            } else {
              Text("Sign In")
                .frame(maxWidth: .infinity)
            }
          }
          .buttonStyle(.borderedProminent)
          .disabled(addressText.isEmpty || isLoading)
          .padding(.horizontal)
        }

        Spacer()
        Spacer()
      }
      .navigationBarTitleDisplayMode(.inline)
      .interactiveDismissDisabled(isLoading)
    }
  }

  private func signIn() {
    errorMessage = nil
    isLoading = true

    Task {
      defer { isLoading = false }
      do {
        let address = try WorkspaceAddress(raw: addressText)
        let attempt = WorkspaceSignIn(address: address)
        let callback = try await browser.authenticate(
          using: await attempt.authorizationURL, callbackURLScheme: "open-artifacts"
        )
        try await attempt.complete(callback: callback, store: workspaceStore)
        onSignIn()
      } catch ASWebAuthenticationSessionError.canceledLogin {
        return
      } catch is OAuthClientError {
        errorMessage = "Couldn’t connect. Check that this workspace supports app sign-in and try again."
      } catch {
        errorMessage = error.localizedDescription
      }
    }
  }
}
#endif
