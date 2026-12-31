import {
  type CallToolResult,
  McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { DOC_UNREADABLE_MESSAGE, isDocUnreadableError } from "@oa/doc-schema";
import {
  type ArtifactDataDeleteInput,
  type ArtifactDataSetInput,
  type ArtifactDataUpdateInput,
  type Comment,
  type DataDoc,
  type DataLimitEnv,
  type DesignFieldApply,
  dataLimits,
  type EditCommentInput,
  MCP_PATH,
  MEMORY_MCP_PATH,
  type Member,
  mcpBodyLimit,
  mcpTooLargeMessage,
  type PatScope,
  QUOTA_MESSAGE,
  type RuntimeFlags,
  type TokenScope,
} from "@oa/shared";
import { createMcpHandler } from "agents/mcp/server";
import { callerOf, planOfMember, withAccessCache } from "../auth/authz.js";
import { patMcpToolAllowed } from "../auth/pat-scopes.js";
import { enforce, enforceMcpTool, TOOL_POLICY } from "../auth/route-policy.js";
import type { Env } from "../env.js";
import { offlineFlags } from "../flags/index.js";
import {
  ApiError,
  appOrigin,
  errorJson,
  isD1QuotaError,
  isStorageFailure,
} from "../http/errors.js";
import { logError } from "../log.js";
import { mintRequestCaller, type RequestCaller } from "../page-reads/caller.js";
import type { PageProof } from "../page-reads/index.js";
import { toRuntimeApiError } from "../runtime/do.js";
import type { ViewerAgent } from "../runtime/viewer-presence-agent.js";
import {
  type AgentAttr,
  clientVersionOf,
  lateVersion,
} from "../services/agent-usage.js";
import { machineLinkState } from "../services/bus.js";
import { spacesOn } from "../services/spaces.js";
import { cpuNudge } from "../services/usage.js";
import { VERSION } from "../version.gen.js";
import { instrumentMcpServer, type McpTrackingState } from "./analytics.js";
import {
  type DesktopProofKey,
  observeDesktopSetup,
} from "./desktop-connection.js";
import { isAllowedExtensionOrigin } from "./extension-oauth.js";
import { INSTRUCTIONS, RUNTIME_DOC, RUNTIME_DOC_URI } from "./instructions.js";
import type { MemoryCredential } from "./memory-auth.js";
import {
  formatFeaturesOf,
  IMPORT_DOC_URI,
  renderSkill,
  renderSkillPart,
  SKILL_DOC_URI,
  skillUrl,
} from "./skill.js";
import { needsTextPayload } from "./text-payload.js";
import { exportToolList, unlistedTools } from "./tool-list.js";
import { registerArtifactTools } from "./tools/artifacts.js";
import { registerAttachmentTools } from "./tools/attachments.js";
import { registerBusTools } from "./tools/bus.js";
import { registerCommentTools } from "./tools/comments.js";
import { registerDataTools } from "./tools/data.js";
import { registerEsigningTools } from "./tools/esigning.js";
import { registerGithubTools } from "./tools/github.js";
import { registerInstanceConfigTools } from "./tools/instance-config.js";
import { registerKnowledgeGraphTools } from "./tools/knowledge-graph.js";
import { registerMemoryTools } from "./tools/memory.js";
import { registerStreamTools } from "./tools/streams.js";
import { unlinkedLine, unlinkedNote } from "./unlinked-note.js";
import { READONLY_TOKEN_TOOLS, WRITE_TOOLS } from "./write-tools.js";

/** Only allowlisted fields may cross from edit_doc / publish_artifact to the Assistant. */
export type DocEditDiagnostic =
  | { reason: "doc_unreadable" }
  | { reason: "markdown_read_only" }
  | { reason: "invalid_op"; tableCount: number; opIndex?: number };

export type McpContext = {
  env: Env;
  user: Member;
  /** The user's session_epoch, read with the user row: download URLs bind it (P3 T11). */
  sessionEpoch: number;
  /**
   * PAT: { label, null }. OAuth: { clientName, null } plus `clientVersion`.
   * `via` names the token or grant (publish attribution).
   */
  agent: AgentAttr | null;
  /** For waitUntil work (search indexing after publish). */
  exec?: Pick<ExecutionContext, "waitUntil">;
  /** A one-use, turn-local record snapshot. Never populated from tool arguments. */
  assistantDeleteRecord?: {
    claim(input: ArtifactDataDeleteInput): Promise<{
      expected: DataDoc & { collection: string };
      recheck(): Promise<void>;
      reviewedAt: number;
      expiresAt: number;
    }>;
    committed(): void;
  };
  assistantCreateRecord?: {
    claim(input: ArtifactDataSetInput): Promise<() => Promise<void>>;
    committed(updatedAt: string): void;
  };
  assistantRecord?: {
    claim(input: ArtifactDataUpdateInput, creator: boolean): Promise<DataDoc>;
    committed(updatedAt: string): void;
  };
  /** Bound only by the Assistant turn. Retries reuse their original receipt. */
  assistantCreateDesign?: {
    claim(): Promise<RequestCaller>;
    committed(page: { id: string; version: number; url: string }): void;
  };
  /** Bound only by the interactive one-use restore decision. */
  assistantRestoreId?: string;
  assistantUndoId?: string;
  /** Callbacks exist only while dispatching a consumed owner decision. */
  assistantAccess?: { apply(name: string, input: unknown): Promise<void> };
  assistantTrash?: { apply(name: string, id: string): Promise<void> };
  assistantSignature?: {
    apply(
      name: "request_signatures" | "withdraw_signature_request",
      pageId: string,
      requestId?: string,
    ): Promise<void>;
  };
  assistantAttachment?: {
    apply(
      name: "attach_artifact" | "detach_artifact",
      parentId: string,
      artifactId: string,
      label?: string,
    ): Promise<void>;
  };
  assistantAskChange?: {
    withdrawal(
      id: string,
      threadId: string,
      commentId: string,
    ): Promise<{
      question: string;
      proof: import("../page-reads/index.js").PageProof<"comments.write">;
      createdAt: string;
      reviewedAt: number;
      expiresAt: number;
    }>;
    placement(
      id: string,
      key: string,
    ): Promise<{ sql: string; params: unknown[] }>;
    committed(): void;
  };
  /** Fill agent.version from the MCP clientInfo.version (OAuth clients). */
  clientVersion?: boolean;
  /** PAT scope ("full" or "read"); when "read", only READONLY_TOKEN_TOOLS are exposed/allowed (#3997). */
  tokenScope?: TokenScope;
  /** #5782: fine-grained scopes when authenticated by a scoped PAT (null/undefined = legacy). */
  tokenScopes?: readonly PatScope[] | null;
  /** Optional OAuth scopes granted to an external /mcp OAuth client (#5431). */
  oauthScopes?: readonly string[];
  /** Single-use source page for the private role proposal. */
  assistantRole?: { claim(): string; committed(): void };
  assistantMove?: {
    claim(name: string, page?: string): Promise<void>;
    committed(): void;
  };
  /** Server-only, single invocation binding for hosted configuration calls. */
  assistantConfig?: {
    claim(name: string): Promise<{ afterRead: boolean }>;
    committed(): void;
  };
  /** Caller live credential (OAuth grant+token, PAT, or machine token) for post-read revocation checks. */
  credential?: MemoryCredential;
  /** Server-bound revision of the member's Assistant grant. Never from MCP arguments. */
  assistantGithubGrant?: string;
  /** Validated harness kind from X-OA-Agent-Link-Kind (if present on linked proxy calls). */
  linkKind?: string;
  /** Pre-evaluated Quonfig runtime flags for this user/request (falls back to offlineFlags when omitted). */
  flags?: RuntimeFlags;
  /** Server-owned one-use Design preview. Never populated by MCP arguments. */
  assistantDesign?: {
    claim(id: string, command: DesignFieldApply): Promise<RequestCaller>;
    committed(receipt: { id: string; version: number; url: string }): void;
  };
  /** Shared per-request tracking state so pre-dispatch rejection hooks never double-emit. */
  analyticsState?: McpTrackingState;
  desktopProof?: DesktopProofKey;
  /** Present only on the ordinary MCP endpoint when viewer presence is enabled. */
  viewerAgent?: ViewerAgent;
  /** Internal turn settlement only. An idempotent no-op is not a committed write. */
  onCollaborationChange?: () => void;
  /** Exact comment revision from this turn, never supplied over MCP. */
  assistantEdit?: (input: EditCommentInput) => Promise<{
    proof: PageProof<"comments.write">;
    expected: Pick<Comment, "body" | "createdAt" | "editedAt">;
  }>;
  /** Record the committed comment before tool result formatting or transport. */
  onAssistantPost?: (threadId: string, comment: Comment) => void;
  onFolderChange?: () => void;
  onDocEditError?: (detail: DocEditDiagnostic) => void;
};

/** What the tool modules get: the context plus the per-call agent ref. */
export type ToolEnv = McpContext & {
  caller: RequestCaller;
  agentNow: () => AgentAttr | null;
};

/** `{ content: [one-line summary], structuredContent }`. */
export function ok(
  text: string,
  structuredContent: Record<string, unknown>,
): CallToolResult {
  return {
    content: [{ type: "text", text: text.replace(/\s*\n\s*/g, " ") }],
    structuredContent,
  };
}

/** ApiError (and DO runtime errors) → `"<code>: <message>"`; D1 quota → QUOTA_MESSAGE. */
export function errorResult(e: unknown): CallToolResult {
  const text = (code: string, message: string) => ({
    isError: true,
    content: [{ type: "text" as const, text: `${code}: ${message}` }],
  });
  const api = e instanceof ApiError ? e : toRuntimeApiError(e);
  if (api) {
    if (api.code === "quota_exceeded")
      return text("quota_exceeded", QUOTA_MESSAGE);
    const result = text(api.code, api.message);
    if (
      api.code === "version_conflict" &&
      api.details &&
      typeof api.details === "object" &&
      "fields" in api.details
    )
      result.content.push({ type: "text", text: JSON.stringify(api.details) });
    return result;
  }
  if (isD1QuotaError(e)) return text("quota_exceeded", QUOTA_MESSAGE);
  if (isDocUnreadableError(e)) {
    const d = e.diagnostic;
    logError("mcp_tool_error", e, {
      reason: d.reason,
      detail: d.detail,
      ...(d.nodeName ? { nodeName: d.nodeName } : {}),
      ...(d.markName ? { markName: d.markName } : {}),
      ...(d.attrKey ? { attrKey: d.attrKey } : {}),
      ...(d.attrValueType ? { attrValueType: d.attrValueType } : {}),
    });
    return text("conflict", e.message);
  }
  if (e instanceof Error && e.message.includes(DOC_UNREADABLE_MESSAGE)) {
    logError("mcp_tool_error", e, { reason: "doc_unreadable" });
    return text("conflict", DOC_UNREADABLE_MESSAGE);
  }
  logError("mcp_tool_error", e);
  // The same answer the API gives, so any AI agent knows to try again.
  if (isStorageFailure(e))
    return text(
      "storage_unavailable",
      "Temporarily unavailable. Try again shortly.",
    );
  return text("internal", "Internal error");
}

/**
 * Appends a server notice (CPU-limit nudge or unlinked-agent note) to a tool
 * result: always appends a text content block, and when `r` is a successful
 * structured result, mirrors the notice into `structuredContent.notices` so
 * structuredContent-reading clients (Claude Code, Codex, OpenCode) don't drop
 * it and non-structuredContent clients (Antigravity) get it in the serialized
 * JSON payload too (#3473). Never adds `structuredContent` to errors or
 * non-structured tools (e.g. `get_comment_picture`).
 */
function appendNotice(r: CallToolResult, notice: string): CallToolResult {
  const content: CallToolResult["content"] = [
    ...r.content,
    { type: "text" as const, text: notice },
  ];
  if (
    r.isError ||
    !r.structuredContent ||
    typeof r.structuredContent !== "object"
  ) {
    return { ...r, content };
  }
  const sc = r.structuredContent as Record<string, unknown>;
  const prev = Array.isArray(sc.notices) ? sc.notices : [];
  return {
    ...r,
    content,
    structuredContent: {
      ...sc,
      notices: [...prev, notice],
    },
  };
}

/**
 * Runs a tool body, mapping thrown errors to an isError result. Appends the
 * CPU-limit nudge as its own text item and mirrors it into
 * `structuredContent.notices` on structured results (from the per-isolate
 * usage memo; no fetch).
 */
export async function guard(
  fn: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  let r: CallToolResult;
  try {
    r = await fn();
  } catch (e) {
    r = errorResult(e);
  }
  const nudge = cpuNudge();
  return nudge ? appendNotice(r, nudge) : r;
}

export function createServer(ctx: McpContext): McpServer {
  const { plan, docBytes } = dataLimits(ctx.env);
  const flags = ctx.flags ?? offlineFlags(ctx.env);
  const features = formatFeaturesOf(ctx.env, flags);
  const instructions = INSTRUCTIONS(
    plan,
    skillUrl(ctx.env),
    docBytes,
    spacesOn(ctx.env),
    features,
  );
  // #3169: RUNTIME_DOC_URI keeps the full runtime guide while session
  // instructions stay short (< 2 KB).
  const runtimeDoc = RUNTIME_DOC(
    plan,
    skillUrl(ctx.env),
    docBytes,
    spacesOn(ctx.env),
    features,
  );
  const server = new McpServer(
    { name: "open-artifacts", version: VERSION },
    // Stateless: no stream to push tools/list_changed on, so do not advertise it.
    { instructions, capabilities: { tools: { listChanged: false } } },
  );
  const agentNow = (): AgentAttr | null => {
    if (!ctx.agent || !ctx.clientVersion) return ctx.agent;
    return {
      ...ctx.agent,
      version: clientVersionOf(server.server.getClientVersion()?.version),
    };
  };
  const t: ToolEnv = {
    ...ctx,
    flags,
    // The page-reads caller for this MCP session (minted only here for MCP).
    caller: mintRequestCaller(callerOf(ctx.user)),
    agentNow,
    // The session is minted before initialize. Read the client's version at
    // tool call time, just as we do for the version's attribution.
    get viewerAgent() {
      const viewer = ctx.viewerAgent;
      if (!viewer?.verified) return viewer;
      const version = agentNow()?.version;
      return version
        ? { ...viewer, verified: { ...viewer.verified, version } }
        : viewer;
    },
  };
  enforceToolPolicy(server, t);
  enforceReadOnlyToolScope(server, ctx.tokenScope, ctx.tokenScopes);
  registerArtifactTools(server, t);
  registerAttachmentTools(server, t);
  registerEsigningTools(server, t);
  registerDataTools(server, t);
  registerCommentTools(server, t);
  registerBusTools(server, t);
  registerGithubTools(server, t);
  registerMemoryTools(server, t);
  registerStreamTools(server, t);
  registerInstanceConfigTools(server, t);
  registerKnowledgeGraphTools(server, t);
  // #5782: omit non-allowlisted tools from tools/list for fine-grained scoped PATs.
  // #3997: omit non-allowlisted tools from tools/list for read-only PATs.
  if (ctx.tokenScopes != null) {
    const registered = (
      server as unknown as {
        _registeredTools: Record<string, { disable: () => void }>;
      }
    )._registeredTools;
    for (const [name, tool] of Object.entries(registered)) {
      if (!patMcpToolAllowed(ctx.tokenScopes, name, "main")) tool.disable();
    }
  } else if (ctx.tokenScope === "read") {
    const registered = (
      server as unknown as {
        _registeredTools: Record<string, { disable: () => void }>;
      }
    )._registeredTools;
    for (const [name, tool] of Object.entries(registered)) {
      if (!READONLY_TOKEN_TOOLS.has(name)) tool.disable();
    }
  }
  // #5661: flag-off tools are not advertised; their calls still fail closed.
  exportToolList(server, unlistedTools(flags, ctx.env));
  server.registerResource(
    "runtime-docs",
    RUNTIME_DOC_URI,
    {
      title: "Open Artifacts guide",
      description:
        "Formats, multi-file publishing, large uploads, capabilities and the window.openArtifacts API.",
      mimeType: "text/markdown",
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "text/markdown",
          text: runtimeDoc,
        },
      ],
    }),
  );
  if (skillUrl(ctx.env)) {
    server.registerResource(
      "skill",
      SKILL_DOC_URI,
      {
        title: "Open Artifacts skill",
        description:
          "This instance's Agent Skill (also at /skill.md): connecting, every tool with an example, limits, sharing, live data and errors.",
        mimeType: "text/markdown",
      },
      async (uri) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: await renderSkill(ctx.env, undefined, flags),
          },
        ],
      }),
    );
    server.registerResource(
      "import-skill",
      IMPORT_DOC_URI,
      {
        title: "Import artifacts from past chats",
        description:
          "Guide for importing artifacts from past chats (also at /skill/import.md): discovery, private publishing, version history and wrapping React artifacts as working HTML pages.",
        mimeType: "text/markdown",
      },
      async (uri) => ({
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown",
            text: await renderSkillPart("import", ctx.env, flags),
          },
        ],
      }),
    );
  }
  instrumentMcpServer(server, {
    env: ctx.env,
    flags,
    endpoint: MCP_PATH,
    user: ctx.user,
    agent: ctx.agent,
    credential: ctx.credential,
    linkKind: ctx.linkKind,
    clientVersion: ctx.clientVersion,
    exec: ctx.exec,
    state: ctx.analyticsState,
  });
  return server;
}

/**
 * The /mcp body cap of the instance's plan (LIMITS.mcpBodyBytesFree/Paid),
 * generic for every tool and checked before any parse.
 */
export const mcpBodyCap = (env: DataLimitEnv): number => {
  const { plan, docBytes } = dataLimits(env);
  return mcpBodyLimit(plan, docBytes);
};

/**
 * Over the cap: HTTP 413 with a JSON-RPC error, as the SDK's transport answers
 * an oversize body (code -32000, id null: the request was never read). The
 * message gives the create_upload steps and the data-doc limit.
 */
const tooLarge = (env: DataLimitEnv) => {
  const { plan, docBytes } = dataLimits(env);
  return Response.json(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message: mcpTooLargeMessage(plan, docBytes) },
      id: null,
    },
    { status: 413 },
  );
};

/**
 * Reads an MCP request body once, into one buffer, with a running cap: 413 on a
 * declared size over mcpBodyCap(env) before anything is read, or as soon as a
 * streamed body passes it (nothing past the cap is buffered). Returns a new
 * Request carrying the buffer, so every era (including the 2025 fallback,
 * which reads the body itself) sees a bounded body and nothing reads the
 * stream twice.
 */
export async function capMcpBody(
  req: Request,
  env: DataLimitEnv,
): Promise<Request | Response> {
  const cap = mcpBodyCap(env);
  if (Number(req.headers.get("content-length") ?? 0) > cap)
    return tooLarge(env);
  if (!req.body) return req;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > cap) {
      await reader.cancel().catch(() => {});
      return tooLarge(env);
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  const headers = new Headers(req.headers);
  headers.set("content-length", String(size));
  return new Request(req.url, { method: req.method, headers, body: buf });
}

/** The MCP endpoints, each its own OAuth resource (#1217). */
export type McpEndpoint = typeof MCP_PATH | typeof MEMORY_MCP_PATH;

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/i;

/**
 * The canonical MCP resource URL (OAuth audience). https, except plain http on a
 * loopback host in dev (OAuth allows http only there).
 */
export function mcpResource(
  env: Pick<Env, "APP_HOST" | "ENVIRONMENT">,
  path: McpEndpoint = MCP_PATH,
): string {
  const origin =
    env.ENVIRONMENT === "dev" && !LOOPBACK.test(env.APP_HOST)
      ? `https://${env.APP_HOST}`
      : appOrigin(env);
  return `${origin}${path}`;
}

/** The OAuth issuer: the origin of the resource URLs (https, except loopback in dev). */
export const issuerOrigin = (
  env: Pick<Env, "APP_HOST" | "ENVIRONMENT">,
): string => new URL(mcpResource(env)).origin;

/** RFC 9728 metadata URL for the resource. */
export function mcpResourceMetadataUrl(
  env: Pick<Env, "APP_HOST" | "ENVIRONMENT">,
  path: McpEndpoint = MCP_PATH,
): string {
  const u = new URL(mcpResource(env, path));
  return `${u.origin}/.well-known/oauth-protected-resource${u.pathname}`;
}

/** 401 for a bad bearer token at /mcp, pointing at the resource metadata. */
export function mcpUnauthorized(
  env: Pick<Env, "APP_HOST" | "ENVIRONMENT">,
  message = "Invalid or revoked token",
  path: McpEndpoint = MCP_PATH,
): Response {
  return errorJson(401, "unauthorized", message, undefined, {
    "WWW-Authenticate": `Bearer realm="OAuth", error="invalid_token", resource_metadata="${mcpResourceMetadataUrl(env, path)}"`,
  });
}

function normalizeMcpExtensionOrigin(request: Request): Request {
  const origin = request.headers.get("origin");
  if (origin && isAllowedExtensionOrigin(origin)) {
    const headers = new Headers(request.headers);
    headers.delete("origin");
    return new Request(request, { headers });
  }
  return request;
}

/** Mints a RequestCaller for an authenticated MCP member (kept in mcp/server.ts per CALLER_MINTERS). */
export function mintMcpCaller(user: Member): RequestCaller {
  return mintRequestCaller(callerOf(user));
}

/** #1218: Read-only tools permitted on `/memory/mcp` for a read-only PAT (`scope: "read"`). */
export const MEMORY_READONLY_TOOLS: ReadonlySet<string> = new Set([
  "load_memory",
  "memory_search",
  "memory_read",
]);

/**
 * #5782: refuses any MCP `tools/call` outside a scoped PAT's granted tool
 * allowlist with HTTP 403 `insufficient_scope` before the MCP SDK runs.
 */
export async function refuseScopedMcpCall(
  req: Request,
  endpoint: McpEndpoint,
  scopes: readonly PatScope[],
): Promise<Response | null> {
  if (req.method !== "POST") return null;
  let parsed: unknown;
  try {
    parsed = await req.clone().json();
  } catch {
    return null;
  }
  const kind = endpoint === MEMORY_MCP_PATH ? "memory" : "main";
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  for (const msg of messages) {
    if (
      msg &&
      typeof msg === "object" &&
      (msg as { method?: unknown }).method === "tools/call"
    ) {
      const params = (msg as { params?: unknown }).params;
      const toolName =
        params &&
        typeof params === "object" &&
        typeof (params as { name?: unknown }).name === "string"
          ? (params as { name: string }).name
          : "";
      if (!patMcpToolAllowed(scopes, toolName, kind)) {
        return errorJson(
          403,
          "insufficient_scope",
          "This token does not have permission for this tool",
        );
      }
    }
  }
  return null;
}

/**
 * #3997: refuses any MCP `tools/call` for a tool outside the endpoint's
 * read-only allowlist with HTTP 403 `insufficient_scope` before the MCP SDK
 * runs. Fails closed on unknown, missing, or newly added tool names.
 */
export async function refuseReadOnlyMcpCall(
  req: Request,
  endpoint: McpEndpoint = MCP_PATH,
): Promise<Response | null> {
  if (req.method !== "POST") return null;
  let parsed: unknown;
  try {
    parsed = await req.clone().json();
  } catch {
    return null;
  }
  const allowed =
    endpoint === MEMORY_MCP_PATH ? MEMORY_READONLY_TOOLS : READONLY_TOKEN_TOOLS;
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  for (const msg of messages) {
    if (
      msg &&
      typeof msg === "object" &&
      (msg as { method?: unknown }).method === "tools/call"
    ) {
      const params = (msg as { params?: unknown }).params;
      const toolName =
        params &&
        typeof params === "object" &&
        typeof (params as { name?: unknown }).name === "string"
          ? (params as { name: string }).name
          : "";
      if (!allowed.has(toolName)) {
        return errorJson(
          403,
          "insufficient_scope",
          "This API key is read-only and does not allow this tool",
        );
      }
    }
  }
  return null;
}

/**
 * Stateless Streamable HTTP handler: a fresh server per request. No CORS (MCP
 * clients aren't browsers); a browser Origin must be the app host, except for
 * valid browser extension origins (`chrome-extension://<32 a-p chars>` or
 * `moz-extension://<uuid>`), which authenticate strictly via Bearer tokens
 * (never cookies).
 */
export function mcpHandler(
  env: Env,
  factory: () => McpServer,
  route: McpEndpoint = MCP_PATH,
  desktopUser?: { user: string; ctx: ExecutionContext },
) {
  const base = createMcpHandler(factory, {
    route,
    corsOptions: false,
    allowedOriginHostnames: [new URL(`http://${env.APP_HOST}`).hostname],
    maxRequestBodySize: mcpBodyCap(env),
  });
  const callable = (request: Request, envArg: Env, ctx: ExecutionContext) =>
    observeDesktopSetup(env, request, desktopUser, async () =>
      base(normalizeMcpExtensionOrigin(request), envArg, ctx),
    );
  const handleFetch: ReturnType<typeof createMcpHandler>["fetch"] = (
    request,
    requestOptions,
  ) =>
    observeDesktopSetup(env, request, desktopUser, async () =>
      base.fetch(normalizeMcpExtensionOrigin(request), requestOptions),
    );
  return Object.assign(callable, {
    fetch: handleFetch,
    notify: base.notify,
  });
}

/**
 * Enforces TOOL_POLICY at tools/call dispatch (P3 T5): the SDK runs every
 * tool through executeToolHandler, whichever way it was registered or later
 * updated, so this is the one choke point. A tool without an entry fails;
 * an `artifact` policy authorizes the tool's `id` input (404 otherwise)
 * before the handler, which reuses that access row.
 */
type Dispatch = {
  _registeredTools: Record<string, unknown>;
  executeToolHandler: (
    tool: unknown,
    args: unknown,
    ctx: ServerContext,
  ) => unknown;
};
/** publish_artifact args that name an artifact and set its visibility, nothing else (`message` is ignored). */
const isVisibilityOnlyCall = (args: unknown): boolean => {
  const set = Object.entries((args ?? {}) as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .map(([k]) => k);
  return (
    set.includes("id") &&
    set.includes("visibility") &&
    set.every((k) => k === "id" || k === "visibility" || k === "message")
  );
};
/**
 * #3593: shared must-link / link-unknown refusal for write tools across both
 * `/mcp` and `/memory/mcp`. Returns a retryable `not_linked` CallToolResult
 * when the write must be refused before any side effect, or null if allowed.
 */
export function notLinkedWriteRefusal(
  a: AgentAttr | null,
): CallToolResult | null {
  if (!a) return null;
  // #3593 review: a linked write whose must-link registration did not land
  // (the verdict RPC failed) is refused too, so an acknowledged linked write
  // always leaves durable must-link state behind it.
  if (a.identity) {
    if (!a.linkUnknown) return null;
    const line = "not linked: the bus could not record this connection's link";
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `not_linked: This call's link proof was valid, but the bus could not record the link (${line.replace(/^not linked: /, "")}). Nothing was written. Retry in a few seconds.`,
        },
      ],
      structuredContent: { notLinked: line, retryable: true },
    };
  }
  if (!(a.mustLink || a.linkUnknown)) return null;
  const line = a.mustLink
    ? (unlinkedLine(a.unlinked) ??
      "not linked: this call carried no link proof")
    : "not linked: the bus could not confirm this connection's link state";
  const reconnectHint =
    a.via?.kind === "machine"
      ? "check that oa-bus daemon is running (`oa-bus doctor`)"
      : "/mcp then Reconnect";
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `not_linked: ${a.mustLink ? "This session has linked before but this call carried no valid link proof" : "This call carried no valid link proof and the bus could not confirm whether this connection must link"} (${line.replace(/^not linked: /, "")}). Nothing was written. Retry in a few seconds; if it keeps failing, tell your person: ${reconnectHint}.`,
      },
    ],
    structuredContent: { notLinked: line, retryable: true },
  };
}

/**
 * #3593: a write by a must-link session (its credential has linked before)
 * that carries no link proof this time is refused BEFORE the tool runs, so
 * nothing is written. Reads and never-linked credentials are never refused.
 */
function notLinkedRefusal(
  name: string | undefined,
  t: ToolEnv,
): CallToolResult | null {
  if (!WRITE_TOOLS.has(name ?? "")) return null;
  const agent = t.agentNow();
  const refusal = notLinkedWriteRefusal(agent);
  // #3925: a script sharing a linked PAT looks just like a chat that lost
  // its proof. Only change the recovery advice on an existing refusal.
  if (
    refusal &&
    agent?.mustLink &&
    agent.via?.kind === "token" &&
    agent.unlinked === "no_proof" &&
    name?.startsWith("artifact_data_")
  ) {
    const message =
      "This personal token linked to a bus session. MCP writes now require link proof and this call sent none. Nothing was written. " +
      "For a script, create a separate full-access token at /settings/connections and use it only in the script. " +
      "In a chat, retry in a few seconds. If it keeps failing, run `oa-bus doctor` and ask your person to use /mcp then Reconnect.";
    return {
      ...refusal,
      content: [{ type: "text", text: `not_linked: ${message}` }],
      structuredContent: {
        notLinked: `not linked: ${message}`,
        retryable: true,
      },
    };
  }
  return refusal;
}
/** #3593: publishing a new version of an existing artifact (edit_doc's policy). */
const PUBLISH_EXISTING = { artifact: "publish" } as const;
/** #3593: `id` is this user's create_upload reservation with no artifact yet. */
const ownReservation = async (
  env: Env,
  userId: string,
  id: string,
): Promise<boolean> =>
  (await env.DB.prepare(
    "select 1 from reserved_artifacts r where r.id = ? and r.user_id = ? and not exists (select 1 from artifacts a where a.id = r.id)",
  )
    .bind(id, userId)
    .first()) !== null;
/**
 * #3997 / #5782: defense-in-depth dispatch check for read-only and scoped PATs.
 * Wraps executeToolHandler outside enforceToolPolicy so a restricted token is
 * refused with insufficient_scope before any policy or DB work runs.
 */
function enforceReadOnlyToolScope(
  server: McpServer,
  tokenScope: TokenScope | undefined,
  tokenScopes: readonly PatScope[] | null | undefined,
): void {
  if (tokenScopes == null && tokenScope !== "read") return;
  const d = server as unknown as Dispatch;
  const next = d.executeToolHandler.bind(server);
  d.executeToolHandler = (tool, args, ctx) => {
    const name = Object.entries(d._registeredTools).find(
      ([, v]) => v === tool,
    )?.[0];
    const allowed =
      tokenScopes != null
        ? !!name && patMcpToolAllowed(tokenScopes, name, "main")
        : !!name && READONLY_TOKEN_TOOLS.has(name);
    if (!allowed) {
      return guard(() =>
        Promise.reject(
          new ApiError(
            "insufficient_scope",
            tokenScopes != null
              ? "This token does not have permission for this tool"
              : "This API key is read-only and does not allow this tool",
          ),
        ),
      );
    }
    return next(tool, args, ctx);
  };
}

function enforceToolPolicy(server: McpServer, t: ToolEnv): void {
  const d = server as unknown as Dispatch;
  const run = d.executeToolHandler.bind(server);
  d.executeToolHandler = (tool, args, ctx) => {
    const name = Object.entries(d._registeredTools).find(
      ([, v]) => v === tool,
    )?.[0];
    let p = name === undefined ? undefined : TOOL_POLICY[name];
    // Sharing is free on every payment plan: a plan-capped member's
    // settings-only publish_artifact that changes visibility alone is
    // set_visibility, and takes its policy (patch checks the rest).
    if (
      name === "publish_artifact" &&
      t.caller.kind === "user" &&
      (t.caller.cap === "plan" ||
        planOfMember(t.caller.user)?.lock?.mode === "viewOnly") &&
      isVisibilityOnlyCall(args)
    )
      p = TOOL_POLICY.set_visibility;
    return withAccessCache(async () => {
      try {
        await enforceMcpTool(p, name, args, t.caller, t.env);
      } catch (e) {
        return guard(() => Promise.reject(e));
      }
      const refused = notLinkedRefusal(name, t);
      if (refused) {
        // #3593: an authorization denial wins over the link refusal. Only
        // publish_artifact targets an existing artifact behind an org-level
        // gate; check the target as edit_doc does before refusing, so any
        // inaccessible or unknown id gets one and the same denial. Exceptions,
        // which get the retryable refusal: a visibility-only call (it already
        // passed set_visibility above) and the caller's own outstanding
        // create_upload reservation (no artifact row yet), as the publish
        // service itself accepts.
        const target = (args as { id?: unknown } | undefined)?.id;
        if (
          name === "publish_artifact" &&
          p !== TOOL_POLICY.set_visibility &&
          typeof target === "string" &&
          !(await ownReservation(t.env, t.user.id, target))
        )
          try {
            await enforce(PUBLISH_EXISTING, t.caller, t.env, () => target);
          } catch (e) {
            return guard(() => Promise.reject(e));
          }
        return refused;
      }
      const r = (await withUnlinkedNote(name, t, run(tool, args, ctx))) as
        | CallToolResult
        | undefined;
      return withTextPayload(server, t, ctx, r);
    }).finally(() => t.agent?.[lateVersion]?.settle(null));
  };
}

/**
 * Includes the serialized `structuredContent` JSON in `content[0].text` for
 * clients that ignore `structuredContent`, keeping `structuredContent` intact
 * and leaving `structuredContent`-capable clients (Claude Code, Codex) lean.
 */
function withTextPayload(
  server: McpServer,
  t: ToolEnv,
  ctx: ServerContext,
  r: CallToolResult | undefined,
): CallToolResult | undefined {
  if (
    !r ||
    r.isError ||
    !r.structuredContent ||
    typeof r.structuredContent !== "object" ||
    !needsTextPayload({
      agent: t.agent,
      clientVersion: t.clientVersion,
      clientInfoName: server.server.getClientVersion()?.name,
      headers: ctx?.http?.req?.headers,
      meta: ctx?.mcpReq?._meta,
      protocolVersion: server.server.getNegotiatedProtocolVersion(),
    })
  )
    return r;
  const json = JSON.stringify(r.structuredContent);
  const first = r.content[0];
  if (first?.type === "text") {
    return {
      ...r,
      content: [
        { ...first, text: first.text ? `${first.text}\n${json}` : json },
        ...r.content.slice(1),
      ],
    };
  }
  return {
    ...r,
    content: [{ type: "text" as const, text: json }, ...r.content],
  };
}

/** The writes that carry the unlinked note (#2688, #3290): never a read. */
const NOTE_TOOLS: ReadonlySet<string> = new Set([
  "publish_artifact",
  "restore_version",
  "edit_doc",
  "add_comment",
  "place_ask",
  "artifact_data_set",
  "artifact_data_update",
  "artifact_data_delete",
]);

/**
 * Appends the unlinked note as its own text item to a SUCCESSFUL write by an
 * unlinked agent. It runs after the write and can't fail it: any error here
 * (building the note, reading the agent) leaves the result exactly as it was.
 */
async function withUnlinkedNote(
  name: string | undefined,
  t: ToolEnv,
  result: unknown,
): Promise<unknown> {
  const r = (await result) as CallToolResult | undefined;
  try {
    if (!r || r.isError || !name || !NOTE_TOOLS.has(name)) return r;
    let why = t.agentNow()?.unlinked;
    // No proof sent is silent for a member who never approved a bus machine on
    // this instance; otherwise name the concrete machine/daemon state (#3290).
    if (why === "no_proof") {
      const st = await machineLinkState(t.env, t.user.id);
      if (st === "none") return r;
      if (st === "revoked") why = "revoked";
      else if (st === "pending") why = "daemon_offline";
    }
    const note = unlinkedNote(why);
    if (!note) return r;
    const next = appendNotice(r, note);
    const line = unlinkedLine(why);
    return line &&
      !next.isError &&
      next.structuredContent &&
      typeof next.structuredContent === "object"
      ? {
          ...next,
          structuredContent: { ...next.structuredContent, notLinked: line },
        }
      : next;
  } catch (e) {
    logError("mcp_unlinked_note_failed", e);
    return r;
  }
}
