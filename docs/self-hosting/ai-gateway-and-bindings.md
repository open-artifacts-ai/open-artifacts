# AI Gateway, optional bindings, and optional secrets

This guide covers self-hosted operator configuration for `AI_GATEWAY_ID`, Zero Data Retention (ZDR), optional Cloudflare bindings, and optional secrets in `apps/server/wrangler.jsonc` and `apps/server/wrangler.template.jsonc`.

## AI_GATEWAY_ID and multi-provider routing

Built-in `@Assistant` runs through the Workers `AI` binding (`apps/server/src/ai/workers-ai.ts` and `apps/server/src/ai/provider.ts`).

| Configuration | Behavior |
|---|---|
| `AI_GATEWAY_ID` unset or empty (default) | Invokes the default Workers AI model (`@cf/deepseek-ai/deepseek-v4.1-flash-1214`) directly on your Cloudflare account. Non-native providers throw `Model unavailable`. |
| `AI_GATEWAY_ID` set to a gateway ID | Routes native Workers AI requests through that Cloudflare AI Gateway and enables multi-provider Unified Billing models (`gpt-6-luna`, `gpt-6.1-terra`, `claude-sonnet-5-5`) via `createGatewayFetch`. |

Set `AI_GATEWAY_ID` with `oa:setup` so it is preserved across upgrades (or pass `--var AI_GATEWAY_ID=` to clear it):

```sh
pnpm oa:setup --upgrade --var AI_GATEWAY_ID=your-gateway-id
```

`AI_GATEWAY_ID` is registered as a setup tunable (`packages/shared/src/tunables.ts`), so dashboard-set values are also preserved on `--upgrade` unless overridden with `--var`.

In `apps/server/wrangler.jsonc`, this renders under `vars`:

```json
{
  "vars": {
    "AI_GATEWAY_ID": "your-gateway-id"
  }
}
```

Do not put provider API keys in `wrangler.jsonc`. Unified Billing routes third-party model calls through your Cloudflare AI Gateway using your gateway configuration.

### Zero Data Retention (ZDR) and caching

- In `apps/server/src/ai/provider.ts`, both native Workers AI (`createWorkersAI`) and Unified Billing (`createGatewayFetch`) pass `skipCache: true` so responses are never served from or written to the AI Gateway response cache.
- In `apps/server/src/ai/workers-ai.ts`, `invokeWorkersAiChat` passes `{ gateway: { id: gatewayId } }` when `AI_GATEWAY_ID` is set.
- Configure Zero Data Retention, payload logging disablement, and retention rules directly in the Cloudflare dashboard under **AI → AI Gateway → \<your gateway\> → Settings** (for example, turn off **Log requests/responses** if your compliance policy requires no stored prompts).

### Runtime feature flags for built-in AI and slides

Self-hosted installs without Quonfig evaluate compiled defaults plus `FLAG_OVERRIDES` (a comma-separated Worker var preserved across `oa:setup --upgrade`):

- `agents.hosted_ai`: enables built-in `@Assistant` mention turns.
- `ai.connectors`: enables personal MCP connectors and the `ASSISTANT_AGENT` Durable Object UI.
- `slides.live_present`: enables real-time `?live=1` Live Presentation controls and WebSocket sync.

Example:

```sh
pnpm oa:setup --upgrade --var FLAG_OVERRIDES=agents.hosted_ai,ai.connectors,slides.live_present
```

## Optional bindings

`apps/server/wrangler.template.jsonc` stays strict JSON (no comments) because e2e fixtures and config tests parse it with `JSON.parse`.

| Binding | Type | In `wrangler.template.jsonc`? | Notes |
|---|---|---|---|
| `AI_GATEWAY_ID` | `vars` (plain text) | Yes (empty default `""`) | Optional for default Workers AI; required for multi-provider Unified Billing and AI Gateway ZDR routing. |
| `IMAGES` | `images` | No (in `wrangler.staging.jsonc` and `wrangler.test.jsonc`) | Optional Cloudflare Images binding that downscales oversized comment pictures on upload and agent read. Without it, pictures are stored and served as-is up to the byte limit. Intentionally omitted from `wrangler.template.jsonc` because `HostedContractSchema` (`packages/shared/src/hosted-contract.ts`) does not yet define an `"images"` binding type for pinned v1 readers; self-hosters may add `"images": { "binding": "IMAGES" }` directly to their rendered `apps/server/wrangler.jsonc`. |
| `RL_GITHUB_WEBHOOK` | `ratelimits` | Yes (`namespace_id: "1006"`, `120/60s`) | Dedicated per-installation rate limit for `POST /webhooks/github`. Falls back to `RL_ANON_WRITES` when unbound. |
| `RL_GITHUB_READ` | `ratelimits` | Yes (`namespace_id: "1007"`, `60/60s`) | Edge per-user burst rate limit for shared GitHub reads. Hourly D1 budgets (`300/hr` user, `150/hr` agent, `4,000/hr` instance) always apply even when unbound. |

> **Ratelimit ordering note:** Keep `RL_ANON`, `RL_AUTH`, `RL_DIRECTORY`, `RL_ANON_WRITES`, and `RL_HOOKS` at positions 0 through 4 in `ratelimits`. Hosted provisioning assigns namespaces by position. Append new limiters after `RL_HOOKS`.

## Optional secrets and platform identifiers

Never commit secrets to `wrangler.jsonc` or `wrangler.staging.jsonc`. Upload them with `wrangler secret put <NAME>`.

| Name | Kind | Purpose |
|---|---|---|
| `SIGNING_KEYS_JSON` | Secret | Versioned Ed25519 signing keyset JSON for legal e-signing (`apps/server/src/esigning/keys.ts`). Highest-precedence override; must contain a non-empty `keys` array and string `activeKid`. |
| `APNS_KEY_P8` | Secret | Apple Push Notification service `.p8` signing key (PKCS#8 PEM). |
| `APNS_KEY_ID` | Secret | 10-character APNs key ID. |
| `APNS_TEAM_ID` | Secret | 10-character Apple Developer Team ID. |
| `APNS_BUNDLE_ID` | Secret | iOS app bundle identifier (`apns-topic`). |
| `IOS_APP_ID` | Plain var | Public Universal Links identifier (`TEAMID.app.openartifacts.ios`) served at `/.well-known/apple-app-site-association`. Unset disables AASA. |

All four `APNS_*` secrets must be set together and `mobile.apns_push` must be enabled; if any secret is missing, APNs routes return `404` and Web Push continues unaffected.
