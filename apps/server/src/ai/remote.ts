import { type AuthOptions, auth } from "@modelcontextprotocol/client";
import {
  connectorBrokerPaths,
  isStaticOAuthConnectorPreset,
  pkceChallenge,
  type StaticOAuthConnectorPreset,
} from "@oa/auth-core";
import {
  type ConnectorTestInput,
  type ConnectorToolSummary,
  R,
} from "@oa/shared";
import type { MCPClientManager } from "agents/mcp/client";
import { DurableObjectOAuthClientProvider } from "agents/mcp/do-oauth-client-provider";
import { CompactEncrypt, compactDecrypt, jwtVerify, SignJWT } from "jose";
import {
  type ConnectorOAuthConfig,
  connectorOAuthConfig,
} from "../auth/config.js";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { connectorUrl, guardedFetch } from "./ssrf.js";

export type OAuthTokens = {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  scope?: string;
};

/**
 * In-memory static OAuth client provider for non-DCR MCP presets in
 * self-hosted direct mode (#5474). Never persists client_secret to DO storage.
 */
class StaticOAuthClientProvider extends DurableObjectOAuthClientProvider {
  constructor(
    storage: DurableObjectStorage,
    clientName: string,
    redirectUrl: string,
    private creds: { clientId: string; clientSecret: string },
  ) {
    super(storage, clientName, redirectUrl);
    this.clientId = creds.clientId;
  }
  override get clientMetadata() {
    return {
      ...super.clientMetadata,
      token_endpoint_auth_method: "client_secret_post" as const,
    };
  }
  override async clientInformation() {
    return {
      client_id: this.creds.clientId,
      client_secret: this.creds.clientSecret,
      token_endpoint_auth_method: "client_secret_post" as const,
    };
  }
  override async saveClientInformation(info: { client_id: string }) {
    this.clientId = info.client_id;
  }
}

/**
 * Brokered OAuth client provider for hosted non-DCR MCP presets (#5474).
 * Uses a synthetic clientId strictly as a DO storage key namespace; never
 * holds a client_secret and never attempts dynamic client registration.
 */
class BrokerOAuthClientProvider extends DurableObjectOAuthClientProvider {
  constructor(
    storage: DurableObjectStorage,
    clientName: string,
    redirectUrl: string,
    presetId: StaticOAuthConnectorPreset,
  ) {
    super(storage, clientName, redirectUrl);
    this.clientId = `broker:${presetId}`;
  }
  override async clientInformation() {
    return undefined;
  }
  override async saveClientInformation() {
    throw new ApiError("unauthorized", "Reconnect this account.");
  }
}

function randomPkceVerifier() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export type RemoteTool = Pick<
  ConnectorToolSummary,
  "name" | "access" | "description"
> & { inputSchema: Record<string, unknown> };
export type Remote = {
  id: string;
  presetId?: string | null;
  serverUrl: string;
  clientId?: string;
  secret?: string;
  authType: ConnectorTestInput["authType"];
};
export type Invocation = {
  tool: string;
  args: Record<string, unknown>;
  access: "read" | "write";
};
const encoder = new TextEncoder();
const fields =
  /^(?:authorization|host|cookie|set-cookie|origin|referer|forwarded|x-forwarded-.*|proxy-.*|cf-.*|sec-.*|connection|transfer-encoding|content-.*|accept|upgrade|te|trailer|mcp-.*)$/i;
export class RemoteClient {
  constructor(
    private env: Env,
    private ctx: DurableObjectState,
    private manager: MCPClientManager,
  ) {}
  private async key(purpose: string) {
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(this.env.SESSION_SECRET),
      "HKDF",
      false,
      ["deriveBits"],
    );
    return new Uint8Array(
      await crypto.subtle.deriveBits(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: encoder.encode(this.ctx.id.toString()),
          info: encoder.encode(`oa-connector:${purpose}`),
        },
        key,
        256,
      ),
    );
  }
  async seal(
    id: string,
    input: Pick<ConnectorTestInput, "customHeaders" | "bearerToken">,
  ) {
    const { bearerToken, customHeaders = {} } = input;
    if (Object.keys(customHeaders).some((k) => fields.test(k)))
      throw new ApiError("validation_error", "Unsupported custom header.");
    return new CompactEncrypt(
      encoder.encode(JSON.stringify({ customHeaders, bearerToken })),
    )
      .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
      .encrypt(await this.key(id));
  }
  async credentials(
    c: Remote,
  ): Promise<Pick<ConnectorTestInput, "customHeaders" | "bearerToken">> {
    if (!c.secret) return {};
    const { plaintext } = await compactDecrypt(c.secret, await this.key(c.id));
    return JSON.parse(new TextDecoder().decode(plaintext));
  }
  private oauthConfig(c: Remote): ConnectorOAuthConfig | null {
    if (!isStaticOAuthConnectorPreset(c.presetId)) return null;
    return connectorOAuthConfig(this.env, c.presetId);
  }
  private oauth(c: Remote, resolved?: ConnectorOAuthConfig | null) {
    const redirectUrl = appOrigin(this.env) + R.aiConnectorsOAuthCallback;
    const cfg = resolved === undefined ? this.oauthConfig(c) : resolved;
    if (cfg?.kind === "direct") {
      const p = new StaticOAuthClientProvider(
        this.ctx.storage,
        "Open Artifacts",
        redirectUrl,
        { clientId: cfg.clientId, clientSecret: cfg.clientSecret },
      );
      p.serverId = c.id;
      return p;
    }
    if (cfg?.kind === "broker" && isStaticOAuthConnectorPreset(c.presetId)) {
      const p = new BrokerOAuthClientProvider(
        this.ctx.storage,
        "Open Artifacts",
        redirectUrl,
        c.presetId,
      );
      p.serverId = c.id;
      return p;
    }
    const p = new DurableObjectOAuthClientProvider(
      this.ctx.storage,
      "Open Artifacts",
      redirectUrl,
    );
    p.serverId = c.id;
    if (c.clientId) p.clientId = c.clientId;
    return p;
  }
  clear(c: Remote) {
    return this.oauth(c, null).clearServerStorage();
  }
  private fetcher(
    c: Remote,
    headers: Record<string, string>,
    recordFailure: (e?: ApiError) => void,
  ): NonNullable<AuthOptions["fetchFn"]> {
    return async (url, init) => {
      try {
        const request = url instanceof Request ? url : undefined;
        const dest = connectorUrl(request?.url ?? String(url));
        const merged = new Headers(
          (init?.headers ?? request?.headers) as HeadersInit,
        );
        if (dest.origin === new URL(c.serverUrl).origin)
          for (const [k, v] of Object.entries(headers)) merged.set(k, v);
        const res = await guardedFetch(dest.href, {
          ...(request && {
            method: request.method,
            body: request.body,
            signal: request.signal,
          }),
          ...init,
          headers: merged,
        } as RequestInit);
        // An OAuth challenge can be followed by a successful refresh and retry.
        recordFailure(
          res.status === 401 || res.status === 403
            ? new ApiError("unauthorized", "Reconnect this account.")
            : undefined,
        );
        return res;
      } catch (e) {
        recordFailure(e instanceof ApiError ? e : undefined);
        throw e;
      }
    };
  }
  async start(c: Remote, returnTo?: string) {
    const cfg = this.oauthConfig(c);
    if (cfg?.kind === "unavailable")
      throw new ApiError("connector_oauth_unavailable", cfg.reason);
    if (cfg?.kind === "broker" && isStaticOAuthConnectorPreset(c.presetId)) {
      return this.startBroker(c, c.presetId, cfg, returnTo);
    }
    const p = this.oauth(c, cfg);
    const { customHeaders } = await this.credentials(c);
    const result = await auth(p, {
      serverUrl: c.serverUrl,
      fetchFn: this.fetcher(c, customHeaders ?? {}, () => {}),
    });
    if (result !== "REDIRECT" || !p.authUrl)
      throw new Error("Authorization unavailable");
    const url = connectorUrl(p.authUrl);
    const nonce = url.searchParams.get("state");
    if (
      !nonce ||
      url.searchParams.get("code_challenge_method") !== "S256" ||
      !url.searchParams.has("code_challenge")
    )
      throw new Error("Missing challenge");
    const state = await new SignJWT({ nonce, id: c.id, returnTo })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("10m")
      .sign(await this.key("state"));
    url.searchParams.set("state", state);
    c.clientId = p.clientId;
    return { connectorId: c.id, authorizeUrl: url.href, state };
  }
  private async startBroker(
    c: Remote,
    presetId: StaticOAuthConnectorPreset,
    cfg: Extract<ConnectorOAuthConfig, { kind: "broker" }>,
    _returnTo?: string,
  ) {
    const p = this.oauth(c, cfg);
    const verifier = randomPkceVerifier();
    const challenge = await pkceChallenge(verifier);
    await p.saveCodeVerifier(verifier);
    const nonce = await p.state();
    // Move pending verifier from challenge key to state key using the
    // provider's own storage layout and expiry rules.
    const synth = new URL("https://broker-handoff.invalid/");
    synth.searchParams.set("state", nonce);
    synth.searchParams.set("code_challenge", challenge);
    await p.redirectToAuthorization(synth);
    const state = await new SignJWT({
      nonce,
      id: c.id,
      brokerPreset: presetId,
    })
      .setProtectedHeader({ alg: "HS256" })
      .setExpirationTime("10m")
      .sign(await this.key("state"));
    const url = new URL(
      `${cfg.url}${connectorBrokerPaths(presetId).authorize}`,
    );
    url.search = new URLSearchParams({
      install: cfg.installId,
      state,
      nonce,
      code_challenge: challenge,
    }).toString();
    c.clientId = p.clientId;
    return { connectorId: c.id, authorizeUrl: url.href, state };
  }
  async verify(state: string) {
    const { payload } = await jwtVerify(state, await this.key("state"), {
      algorithms: ["HS256"],
    });
    if (typeof payload.id !== "string" || typeof payload.nonce !== "string")
      throw new Error("Invalid state");
    return {
      id: payload.id,
      nonce: payload.nonce,
      returnTo:
        typeof payload.returnTo === "string" ? payload.returnTo : undefined,
      brokerPreset:
        typeof payload.brokerPreset === "string" &&
        isStaticOAuthConnectorPreset(payload.brokerPreset)
          ? payload.brokerPreset
          : undefined,
    };
  }
  async clearBrokerFlow(c: Remote, nonce: string) {
    const cfg = this.oauthConfig(c);
    if (cfg?.kind !== "broker") return;
    const p = this.oauth(c, cfg);
    if ((await p.checkState(nonce)).valid) {
      await p.consumeState(nonce);
    }
    await p.runWithCodeVerifierState(nonce, async () => {
      await p.deleteCodeVerifier();
    });
  }
  async takeBrokerVerifier(c: Remote, nonce: string) {
    const cfg = this.oauthConfig(c);
    if (cfg?.kind !== "broker") throw new Error("Invalid broker state");
    const p = this.oauth(c, cfg);
    if (!(await p.checkState(nonce)).valid) throw new Error("Invalid state");
    await p.consumeState(nonce);
    return await p.runWithCodeVerifierState(nonce, async () => {
      try {
        return await p.codeVerifier();
      } finally {
        await p.deleteCodeVerifier();
      }
    });
  }
  async saveBrokerTokens(
    c: Remote,
    tokens: OAuthTokens,
    preserveRefresh = false,
  ) {
    const cfg = this.oauthConfig(c);
    if (cfg?.kind !== "broker") throw new Error("Invalid broker state");
    const p = this.oauth(c, cfg);
    if (preserveRefresh && !tokens.refresh_token) {
      const prev = await p.tokens();
      if (typeof prev?.refresh_token === "string" && prev.refresh_token)
        tokens = { ...tokens, refresh_token: prev.refresh_token };
    }
    await p.saveTokens(tokens);
  }
  async readBrokerRefreshToken(c: Remote): Promise<string | null> {
    const cfg = this.oauthConfig(c);
    if (cfg?.kind !== "broker") return null;
    const tokens = await this.oauth(c, cfg).tokens();
    return typeof tokens?.refresh_token === "string" && tokens.refresh_token
      ? tokens.refresh_token
      : null;
  }
  async finish(c: Remote, nonce: string, code?: string, iss?: string) {
    const cfg = this.oauthConfig(c);
    if (cfg?.kind === "unavailable")
      throw new ApiError("connector_oauth_unavailable", cfg.reason);
    if (cfg?.kind === "broker")
      throw new Error("Brokered authorization requires broker callback");
    const p = this.oauth(c, cfg);
    if (!(await p.checkState(nonce)).valid) throw new Error("Invalid state");
    await p.consumeState(nonce);
    await p.runWithCodeVerifierState(nonce, async () => {
      try {
        if (!code) throw new Error("Authorization declined");
        const { customHeaders } = await this.credentials(c);
        const result = await auth(p, {
          serverUrl: c.serverUrl,
          authorizationCode: code,
          iss,
          fetchFn: this.fetcher(c, customHeaders ?? {}, () => {}),
        });
        if (result !== "AUTHORIZED") throw new Error("Authorization failed");
      } finally {
        await p.deleteCodeVerifier();
      }
    });
  }
  async request(
    c: Remote,
    call?: Invocation,
    expected?: { tool: RemoteTool; expires?: number; beforeCall?: () => void },
  ) {
    connectorUrl(c.serverUrl);
    const { bearerToken, customHeaders = {} } = await this.credentials(c);
    let failure: ApiError | undefined;
    // Use the manager's in-memory path. Persist only encrypted credentials and
    // our catalog. Restoring serialized transports would bypass guarded fetch.
    try {
      const cfg = c.authType === "oauth" ? this.oauthConfig(c) : null;
      if (cfg?.kind === "unavailable")
        throw new ApiError("unauthorized", "Reconnect this account.");
      const isBroker = cfg?.kind === "broker";
      const brokerToken = isBroker
        ? (await this.oauth(c, cfg).tokens())?.access_token
        : undefined;
      if (isBroker && !brokerToken)
        throw new ApiError("unauthorized", "Reconnect this account.");
      const authProvider =
        c.authType === "oauth" && !isBroker ? this.oauth(c, cfg) : undefined;
      const send = this.fetcher(
        c,
        {
          ...customHeaders,
          ...(bearerToken
            ? { Authorization: `Bearer ${bearerToken}` }
            : brokerToken
              ? { Authorization: `Bearer ${brokerToken}` }
              : {}),
        },
        (e) => {
          failure = e;
        },
      );
      const connection = await this.manager.connect(c.serverUrl, {
        reconnect: {
          id: c.id,
          oauthClientId: authProvider?.clientId ?? c.clientId,
        },
        transport: {
          // Both transports use the guarded fetch, including SSE endpoint posts.
          type: "auto",
          fetch: send,
          ...(authProvider ? { authProvider } : {}),
        },
      });
      const mcp = this.manager.mcpConnections[c.id];
      if (connection.authUrl)
        throw new ApiError("unauthorized", "Reconnect this account.");
      const tools: RemoteTool[] = mcp.tools.map((t) => ({
        name: t.name,
        description: t.description?.slice(0, 512),
        access: t.annotations?.readOnlyHint === true ? "read" : "write",
        inputSchema: t.inputSchema,
      }));
      if (
        new Set(tools.map((t) => t.name)).size !== tools.length ||
        tools.some((t) => !/^[-a-zA-Z0-9_.]{1,128}$/.test(t.name)) ||
        encoder.encode(JSON.stringify(tools)).length > 512000
      )
        throw new Error("Invalid catalog");
      if (
        call &&
        !tools.some(
          (t) =>
            t.name === call.tool &&
            t.access === call.access &&
            (!expected ||
              (expected.tool.description === t.description &&
                JSON.stringify(expected.tool.inputSchema) ===
                  JSON.stringify(t.inputSchema))),
        )
      )
        throw new ApiError(
          "forbidden",
          "Tool changed. Refresh this connector.",
        );
      // Discovery and authentication are asynchronous. A proposal that
      // expired during either step must never reach tools/call.
      if (expected?.expires !== undefined && expected.expires <= Date.now())
        throw new ApiError("forbidden", "Approval expired.");
      expected?.beforeCall?.();
      const output = call
        ? await mcp.client.callTool(
            { name: call.tool, arguments: call.args },
            { timeout: 15000 },
          )
        : undefined;
      return {
        tools,
        serverName: mcp.client.getServerVersion()?.name ?? null,
        output,
      };
    } catch (e) {
      throw e instanceof ApiError ? e : (failure ?? e);
    } finally {
      if (this.manager.mcpConnections[c.id])
        await this.manager.closeConnection(c.id).catch(() => {});
    }
  }
}
