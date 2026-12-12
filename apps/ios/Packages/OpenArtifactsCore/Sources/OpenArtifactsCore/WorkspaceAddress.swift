import Foundation

public struct WorkspaceAddress: Sendable, Equatable, Hashable, Codable {
  public let origin: String
  public let host: String
  public let isHosted: Bool

  public static let hostedSuffix = ".open-artifacts.app"

  public init(raw: String, allowInsecureLocalhost: Bool = false) throws {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw WorkspaceAddressError.empty
    }

    for scheme in ["javascript:", "file:", "data:", "ftp:"] {
      if trimmed.lowercased().hasPrefix(scheme) {
        throw WorkspaceAddressError.unsafeScheme(scheme)
      }
    }

    let withScheme: String
    if trimmed.lowercased().hasPrefix("https://") || trimmed.lowercased().hasPrefix("http://") {
      withScheme = trimmed
    } else {
      withScheme = "https://\(trimmed)"
    }

    guard let url = URL(string: withScheme),
          let scheme = url.scheme?.lowercased(),
          let host = url.host?.lowercased() else {
      throw WorkspaceAddressError.invalidURL
    }

    if url.user != nil || url.password != nil {
      throw WorkspaceAddressError.credentialsInURL
    }

    if url.fragment != nil {
      throw WorkspaceAddressError.fragmentNotAllowed
    }

    let path = url.path
    if path.contains("..") || path.contains("//") {
      throw WorkspaceAddressError.pathTraversal
    }

    let isLocal = host == "localhost" || host == "127.0.0.1"

    if scheme == "http" {
      if isLocal && allowInsecureLocalhost {
        // allowed
      } else {
        throw WorkspaceAddressError.insecureHTTP
      }
    } else if scheme != "https" {
      throw WorkspaceAddressError.unsafeScheme(scheme)
    }

    let portSuffix: String
    if let port = url.port {
      portSuffix = ":\(port)"
    } else {
      portSuffix = ""
    }

    let normalizedHost = host
    let origin = "\(scheme)://\(normalizedHost)\(portSuffix)"
    let hosted = normalizedHost.hasSuffix(Self.hostedSuffix) || normalizedHost == "open-artifacts.app"

    self.origin = origin
    self.host = normalizedHost
    self.isHosted = hosted
  }
}

public enum WorkspaceAddressError: Error, Equatable, LocalizedError {
  case empty
  case invalidURL
  case unsafeScheme(String)
  case credentialsInURL
  case fragmentNotAllowed
  case pathTraversal
  case insecureHTTP

  public var errorDescription: String? {
    switch self {
    case .empty: return "Workspace address cannot be empty"
    case .invalidURL: return "Invalid workspace URL"
    case .unsafeScheme(let s): return "Unsafe URL scheme: \(s)"
    case .credentialsInURL: return "URLs with credentials are not allowed"
    case .fragmentNotAllowed: return "URL fragments are not allowed"
    case .pathTraversal: return "Path traversal is not allowed"
    case .insecureHTTP: return "HTTPS is required"
    }
  }
}
