import Foundation

// MARK: - /api/v1/me

public struct MeUser: Sendable, Codable, Equatable {
  public let id: String
  public let email: String
  public let name: String?
  public let role: String

  public init(id: String, email: String, name: String?, role: String) {
    self.id = id
    self.email = email
    self.name = name
    self.role = role
  }
}

public struct MeInstance: Sendable, Codable, Equatable {
  public let name: String
  public let defaultVisibility: String
  public let appUrl: String
  public let mcpUrl: String
  public let emailEnabled: Bool
  public let plan: String

  public init(name: String, defaultVisibility: String, appUrl: String, mcpUrl: String, emailEnabled: Bool, plan: String) {
    self.name = name
    self.defaultVisibility = defaultVisibility
    self.appUrl = appUrl
    self.mcpUrl = mcpUrl
    self.emailEnabled = emailEnabled
    self.plan = plan
  }
}

public struct MeResponse: Sendable, Codable, Equatable {
  public let user: MeUser
  public let instance: MeInstance

  public init(user: MeUser, instance: MeInstance) {
    self.user = user
    self.instance = instance
  }
}

// MARK: - /api/v1/me/inbox

public struct InboxCounts: Sendable, Codable, Equatable {
  public let needsYou: Int
  public let unreadUpdates: Int
}

public struct UserRef: Sendable, Codable, Equatable {
  public let id: String
  public let name: String?
  public let email: String?
}

public struct InboxItem: Sendable, Codable, Equatable, Identifiable {
  public let id: String
  public let kind: String
  public let artifactId: String?
  public let artifactTitle: String?
  public let updatedAt: String
  public let read: Bool?
}

public struct InboxResponse: Sendable, Codable, Equatable {
  public let needsYou: [InboxItem]
  public let later: [InboxItem]
  public let updates: [InboxItem]
  public let cursor: String?
  public let counts: InboxCounts
}

// MARK: - /api/v1/artifacts

public struct ArtifactOwner: Sendable, Codable, Equatable {
  public let id: String
  public let name: String?
}

public struct ArtifactSummary: Sendable, Codable, Equatable, Identifiable {
  public let id: String
  public let title: String
  public let description: String?
  public let format: String
  public let visibility: String
  public let owner: ArtifactOwner
  public let currentVersion: Int
  public let createdAt: String
  public let updatedAt: String
  public let deletedAt: String?
  public let thumbnailUrl: String?
}

public struct ArtifactListPage: Sendable, Codable, Equatable {
  public let items: [ArtifactSummary]
  public let cursor: String?
}

// MARK: - /api/v1/folders

public struct Folder: Sendable, Codable, Equatable, Identifiable {
  public let id: String
  public let name: String
  public let parentId: String?
  public let createdAt: String
  public let updatedAt: String
}

public struct FolderListPage: Sendable, Codable, Equatable {
  public let items: [Folder]
  public let cursor: String?
}

// MARK: - /api/v1/artifacts/:id/threads (comment threads)

public struct CommentThread: Sendable, Codable, Equatable, Identifiable {
  public let id: String
  public let artifactId: String
  public let createdAt: String
}
