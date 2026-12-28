# Auth broker (hosted Google transport)

Stateless Worker that performs the Google code exchange for hosted installs.
Every install shares one Google client and one redirect URI; the broker holds
the client secret and nothing that can sign for an install. Invariants, from
the P2 security review:

## Routes

- `GET /google/authorize?install&state&nonce&code_challenge`
  Looks up the install in `BROKER_REGISTRY` (KV), charges the per-IP and
  per-install rate limits, then redirects to Google. `redirect_uri` is built
  from `BROKER_ORIGIN`, never from the request `Host`. The PKCE challenge must
  match `^[A-Za-z0-9_-]{43}$`. `state` is the signed broker state; Google's
  `nonce` is derived, not forwarded:
  `base64url(SHA-256("oa-broker-v1|" + installId + "|" + clientNonce))`.
  The signed state also binds `H(client nonce || code challenge)` and names the
  install; it expires in 10 minutes.
- `GET /google/callback?code&state`
  Verifies the broker state and redirects to the install's registered origin
  only, with the install's own state.
- `POST /google/redeem` (headers `X-OA-Kid`, `X-OA-Sig`)
  Verifies the install exists and is enabled, the key id belongs to it and
  derives from the stored public key, the Ed25519 signature over
  `oa-redeem-v1\nPOST\n/google/redeem\n<kid>\n<body>`, and `|now - ts| ≤ 60 s`.
  Then exchanges the code and returns Google's raw `id_token` unmodified. The
  install verifies the token itself (signature, `aud`, its derived nonce, `hd`).

Failures are generic (`unauthorized`, `exchange_failed`, `rate_limited`,
`unavailable`, `server_error`). Logs contain route and outcome only: never a
code, verifier, token, email, nonce, state or key.

## Connector OAuth relay routes (GitHub, Slack, and Google Workspace MCP, #5474, #6066)

GitHub (`https://api.githubcopilot.com/mcp/`), Slack (`https://mcp.slack.com/mcp`), Google Drive (`https://drivemcp.googleapis.com/mcp/v1`), Gmail (`https://gmailmcp.googleapis.com/mcp/v1`), and Google Calendar (`https://calendarmcp.googleapis.com/mcp/v1`) do not support OAuth 2.1 Dynamic Client Registration (DCR). The auth broker relays OAuth flows for all five presets using fixed callback URIs and the same stateless HMAC state + Ed25519 assertion pattern as `/google/*`. Each preset uses its own HMAC state domain (`oa-connector-github-v1`, `oa-connector-slack-v1`, `oa-connector-google-drive-v1`, `oa-connector-gmail-v1`, `oa-connector-google-calendar-v1`) and path-bound Ed25519 transcript, so states and signatures cannot be replayed across presets or with `/google/*`.

For `<preset>` in `github`, `slack`, `google-drive`, `gmail`, `google-calendar`:

- `GET /connectors/<preset>/authorize?install&state&nonce&code_challenge`
  Checks `BROKER_ORIGIN` and that the preset's client id and secret are bound (redirects to the install callback with `error=not_configured` otherwise), charges per-IP and per-install rate limits, looks up `install` in `BROKER_REGISTRY`, and redirects to the preset's OAuth authorize URL with `redirect_uri=${BROKER_ORIGIN}/connectors/<preset>/callback`, the client's S256 PKCE challenge, and any provider-required extra authorize parameters (Google Workspace presets add `access_type=offline`, `prompt=consent`, `include_granted_scopes=true`).
- `GET /connectors/<preset>/callback?code&state`
  Verifies the domain-separated broker state and redirects only to `<entry.origin>/api/v1/ai/connectors/oauth/callback` with `state`, plus `code` and `bstate` (or sanitized `error`, never forwarding a code on expired state).
- `POST /connectors/<preset>/redeem` (headers `X-OA-Kid`, `X-OA-Sig`)
  Verifies install registration, Ed25519 assertion over `POST /connectors/<preset>/redeem`, 60 s skew, broker state, and `H(nonce || challenge)`. Exchanges the authorization code with the preset's token endpoint and returns sanitized `{ access_token, token_type, expires_in?, refresh_token?, scope? }` (`400 exchange_failed` on upstream error or Slack `ok: false`).
- `POST /connectors/<preset>/refresh` (headers `X-OA-Kid`, `X-OA-Sig`)
  Verifies install registration, Ed25519 assertion over `POST /connectors/<preset>/refresh`, and 60 s skew. Refreshes tokens with the preset's token endpoint so the client secret never leaves the broker.
- `POST /connectors/<preset>/status` (headers `X-OA-Kid`, `X-OA-Sig`)
  Verifies install registration, Ed25519 assertion over `POST /connectors/<preset>/status`, and 60 s skew, then returns `{ "configured": boolean }`: whether this broker holds the preset's client id and secret. Only the boolean leaves. An install uses it to show the preset as unavailable instead of starting a flow that can only end in `not_configured`. An older broker answers 404 and the install runs the flow anyway.

## Bindings and vars

| Name | Type | Notes |
| --- | --- | --- |
| `BROKER_REGISTRY` | KV | Written by P1 provisioning; public keys only |
| `RL_BROKER_IP` | RateLimit | Per client IP on authorize and redeem |
| `RL_BROKER_INSTALL` | RateLimit | Per install on authorize and redeem |
| `GOOGLE_CLIENT_ID` | var | The multi-tenant client |
| `BROKER_ORIGIN` | var | Fixed public origin, e.g. `https://auth.<hosted>` |
| `GOOGLE_CLIENT_SECRET` | secret | Never leaves the broker |
| `BROKER_STATE_KEY` | secret | HMAC key for the broker state (32+ chars) |
| `GITHUB_MCP_CLIENT_ID` | var (optional) | Prod/staging GitHub OAuth App client ID for MCP connector relay (#5474) |
| `GITHUB_MCP_CLIENT_SECRET` | secret (optional) | Never leaves the broker |
| `SLACK_MCP_CLIENT_ID` | var (optional) | Prod/staging Slack App client ID for MCP connector relay (#5474) |
| `SLACK_MCP_CLIENT_SECRET` | secret (optional) | Never leaves the broker |
| `GOOGLE_MCP_CLIENT_ID` | var (optional) | Shared prod/staging Google OAuth client ID for Google Drive, Gmail, and Google Calendar MCP connector relay (#6066) |
| `GOOGLE_MCP_CLIENT_SECRET` | secret (optional) | Never leaves the broker |

Official hosted OAuth app registration values:

- Prod GitHub OAuth App: Homepage `https://open-artifacts.com`, Callback URL `https://auth.open-artifacts.app/connectors/github/callback`
- Staging GitHub OAuth App: Homepage `https://open-artifacts.com`, Callback URL `https://auth.open-artifacts-staging.app/connectors/github/callback`
- Prod Slack App: Redirect URL `https://auth.open-artifacts.app/connectors/slack/callback`
- Staging Slack App: Redirect URL `https://auth.open-artifacts-staging.app/connectors/slack/callback`
- Prod Google Cloud OAuth Client (enable `drivemcp.googleapis.com`, `gmailmcp.googleapis.com`, and `calendarmcp.googleapis.com` via `gcloud services enable`, and enable **"Use this client for an AI-powered agent"** on the OAuth client in Google Cloud Console; Drive uses `drive.readonly` + `drive.file`, Gmail uses `gmail.modify` + `gmail.compose`, Calendar uses `calendar.calendarlist.readonly` + `calendar.events`):
  - Redirect URIs:
    - `https://auth.open-artifacts.app/connectors/google-drive/callback`
    - `https://auth.open-artifacts.app/connectors/gmail/callback`
    - `https://auth.open-artifacts.app/connectors/google-calendar/callback`
- Staging Google Cloud OAuth Client (same APIs, scopes, and **"Use this client for an AI-powered agent"** setting):
  - Redirect URIs:
    - `https://auth.open-artifacts-staging.app/connectors/google-drive/callback`
    - `https://auth.open-artifacts-staging.app/connectors/gmail/callback`
    - `https://auth.open-artifacts-staging.app/connectors/google-calendar/callback`

Config is per env (`wrangler.jsonc` has `env.staging` and `env.prod`, no
top-level name or `main`): deploy with `--env staging|prod` only, never with a
positional entry (see the [cloud runbook](https://github.com/open-artifacts-ai/open-artifacts-cloud/blob/main/docs/ops/hosted.md)). Workers Logs stays off, because it
records the full URL, and the callback URL carries the OAuth code and state.

If either rate-limit binding is missing the broker fails closed with 503. A
bucket denial is 429.

## Revocation and rotation

`BROKER_REGISTRY` lookups are cached per isolate for **60 seconds**. Disabling
an install, removing a key, or swapping a key during rotation takes effect
within that window, not instantly. Treat a compromised install's broker access
as live for up to 60 seconds; if the broker itself is suspect, rotate
`GOOGLE_CLIENT_SECRET`.

Rotation: add the new public key (at most two), swap the install's
`BROKER_SIGNING_KEY`, then remove the old key. Key ids are derived
(`keyId(x)` = first 16 chars of `base64url(SHA-256(x))`), never configured, so
they cannot drift.

## Follow-up

Alert on abnormal redeem volume, per install and globally. The broker does not
yet emit a per-install redeem counter; Google authorization codes are single
use, so a captured redeem cannot be replayed after a successful exchange. An
optional `jti` cache is not implemented.
