import Foundation

/// Only the workspace receives the interactive cookie. Keep the signed frame
/// path, PAT and session value out of the viewer URL and script environment.
public struct ReaderPage: Sendable, Equatable {
  public let url: URL
  public var nativeURL: URL { url.appending(queryItems: [URLQueryItem(name: "embed", value: "ios")]) }
  public let cookie: HTTPCookie
  private let contentHost: String
  private let contentPort: Int

  init(url: URL, content: URL, session: WorkspaceSession) throws {
    let remaining = Int(session.expiresAt.timeIntervalSinceNow)
    let header = "\(session.header); Secure; HttpOnly; Path=/; SameSite=Lax; Max-Age=\(remaining)"
    guard remaining > 0, url.scheme == "https", let host = content.host,
          let origin = URL(string: session.origin), origin.host == url.host, origin.port == url.port,
          let parsed = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: url).first,
          parsed.isSecure, parsed.isHTTPOnly, parsed.domain == url.host, parsed.path == "/"
    else { throw APIError.unauthorized }
    self.url = url
    cookie = parsed
    contentHost = host
    contentPort = content.port ?? 443
  }

  public func allows(_ target: URL, mainFrame: Bool) -> Bool {
    guard target.scheme == "https", target.user == nil, target.password == nil else { return false }
    let port = target.port ?? 443
    if mainFrame {
      // A pinned layer must not leave the exact selection the native title,
      // composer and export name. Fragment-only scrolls remain permitted.
      if url.query != nil && target.query != nativeURL.query { return false }
      return target.host == url.host && port == (url.port ?? 443) && target.path == url.path
    }
    return target.host == contentHost && port == contentPort
  }
}
