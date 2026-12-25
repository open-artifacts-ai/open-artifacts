// Static OAuth connector presets (GitHub and Slack MCP) that do not support
// OAuth 2.1 Dynamic Client Registration (DCR). Shared by apps/auth-broker and
// apps/server so endpoints, scopes, state domains, and Ed25519-signed broker
// requests stay identical on both sides.

import type { BrokerSigner } from "./broker-redeem.js";
import { pkceChallenge } from "./broker-redeem.js";
import { flowHash, keyId, publicFromPkcs8, signRequest } from "./ed25519.js";

export const STATIC_OAUTH_CONNECTOR_PRESETS = ["github", "slack"] as const;
export type StaticOAuthConnectorPreset =
  (typeof STATIC_OAUTH_CONNECTOR_PRESETS)[number];

export function isStaticOAuthConnectorPreset(
  id: string | null | undefined,
): id is StaticOAuthConnectorPreset {
  return id === "github" || id === "slack";
}

export type ConnectorOAuthSpec = {
  presetId: StaticOAuthConnectorPreset;
  name: string;
  serverUrl: string;
  authorizeUrl: string;
  tokenUrl: string;
  scopes: string;
  clientIdVar: "GITHUB_MCP_CLIENT_ID" | "SLACK_MCP_CLIENT_ID";
  clientSecretVar: "GITHUB_MCP_CLIENT_SECRET" | "SLACK_MCP_CLIENT_SECRET";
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
