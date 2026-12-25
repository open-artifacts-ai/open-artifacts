# MCP Connectors: GitHub and Slack OAuth Setup

Linear, Notion, Sentry, and Figma support OAuth 2.1 Dynamic Client Registration (DCR) and work without extra OAuth app setup.

GitHub (`https://api.githubcopilot.com/mcp/`) and Slack (`https://mcp.slack.com/mcp`) require pre-registered OAuth apps with fixed redirect URIs.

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

If these variables are not set, `GET /api/v1/ai/connectors` marks the preset as `available: false` with an actionable `unavailableReason`, and starting OAuth returns `connector_oauth_unavailable` instead of failing during DCR. On a brokered install the same holds when the broker holds no app for the preset: the install asks the broker (`POST /connectors/<preset>/status`, cached for 30 seconds) and shows the preset as unavailable, so no connector row is created and no sign-in loop starts. A connector whose first authorization fails is removed rather than left as `Needs reconnect`; one that connected once is kept.

`client_secret` is never stored in Durable Object SQLite storage; it is read from the Worker environment at runtime.

## Hosted Multi-Tenant Broker Mode

Hosted installs (`HOSTED=1`) never hold shared connector client secrets and reject tenant-supplied `GITHUB_MCP_CLIENT_*` / `SLACK_MCP_CLIENT_*` values. Instead, `apps/auth-broker` performs authorization code exchange and refresh using fixed redirect URIs:

| Environment | Preset | App Settings | Callback / Redirect URL |
| --- | --- | --- | --- |
| Production | GitHub | Homepage `https://open-artifacts.com` | `https://auth.open-artifacts.app/connectors/github/callback` |
| Staging | GitHub | Homepage `https://open-artifacts.com` | `https://auth.open-artifacts-staging.app/connectors/github/callback` |
| Production | Slack | User OAuth MCP enabled | `https://auth.open-artifacts.app/connectors/slack/callback` |
| Staging | Slack | User OAuth MCP enabled | `https://auth.open-artifacts-staging.app/connectors/slack/callback` |

Bind these vars and secrets on `oa-s-auth-broker` (staging) and `oa-p-auth-broker` (prod) in `open-artifacts-cloud`:

- `GITHUB_MCP_CLIENT_ID` (var)
- `GITHUB_MCP_CLIENT_SECRET` (secret)
- `SLACK_MCP_CLIENT_ID` (var)
- `SLACK_MCP_CLIENT_SECRET` (secret)

Keep Workers Logs disabled (`observability.enabled: false`) on `auth-broker` so OAuth codes and states are never recorded.
