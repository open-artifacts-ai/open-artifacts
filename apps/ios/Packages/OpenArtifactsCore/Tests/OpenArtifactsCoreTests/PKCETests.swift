import Testing
import Foundation
import CryptoKit
@testable import OpenArtifactsCore

@Suite("PKCE")
struct PKCETests {
  @Test("RFC 7636 Appendix B test vector")
  func rfc7636TestVector() {
    let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
    let challenge = PKCE.s256Challenge(from: verifier)
    #expect(challenge == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
  }

  @Test("verifier format: 43 chars, URL-safe base64, no padding")
  func verifierFormat() {
    let pkce = PKCE()
    #expect(pkce.verifier.count == 43)
    let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
    for scalar in pkce.verifier.unicodeScalars {
      #expect(allowed.contains(scalar), "Unexpected character: \(scalar)")
    }
    #expect(!pkce.verifier.contains("="))
  }

  @Test("challenge format: URL-safe base64, no padding")
  func challengeFormat() {
    let pkce = PKCE()
    #expect(pkce.challenge.count == 43)
    #expect(!pkce.challenge.contains("+"))
    #expect(!pkce.challenge.contains("/"))
    #expect(!pkce.challenge.contains("="))
  }

  @Test("entropy: two PKCEs differ")
  func entropy() {
    let a = PKCE()
    let b = PKCE()
    #expect(a.verifier != b.verifier)
    #expect(a.challenge != b.challenge)
  }

  @Test("manual SHA-256 verification")
  func manualVerification() {
    let pkce = PKCE()
    let data = Data(pkce.verifier.utf8)
    let hash = SHA256.hash(data: data)
    let manual = Data(hash).base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
    #expect(pkce.challenge == manual)
  }
}

@Suite("OAuthState")
struct OAuthStateTests {
  @Test("matching state verifies")
  func matchingState() {
    let state = OAuthState(value: "test-state-123")
    #expect(state.verify("test-state-123"))
  }

  @Test("mismatched state fails")
  func mismatchedState() {
    let state = OAuthState(value: "expected")
    #expect(!state.verify("wrong"))
  }

  @Test("random entropy: two states differ")
  func randomEntropy() {
    let a = OAuthState()
    let b = OAuthState()
    #expect(a.value != b.value)
    #expect(a.value.count == 43)
  }
}
