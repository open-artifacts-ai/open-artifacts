import Foundation

// MARK: - POST /api/v1/artifacts (publishShape) and /api/v1/uploads

/// One file in a publish body: inline text, base64 bytes, or an upload.
public enum PublishFile: Sendable, Equatable, Encodable {
  case text(String)
  case base64(String)
  case upload(String)

  public func encode(to encoder: Encoder) throws {
    var c = encoder.singleValueContainer()
    switch self {
    case .text(let s): try c.encode(s)
    case .base64(let b): try c.encode(["base64": b])
    case .upload(let id): try c.encode(["uploadId": id])
    }
  }
}

public struct PublishRequest: Sendable, Equatable, Encodable {
  /// The id reserved by an upload; absent for an inline create.
  public var id: String?
  public var title: String
  public var description: String?
  public var format: String
  public var content: String?
  public var files: [String: PublishFile]?
  public var entry: String?
  public var visibility: String
  public var folderId: String?
  public var message: String?

  public init(
    id: String? = nil, title: String, description: String? = nil, format: String, content: String? = nil,
    files: [String: PublishFile]? = nil, entry: String? = nil, visibility: String = "private",
    folderId: String? = nil, message: String? = nil
  ) {
    self.id = id
    self.title = title
    self.description = description
    self.format = format
    self.content = content
    self.files = files
    self.entry = entry
    self.visibility = visibility
    self.folderId = folderId
    self.message = message
  }
}

public struct PublishResult: Sendable, Codable, Equatable {
  public let id: String
  public let version: Int
  public let url: String
  public let title: String?

  public init(id: String, version: Int, url: String, title: String?) {
    self.id = id
    self.version = version
    self.url = url
    self.title = title
  }
}

public struct UploadCreated: Sendable, Codable, Equatable {
  public let uploadId: String
  public let artifactId: String
  public let url: String
  public let expiresAt: String
}

// MARK: - /api/v1/me/push/apns (Slice 2, PR #4477: ApnsRegisterBodySchema)

public struct ApnsRegisterBody: Sendable, Equatable, Codable {
  public enum Environment: String, Sendable, Codable { case sandbox, production }

  public let deviceToken: String
  public let environment: Environment
  public let bundleId: String
  public let label: String?
  public let installationId: String?

  public init(deviceToken: String, environment: Environment, bundleId: String, label: String?, installationId: String?) {
    self.deviceToken = deviceToken
    self.environment = environment
    self.bundleId = bundleId
    self.label = label.map { String($0.prefix(80)) }
    self.installationId = installationId
  }
}

public struct ApnsDevice: Sendable, Codable, Equatable, Identifiable {
  public let id: String
  public let label: String?
  public let environment: String
  public let createdAt: String
  public let lastSentAt: String?
}

public struct ApnsDeviceList: Sendable, Codable, Equatable {
  public let items: [ApnsDevice]
}

/// What a registration attempt came to.
public enum ApnsRegistrationResult: Sendable, Equatable {
  case registered(id: String)
  /// 404: `mobile.apns_push` is off (or the server predates Slice 2).
  case unavailable
}

public enum Apns {
  /// The device token as the lowercase hex APNs and the server expect.
  public static func hexToken(_ data: Data) -> String {
    data.map { String(format: "%02x", $0) }.joined()
  }

  /// Valid for ApnsRegisterBodySchema: 64 to 200 hex characters.
  public static func isValidToken(_ hex: String) -> Bool {
    (64...200).contains(hex.count) && hex.allSatisfy(\.isHexDigit)
  }

  /// Debug builds talk to the sandbox gateway; release builds to production.
  public static func environment(isDebug: Bool) -> ApnsRegisterBody.Environment {
    isDebug ? .sandbox : .production
  }
}

// MARK: - /api/v1/me/notification-prefs (NotificationPrefsSchema)

public struct NotificationPrefs: Sendable, Codable, Equatable {
  public struct Channel: Sendable, Codable, Equatable {
    public let inApp: Bool
    public let browser: Bool

    public init(inApp: Bool = true, browser: Bool) {
      self.inApp = inApp
      self.browser = browser
    }
  }

  public struct QuietHours: Sendable, Codable, Equatable {
    public let start: String
    public let end: String

    public init(start: String, end: String) {
      self.start = start
      self.end = end
    }
  }

  /// "mentions" (default), "everything" or "none" (#3024, #4378).
  public var interrupt: String?
  public var pausedUntil: String?
  public var needsYou: Channel
  public var updates: Channel
  public var browserAllAsks: Bool
  public var quietHours: QuietHours?
  public var timeZone: String
  public var lockScreenDetail: Bool

  public init(
    interrupt: String? = "mentions", pausedUntil: String? = nil, needsYou: Channel = .init(browser: true),
    updates: Channel = .init(browser: false), browserAllAsks: Bool = false, quietHours: QuietHours? = nil,
    timeZone: String = "UTC", lockScreenDetail: Bool = false
  ) {
    self.interrupt = interrupt
    self.pausedUntil = pausedUntil
    self.needsYou = needsYou
    self.updates = updates
    self.browserAllAsks = browserAllAsks
    self.quietHours = quietHours
    self.timeZone = timeZone
    self.lockScreenDetail = lockScreenDetail
  }

  /// Encode `quietHours: null` explicitly; the server schema requires the key.
  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encodeIfPresent(interrupt, forKey: .interrupt)
    try c.encode(needsYou, forKey: .needsYou)
    try c.encode(updates, forKey: .updates)
    try c.encode(browserAllAsks, forKey: .browserAllAsks)
    try c.encode(quietHours, forKey: .quietHours)
    try c.encode(timeZone, forKey: .timeZone)
    try c.encode(lockScreenDetail, forKey: .lockScreenDetail)
  }

  enum CodingKeys: String, CodingKey {
    case interrupt, pausedUntil, needsYou, updates, browserAllAsks, quietHours, timeZone, lockScreenDetail
  }
}

public enum NotifyLevel: String, CaseIterable, Sendable {
  case everything, mentions, none

  /// The rows of "Notify me about", top to bottom. The DoR lists the
  /// narrowest level first; `none`, which it does not draw, stays last.
  public static let displayOrder: [NotifyLevel] = [.mentions, .everything, .none]

  /// The DoR's labels for the two levels it draws that the server has
  /// (#4378): `mentions` pushes exactly the Inbox's Needs you set (asks and
  /// @-mentions), `everything` is everything. The DoR's middle row,
  /// "Mentions & comments", has no server level, and the server's `none`
  /// has no DoR row, so it keeps the web app's label.
  public var title: String {
    switch self {
    case .everything: "Everything"
    case .mentions: "Only things needing my action"
    case .none: "Nothing (Inbox only)"
    }
  }

  public var detail: String {
    switch self {
    case .everything: "Asks, @-mentions, replies in threads I'm part of, and shares."
    case .mentions: "Asks, and when a person or agent @-mentions you."
    case .none: "No push notifications. Asks and @-mentions still show in Inbox."
    }
  }
}

extension NotificationPrefs {
  public var level: NotifyLevel { NotifyLevel(rawValue: interrupt ?? "mentions") ?? .mentions }

  /// "10:00 PM - 8:00 AM", or "Off".
  public func quietHoursLabel(locale: Locale = Locale(identifier: "en_US")) -> String {
    guard let q = quietHours else { return "Off" }
    return "\(Self.clock(q.start, locale: locale)) - \(Self.clock(q.end, locale: locale))"
  }

  static func clock(_ hhmm: String, locale: Locale) -> String {
    let parts = hhmm.split(separator: ":").compactMap { Int($0) }
    guard parts.count == 2 else { return hhmm }
    var comps = DateComponents()
    comps.hour = parts[0]
    comps.minute = parts[1]
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = TimeZone(identifier: "UTC")!
    guard let date = cal.date(from: comps) else { return hhmm }
    let f = DateFormatter()
    f.locale = locale
    f.timeZone = cal.timeZone
    f.dateFormat = "h:mm a"
    return f.string(from: date)
  }
}
