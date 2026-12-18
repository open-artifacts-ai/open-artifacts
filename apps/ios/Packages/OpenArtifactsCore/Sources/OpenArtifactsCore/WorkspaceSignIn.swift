import Foundation

/// A host-only browser session, stored with the PAT in the workspace's Keychain item.
/// The token endpoint's JSON session_token is another copy of the PAT.
public struct WorkspaceSession: Codable, Equatable, Sendable {
  let origin: String
  let value: String
  let expiresAt: Date
  static let name = "__Host-oa_session"

  init?(response: HTTPURLResponse, workspace: WorkspaceAddress, now: Date = Date()) {
    guard let url = response.url, url.scheme == "https",
          url.host == workspace.host, url.port == URL(string: workspace.origin)?.port,
          let raw = response.value(forHTTPHeaderField: "Set-Cookie") else { return nil }
    let parts = raw.split(separator: ";").map { $0.trimmingCharacters(in: .whitespaces) }
    guard let pair = parts.first, pair.hasPrefix(Self.name + "=") else { return nil }
    let value = String(pair.dropFirst(Self.name.count + 1))
    let attributes = parts.dropFirst().map { $0.lowercased() }
    let ages = attributes.filter { $0.hasPrefix("max-age=") }
    guard (1...2048).contains(value.utf8.count),
          value.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "-_.".contains($0)) }),
          attributes.contains("secure"), attributes.contains("httponly"), attributes.contains("path=/"),
          !attributes.contains(where: { $0.hasPrefix("domain") || $0.contains(",") }),
          ages.count == 1, let age = Int(ages[0].dropFirst(8)), age > 0 else { return nil }
    self.origin = workspace.origin
    self.value = value
    self.expiresAt = now.addingTimeInterval(TimeInterval(age))
  }

  public func isValid(for workspace: WorkspaceAddress) -> Bool {
    origin == workspace.origin && expiresAt > Date()
  }

  var header: String { "\(Self.name)=\(value)" }
}

public enum SignInError: LocalizedError, Equatable {
  case denied, invalidCallback, missingSession, unreachable, appleUnavailable

  public var errorDescription: String? {
    switch self {
    case .unreachable: "Could not reach this workspace."
    case .appleUnavailable: "This workspace doesn’t offer Sign in with Apple."
    case .denied: "Sign-in was declined."
    case .invalidCallback: "Couldn’t verify the sign-in response. Try again."
    case .missingSession: "The workspace didn’t return a valid sign-in session. Check with your workspace administrator."
    }
  }
}

/// One attempt owns the state and verifier from presentation through exchange.
public struct WorkspaceSignIn: Sendable {
  private let pkce = PKCE()
  private let state = OAuthState()
  private let client: DesktopAuthClient
  private let address: WorkspaceAddress
  private let transport: any HTTPTransport

  public init(address: WorkspaceAddress, transport: any HTTPTransport = URLSessionTransport()) {
    self.address = address
    self.transport = transport
    client = DesktopAuthClient(workspace: address, transport: transport)
  }

  public var authorizationURL: URL {
    get async { await client.buildAuthorizationURL(pkce: pkce, state: state) }
  }

  public enum Entry: Sendable { case workspace, apple, googleOrEmail }

  /// Check the public sign-in offering before presenting the browser. The
  /// workspace cannot supply a different host or arbitrary redirect target.
  public func startURL(for entry: Entry) async throws -> URL {
    struct Offering: Decodable {
      struct Provider: Decodable { let id: String }
      let providers: [Provider]
    }
    guard let url = URL(string: address.origin + "/auth/providers") else { throw SignInError.unreachable }
    var request = URLRequest(url: url, timeoutInterval: 12)
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    let offering: Offering
    do {
      let (data, response) = try await transport.send(request)
      guard response.statusCode == 200 else { throw SignInError.unreachable }
      offering = try JSONDecoder().decode(Offering.self, from: data)
    } catch {
      try Task.checkCancellation()
      throw SignInError.unreachable
    }
    let authorize = await authorizationURL
    if entry == .workspace { return authorize }
    if entry == .apple, !offering.providers.contains(where: { $0.id == "apple" }) {
      throw SignInError.appleUnavailable
    }
    guard var login = URLComponents(url: authorize, resolvingAgainstBaseURL: false),
          let query = login.percentEncodedQuery else { throw SignInError.unreachable }
    let next = login.path + "?" + query
    login.path = entry == .apple ? "/auth/login/apple" : "/auth/login"
    login.queryItems = [URLQueryItem(name: "next", value: next)]
    guard let start = login.url else { throw SignInError.unreachable }
    return start
  }

  public func complete(callback: URL, store: WorkspaceStore) async throws {
    guard var parts = URLComponents(url: callback, resolvingAgainstBaseURL: false),
          let items = parts.queryItems else { throw SignInError.invalidCallback }
    parts.query = nil
    guard parts.string == DesktopAuthClient.redirectURI,
          items.filter({ $0.name == "state" }).count == 1,
          let received = items.first(where: { $0.name == "state" })?.value,
          state.verify(received) else { throw SignInError.invalidCallback }
    guard !items.contains(where: { $0.name == "error" }) else { throw SignInError.denied }
    let codes = items.filter { $0.name == "code" }
    guard codes.count == 1, let code = codes.first?.value, !code.isEmpty else {
      throw SignInError.invalidCallback
    }
    let token = try await client.exchangeCode(code, pkce: pkce, receivedState: received, expectedState: state)
    guard token.tokenType.lowercased() == "bearer", !token.accessToken.isEmpty,
          let session = token.webSession else { throw SignInError.missingSession }
    var credential = OAuthCredential(accessToken: token.accessToken)
    credential.tokenId = token.tokenId
    credential.webSession = session
    try await store.signIn(address: address, credential: credential)
  }
}
