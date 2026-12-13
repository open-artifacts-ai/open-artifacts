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

    let lowered = trimmed.lowercased()
    if let colonRange = lowered.range(of: ":"),
       !lowered.hasPrefix("https://"),
       !lowered.hasPrefix("http://") {
      let candidate = String(lowered[..<colonRange.lowerBound])
      let isScheme =
        !candidate.isEmpty &&
        candidate.first!.isLetter &&
        candidate.allSatisfy { $0.isLetter || $0.isNumber || $0 == "+" || $0 == "." || $0 == "-" }
      // Reject any non-http(s) URL scheme (e.g. javascript:, file:, data:, mailto:, custom://)
      // while still allowing bare host:port like localhost:8787 (port is digits after ':').
      let afterColon = lowered[colonRange.upperBound...]
      let looksLikeHostPort =
        !afterColon.isEmpty &&
        afterColon.prefix(while: { $0 != "/" }).allSatisfy(\.isNumber)
      if isScheme && !looksLikeHostPort {
        throw WorkspaceAddressError.unsafeScheme("\(candidate):")
      }
    }

    let withScheme: String
    if lowered.hasPrefix("https://") || lowered.hasPrefix("http://") {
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

    if url.query != nil {
      throw WorkspaceAddressError.invalidURL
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

    guard !host.isEmpty, host != "open-artifacts.app", !host.hasSuffix(".") else {
      throw WorkspaceAddressError.invalidURL
    }
    let normalizedHost: String
    if !host.contains("."), !isLocal, !host.contains(":") {
      guard !lowered.contains("://"), url.port == nil,
            host.wholeMatch(of: /[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?/) != nil else {
        throw WorkspaceAddressError.invalidURL
      }
      normalizedHost = host + Self.hostedSuffix
    } else {
      normalizedHost = host
    }
    let origin = "\(scheme)://\(normalizedHost)\(portSuffix)"
    let hosted = normalizedHost.hasSuffix(Self.hostedSuffix)

    self.origin = origin
    self.host = normalizedHost
    self.isHosted = hosted
  }
}

// MARK: - The sign-in field's rule (hosted slug or custom HTTPS domain)

extension WorkspaceAddress {
  public enum Kind: String, Sendable, Equatable {
    case hosted = "Hosted workspace"
    case custom = "Custom domain"
  }

  /// What the sign-in field's text resolves to, as the person types.
  public enum Resolution: Sendable, Equatable {
    case valid(WorkspaceAddress, kind: Kind)
    /// Shown under the field.
    case invalid(String)
  }

  public static let enterAddressMessage = "Enter a hosted slug (hq) or custom HTTPS domain."
  public static let httpsOnlyMessage = "Workspace address must use HTTPS."
  public static let missingSlugMessage = "Include your workspace name before .open-artifacts.app."

  /// A bare slug (`hq`) is a hosted workspace (`https://hq.open-artifacts.app`);
  /// anything with a dot is a domain. `http://` and the bare hosted apex are
  /// turned down with the sign-in screen's own words.
  public static func resolve(_ raw: String) -> Resolution {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let lowered = trimmed.lowercased()
    var rest = Substring(lowered)
    if rest.hasPrefix("https://") {
      rest = rest.dropFirst("https://".count)
    } else if rest.hasPrefix("http://") {
      rest = rest.dropFirst("http://".count)
    }
    let host = String(rest.prefix { $0 != "/" })
    guard !host.isEmpty else { return .invalid(enterAddressMessage) }
    if lowered.hasPrefix("http://") { return .invalid(httpsOnlyMessage) }
    if host == String(hostedSuffix.dropFirst()) { return .invalid(missingSlugMessage) }
    let isSlug = host.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-") }
    let candidate = isSlug ? "https://\(host)\(hostedSuffix)" : trimmed
    guard let address = try? WorkspaceAddress(raw: candidate), address.host.contains(".") else {
      return .invalid(enterAddressMessage)
    }
    return .valid(address, kind: address.host.hasSuffix(hostedSuffix) ? .hosted : .custom)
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
