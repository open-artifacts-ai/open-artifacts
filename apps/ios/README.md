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

## Release bundle checks

Generate the project before building. Pass the same `MARKETING_VERSION` and
`CURRENT_PROJECT_VERSION` to the archive command for both targets. CI deliberately
overrides both settings to detect hard-coded versions. To check a built app, use
its expected values, for example:

```sh
python3 check-bundles.py /path/to/OpenArtifacts.app --version 1.2.3 --build 42
```

For a distribution export, point the check at the app inside the extracted
IPA’s Payload directory and add `--exported`. It also verifies the signed
App Group, shared Keychain, production push environment and primary icon.
Run this on the exported product because signing can alter entitlements.
The check never uploads anything. Review the privacy report and App Store
disclosures separately. The shared manifest declares the defaults used in
`AppGroup.swift` for the workspace list and the local fallback.

## Architecture

- **Desktop Auth PKCE**: Native OAuth 2.1 PKCE flow via `/auth/desktop/authorize` and `/auth/desktop/token`, using `open-artifacts://auth/callback` redirect URI. Requires the workspace’s `desktop.app` flag. SwiftUI’s system web authentication session returns the callback to the originating attempt. The app validates it before exchanging the code, then stores the PAT and host-only interactive session together in the shared Keychain. Sign-in requires both.
- **MCP OAuth**: Agent-oriented flow with discovery, dynamic client registration, refresh tokens. Used by MCP clients.
- **WorkspaceAddress**: Validates and normalizes workspace URLs (hosted + self-hosted).
- **CredentialStore**: Protocol-based credential storage with Keychain and in-memory implementations.
- **WorkspaceStore**: Multi-workspace management with per-origin credential isolation.
- **APIClient**: Uses the interactive cookie for workspace actions and the PAT for APNs enrollment. A failed interactive request never retries as an agent.
