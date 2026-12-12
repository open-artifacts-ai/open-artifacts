import Testing
import Foundation
@testable import OpenArtifactsCore

@Suite("WorkspaceAddress")
struct WorkspaceAddressTests {
  @Test("hosted normalization")
  func hostedNormalization() throws {
    let addr = try WorkspaceAddress(raw: "my-team.open-artifacts.app")
    #expect(addr.origin == "https://my-team.open-artifacts.app")
    #expect(addr.host == "my-team.open-artifacts.app")
    #expect(addr.isHosted)
  }

  @Test("hosted with scheme")
  func hostedWithScheme() throws {
    let addr = try WorkspaceAddress(raw: "https://my-team.open-artifacts.app")
    #expect(addr.origin == "https://my-team.open-artifacts.app")
    #expect(addr.isHosted)
  }

  @Test("self-hosted normalization")
  func selfHostedNormalization() throws {
    let addr = try WorkspaceAddress(raw: "https://artifacts.leourbina.com")
    #expect(addr.origin == "https://artifacts.leourbina.com")
    #expect(addr.host == "artifacts.leourbina.com")
    #expect(!addr.isHosted)
  }

  @Test("self-hosted no scheme")
  func selfHostedNoScheme() throws {
    let addr = try WorkspaceAddress(raw: "artifacts.example.com")
    #expect(addr.origin == "https://artifacts.example.com")
    #expect(!addr.isHosted)
  }

  @Test("rejects http")
  func rejectsHTTP() {
    #expect(throws: WorkspaceAddressError.insecureHTTP) {
      try WorkspaceAddress(raw: "http://artifacts.example.com")
    }
  }

  @Test("allows localhost http")
  func allowsLocalhostHTTP() throws {
    let addr = try WorkspaceAddress(raw: "http://localhost:3000", allowInsecureLocalhost: true)
    #expect(addr.origin == "http://localhost:3000")
    #expect(!addr.isHosted)
  }

  @Test("allows 127.0.0.1")
  func allows127001() throws {
    let addr = try WorkspaceAddress(raw: "http://127.0.0.1:3000", allowInsecureLocalhost: true)
    #expect(addr.origin == "http://127.0.0.1:3000")
  }

  @Test("rejects localhost without flag")
  func rejectsLocalhostWithoutFlag() {
    #expect(throws: WorkspaceAddressError.insecureHTTP) {
      try WorkspaceAddress(raw: "http://localhost:3000", allowInsecureLocalhost: false)
    }
  }

  @Test("rejects javascript")
  func rejectsJavascript() {
    #expect(throws: (any Error).self) {
      try WorkspaceAddress(raw: "javascript:alert(1)")
    }
  }

  @Test("rejects file")
  func rejectsFile() {
    #expect(throws: (any Error).self) {
      try WorkspaceAddress(raw: "file:///etc/passwd")
    }
  }

  @Test("rejects userinfo")
  func rejectsUserinfo() {
    #expect(throws: WorkspaceAddressError.credentialsInURL) {
      try WorkspaceAddress(raw: "https://user:pass@example.com")
    }
  }

  @Test("rejects fragment")
  func rejectsFragment() {
    #expect(throws: WorkspaceAddressError.fragmentNotAllowed) {
      try WorkspaceAddress(raw: "https://example.com#frag")
    }
  }

  @Test("rejects empty")
  func rejectsEmpty() {
    #expect(throws: WorkspaceAddressError.empty) {
      try WorkspaceAddress(raw: "")
    }
  }

  @Test("lowercased host")
  func lowercasedHost() throws {
    let addr = try WorkspaceAddress(raw: "https://MY-TEAM.Open-Artifacts.App")
    #expect(addr.host == "my-team.open-artifacts.app")
    #expect(addr.isHosted)
  }

  @Test("trailing path stripped to origin")
  func trailingPath() throws {
    let addr = try WorkspaceAddress(raw: "https://example.com/some/path")
    #expect(addr.origin == "https://example.com")
  }

  @Test("equality")
  func equality() throws {
    let a = try WorkspaceAddress(raw: "https://example.com")
    let b = try WorkspaceAddress(raw: "example.com")
    #expect(a == b)
  }

  @Test("rejects arbitrary non-http schemes and query strings")
  func rejectsArbitrarySchemesAndQuery() {
    #expect(throws: WorkspaceAddressError.unsafeScheme("mailto:")) {
      try WorkspaceAddress(raw: "mailto:user@example.com")
    }
    #expect(throws: WorkspaceAddressError.unsafeScheme("vbscript:")) {
      try WorkspaceAddress(raw: "vbscript:alert(1)")
    }
    #expect(throws: WorkspaceAddressError.invalidURL) {
      try WorkspaceAddress(raw: "https://example.com/?next=evil")
    }
  }
}
