# Open Artifacts iOS

Native SwiftUI iOS client for Open Artifacts.

## Structure

- `Packages/OpenArtifactsCore/` — SwiftPM library with OAuth, API client, models
- `App/` — SwiftUI app shell (requires Xcode)

## Running Tests (no Xcode needed)

```sh
swift test --package-path Packages/OpenArtifactsCore
```

## Generating Xcode Project

```sh
# Install XcodeGen: brew install xcodegen
xcodegen generate
open OpenArtifacts.xcodeproj
```

## Architecture

- **Desktop Auth PKCE**: Native OAuth 2.1 PKCE flow via `/auth/desktop/authorize` and `/auth/desktop/token`, using `open-artifacts://auth/callback` redirect URI. Issues PATs (no expiry).
- **MCP OAuth**: Agent-oriented flow with discovery, dynamic client registration, refresh tokens. Used by MCP clients.
- **WorkspaceAddress**: Validates and normalizes workspace URLs (hosted + self-hosted).
- **CredentialStore**: Protocol-based credential storage with Keychain and in-memory implementations.
- **WorkspaceStore**: Multi-workspace management with per-origin credential isolation.
- **APIClient**: Typed async/await API client with Bearer auth and automatic 401 retry.
