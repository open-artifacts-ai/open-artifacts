# MCP Connectors: GitHub, Slack, and Google Workspace OAuth Setup

Linear, Notion, and Sentry support OAuth 2.1 Dynamic Client Registration (DCR) and work without extra OAuth app setup.

Figma (`https://mcp.figma.com/mcp`) currently refuses dynamic client registration with HTTP 403 for unallowlisted client names, so it is marked unavailable in the catalog until Figma permits Open Artifacts or supports pre-registered OAuth.

GitHub (`https://api.githubcopilot.com/mcp/`), Slack (`https://mcp.slack.com/mcp`), Google Drive (`https://drivemcp.googleapis.com/mcp/v1`), Gmail (`https://gmailmcp.googleapis.com/mcp/v1`), and Google Calendar (`https://calendarmcp.googleapis.com/mcp/v1`) require pre-registered OAuth apps with fixed redirect URIs.

## Self-Hosted Direct Mode

Configure the optional environment variables/secrets on your server Worker:

- GitHub OAuth App:
  - Homepage URL: `https://<APP_HOST>`
  - Authorization callback URL: `https://<APP_HOST>/api/v1/ai/connectors/oauth/callback`
  - Env vars: `GITHUB_MCP_CLIENT_ID` (var), `GITHUB_MCP_CLIENT_SECRET` (secret)
- Slack App (with MCP user OAuth enabled):
  - Redirect URL: `https://<APP_HOST>/api/v1/ai/connectors/oauth/callback`
  - User token scopes: read/search scopes listed in `packages/auth-core/src/connectors.ts`
  - Env vars: `SLACK_MCP_CLIENT_ID` (var), `SLACK_MCP_CLIENT_SECRET` (secret)
- Google Cloud OAuth Client (shared by Google Drive, Gmail, and Google Calendar):
  - Enable Google's official Workspace MCP APIs in your Google Cloud project:
    ```bash
    gcloud services enable drivemcp.googleapis.com gmailmcp.googleapis.com calendarmcp.googleapis.com
    ```
  - In Google Cloud Console, when creating or editing the Web Application OAuth client, check **"Use this client for an AI-powered agent"** (required by Google's Workspace MCP servers).
  - Configure the Google OAuth consent screen with the scopes listed in `packages/auth-core/src/connectors.ts` (`drive.readonly`, `drive.file`, `gmail.modify`, `gmail.compose`, `calendar.calendarlist.readonly`, `calendar.events`)
  - Authorized redirect URI: `https://<APP_HOST>/api/v1/ai/connectors/oauth/callback`
  - Env vars: `GOOGLE_MCP_CLIENT_ID` (var), `GOOGLE_MCP_CLIENT_SECRET` (secret)

If these variables are not set, `GET /api/v1/ai/connectors` marks the preset as `available: false` with an actionable `unavailableReason`, and starting OAuth returns `connector_oauth_unavailable` instead of failing during DCR. On a brokered install the same holds when the broker holds no app for the preset: the install asks the broker (`POST /connectors/<preset>/status`, cached for 30 seconds) and shows the preset as unavailable, so no connector row is created and no sign-in loop starts. A connector whose first authorization fails is removed rather than left as `Needs reconnect`; one that connected once is kept.

`client_secret` is never stored in Durable Object SQLite storage; it is read from the Worker environment at runtime.

## Token Encryption, Key Rotation, and Revocation

Connector bearer tokens, API key headers, and OAuth access/refresh tokens are encrypted at rest (A256GCM) in `AssistantAgent` Durable Object storage using HKDF-derived per-connector keys.

- Set the optional `CONNECTOR_ENCRYPTION_KEY` secret to decouple connector secret sealing from `SESSION_SECRET` rotation. When unset, sealing falls back to `SESSION_SECRET`. During key rotation, set `CONNECTOR_ENCRYPTION_KEY_PREVIOUS` so existing connectors continue decrypting seamlessly.
- Disconnecting an OAuth connector always clears all local Durable Object storage for that connector and sends a best-effort RFC 7009 token revocation request when the authorization server advertises a `revocation_endpoint`. For providers without an advertised revocation endpoint (such as GitHub or Slack), you can also revoke app access in the provider's account settings.

## Hosted Multi-Tenant Broker Mode

Hosted installs (`HOSTED=1`) never hold shared connector client secrets and reject tenant-supplied `GITHUB_MCP_CLIENT_*` / `SLACK_MCP_CLIENT_*` / `GOOGLE_MCP_CLIENT_*` values. Instead, `apps/auth-broker` performs authorization code exchange and refresh using fixed redirect URIs:

| Environment | Preset | App Settings | Callback / Redirect URL |
| --- | --- | --- | --- |
| Production | GitHub | Homepage `https://open-artifacts.com` | `https://auth.open-artifacts.app/connectors/github/callback` |
| Staging | GitHub | Homepage `https://open-artifacts.com` | `https://auth.open-artifacts-staging.app/connectors/github/callback` |
| Production | Slack | User OAuth MCP enabled | `https://auth.open-artifacts.app/connectors/slack/callback` |
| Staging | Slack | User OAuth MCP enabled | `https://auth.open-artifacts-staging.app/connectors/slack/callback` |
| Production | Google Drive | Shared Google OAuth client (`drivemcp.googleapis.com`, "Use this client for an AI-powered agent" enabled) | `https://auth.open-artifacts.app/connectors/google-drive/callback` |
| Staging | Google Drive | Shared Google OAuth client (`drivemcp.googleapis.com`, "Use this client for an AI-powered agent" enabled) | `https://auth.open-artifacts-staging.app/connectors/google-drive/callback` |
| Production | Gmail | Shared Google OAuth client (`gmailmcp.googleapis.com`, "Use this client for an AI-powered agent" enabled) | `https://auth.open-artifacts.app/connectors/gmail/callback` |
| Staging | Gmail | Shared Google OAuth client (`gmailmcp.googleapis.com`, "Use this client for an AI-powered agent" enabled) | `https://auth.open-artifacts-staging.app/connectors/gmail/callback` |
| Production | Google Calendar | Shared Google OAuth client (`calendarmcp.googleapis.com`, "Use this client for an AI-powered agent" enabled) | `https://auth.open-artifacts.app/connectors/google-calendar/callback` |
| Staging | Google Calendar | Shared Google OAuth client (`calendarmcp.googleapis.com`, "Use this client for an AI-powered agent" enabled) | `https://auth.open-artifacts-staging.app/connectors/google-calendar/callback` |

Bind these vars and secrets on `oa-s-auth-broker` (staging) and `oa-p-auth-broker` (prod) in `open-artifacts-cloud`:

- `GITHUB_MCP_CLIENT_ID` (var)
- `GITHUB_MCP_CLIENT_SECRET` (secret)
- `SLACK_MCP_CLIENT_ID` (var)
- `SLACK_MCP_CLIENT_SECRET` (secret)
- `GOOGLE_MCP_CLIENT_ID` (var)
- `GOOGLE_MCP_CLIENT_SECRET` (secret)

Keep Workers Logs disabled (`observability.enabled: false`) on `auth-broker` so OAuth codes and states are never recorded.
