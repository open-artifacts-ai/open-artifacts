import { OaApiError, toNetworkError } from "./api-client.ts";
import { OAUTH_CLIENT_NAME, OAUTH_SCOPE } from "./constants.ts";
import {
  getOAuthClientRegistration,
  type InstanceAuth,
  type StorageLike,
  setOAuthClientRegistration,
} from "./storage.ts";
import { isSameOrigin, validateInstanceUrl } from "./url.ts";

export interface OAuthMetadata {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
}

export interface OAuthTokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  token_type?: string;
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/**
 * Generates an RFC 7636 PKCE code_verifier (43-128 URL-safe characters).
 */
export function generateCodeVerifier(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

/**
 * Computes the S256 PKCE code_challenge for a code_verifier.
 */
export async function computeCodeChallenge(verifier: string): Promise<string> {
  const data = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return base64UrlEncode(new Uint8Array(digest));
}

export function generateState(): string {
  return generateCodeVerifier(16);
}

function defaultFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  return globalThis.fetch(input, init);
}

/**
 * Discovers OAuth 2.1 endpoints from `/.well-known/oauth-authorization-server`
 * with safe same-origin fallback to Open Artifacts' standard `/oauth/*` routes.
 */
export async function discoverOAuthMetadata(
  instanceUrl: string,
  fetchFn: typeof fetch = defaultFetch,
): Promise<OAuthMetadata> {
  const origin = validateInstanceUrl(instanceUrl);
  const fallback: OAuthMetadata = {
    authorizationEndpoint: `${origin}/oauth/authorize`,
    tokenEndpoint: `${origin}/oauth/token`,
    registrationEndpoint: `${origin}/oauth/register`,
  };

  try {
    const res = await fetchFn(
      `${origin}/.well-known/oauth-authorization-server`,
      { redirect: "manual" },
    );
    if (!res.ok || res.type === "opaqueredirect") return fallback;
    const json = (await res.json()) as {
      authorization_endpoint?: string;
      token_endpoint?: string;
      registration_endpoint?: string;
    };
    const authEp =
      json.authorization_endpoint &&
      isSameOrigin(origin, json.authorization_endpoint)
        ? json.authorization_endpoint
        : fallback.authorizationEndpoint;
    const tokenEp =
      json.token_endpoint && isSameOrigin(origin, json.token_endpoint)
        ? json.token_endpoint
        : fallback.tokenEndpoint;
    const regEp =
      json.registration_endpoint &&
      isSameOrigin(origin, json.registration_endpoint)
        ? json.registration_endpoint
        : fallback.registrationEndpoint;
    return {
      authorizationEndpoint: authEp,
      tokenEndpoint: tokenEp,
      registrationEndpoint: regEp,
    };
  } catch {
    return fallback;
  }
}

/**
 * Dynamically registers a public PKCE OAuth client for this extension's redirect URI,
 * caching the `client_id` per instance in `chrome.storage.local`.
 */
export async function ensureOAuthClient(params: {
  instanceUrl: string;
  redirectUri: string;
  registrationEndpoint: string;
  storage?: StorageLike;
  fetchFn?: typeof fetch;
}): Promise<string> {
  const origin = validateInstanceUrl(params.instanceUrl);
  const fetchFn = params.fetchFn ?? defaultFetch;

  const existing = await getOAuthClientRegistration(origin, params.storage);
  if (existing && existing.redirectUri === params.redirectUri) {
    return existing.clientId;
  }

  if (!isSameOrigin(origin, params.registrationEndpoint)) {
    throw new Error("OAuth registration endpoint must match instance origin.");
  }

  let res: Response;
  try {
    res = await fetchFn(params.registrationEndpoint, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: OAUTH_CLIENT_NAME,
        redirect_uris: [params.redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope: OAUTH_SCOPE,
      }),
    });
  } catch (err) {
    throw await toNetworkError(origin, err);
  }
  if (
    res.type === "opaqueredirect" ||
    (res.status >= 300 && res.status < 400)
  ) {
    throw new Error("OAuth client registration refused unexpected redirect.");
  }
  if (!res.ok) {
    throw new Error(`OAuth client registration failed (HTTP ${res.status}).`);
  }
  const json = (await res.json()) as { client_id?: string };
  if (!json.client_id) {
    throw new Error("OAuth registration response missing client_id.");
  }

  await setOAuthClientRegistration(
    origin,
    {
      clientId: json.client_id,
      redirectUri: params.redirectUri,
      registeredAt: new Date().toISOString(),
    },
    params.storage,
  );
  return json.client_id;
}

/**
 * Builds the OAuth 2.1 + PKCE authorization URL requesting the scoped `publish` token.
 */
export function buildAuthorizationUrl(params: {
  authorizationEndpoint: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string;
  scope?: string;
}): string {
  const url = new URL(params.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", params.clientId);
  url.searchParams.set("redirect_uri", params.redirectUri);
  url.searchParams.set("code_challenge", params.codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("scope", params.scope ?? OAUTH_SCOPE);
  url.searchParams.set("state", params.state);
  return url.toString();
}

/**
 * Exchanges an authorization code + PKCE code_verifier for an access token.
 */
export async function exchangeCodeForToken(params: {
  instanceUrl: string;
  tokenEndpoint: string;
  clientId: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  fetchFn?: typeof fetch;
}): Promise<InstanceAuth> {
  const origin = validateInstanceUrl(params.instanceUrl);
  if (!isSameOrigin(origin, params.tokenEndpoint)) {
    throw new Error("OAuth token endpoint must match instance origin.");
  }
  const fetchFn = params.fetchFn ?? defaultFetch;

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: params.redirectUri,
    client_id: params.clientId,
    code_verifier: params.codeVerifier,
  });

  let res: Response;
  try {
    res = await fetchFn(params.tokenEndpoint, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
  } catch (err) {
    throw await toNetworkError(origin, err);
  }
  if (
    res.type === "opaqueredirect" ||
    (res.status >= 300 && res.status < 400)
  ) {
    throw new Error("OAuth token exchange refused unexpected redirect.");
  }
  if (!res.ok) {
    throw new Error(`OAuth token exchange failed (HTTP ${res.status}).`);
  }
  const json = (await res.json()) as OAuthTokenResponse;
  if (!json.access_token) {
    throw new Error("OAuth token response missing access_token.");
  }
  return {
    kind: "oauth",
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    expiresAt:
      typeof json.expires_in === "number"
        ? Date.now() + json.expires_in * 1000
        : undefined,
    scope: json.scope ?? OAUTH_SCOPE,
  };
}

/**
 * Refreshes an OAuth access token using a stored refresh_token.
 */
export async function refreshAccessToken(params: {
  instanceUrl: string;
  refreshToken: string;
  storage?: StorageLike;
  fetchFn?: typeof fetch;
}): Promise<InstanceAuth> {
  const origin = validateInstanceUrl(params.instanceUrl);
  const fetchFn = params.fetchFn ?? defaultFetch;
  const meta = await discoverOAuthMetadata(origin, fetchFn);
  const reg = await getOAuthClientRegistration(origin, params.storage);
  if (!reg) {
    throw new OaApiError(
      "OAuth client is not registered for this instance. Sign in again to reconnect.",
      { status: 401, kind: "unauthorized" },
    );
  }
  if (!isSameOrigin(origin, meta.tokenEndpoint)) {
    throw new Error("OAuth token endpoint must match instance origin.");
  }

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: params.refreshToken,
    client_id: reg.clientId,
  });

  let res: Response;
  try {
    res = await fetchFn(meta.tokenEndpoint, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
  } catch (err) {
    throw await toNetworkError(origin, err);
  }
  if (
    res.type === "opaqueredirect" ||
    (res.status >= 300 && res.status < 400)
  ) {
    throw new Error("OAuth token refresh refused unexpected redirect.");
  }
  if (!res.ok) {
    if (res.status === 400 || res.status === 401) {
      let detail = "";
      try {
        const errJson = (await res.json()) as {
          error?: string;
          error_description?: string;
        };
        detail = errJson.error_description || errJson.error || "";
      } catch {
        // Ignore non-JSON body
      }
      throw new OaApiError(
        detail
          ? `OAuth session expired (${detail}). Sign in again.`
          : `OAuth token refresh failed (HTTP ${res.status}). Sign in again.`,
        { status: 401, kind: "unauthorized" },
      );
    }
    throw new Error(`OAuth token refresh failed (HTTP ${res.status}).`);
  }
  const json = (await res.json()) as OAuthTokenResponse;
  if (!json.access_token) {
    throw new Error("OAuth refresh response missing access_token.");
  }
  return {
    kind: "oauth",
    accessToken: json.access_token,
    refreshToken: json.refresh_token ?? params.refreshToken,
    expiresAt:
      typeof json.expires_in === "number"
        ? Date.now() + json.expires_in * 1000
        : undefined,
    scope: json.scope ?? OAUTH_SCOPE,
  };
}

/**
 * Runs the full interactive OAuth 2.1 + PKCE sign-in flow using
 * `chrome.identity.launchWebAuthFlow`.
 */
export async function signInWithOAuth(
  instanceUrl: string,
  storage?: StorageLike,
  fetchFn: typeof fetch = defaultFetch,
): Promise<InstanceAuth> {
  const origin = validateInstanceUrl(instanceUrl);
  const redirectUri = chrome.identity.getRedirectURL("oauth-callback");
  const meta = await discoverOAuthMetadata(origin, fetchFn);
  const clientId = await ensureOAuthClient({
    instanceUrl: origin,
    redirectUri,
    registrationEndpoint: meta.registrationEndpoint,
    storage,
    fetchFn,
  });

  const codeVerifier = generateCodeVerifier();
  const codeChallenge = await computeCodeChallenge(codeVerifier);
  const state = generateState();

  const authUrl = buildAuthorizationUrl({
    authorizationEndpoint: meta.authorizationEndpoint,
    clientId,
    redirectUri,
    codeChallenge,
    state,
  });

  const callbackUrl = await chrome.identity.launchWebAuthFlow({
    url: authUrl,
    interactive: true,
  });
  if (!callbackUrl) {
    throw new Error("OAuth sign-in was cancelled.");
  }

  const parsedCallback = new URL(callbackUrl);
  const error = parsedCallback.searchParams.get("error");
  if (error) {
    const desc = parsedCallback.searchParams.get("error_description");
    throw new Error(desc ? `OAuth error: ${desc}` : `OAuth error: ${error}`);
  }

  const returnedState = parsedCallback.searchParams.get("state");
  if (returnedState !== state) {
    throw new Error("OAuth state mismatch.");
  }

  const code = parsedCallback.searchParams.get("code");
  if (!code) {
    throw new Error("OAuth callback missing authorization code.");
  }

  return exchangeCodeForToken({
    instanceUrl: origin,
    tokenEndpoint: meta.tokenEndpoint,
    clientId,
    code,
    redirectUri,
    codeVerifier,
    fetchFn,
  });
}
