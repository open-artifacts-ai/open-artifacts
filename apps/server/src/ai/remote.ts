import { type AuthOptions, auth } from "@modelcontextprotocol/client";
import {
  type ConnectorTestInput,
  type ConnectorToolSummary,
  R,
} from "@oa/shared";
import type { MCPClientManager } from "agents/mcp/client";
import { DurableObjectOAuthClientProvider } from "agents/mcp/do-oauth-client-provider";
import { CompactEncrypt, compactDecrypt, jwtVerify, SignJWT } from "jose";
import type { Env } from "../env.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { connectorUrl, guardedFetch } from "./ssrf.js";

export type RemoteTool = Pick<
  ConnectorToolSummary,
  "name" | "access" | "description"
> & { inputSchema: Record<string, unknown> };
export type Remote = {
  id: string;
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
  private oauth(c: Remote) {
    const p = new DurableObjectOAuthClientProvider(
      this.ctx.storage,
      "Open Artifacts",
      appOrigin(this.env) + R.aiConnectorsOAuthCallback,
    );
    p.serverId = c.id;
    if (c.clientId) p.clientId = c.clientId;
    return p;
  }
  clear(c: Remote) {
    return this.oauth(c).clearServerStorage();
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
    const p = this.oauth(c);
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
    };
  }
  async finish(c: Remote, nonce: string, code?: string, iss?: string) {
    const p = this.oauth(c);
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
    const send = this.fetcher(
      c,
      {
        ...customHeaders,
        ...(bearerToken ? { Authorization: `Bearer ${bearerToken}` } : {}),
      },
      (e) => {
        failure = e;
      },
    );
    // Use the manager's in-memory path. Persist only encrypted credentials and
    // our catalog. Restoring serialized transports would bypass guarded fetch.
    try {
      const connection = await this.manager.connect(c.serverUrl, {
        reconnect: { id: c.id, oauthClientId: c.clientId },
        transport: {
          // Both transports use the guarded fetch, including SSE endpoint posts.
          type: "auto",
          fetch: send,
          ...(c.authType === "oauth" ? { authProvider: this.oauth(c) } : {}),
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
