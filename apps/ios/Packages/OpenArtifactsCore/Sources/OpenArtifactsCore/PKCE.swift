import Foundation
import CryptoKit

public struct PKCE: Sendable {
  public let verifier: String
  public let challenge: String

  public init() {
    var bytes = [UInt8](repeating: 0, count: 32)
    let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    precondition(status == errSecSuccess, "Failed to generate random bytes")
    self.verifier = Self.base64URLEncode(Data(bytes))
    self.challenge = Self.s256Challenge(from: self.verifier)
  }

  public init(verifier: String) {
    self.verifier = verifier
    self.challenge = Self.s256Challenge(from: verifier)
  }

  public static func s256Challenge(from verifier: String) -> String {
    let data = Data(verifier.utf8)
    let hash = SHA256.hash(data: data)
    return base64URLEncode(Data(hash))
  }

  static func base64URLEncode(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }
}

public struct OAuthState: Sendable, Equatable {
  public let value: String

  public init() {
    var bytes = [UInt8](repeating: 0, count: 32)
    let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
    precondition(status == errSecSuccess, "Failed to generate random bytes")
    self.value = PKCE.base64URLEncode(Data(bytes))
  }

  public init(value: String) {
    self.value = value
  }

  public func verify(_ received: String) -> Bool {
    value == received
  }
}
