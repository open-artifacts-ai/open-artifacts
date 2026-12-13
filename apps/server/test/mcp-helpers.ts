import {
  createExecutionContext,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { expect } from "vitest";
import worker from "../src/index.js";
import { isMemoryEnabled, oauthApi } from "../src/mcp/oauth-api.js";
import { fetchAndWait, login } from "./helpers.js";

export const APP = "https://app.localhost";
export const MCP_URL = `${APP}/mcp`;
export const MEMORY_URL = `${APP}/memory/mcp`;

export const TOOLS = [
  "design_create",
  "design_inspect",
  "design_apply",
  "design_undo",
  "publish_artifact",
  "create_upload",
  "append_upload_chunk",
  "attach_artifact",
  "detach_artifact",
  "get_artifact",
  "list_artifacts",
  "search_artifacts",
  "create_folder",
  "get_folder",
  "rename_folder",
  "trash_folder",
  "restore_folder",
  "move_artifact_folder",
  "move_folder",
  "suggest_folder",
  "list_versions",
  "restore_version",
  "share_artifact",
  "memory_search",
  "memory_read",
  "stream_health",
  "unshare_artifact",
  "set_visibility",
  "delete_artifact",
  "download_pdf",
  "request_signatures",
  "signing_status",
  "withdraw_signature_request",
  "undelete_artifact",
  "artifact_data_get",
  "artifact_data_list",
  "artifact_data_query",
  "artifact_data_set",
  "artifact_data_update",
  "artifact_data_delete",
  "list_chat",
  "post_chat",
  "get_chat_picture",
  "list_comments",
  "list_user_decisions",
  "create_comment_picture",
  "get_comment_picture",
  "add_comment",
  "react_to_comment",
  "resolve_comment",
  "withdraw_ask",
  "edit_comment",
  "place_ask",
  "remove_ask_slot",
];
/** With the spaces feature on, list_spaces is offered too (parity 1, B12). */
export const SPACES_TOOLS = [...TOOLS, "list_spaces"];
/** While the bus is on (the test pool binds BUS_HUB), its one tool too (#1372). */
export const BUS_TOOLS = ["bus_role_propose"];
export const GITHUB_TOOLS = [
  "github_get_pr",
  "github_get_checks",
  "github_list_releases",
  "github_get_file",
  "github_get_diff",
];

export const E = (over: Record<string, unknown> = {}) =>
  ({ ...(env as object), ...over }) as never;

/** Env with Quonfig `memory.enabled` turned on (#1217, #3947). */
export const MEMORY_ENV = (over: Record<string, unknown> = {}) =>
  E({ FLAG_OVERRIDES: "memory.enabled=1", ...over });

/**
 * RL_ANON stub: `max` per key (the binding's 30/min) with no clock, so a test
 * never straddles the real fixed window. `counts` records every key charged.
 */
export const limiter = (max = 30) => {
  const counts = new Map<string, number>();
  return {
    counts,
    RL_ANON: {
      async limit({ key }: { key: string }) {
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        return { success: n <= max };
      },
    },
  };
};

/** Calls the Worker (default export), awaiting its waitUntil work. */
export const callWorker = (
  req: Request,
  e: unknown = E(),
  props?: Record<string, unknown>,
) => fetchAndWait(worker as never, req, e, props);

/** An MCP client connected to the Worker's /mcp with `Authorization: Bearer <token>`. */
export async function connect(
  token: string,
  opts: {
    env?: unknown;
    /** ctx.props for every request (e.g. a fake BILLING gate). */
    props?: Record<string, unknown>;
    clientInfo?: { name: string; version: string };
    /** Negotiate the 2026-07-28 per-request era instead of 2025 (the default). */
    modern?: boolean;
    /** Extra request headers (e.g. the bus link proof). */
    headers?: Record<string, string>;
    /** The endpoint (default: /mcp). */
    url?: string;
  } = {},
): Promise<Client> {
  const client = new Client(
    opts.clientInfo ?? { name: "test-client", version: "9.9.9" },
    opts.modern ? { versionNegotiation: { mode: "auto" } } : {},
  );
  const transport = new StreamableHTTPClientTransport(
    new URL(opts.url ?? MCP_URL),
    {
      requestInit: {
        headers: { authorization: `Bearer ${token}`, ...opts.headers },
      },
      fetch: async (url, init) => {
        // The MCP response streams (SSE) and can return before the tool has
        // run, so its waitUntil work is registered after the response exists.
        // Keep the ctx and wait on it in settle(), once the tool call is done.
        const ctx = createExecutionContext();
        if (opts.props)
          Object.defineProperty(ctx, "props", { value: opts.props });
        contexts.get(client)?.push(ctx);
        const r = await worker.fetch(
          new Request(String(url), init as RequestInit) as never,
          (opts.env ?? E()) as never,
          ctx as never,
        );
        // As fetchAndWait does, for direct client calls. Waiting on a ctx again
        // later is safe: it also awaits waitUntils registered after this wait.
        await waitOnExecutionContext(ctx);
        return r;
      },
    },
  );
  contexts.set(client, []);
  await client.connect(transport);
  await settle(client);
  return client;
}

// Per client: the ExecutionContexts of its requests. Never pruned until
// close(); waiting on a ctx with no work left resolves at once.
const contexts = new WeakMap<Client, ExecutionContext[]>();

// One shared in-flight wait per ctx (waitOnExecutionContext takes the ctx's
// promises out, so a second concurrent wait would return early). Only share a
// wait that began after this settle did: an earlier one may have missed work
// registered since.
let seq = 0;
const inflight = new WeakMap<
  ExecutionContext,
  { seq: number; p: Promise<void> }
>();
const waitCtx = (c: ExecutionContext, after: number): Promise<void> => {
  const r = inflight.get(c);
  if (r && r.seq > after) return r.p;
  if (r) return r.p.then(() => waitCtx(c, after));
  const e = { seq: ++seq, p: Promise.resolve() };
  e.p = waitOnExecutionContext(c).finally(() => {
    if (inflight.get(c) === e) inflight.delete(c);
  });
  inflight.set(c, e);
  return e.p;
};

/**
 * Awaits every waitUntil the client's requests started (including work those
 * start). Never waits on a response body, so it cannot hang on an unread
 * stream. Call after direct client calls; tool() does it for you.
 */
export async function settle(client: Client): Promise<void> {
  const me = seq;
  const list = contexts.get(client);
  if (list) await Promise.all([...list].map((c) => waitCtx(c, me)));
}

/** settle(client), then client.close(): nothing is left running at teardown. */
export async function close(client: Client): Promise<void> {
  await settle(client);
  await client.close();
  contexts.delete(client);
}

export type ToolResult = {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
};

export async function tool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const r = (await client.callTool({
    name,
    arguments: args,
  })) as unknown as ToolResult;
  await settle(client);
  return r;
}

export const textOf = (r: ToolResult) =>
  r.content.map((c) => c.text ?? "").join("\n");

/** A fresh client IP per registration, so tests never share one RL_ANON key. */
let ipSeq = 0;
export const nextIp = () => {
  ipSeq++;
  return `10.${Math.floor(Math.random() * 250)}.${(ipSeq >> 8) & 255}.${ipSeq & 255}`;
};

// ------------------------------------------------- OAuth (shared flow)

export const REDIRECT = "http://localhost:3333/cb";
export const b64url = (b: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(b)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

export async function register(
  name = "Test Agent",
  /** The Worker env (default: the pool's). */
  e: unknown = E(),
): Promise<string> {
  const r = await callWorker(
    new Request(`${APP}/oauth/register`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": nextIp(),
      },
      body: JSON.stringify({
        client_name: name,
        redirect_uris: [REDIRECT],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    }),
    e,
  );
  expect(r.status).toBe(201);
  expect(r.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  return ((await r.json()) as { client_id: string }).client_id;
}

export async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
  );
  return { verifier, challenge };
}

export const authorizeUrl = (clientId: string, challenge: string) =>
  `${APP}/oauth/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st4te",
    resource: `${APP}/mcp`,
  })}`;

export const cookiePairs = (r: Response) =>
  r.headers.getSetCookie().map((c) => c.split(";")[0] ?? "");

/** GET the consent page as `cookie`; returns its form fields and binding cookies. */
export async function consentPage(
  url: string,
  cookie: string,
  e: unknown = E(),
) {
  const r = await callWorker(new Request(url, { headers: { cookie } }), e);
  const body = await r.text();
  const field = (n: string) =>
    new RegExp(`name="${n}" value="([^"]*)"`).exec(body)?.[1] ?? "";
  return {
    r,
    body,
    csrf: field("csrf"),
    request: field("request"),
    cookies: cookiePairs(r),
  };
}

export const decide = (
  cookie: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
  e: unknown = E(),
) => {
  const body = new URLSearchParams(fields).toString();
  return callWorker(
    new Request(`${APP}/oauth/authorize`, {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/x-www-form-urlencoded",
        "content-length": String(body.length),
        ...headers,
      },
      body,
    }),
    e,
  );
};

/** Full flow for `email` (member): register → consent approve → token. */
export async function oauthToken(
  email: string,
  clientName = "Test Agent",
  existing?: { cookie: string; userId: string },
  /** The Worker env for every step (default: the pool's). */
  e: unknown = E(),
) {
  const member = existing ?? (await login(email));
  const clientId = await register(clientName, e);
  const { verifier, challenge } = await pkce();
  const page = await consentPage(
    authorizeUrl(clientId, challenge),
    member.cookie,
    e,
  );
  expect(page.r.status).toBe(200);
  expect(page.body).toContain(clientName);
  expect(page.body).toContain(email);
  const r = await decide(
    [member.cookie, ...page.cookies].join("; "),
    {
      csrf: page.csrf,
      request: page.request,
      decision: "approve",
    },
    {},
    e,
  );
  expect(r.status).toBe(302);
  const loc = new URL(r.headers.get("location") ?? "");
  expect(`${loc.origin}${loc.pathname}`).toBe(REDIRECT);
  expect(loc.searchParams.get("state")).toBe("st4te");
  const code = loc.searchParams.get("code") ?? "";
  const t = await callWorker(
    new Request(`${APP}/oauth/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": nextIp(),
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: verifier,
        resource: `${APP}/mcp`,
      }).toString(),
    }),
    e,
  );
  expect(t.status).toBe(200);
  expect(t.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  const { access_token, refresh_token } = (await t.json()) as {
    access_token: string;
    refresh_token: string;
  };
  return {
    member,
    accessToken: access_token,
    refreshToken: refresh_token,
    clientId,
  };
}

/**
 * A grant for the memory endpoint, minted through the provider's helpers (the
 * consent screen refuses a memory request until its design exists): register,
 * complete the authorization, exchange the code.
 */
export async function memoryToken(
  email: string,
  clientName = "Memory Agent",
  existing?: { cookie: string; userId: string },
  e: unknown = MEMORY_ENV(),
) {
  const member = existing ?? (await login(email));
  const clientId = await register(clientName, e);
  const { verifier, challenge } = await pkce();
  const { redirectTo } = await oauthApi(
    e as never,
    await isMemoryEnabled(e as never),
  ).completeAuthorization({
    request: {
      responseType: "code",
      clientId,
      redirectUri: REDIRECT,
      scope: [],
      state: "st4te",
      codeChallenge: challenge,
      codeChallengeMethod: "S256",
      resource: MEMORY_URL,
    },
    userId: member.userId,
    metadata: { clientName },
    scope: [],
    props: { userId: member.userId, clientName, issuedAt: Date.now() },
  });
  const code = new URL(redirectTo).searchParams.get("code") ?? "";
  const t = await tokenRequest(
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
      resource: MEMORY_URL,
    },
    e,
  );
  expect(t.status).toBe(200);
  const { access_token, refresh_token } = (await t.json()) as {
    access_token: string;
    refresh_token: string;
  };
  return {
    member,
    accessToken: access_token,
    refreshToken: refresh_token,
    clientId,
  };
}

/** POST /oauth/token with a form body. */
export const tokenRequest = (body: Record<string, string>, e: unknown = E()) =>
  callWorker(
    new Request(`${APP}/oauth/token`, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "cf-connecting-ip": nextIp(),
      },
      body: new URLSearchParams(body).toString(),
    }),
    e,
  );
