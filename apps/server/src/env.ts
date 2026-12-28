import type { AssistantAgent } from "./ai/assistant-agent.js";
import type { BusHub } from "./bus/hub.js";
import type { DirectorySync } from "./directory/sync-do.js";
import type { DocRoom } from "./docs/room.js";
import type { ArtifactRuntime } from "./runtime/do.js";
import type { UserPresence } from "./runtime/presence.js";
import type { StreamHub } from "./streams/hub.js";

export interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  /**
   * The OAuth provider's KV namespace. Required while OAUTH_STORE is kv
   * (the default) or dual; unbound is fine with d1 (mcp/oauth-store.ts).
   * Reach it only through oauthEnv(env).OAUTH_KV.
   */
  OAUTH_KV?: KVNamespace;
  /**
   * Where the OAuth provider's records live (mcp/oauth-store.ts): "kv"
   * (unset: today's behaviour), "dual" (D1 and KV, reads D1 first) or "d1"
   * (the install's D1 only). Anything else fails clearly (503).
   */
  OAUTH_STORE?: string;
  /**
   * "1": kv or dual may serve after this install served in d1 mode
   * (otherwise 503 oauth_store_misconfigured). Only after the OAuth keys
   * were emptied from KV (every agent reconnects); see mcp/oauth-store.ts.
   */
  OAUTH_STORE_ROLLBACK?: string;
  ARTIFACT_RUNTIME: DurableObjectNamespace<ArtifactRuntime>;
  /**
   * One UserPresence DO per user (runtime/presence.ts): closes a revoked
   * user's live sockets at once. Unbound, sockets keep only the 10 minute
   * TTL ceiling (logged as presence_unbound).
   */
  USER_PRESENCE?: DurableObjectNamespace<UserPresence>;
  /**
   * The name of the Queue Cloudflare Email Service publishes sending events
   * to (message.bounced, message.failed, message.complained), when the
   * platform has bound this Worker as its consumer (#2650). Unset: the queue
   * handler ignores any batch and nothing changes (self-host).
   */
  EMAIL_EVENTS_QUEUE?: string;
  /**
   * "on": this hosted install pulls bounce and complaint events from the
   * platform over the LoginGate on its frequent system tick (#2650), instead of
   * a Queue consumer. Off by default; self-host never reads it.
   */
  EMAIL_EVENTS_PULL?: string;
  /**
   * "on": this hosted install asks the platform's opt-out list before it
   * emails an outside address, and reports opt-outs to it (#2652). The
   * platform sets it once its routes are live; unset, hosted behaves as before.
   * Self-host never reads it.
   */
  OPTOUT_PLATFORM?: string;
  /** Secret, held by hosted installs only: the key of h1 = HMAC(key, address), what the install sends the platform instead of an address (#2652). */
  OPTOUT_HASH_KEY?: string;
  /**
   * Secret, minted once per install (the provisioner on hosted, setup on
   * self-host) and never rotated (#2820): 48 random bytes, base64url without
   * padding, used as the raw HMAC-SHA256 key that hashes opted-out addresses.
   * Distinct from OPTOUT_HASH_KEY (the hosted-wide platform list). Unset: the
   * opt-out table keeps the plain SHA-256, as before. Never logged or sent.
   */
  INSTALL_OPTOUT_KEY?: string;
  /**
   * Secret, held by hosted installs only: the key of h1 = HMAC(key, "oa-member-v1:" + address),
   * what the install sends the platform's membership index instead of an
   * address (cloud #849 Slice 3). Unset: the install is not indexed.
   */
  MEMBER_HASH_KEY?: string;
  /** The platform's public unsubscribe page (on the sign-up host), the base of every outside share email's opt-out link (#2652). Unset with the switch on: no email goes out. */
  OPTOUT_UNSUBSCRIBE_URL?: string;
  /**
   * One DirectorySync DO per install (directory/sync-do.ts): Google polling,
   * reconcile and queued access jobs. Unbound, directory sync never runs.
   */
  DIRECTORY_SYNC?: DurableObjectNamespace<DirectorySync>;
  /**
   * One BusHub DO per member (bus/hub.ts, #1291), named "bus:" + user id.
   * Bound in every config since #1315 (the class shipped unbound in 0.109.0,
   * tag v4). Unbound, every /bus route answers 404; HOSTED=1 answers 404
   * too, until #1299.
   */
  BUS_HUB?: DurableObjectNamespace<BusHub>;
  ASSISTANT_AGENT?: DurableObjectNamespace<AssistantAgent>;
  /**
   * One DocRoom DO per collaborative doc (docs/room.ts, #1100), named by the
   * artifact id. The class ships unbound (tag v5) one release before the
   * route binds and uses it; bound only in the test pool for now.
   */
  DOC_ROOM?: DurableObjectNamespace<DocRoom>;
  /**
   * One StreamHub DO per (ownerId, streamName) (streams/hub.ts, #3998).
   * Optional and gated behind Quonfig `artifacts.streams` (default false).
   */
  STREAM_HUB?: DurableObjectNamespace<StreamHub>;
  ASSETS: Fetcher;
  /**
   * Anonymous limiter, 30 per key per minute (wrangler `ratelimits`): anonymous
   * data writes per IP, subscriptions, anonId mints and the OAuth endpoints.
   * Bound in deployed Workers and in the test pool; unbound outside
   * ENVIRONMENT=dev, anonymous access fails closed (503).
   */
  RL_ANON?: RateLimit;
  /**
   * Install-wide ceiling on anonymous data writes per IP (IPv4, or the IPv6
   * /64), keyed `ip:{key}` with no artifact id: 4x the default
   * ANON_WRITES_PER_MIN (120 per minute, wrangler `ratelimits`). The normal
   * budget is per (artifact, IP), counted in the artifact's DO; a write must
   * pass both (#687). Unbound (a wrangler config from before it), RL_ANON's
   * 30 stands in. The 120 is this binding's fixed limit, set in wrangler
   * `ratelimits`; ANON_WRITES_PER_MIN does not change it.
   */
  RL_ANON_WRITES?: RateLimit;
  /**
   * The test hooks' own limiter (apps/server/src/test-hooks), keyed like
   * RL_ANON, 600 a minute. Charged only for a call whose hook key verified; a
   * wrong or absent key still spends RL_ANON. Unbound (a build or config from
   * before it): a right key spends RL_ANON too, as it did.
   */
  RL_HOOKS?: RateLimit;
  /** Sign-in code limiter, keyed `${installKey}:${ip}`; unbound in the test pool. */
  RL_AUTH?: RateLimit;
  /** GET R.directoryGroups limiter, keyed per caller (P3 T13); unbound: unlimited. */
  RL_DIRECTORY?: RateLimit;
  /**
   * Optional service binding to the auth broker (self-host on the broker's
   * account). Else the invocation's ctx.props.AUTH_BROKER (hosted), else
   * AUTH_BROKER_URL over HTTPS (never on HOSTED=1); auth/broker-transport.ts.
   */
  BROKER?: Fetcher;
  /**
   * Optional service binding to the directory broker; the same precedence as
   * BROKER, with ctx.props.DIRECTORY_BROKER and DIRECTORY_BROKER_URL.
   */
  DIRECTORY_BROKER?: Fetcher;
  /** Browser Run, for server-side thumbnails (services/thumbs.ts); optional. */
  BROWSER?: Fetcher;
  /**
   * Workers Images: it downscales a comment picture over the store limits once,
   * at upload (#3007), and a large one for an agent on the read path
   * (services/comment-pictures.ts). Without this binding the upload is stored as
   * it came and the tool serves the original up to its byte limit.
   */
  IMAGES?: ImagesBinding;
  /**
   * Embeds recorded words for recall by meaning (services/user-word-recall.ts)
   * and powers the hosted built-in agent runtime (ai/workers-ai.ts, #5211).
   * Optional: without this or RECALL_INDEX, list_user_decisions with q matches
   * by keyword only; without AI, hosted AI endpoints report ai_unavailable.
   */
  AI?: Ai;
  /** Optional Cloudflare AI Gateway ID for Workers AI inference routing (#5211). */
  AI_GATEWAY_ID?: string;
  /**
   * The vector index that holds those embeddings (created with
   * RECALL_METADATA_INDEXES before any vector is written). Optional, as AI.
   */
  RECALL_INDEX?: Vectorize;
  /**
   * Optional staging-only 384-d vector index for the #5705/#5706 4-path
   * semantic Library search benchmark (BGE Small English). Unset in
   * production; when unset, the BGE Small shared-index benchmark path fails
   * closed without touching RECALL_INDEX or Memory.
   */
  LIBRARY_BENCH_INDEX?: Vectorize;
  /** Embedding inputs per install per UTC day (default 512, hosted maximum 512). */
  RECALL_DAILY_LIMIT?: string;
  /**
   * Library pages embedded per install per UTC day for search by meaning
   * (default and hosted maximum 3072; services/library-search.ts). Separate
   * from RECALL_DAILY_LIMIT. "0" stops indexing.
   */
  LIBRARY_DAILY_LIMIT?: string;
  /** Optional Email Service send binding; invite/share emails are off without it. */
  EMAIL?: SendEmail;
  /**
   * "on" enables server thumbnails (with BROWSER bound); anything else, unset
   * included, is off. Setup sets it from the plan (Paid): a Free account's
   * alarm CPU (10 ms) can't afford a capture.
   */
  SERVER_THUMBNAILS?: string;
  /**
   * Self-hosted Workers plan. Hosted always runs on Paid (workerPlanOf).
   * Sets the data-doc limit and the /mcp body cap. Setup sets it from the
   * detected plan.
   */
  PLAN?: string;
  /** "off" (any case) makes /skill.md 404 and drops the skill resource; public otherwise. */
  SKILL_MD?: string;
  /**
   * An artifact id. Signed-out visitors at "/" get a 302 to its chromeless
   * viewer when it is live and public; unset, empty, invalid, private,
   * missing or deleted leaves "/" unchanged.
   */
  PUBLIC_HOME?: string;
  /**
   * Anonymous writes per IP per artifact per minute, enforced in the DO
   * (anonWritesPerMin: 1..600, default LIMITS.anonWritesPerMinPerIp). The
   * install-wide per-IP ceiling (RL_ANON_WRITES, 120) also applies, so a value
   * above 120 has no effect until that binding's limit is raised.
   */
  ANON_WRITES_PER_MIN?: string;
  /**
   * An unsupported preview: "1" opens doc creation as if DOC_SWITCH.creation
   * were true (docCreationOpen), so docs can be tried before the switch ships.
   * A plain runtime var: the release bundle honours it, so a prod install must
   * never carry it (this repo's public configs and the setup steps do not;
   * the cloud deploy and provisioner refuse it). docsAvailable's paid-plan
   * rule still applies.
   */
  DOCS_PREVIEW?: string;
  /**
   * Per-doc data limit in bytes (dataLimits; empty or unset: the plan's
   * default). Clamped to 256 KB on Free, 1920 KB on Paid.
   */
  DATA_DOC_BYTES?: string;
  /**
   * Data/storage writes per artifact per UTC day (dataLimits; empty or unset:
   * 10,000). Clamped to 10,000 on Free, 1,000,000 on Paid.
   */
  DATA_DAILY_WRITES?: string;
  /**
   * Hosted billing's free-tier caps (billing/caps.ts): positive integers,
   * each OFF until set (unset, empty or invalid never refuses). Free tier
   * only: stored version bytes per instance, live-data docs per artifact,
   * live-data writes per artifact per UTC day. 403 plan_limit past one.
   */
  FREE_STORAGE_BYTES?: string;
  FREE_DATA_DOCS?: string;
  FREE_DATA_DAILY_WRITES?: string;
  FREE_DATA_DAILY_WRITES_TOTAL?: string;
  // vars
  APP_HOST: string;
  CONTENT_HOST: string;
  OWNER_EMAIL: string;
  ENVIRONMENT: "dev" | "production";
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_CLIENT_ID?: string;
  /**
   * Space-separated https origins allowed to frame /a/:id/full (and the
   * content host beneath it); unset/empty = none. Validated in http/embed.ts.
   */
  /**
   * #3313: custom-domain hostnames this Worker serves sites for (lowercase,
   * comma-separated, no scheme). Empty means none; it fails closed when
   * APP_HOST is unset, and never names APP_HOST, CONTENT_HOST or a loopback.
   */
  SITE_HOSTS?: string;
  EMBED_ORIGINS?: string;
  /**
   * "1" keeps EMBED_ORIGINS entries that are same-site with APP_HOST (they
   * get Lax cookies in the frame); anything else drops them. Set it only once
   * the client embed mode is deployed.
   */
  EMBED_ALLOW_SAME_SITE?: string;
  /** Sender for invite/share emails (an onboarded Email Service domain). */
  EMAIL_FROM?: string;
  /** Optional inbound domain for Email-to-Artifact capture addresses (#5725). Defaults to APP_HOST, then EMAIL_FROM domain. */
  CAPTURE_EMAIL_DOMAIN?: string;
  /** Optional comma-separated allowlist of trusted Authentication-Results authserv-ids (#5725). Cloudflare Email Routing and capture domain are always trusted. */
  CAPTURE_EMAIL_TRUSTED_AUTHSERV?: string;
  /**
   * Optional comma-separated allowlist of trusted 32-char `[a-p]` Chrome
   * extension IDs recognized as the Open Artifacts Chrome extension (#6011).
   * Unset or empty fails closed (no OAuth grant counts as connected).
   */
  CHROME_EXTENSION_IDS?: string;
  /**
   * Direct sign-in (auth/config.ts). Comma list of "access", "google",
   * "microsoft", "github", "apple", "email"; unset means "access" (Cloudflare
   * Access, today's behaviour).
   */
  AUTH_PROVIDERS?: string;
  /** Comma list of verified domains: the Google `hd` allow-list and code domains. */
  AUTH_DOMAINS?: string;
  /** "member": anyone in AUTH_DOMAINS joins as a member; anything else: invite only. */
  AUTH_DOMAIN_JOIN?: string;
  /**
   * Hosted only: "owner" lifts the invite-only force on AUTH_DOMAIN_JOIN
   * "member". The platform sets it after the owner's proven login-settings
   * change (#2520); any other value, or none, keeps hosted invite-only.
   */
  AUTH_DOMAIN_JOIN_SOURCE?: string;
  /** "on": domain members may sign in with emailed codes (trial; only while Google is off). */
  EMAIL_CODE_DOMAIN?: string;
  GOOGLE_CLIENT_ID?: string;
  /** Microsoft Entra ID multi-tenant OIDC client id (#3087). */
  MICROSOFT_CLIENT_ID?: string;
  /** GitHub OAuth2 app client id (#3087). */
  GITHUB_CLIENT_ID?: string;
  /** Apple Services ID (client_id) for Sign in with Apple (#3087). */
  APPLE_CLIENT_ID?: string;
  /** Apple Developer Team ID (iss claim for ES256 client secret JWT; #3087). */
  APPLE_TEAM_ID?: string;
  /** Apple Sign-in key ID (kid header for ES256 client secret JWT; #3087). */
  APPLE_KEY_ID?: string;
  /** Hosted broker origin (https); set, it selects the broker transport. */
  AUTH_BROKER_URL?: string;
  /**
   * Hosted install id (broker registry key, rate-limit keys). Opaque, not a
   * secret; /healthz echoes the trimmed value as `installId`, absent when
   * unset or empty. It proves routing, not authenticity: never an auth signal.
   */
  INSTALL_ID?: string;
  TURNSTILE_SITE_KEY?: string;
  /** Code emails per UTC day (1..10000, default 200). */
  CODE_EMAILS_PER_DAY?: string;
  /** "1" turns the /__test/* hooks on (staging only; also needs the build flag and the key). */
  TEST_HOOKS?: string;
  /** The only email domain /__test/* acts on, compared exactly (lowercase). Unset: hooks off. */
  TEST_DOMAIN?: string;
  /** Invite and share emails per UTC day, instance-wide (1..100000, default 100); set per install by Platform. */
  EMAIL_DAILY_CAP?: string;
  /** Comment notice emails per UTC day, instance-wide (1..100000, default EMAIL_DAILY_CAP's value); a bucket apart from it (#1467). */
  COMMENT_EMAIL_DAILY_CAP?: string;
  /** "1" on hosted installs (Me.instance.hosted). */
  HOSTED?: string;
  /**
   * Hosted Team (and Team trial) audit log read/export window in days (#2458):
   * 0..400, default AUDIT_TEAM_WINDOW_DAYS (30). "0" refuses Team like Solo
   * (403 plan_required) without a rebuild. Ignored on Business and self-host.
   */
  AUDIT_TEAM_WINDOW_DAYS?: string;
  /**
   * Comma list of FeatureFlag (@oa/shared parseFeatures). Unset (self-host
   * default): today's behaviour. usage_off: R.usage is 404 (hosted, P3 T19).
   */
  FEATURES?: string;
  /**
   * Quonfig SDK key (qf_sk_...) (#3947). Unset (self-host default, local dev,
   * Vitest/Playwright): the runtime-flag evaluator makes zero network calls
   * and serves compiled defaults + FLAG_OVERRIDES + FEATURES. Set (hosted):
   * it fetches the /api/v2/configs snapshot and evaluates it. Never logged
   * or sent to the browser.
   */
  QUONFIG_SDK_KEY?: string;
  /**
   * Quonfig environment id to evaluate against (a Workspace's environment
   * block). Unset: only each config's `default` rules apply.
   */
  QUONFIG_ENV?: string;
  /**
   * Comma list of `key` or `key=value` overriding runtime flags
   * (@oa/shared parseFlagOverrides). Unset: no overrides. Never the place
   * to gate billing/entitlements or authz.
   */
  FLAG_OVERRIDES?: string;
  /**
   * Hosted billing tier (trial | team | business; @oa/shared parseTier), set
   * by provisioning, which derives FEATURES from it. Reported only
   * (Me.instance.tier, hosted installs): behaviour always follows FEATURES.
   */
  TIER?: string;
  // secrets
  ACCESS_CLIENT_SECRET: string;
  /** Google client secret (direct transport only). */
  GOOGLE_CLIENT_SECRET?: string;
  /** Microsoft OIDC client secret (direct transport only; #3087). */
  MICROSOFT_CLIENT_SECRET?: string;
  /** GitHub OAuth2 client secret (direct transport only; #3087). */
  GITHUB_CLIENT_SECRET?: string;
  /** Pre-signed Apple client secret JWT (direct transport; #3087). */
  APPLE_CLIENT_SECRET?: string;
  /** Apple ES256 PKCS#8 private key PEM for signing client secret JWTs (#3087). */
  APPLE_PRIVATE_KEY?: string;
  /** Ed25519 private key, PKCS#8 DER base64url (broker transport). */
  BROKER_SIGNING_KEY?: string;
  /** Versioned Ed25519 signing keyset JSON for legal e-signing (#4005). Never logged or returned. */
  SIGNING_KEYS_JSON?: string;
  /**
   * P3 directory sync (directory/transport.ts). The AES-GCM key sealing the
   * Google refresh token at rest (32+ chars; HKDF "oa:directory-token").
   * Hosted: P1 provisioning; self-host: setup generates it when the
   * directory client is set. Unset: directory sync is off.
   */
  DIRECTORY_TOKEN_KEY?: string;
  /**
   * Hosted directory broker origin (https://directory.<app domain>); set, it
   * selects the broker transport for directory sync. Never AUTH_BROKER_URL:
   * the sign-in and directory brokers are separate Workers.
   */
  DIRECTORY_BROKER_URL?: string;
  /** The sealing key's version, in the AD (install:version); default "1". */
  DIRECTORY_TOKEN_KEY_VERSION?: string;
  /**
   * #5711: the key sealing a workspace's own model key at rest (32+ random
   * characters; HKDF "oa:byok"). Unset: no model key can be saved.
   */
  BYOK_ENCRYPTION_KEY?: string;
  /** Its version, part of the sealed value's additional data; default "1". */
  BYOK_ENCRYPTION_KEY_VERSION?: string;
  /**
   * During a rotation: the key and version before this one. Values sealed
   * under it still open, and are sealed again under the current one.
   */
  BYOK_ENCRYPTION_KEY_PREVIOUS?: string;
  BYOK_ENCRYPTION_KEY_PREVIOUS_VERSION?: string;
  /**
   * Self-host direct transport only: the install's own Google app for
   * directory consent. HOSTED=1 with either set resolves to no directory.
   */
  GOOGLE_DIRECTORY_CLIENT_ID?: string;
  GOOGLE_DIRECTORY_CLIENT_SECRET?: string;
  /**
   * Dedicated sealing key for connector credentials and OAuth tokens stored in
   * AssistantAgent DO storage (#5846). Decouples connector secrets from
   * SESSION_SECRET rotation; when unset, falls back to SESSION_SECRET so
   * existing installs keep working without migration.
   */
  CONNECTOR_ENCRYPTION_KEY?: string;
  /** Previous connector sealing key during a key rotation; opened on read. */
  CONNECTOR_ENCRYPTION_KEY_PREVIOUS?: string;
  /**
   * Self-host direct mode only: static OAuth app credentials for non-DCR MCP
   * connector presets (#5474, #6066). HOSTED=1 never reads these and uses the
   * auth broker relay instead.
   */
  GITHUB_MCP_CLIENT_ID?: string;
  GITHUB_MCP_CLIENT_SECRET?: string;
  SLACK_MCP_CLIENT_ID?: string;
  SLACK_MCP_CLIENT_SECRET?: string;
  GOOGLE_MCP_CLIENT_ID?: string;
  GOOGLE_MCP_CLIENT_SECRET?: string;
  TURNSTILE_SECRET?: string;
  /** Bearer key for /__test/* (32+ chars). */
  TEST_HOOK_KEY?: string;
  /**
   * Bearer key for POST /__oa/oauth-store/copy (the OAuth KV -> D1 copy,
   * mcp/oauth-copy.ts); 32+ chars. Unset: no route.
   */
  OAUTH_COPY_KEY?: string;
  /**
   * Optional Bearer key (32+ chars) for internal platform observability and
   * support-access redeem routes (/__oa/admin/*, open-artifacts-cloud#1132)
   * when not invoked via WfP ctx.props.ADMIN_OBSERVABILITY. Hosted only.
   */
  ADMIN_TELEMETRY_KEY?: string;
  SESSION_SECRET: string;
  CONTENT_SIGNING_KEY: string;
  /** Public Universal Links application identifier (TEAMID.app.openartifacts.ios). Unset disables AASA. */
  IOS_APP_ID?: string;
  /**
   * Apple Push (APNs, #4453 Slice 2). All four are secrets and all four must be
   * set for APNs delivery: APNS_KEY_P8 is the .p8 signing key (PKCS#8 PEM),
   * APNS_KEY_ID its 10-character key id, APNS_TEAM_ID the 10-character team id,
   * APNS_BUNDLE_ID the iOS app's bundle id (the apns-topic). Any one missing:
   * the APNs routes 404 and nothing is sent (Web Push is untouched). Never
   * logged or returned.
   */
  APNS_KEY_P8?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_BUNDLE_ID?: string;
  ANALYTICS_TOKEN?: string;
  /**
   * PostHog project key (a secret binding, hosted only; #2479). Unset: no
   * activation event is ever sent. Never a wrangler var with a value.
   */
  POSTHOG_KEY?: string;
  /** PostHog capture host (default https://us.i.posthog.com); a plain var, not secret. */
  POSTHOG_HOST?: string;
  CF_ACCOUNT_ID?: string;
  /** This Worker's script name (filters CPU analytics); unset -> no CPU metrics. */
  WORKER_NAME?: string;
  /** OAUTH_KV's namespace id (filters KV analytics); unset -> no kv_writes. */
  OAUTH_KV_ID?: string;
  /** GitHub App webhook HMAC-SHA256 secret (#2619). Never logged or returned. */
  GITHUB_WEBHOOK_SECRET?: string;
  /** Optional secondary GitHub webhook secret for zero-downtime rotation (#2619). */
  GITHUB_WEBHOOK_SECRET_NEXT?: string;
  /** Optional dedicated per-installation rate limit for GitHub webhooks; falls back to RL_ANON_WRITES. */
  RL_GITHUB_WEBHOOK?: RateLimit;
  /** Numeric GitHub App ID for self-hosted shared GitHub reads (#2619 Step 2). */
  GITHUB_APP_ID?: string;
  /** Owner-set GitHub App private key PEM (PKCS#1 or PKCS#8). Never logged, returned, or stored in DB. */
  GITHUB_APP_PRIVATE_KEY?: string;
  /** Optional secondary GitHub App private key PEM for zero-downtime key rotation (#2619 Step 2). */
  GITHUB_APP_PRIVATE_KEY_NEXT?: string;
  /** Optional edge rate limiter for shared GitHub reads (#2619 Step 2). */
  RL_GITHUB_READ?: RateLimit;
  /**
   * Dedicated connector-directory reviewer sandbox email (#5661 Deliverable 3).
   * Strictly opt-in on an isolated review workspace only; must be paired with
   * REVIEWER_LOGIN_PASSWORD_HASH and must never equal OWNER_EMAIL. Unset on
   * ordinary installs (routes return 404).
   */
  REVIEWER_LOGIN_EMAIL?: string;
  /**
   * PBKDF2-SHA256 password hash (`pbkdf2_sha256$100000$<salt>$<key>`) for the
   * single pre-provisioned directory reviewer account (#5661 Deliverable 3).
   * Never logged, returned, or stored in plaintext. Unset on ordinary installs.
   */
  REVIEWER_LOGIN_PASSWORD_HASH?: string;
}

// Present only on the private env of a workspace-prefixed Durable Object.
export const WORKSPACE_NAME_KEY = "workspace:name";
export const LOGICAL_NAME = Symbol("logical DO name");
export function objectName(
  ctx: DurableObjectState,
  env: Env & { [LOGICAL_NAME]?: string },
) {
  return env[LOGICAL_NAME] ?? ctx.id.name;
}
