// Static OAuth connector presets (GitHub, Slack, and Google Workspace MCP)
// that do not support OAuth 2.1 Dynamic Client Registration (DCR). Shared by
// apps/auth-broker and apps/server so endpoints, scopes, authorize params,
// state domains, and Ed25519-signed broker requests stay identical on both
// sides.

import type { BrokerSigner } from "./broker-redeem.js";
import { pkceChallenge } from "./broker-redeem.js";
import { flowHash, keyId, publicFromPkcs8, signRequest } from "./ed25519.js";
import { GOOGLE_AUTHORIZE_URL, GOOGLE_TOKEN_URL } from "./google.js";

export const STATIC_OAUTH_CONNECTOR_PRESETS = [
  "github",
  "slack",
  "google-drive",
  "gmail",
  "google-calendar",
] as const;
export type StaticOAuthConnectorPreset =
  (typeof STATIC_OAUTH_CONNECTOR_PRESETS)[number];

export function isStaticOAuthConnectorPreset(
  id: string | null | undefined,
): id is StaticOAuthConnectorPreset {
  return (
    typeof id === "string" &&
    (STATIC_OAUTH_CONNECTOR_PRESETS as readonly string[]).includes(id)
  );
}

export const ALLOWED_EXTRA_AUTHORIZE_PARAMS = [
  "access_type",
  "prompt",
  "include_granted_scopes",
] as const;
export type ExtraAuthorizeParamKey =
  (typeof ALLOWED_EXTRA_AUTHORIZE_PARAMS)[number];
export type ExtraAuthorizeParams = Readonly<
  Partial<Record<ExtraAuthorizeParamKey, string>>
>;

const ALLOWED_EXTRA_AUTHORIZE_PARAM_SET: ReadonlySet<string> = new Set(
  ALLOWED_EXTRA_AUTHORIZE_PARAMS,
);

/**
 * Filters extra OAuth authorize query parameters through a strict allowlist so
 * they can never overwrite security-critical OAuth parameters (`client_id`,
 * `redirect_uri`, `state`, `code_challenge`, `code_challenge_method`,
 * `response_type`, `scope`).
 */
export function safeExtraAuthorizeParams(
  params?: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!params) return out;
  for (const [k, v] of Object.entries(params)) {
    if (
      ALLOWED_EXTRA_AUTHORIZE_PARAM_SET.has(k) &&
      typeof v === "string" &&
      v.length > 0
    ) {
      out[k] = v;
    }
  }
  return out;
}

export type ConnectorOAuthSpec = {
  presetId: StaticOAuthConnectorPreset;
  name: string;
  serverUrl: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string;
  extraAuthorizeParams?: ExtraAuthorizeParams;
  clientIdVar:
    | "GITHUB_MCP_CLIENT_ID"
    | "SLACK_MCP_CLIENT_ID"
    | "GOOGLE_MCP_CLIENT_ID";
  clientSecretVar:
    | "GITHUB_MCP_CLIENT_SECRET"
    | "SLACK_MCP_CLIENT_SECRET"
    | "GOOGLE_MCP_CLIENT_SECRET";
};

const GOOGLE_EXTRA_AUTHORIZE_PARAMS: ExtraAuthorizeParams = {
  access_type: "offline",
  prompt: "consent",
  include_granted_scopes: "true",
};

export const CONNECTOR_OAUTH_SPECS: Readonly<
  Record<StaticOAuthConnectorPreset, ConnectorOAuthSpec>
> = {
  github: {
    presetId: "github",
    name: "GitHub",
    serverUrl: "https://api.githubcopilot.com/mcp/",
    authorizeUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    scopes:
      "repo read:org read:user user:email read:packages read:project gist notifications",
    clientIdVar: "GITHUB_MCP_CLIENT_ID",
    clientSecretVar: "GITHUB_MCP_CLIENT_SECRET",
  },
  slack: {
    presetId: "slack",
    name: "Slack",
    serverUrl: "https://mcp.slack.com/mcp",
    authorizeUrl: "https://slack.com/oauth/v2_user/authorize",
    tokenUrl: "https://slack.com/api/oauth.v2.user.access",
    scopes:
      "channels:history channels:read groups:history groups:read im:history im:read mpim:history mpim:read search:read.public search:read.private search:read.im search:read.mpim search:read.files search:read.users users:read users:read.email files:read canvases:read pins:read reactions:read emoji:read",
    clientIdVar: "SLACK_MCP_CLIENT_ID",
    clientSecretVar: "SLACK_MCP_CLIENT_SECRET",
  },
  "google-drive": {
    presetId: "google-drive",
    name: "Google Drive",
    serverUrl: "https://drivemcp.googleapis.com/mcp/v1",
    authorizeUrl: GOOGLE_AUTHORIZE_URL,
    tokenUrl: GOOGLE_TOKEN_URL,
    scopes:
      "https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file",
    extraAuthorizeParams: GOOGLE_EXTRA_AUTHORIZE_PARAMS,
    clientIdVar: "GOOGLE_MCP_CLIENT_ID",
    clientSecretVar: "GOOGLE_MCP_CLIENT_SECRET",
  },
  gmail: {
    presetId: "gmail",
    name: "Gmail",
    serverUrl: "https://gmailmcp.googleapis.com/mcp/v1",
    authorizeUrl: GOOGLE_AUTHORIZE_URL,
    tokenUrl: GOOGLE_TOKEN_URL,
    scopes:
      "https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/gmail.compose",
    extraAuthorizeParams: GOOGLE_EXTRA_AUTHORIZE_PARAMS,
    clientIdVar: "GOOGLE_MCP_CLIENT_ID",
    clientSecretVar: "GOOGLE_MCP_CLIENT_SECRET",
  },
  "google-calendar": {
    presetId: "google-calendar",
    name: "Google Calendar",
    serverUrl: "https://calendarmcp.googleapis.com/mcp/v1",
    authorizeUrl: GOOGLE_AUTHORIZE_URL,
    tokenUrl: GOOGLE_TOKEN_URL,
    scopes:
      "https://www.googleapis.com/auth/calendar.calendarlist.readonly https://www.googleapis.com/auth/calendar.events",
    extraAuthorizeParams: GOOGLE_EXTRA_AUTHORIZE_PARAMS,
    clientIdVar: "GOOGLE_MCP_CLIENT_ID",
    clientSecretVar: "GOOGLE_MCP_CLIENT_SECRET",
  },
};

export const CONNECTOR_CALLBACK_PATH = "/api/v1/ai/connectors/oauth/callback";

export function connectorBrokerPaths(preset: StaticOAuthConnectorPreset) {
  const base = `/connectors/${preset}`;
  return {
    authorize: `${base}/authorize`,
    callback: `${base}/callback`,
    redeem: `${base}/redeem`,
    refresh: `${base}/refresh`,
    status: `${base}/status`,
  };
}

/** HMAC domain separating connector broker states from sign-in and each other. */
export function connectorBrokerStateDomain(
  preset: StaticOAuthConnectorPreset,
): string {
  return `oa-connector-${preset}-v1`;
}

const kids = new Map<string, string>();
const kidOf = async (signingKey: string): Promise<string> => {
  const hit = kids.get(signingKey);
  if (hit !== undefined) return hit;
  const k = await keyId(await publicFromPkcs8(signingKey));
  kids.set(signingKey, k);
  return k;
};

async function signedBrokerPost(
  t: BrokerSigner,
  path: string,
  payload: Record<string, unknown>,
): Promise<Request> {
  const body = JSON.stringify(payload);
  const kid = await kidOf(t.signingKey);
  return new Request(`${t.url}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-oa-kid": kid,
      "x-oa-sig": await signRequest(t.signingKey, path, kid, body),
    },
    body,
    redirect: "manual",
  });
}

export async function brokerConnectorRedeemRequest(
  t: BrokerSigner,
  preset: StaticOAuthConnectorPreset,
  a: { code: string; verifier: string; nonce: string; bstate: string },
  now: number = Date.now(),
): Promise<Request> {
  const { redeem } = connectorBrokerPaths(preset);
  return signedBrokerPost(t, redeem, {
    install: t.installId,
    code: a.code,
    verifier: a.verifier,
    ts: now,
    bstate: a.bstate,
    h: await flowHash(a.nonce, await pkceChallenge(a.verifier)),
  });
}

export async function brokerConnectorRefreshRequest(
  t: BrokerSigner,
  preset: StaticOAuthConnectorPreset,
  a: { refreshToken: string },
  now: number = Date.now(),
): Promise<Request> {
  const { refresh } = connectorBrokerPaths(preset);
  return signedBrokerPost(t, refresh, {
    install: t.installId,
    refresh_token: a.refreshToken,
    ts: now,
  });
}

/**
 * Asks the relay whether it holds this preset's app credentials, so an install
 * can show the preset as unavailable instead of starting a flow that can only
 * end in `not_configured`. The answer is `{ configured: boolean }` and never
 * carries a secret.
 */
export async function brokerConnectorStatusRequest(
  t: BrokerSigner,
  preset: StaticOAuthConnectorPreset,
  now: number = Date.now(),
): Promise<Request> {
  const { status } = connectorBrokerPaths(preset);
  return signedBrokerPost(t, status, { install: t.installId, ts: now });
}
