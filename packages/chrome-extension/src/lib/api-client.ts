import {
  DEFAULT_CAPTURES_FOLDER_NAME,
  DEFAULT_VISIBILITY,
  MAX_COMMIT_MESSAGE_CHARS,
  MAX_FILE_BYTES,
  OAUTH_CLIENT_NAME,
} from "./constants.ts";
import {
  type ArtifactFormat,
  assertFileSizeWithinLimit,
} from "./file-capture.ts";
import { hasInstanceOriginPermission } from "./permissions.ts";
import type { AuthKind } from "./storage.ts";
import {
  assertInstanceTargetUrl,
  isSameOrigin,
  validateInstanceUrl,
} from "./url.ts";

export interface UploadCreateResponse {
  uploadId: string;
  artifactId: string;
  url: string;
  expiresAt: string;
}

export interface PublishResult {
  id: string;
  version: number;
  url: string;
  title?: string;
}

export interface FolderItem {
  id: string;
  name: string;
  parentId: string | null;
  kind?: "normal" | "sealed";
  depth?: number;
}

export interface MeResponse {
  id: string;
  email: string | null;
  name: string | null;
}

export interface PublishFileInput {
  path: string;
  bytes: Uint8Array;
  contentType: string;
}

export interface PublishRequest {
  title: string;
  format: ArtifactFormat;
  files: PublishFileInput[];
  entry?: string;
  /** Existing artifact ID to publish a new version (v2+) instead of creating new. */
  existingArtifactId?: string;
  /** Folder ID for newly created artifacts (omitted when updating an existing artifact). */
  folderId?: string | null;
  /** Always defaults to "private". */
  visibility?: "private";
  message?: string;
}

export interface PublishPayload {
  endpoint: string;
  body: {
    id?: string;
    title: string;
    format: ArtifactFormat;
    files: Record<string, { uploadId: string }>;
    entry?: string;
    visibility?: "private";
    folderId?: string;
    message?: string;
  };
}

export interface OaApiClientOptions {
  instanceUrl: string;
  accessToken: string;
  /**
   * Authentication mode:
   * - `"oauth"`: OAuth 2.1 bearer token — calls OA's `POST /mcp` JSON-RPC 2.0 endpoint.
   * - `"pat"`: Personal Access Token (`oa_pat_*`) — calls `/api/v1/*` directly.
   * Defaults to `"pat"`.
   */
  authMode?: AuthKind;
  fetchFn?: typeof fetch;
}

/**
 * Caps commit messages at 500 characters to match OA's `PublishInputSchema`.
 */
export function sanitizeCommitMessage(message?: string): string | undefined {
  if (!message) return undefined;
  const trimmed = message.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_COMMIT_MESSAGE_CHARS);
}

/**
 * Pure builder for the REST publish JSON payload and endpoint (PAT mode).
 * - New artifact -> POST `/api/v1/artifacts` with `visibility: "private"` and optional `folderId` + reserved `id`.
 * - New version  -> POST `/api/v1/artifacts/:id/versions` (omits `folderId` since server treats `folderId` as create-only).
 */
export function buildPublishPayload(params: {
  title: string;
  format: ArtifactFormat;
  uploadedFiles: Record<string, { uploadId: string }>;
  entry?: string;
  reservedArtifactId?: string;
  existingArtifactId?: string;
  folderId?: string | null;
  message?: string;
}): PublishPayload {
  const title = params.title.trim().slice(0, 200) || "Untitled Capture";
  const message = sanitizeCommitMessage(params.message);

  if (params.existingArtifactId) {
    const body: PublishPayload["body"] = {
      title,
      format: params.format,
      files: params.uploadedFiles,
    };
    if (params.entry) body.entry = params.entry;
    if (message) body.message = message;
    return {
      endpoint: `/api/v1/artifacts/${encodeURIComponent(params.existingArtifactId)}/versions`,
      body,
    };
  }

  const body: PublishPayload["body"] = {
    title,
    format: params.format,
    files: params.uploadedFiles,
    visibility: DEFAULT_VISIBILITY,
  };
  if (params.reservedArtifactId) body.id = params.reservedArtifactId;
  if (params.entry) body.entry = params.entry;
  if (params.folderId) body.folderId = params.folderId;
  if (message) body.message = message;

  return {
    endpoint: "/api/v1/artifacts",
    body,
  };
}

async function computeSha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

const SECRET_TOKEN_RE =
  /(?:authorization\s*:\s*)?(?:bearer\s+\S+|oa_pat_[A-Za-z0-9._-]+|oa_[A-Za-z0-9._-]{12,})/gi;

export function redactSensitiveText(text: string): string {
  return text.replace(SECRET_TOKEN_RE, "[redacted]");
}

function hostLabel(workspaceUrl?: string): string {
  if (!workspaceUrl) return "";
  try {
    return new URL(workspaceUrl).host;
  } catch {
    return workspaceUrl;
  }
}

/**
 * Formats an error for visible extension UI banners without reflecting untrusted
 * HTTP response bodies or accidental bearer tokens into the DOM.
 */
export function formatUserError(
  err: unknown,
  opts: { workspaceUrl?: string } = {},
): string {
  if (err instanceof OaApiError) {
    const host = hostLabel(opts.workspaceUrl);
    switch (err.kind) {
      case "unauthorized":
        return "Your session expired. Sign in again to keep saving.";
      case "forbidden":
        return "Access denied. Check your workspace permissions and try again.";
      case "payload_too_large":
        return "This content exceeds the workspace upload size limit.";
      case "rate_limited":
        return "Too many requests. Wait a moment and try again.";
      case "server_error":
        return host
          ? `Couldn't reach ${host} (HTTP ${err.status}). Check your connection and try again.`
          : `The workspace returned a server error (HTTP ${err.status}). Try again in a moment.`;
      case "network_error":
        return host
          ? `Couldn't reach ${host}. Check your connection and try again.`
          : redactSensitiveText(err.message);
      case "permission_required":
        return redactSensitiveText(err.message);
      case "unexpected_redirect":
        return "The workspace returned an unexpected redirect. Check the workspace address and try again.";
      case "bad_request":
        return `The workspace rejected this request (HTTP ${err.status}).`;
      default:
        return err.status > 0
          ? `Request failed (HTTP ${err.status}). Try again.`
          : "Request failed. Try again.";
    }
  }
  const raw = err instanceof Error ? err.message : String(err);
  return redactSensitiveText(raw);
}

/**
 * Extracts a human-readable error message from OA's `{ error: { code, message } }`
 * response shape, as well as plain `{ message }` / `{ error: string }` fallbacks.
 */
export async function extractErrorMessage(res: Response): Promise<string> {
  try {
    const json = (await res.json()) as {
      error?: string | { code?: string; message?: string };
      message?: string;
    };
    if (
      json.error &&
      typeof json.error === "object" &&
      typeof json.error.message === "string" &&
      json.error.message.trim()
    ) {
      const msg = redactSensitiveText(json.error.message.trim());
      return json.error.code ? `${json.error.code}: ${msg}` : msg;
    }
    if (typeof json.message === "string" && json.message.trim()) {
      return redactSensitiveText(json.message.trim());
    }
    if (typeof json.error === "string" && json.error.trim()) {
      return redactSensitiveText(json.error.trim());
    }
  } catch {
    // Ignore non-JSON body
  }
  return `HTTP ${res.status} ${res.statusText}`.trim();
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface McpToolCallResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type?: string; text?: string }>;
}

/**
 * Parses a JSON-RPC 2.0 response from either `application/json` or
 * Streamable HTTP `text/event-stream` (`data: {...}`).
 */
async function parseMcpJsonRpcResponse(
  res: Response,
): Promise<JsonRpcResponse> {
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (ct.includes("text/event-stream")) {
    const text = await res.text();
    const lines = text.split(/\r?\n/);
    let lastParsed: JsonRpcResponse | null = null;
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const parsed = JSON.parse(payload) as JsonRpcResponse;
        if (parsed && typeof parsed === "object") {
          lastParsed = parsed;
        }
      } catch {
        // Ignore non-JSON SSE events
      }
    }
    if (!lastParsed) {
      throw new Error("MCP response stream contained no JSON-RPC payload.");
    }
    return lastParsed;
  }

  return (await res.json()) as JsonRpcResponse;
}

export type OaApiErrorKind =
  | "unauthorized"
  | "forbidden"
  | "payload_too_large"
  | "rate_limited"
  | "server_error"
  | "bad_request"
  | "unexpected_redirect"
  | "permission_required"
  | "network_error"
  | "unknown";

export class OaApiError extends Error {
  readonly status: number;
  readonly kind: OaApiErrorKind;
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    opts: {
      status: number;
      kind: OaApiErrorKind;
      retryAfterMs?: number;
      cause?: unknown;
    },
  ) {
    super(
      message,
      opts.cause !== undefined ? { cause: opts.cause } : undefined,
    );
    this.name = "OaApiError";
    this.status = opts.status;
    this.kind = opts.kind;
    if (opts.retryAfterMs !== undefined) {
      this.retryAfterMs = opts.retryAfterMs;
    }
  }
}

export function classifyHttpStatus(status: number): OaApiErrorKind {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 413) return "payload_too_large";
  if (status === 429) return "rate_limited";
  if (status >= 500 && status <= 599) return "server_error";
  if (status >= 400 && status < 500) return "bad_request";
  if (status >= 300 && status < 400) return "unexpected_redirect";
  return "unknown";
}

function parseRetryAfterMs(res: Response): number | undefined {
  const header = res.headers.get("retry-after");
  if (!header) return undefined;
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

async function toApiError(prefix: string, res: Response): Promise<OaApiError> {
  const detail = await extractErrorMessage(res);
  const kind = classifyHttpStatus(res.status);
  const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res) : undefined;
  const label =
    kind === "unauthorized"
      ? `${prefix}: authentication required or token expired (${detail})`
      : kind === "forbidden"
        ? `${prefix}: access denied (${detail})`
        : kind === "payload_too_large"
          ? `${prefix}: capture exceeds server size limit (${detail})`
          : kind === "rate_limited"
            ? `${prefix}: rate limited, please retry shortly (${detail})`
            : kind === "server_error"
              ? `${prefix}: server error (${detail})`
              : `${prefix}: ${detail}`;
  return new OaApiError(label, { status: res.status, kind, retryAfterMs });
}

function isRedirectResponse(res: Response): boolean {
  return (
    res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)
  );
}

/**
 * Translates a Fetch API network `TypeError` into a clear, actionable `OaApiError`
 * distinguishing missing optional host permission from general network errors.
 * Non-`TypeError` errors (such as `AbortError` or programming errors) are returned untouched.
 */
export async function toNetworkError(
  origin: string,
  err: unknown,
): Promise<unknown> {
  if (!(err instanceof TypeError) || /illegal invocation/i.test(err.message)) {
    return err;
  }
  let hasPermission = true;
  try {
    hasPermission = await hasInstanceOriginPermission(origin);
  } catch {
    hasPermission = true;
  }
  if (!hasPermission) {
    return new OaApiError(
      `Access to ${origin} is not granted yet. Allow site access when prompted or in Extension settings.`,
      { status: 0, kind: "permission_required", cause: err },
    );
  }
  return new OaApiError(
    `Couldn't reach ${hostLabel(origin)}. Check your connection and try again.`,
    { status: 0, kind: "network_error", cause: err },
  );
}

export class OaApiClient {
  readonly origin: string;
  readonly authMode: AuthKind;
  private readonly accessToken: string;
  private readonly fetchFn: typeof fetch;
  private rpcId = 0;

  constructor(options: OaApiClientOptions) {
    this.origin = validateInstanceUrl(options.instanceUrl);
    if (!options.accessToken?.trim()) {
      throw new Error("Access token is required.");
    }
    this.accessToken = options.accessToken.trim();
    this.authMode = options.authMode ?? "pat";
    this.fetchFn =
      options.fetchFn ??
      ((input: RequestInfo | URL, init?: RequestInit) =>
        globalThis.fetch(input, init));
  }

  /**
   * Sends an authenticated request strictly to this instance's origin with
   * `redirect: "manual"` so credentials are never leaked across redirects.
   */
  private async authedFetch(
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const targetUrl = new URL(path, this.origin).toString();
    if (!isSameOrigin(this.origin, targetUrl)) {
      throw new Error("Refusing to send credentials to a different origin.");
    }
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${this.accessToken}`);
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    let res: Response;
    try {
      res = await this.fetchFn(targetUrl, {
        ...init,
        credentials: "omit",
        redirect: "manual",
        headers,
      });
    } catch (err) {
      throw await toNetworkError(this.origin, err);
    }
    if (isRedirectResponse(res)) {
      throw new OaApiError(
        `Refusing unexpected redirect (HTTP ${res.status || 302}) on authenticated request.`,
        { status: res.status || 302, kind: "unexpected_redirect" },
      );
    }
    return res;
  }

  /**
   * Sends a JSON-RPC 2.0 request to OA's `POST /mcp` endpoint (OAuth 2.1 mode).
   */
  private async mcpRequest<T = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T> {
    this.rpcId += 1;
    const res = await this.authedFetch("/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.rpcId,
        method,
        ...(params !== undefined ? { params } : {}),
      }),
    });
    if (!res.ok) {
      throw await toApiError(`MCP request "${method}" failed`, res);
    }
    const rpc = await parseMcpJsonRpcResponse(res);
    if (rpc.error) {
      throw new Error(
        rpc.error.message?.trim() || `MCP error ${rpc.error.code ?? "unknown"}`,
      );
    }
    return rpc.result as T;
  }

  /**
   * Invokes an OA MCP tool via `POST /mcp` (`tools/call`) and extracts
   * `structuredContent` (or JSON text fallback).
   */
  private async mcpCallTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown>,
  ): Promise<T> {
    const result = await this.mcpRequest<McpToolCallResult>("tools/call", {
      name,
      arguments: args,
    });
    if (result?.isError) {
      const msg =
        result.content
          ?.map((c) => c.text)
          .filter(Boolean)
          .join(" ")
          .trim() || `MCP tool "${name}" failed.`;
      throw new Error(msg);
    }
    if (
      result?.structuredContent &&
      typeof result.structuredContent === "object"
    ) {
      return result.structuredContent as T;
    }
    const text = result?.content?.[0]?.text;
    if (typeof text === "string") {
      try {
        return JSON.parse(text) as T;
      } catch {
        // Return text wrapper if not JSON
      }
    }
    throw new Error(`MCP tool "${name}" returned no structured result.`);
  }

  /**
   * Verifies credentials:
   * - PAT mode: `GET /api/v1/me` and parses `{ user: { id, email, name } }`.
   * - OAuth mode: `POST /mcp` (`initialize` + `tools/list`).
   */
  async getMe(): Promise<MeResponse> {
    if (this.authMode === "oauth") {
      const init = await this.mcpRequest<{
        serverInfo?: { name?: string; version?: string };
      }>("initialize", {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: OAUTH_CLIENT_NAME, version: "0.1.0" },
      });
      await this.mcpRequest<{ tools?: unknown[] }>("tools/list", {});
      const serverName = init?.serverInfo?.name?.trim() || "Open Artifacts";
      return {
        id: "oauth",
        email: null,
        name: `${serverName} (OAuth)`,
      };
    }

    const res = await this.authedFetch("/api/v1/me", { method: "GET" });
    if (!res.ok) {
      throw await toApiError("Authentication check failed", res);
    }
    const data = (await res.json()) as {
      user?: { id?: string; email?: string | null; name?: string | null };
      id?: string;
      email?: string | null;
      name?: string | null;
    };
    const user = data.user && typeof data.user === "object" ? data.user : data;
    if (!user?.id) {
      throw new Error("Invalid /api/v1/me response: missing user.id.");
    }
    return {
      id: user.id,
      email: user.email ?? null,
      name: user.name ?? null,
    };
  }

  /**
   * Lists folders for the compact folder picker.
   * - PAT mode: calls `GET /api/v1/folders` (returns `[]` on 404 when folders are off).
   * - OAuth mode: OA's MCP server has no top-level `list_folders` tool; `list_artifacts`
   *   only returns `{ folders, items }` when a specific `folderId` is passed
   *   (`the server MCP artifacts tool`). Passing `folderId` lists its child
   *   folders via `list_artifacts`; omitting `folderId` returns `[]` gracefully.
   */
  async listFolders(folderId?: string): Promise<FolderItem[]> {
    if (this.authMode === "oauth") {
      if (!folderId) {
        return [];
      }
      try {
        const data = await this.mcpCallTool<{
          folders?: FolderItem[];
        }>("list_artifacts", { folderId, limit: 100 });
        return Array.isArray(data.folders)
          ? data.folders.filter((f) => f.kind !== "sealed")
          : [];
      } catch {
        return [];
      }
    }

    const collected: FolderItem[] = [];
    const seenIds = new Set<string>();
    let cursor: string | null = null;
    const MAX_PAGES = 10;

    for (let page = 0; page < MAX_PAGES; page += 1) {
      const path = cursor
        ? `/api/v1/folders?limit=100&cursor=${encodeURIComponent(cursor)}`
        : "/api/v1/folders?limit=100";
      const res = await this.authedFetch(path, {
        method: "GET",
      });
      if (res.status === 404) {
        return collected;
      }
      if (!res.ok) {
        throw await toApiError("Failed to load folders", res);
      }
      const data = (await res.json()) as {
        items?: FolderItem[];
        folders?: FolderItem[];
        nextCursor?: string | null;
      };
      const list = Array.isArray(data.items)
        ? data.items
        : Array.isArray(data.folders)
          ? data.folders
          : [];
      for (const folder of list) {
        if (folder.kind === "sealed" || seenIds.has(folder.id)) continue;
        seenIds.add(folder.id);
        collected.push(folder);
      }
      const next =
        typeof data.nextCursor === "string" && data.nextCursor.trim()
          ? data.nextCursor.trim()
          : null;
      if (!next || next === cursor) {
        break;
      }
      cursor = next;
    }

    return collected;
  }

  /**
   * Creates a folder in the user's private My Artifacts space (or inside `parentId`).
   * Matches `MakeFolderInputSchema` on `POST /api/v1/folders`.
   */
  async createFolder(name: string, parentId?: string): Promise<FolderItem> {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error("Folder name is required.");
    }
    const body: { name: string; parentId?: string } = { name: trimmed };
    if (parentId) body.parentId = parentId;

    if (this.authMode === "oauth") {
      return this.mcpCallTool<FolderItem>("create_folder", body);
    }

    const res = await this.authedFetch("/api/v1/folders", {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw await toApiError("Failed to create folder", res);
    }
    const created = (await res.json()) as FolderItem;
    if (!created?.id) {
      throw new Error("Invalid create folder response: missing id.");
    }
    return created;
  }

  /**
   * Resolves an existing top-level folder matching `folderName` (default `"Captures"`),
   * paginating `nextCursor` (bounded) and creating it if absent. On `409 Conflict`
   * (concurrent create race), re-lists once to resolve the winner. Returns `null`
   * when folders are disabled (`404`) or OAuth mode cannot enumerate top-level folders safely.
   */
  async resolveOrCreateCapturesFolder(
    folderName = DEFAULT_CAPTURES_FOLDER_NAME,
  ): Promise<FolderItem | null> {
    if (this.authMode === "oauth") {
      return null;
    }
    const target = folderName.trim().toLowerCase();
    const findExisting = async (): Promise<FolderItem | null | "disabled"> => {
      let cursor: string | null = null;
      const MAX_PAGES = 20;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const query = cursor
          ? `/api/v1/folders?limit=100&cursor=${encodeURIComponent(cursor)}`
          : "/api/v1/folders?limit=100";
        const res = await this.authedFetch(query, { method: "GET" });
        if (res.status === 404) {
          return "disabled";
        }
        if (!res.ok) {
          throw await toApiError("Failed to resolve Captures folder", res);
        }
        const data = (await res.json()) as {
          items?: FolderItem[];
          folders?: FolderItem[];
          nextCursor?: string | null;
        };
        const list = Array.isArray(data.items)
          ? data.items
          : Array.isArray(data.folders)
            ? data.folders
            : [];
        const existing = list.find(
          (f) => f.kind !== "sealed" && f.name.trim().toLowerCase() === target,
        );
        if (existing) {
          return existing;
        }
        const next =
          typeof data.nextCursor === "string" && data.nextCursor.trim()
            ? data.nextCursor.trim()
            : null;
        if (!next || next === cursor) {
          return null;
        }
        cursor = next;
      }
      return null;
    };

    const initial = await findExisting();
    if (initial === "disabled") return null;
    if (initial) return initial;

    try {
      return await this.createFolder(folderName);
    } catch (err) {
      if (err instanceof OaApiError && err.status === 404) {
        return null;
      }
      if (err instanceof OaApiError && err.status === 409) {
        const retried = await findExisting();
        if (retried === "disabled") return null;
        if (retried) return retried;
      }
      throw err;
    }
  }

  /**
   * Saves a capture as a private (`visibility: "private"`) artifact, auto-resolving
   * or creating the `Captures` folder when no explicit `folderId` is supplied.
   */
  async saveCapture(
    req: Omit<PublishRequest, "visibility"> & {
      defaultFolderName?: string;
    },
  ): Promise<PublishResult> {
    let folderId = req.folderId;
    if (!req.existingArtifactId && folderId === undefined) {
      const folder = await this.resolveOrCreateCapturesFolder(
        req.defaultFolderName ?? DEFAULT_CAPTURES_FOLDER_NAME,
      );
      folderId = folder?.id ?? null;
    }
    return this.publishFiles({
      ...req,
      folderId,
      visibility: DEFAULT_VISIBILITY,
    });
  }

  async createUpload(input: {
    artifactId?: string;
    path: string;
    size: number;
    contentType: string;
    sha256?: string;
  }): Promise<UploadCreateResponse> {
    assertFileSizeWithinLimit(input.size, input.path, MAX_FILE_BYTES);
    const body: Record<string, unknown> = {
      path: input.path,
      size: input.size,
      contentType: input.contentType,
    };
    if (input.artifactId) body.artifactId = input.artifactId;
    if (input.sha256) body.sha256 = input.sha256;

    if (this.authMode === "oauth") {
      const created = await this.mcpCallTool<UploadCreateResponse>(
        "create_upload",
        body,
      );
      if (!created?.uploadId || !created?.artifactId || !created?.url) {
        throw new Error(
          "Upload init failed: incomplete MCP create_upload response.",
        );
      }
      return created;
    }

    const res = await this.authedFetch("/api/v1/uploads", {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      throw await toApiError("Upload init failed", res);
    }
    return (await res.json()) as UploadCreateResponse;
  }

  /**
   * Uploads raw bytes to the signed upload URL (no Bearer header sent on signed PUT).
   * Requires `signedUrl` to be `https:` (or localhost dev) and same-origin with
   * the configured OA instance, and disables redirects.
   */
  async putSignedUpload(
    signedUrl: string,
    bytes: Uint8Array,
    contentType: string,
  ): Promise<void> {
    const safeUrl = assertInstanceTargetUrl(
      this.origin,
      signedUrl,
      "signed upload URL",
    );
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    let res: Response;
    try {
      res = await this.fetchFn(safeUrl, {
        method: "PUT",
        credentials: "omit",
        redirect: "manual",
        headers: { "Content-Type": contentType },
        body: copy,
      });
    } catch (err) {
      throw await toNetworkError(this.origin, err);
    }
    if (isRedirectResponse(res)) {
      throw new OaApiError(
        `File upload refused unexpected redirect (HTTP ${res.status || 302}).`,
        { status: res.status || 302, kind: "unexpected_redirect" },
      );
    }
    if (!res.ok) {
      throw await toApiError("File upload failed", res);
    }
  }

  /**
   * Uploads one or more files via signed uploads and publishes either a new
   * private artifact or the next version of an existing artifact.
   * Validates `result.url` is same-origin + safe protocol before returning.
   */
  async publishFiles(req: PublishRequest): Promise<PublishResult> {
    if (req.files.length === 0) {
      throw new Error("At least one file is required to publish.");
    }

    let artifactId = req.existingArtifactId;
    const uploadedFiles: Record<string, { uploadId: string }> = {};

    for (const file of req.files) {
      assertFileSizeWithinLimit(file.bytes.byteLength, file.path);
      const sha256 = await computeSha256Hex(file.bytes);
      const created = await this.createUpload({
        artifactId,
        path: file.path,
        size: file.bytes.byteLength,
        contentType: file.contentType,
        sha256,
      });
      artifactId = created.artifactId;
      await this.putSignedUpload(created.url, file.bytes, file.contentType);
      uploadedFiles[file.path] = { uploadId: created.uploadId };
    }

    let result: PublishResult;
    if (this.authMode === "oauth") {
      const title = req.title.trim().slice(0, 200) || "Untitled Capture";
      const message = sanitizeCommitMessage(req.message);
      const args: Record<string, unknown> = {
        id: req.existingArtifactId ?? artifactId,
        title,
        format: req.format,
        files: uploadedFiles,
      };
      if (req.entry) args.entry = req.entry;
      if (!req.existingArtifactId) {
        args.visibility = DEFAULT_VISIBILITY;
        if (req.folderId) args.folderId = req.folderId;
      }
      if (message) args.message = message;

      result = await this.mcpCallTool<PublishResult>("publish_artifact", args);
    } else {
      const payload = buildPublishPayload({
        title: req.title,
        format: req.format,
        uploadedFiles,
        entry: req.entry,
        reservedArtifactId: req.existingArtifactId ? undefined : artifactId,
        existingArtifactId: req.existingArtifactId,
        folderId: req.folderId,
        message: req.message,
      });

      const res = await this.authedFetch(payload.endpoint, {
        method: "POST",
        body: JSON.stringify(payload.body),
      });
      if (!res.ok) {
        throw await toApiError("Publish failed", res);
      }
      result = (await res.json()) as PublishResult;
    }

    const safeResultUrl = assertInstanceTargetUrl(
      this.origin,
      result.url,
      "artifact URL",
    );
    return { ...result, url: safeResultUrl };
  }
}
