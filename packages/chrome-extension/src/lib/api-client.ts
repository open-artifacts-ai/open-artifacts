import {
  DEFAULT_VISIBILITY,
  MAX_COMMIT_MESSAGE_CHARS,
  MAX_FILE_BYTES,
  OAUTH_CLIENT_NAME,
} from "./constants.ts";
import {
  type ArtifactFormat,
  assertFileSizeWithinLimit,
} from "./file-capture.ts";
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
      return json.error.code
        ? `${json.error.code}: ${json.error.message.trim()}`
        : json.error.message.trim();
    }
    if (typeof json.message === "string" && json.message.trim()) {
      return json.message.trim();
    }
    if (typeof json.error === "string" && json.error.trim()) {
      return json.error.trim();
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

function isRedirectResponse(res: Response): boolean {
  return (
    res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)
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
    this.fetchFn = options.fetchFn ?? fetch;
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
    const res = await this.fetchFn(targetUrl, {
      ...init,
      redirect: "manual",
      headers,
    });
    if (isRedirectResponse(res)) {
      throw new Error(
        `Refusing unexpected redirect (HTTP ${res.status || 302}) on authenticated request.`,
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
      throw new Error(
        `MCP request "${method}" failed: ${await extractErrorMessage(res)}`,
      );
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
      throw new Error(
        `Authentication check failed: ${await extractErrorMessage(res)}`,
      );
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
   * Lists top-level folders for the compact folder picker.
   * Returns an empty list gracefully if folders are disabled on the instance.
   */
  async listFolders(): Promise<FolderItem[]> {
    if (this.authMode === "oauth") {
      try {
        const data = await this.mcpCallTool<{
          items?: FolderItem[];
          folders?: FolderItem[];
        }>("list_folders", { limit: 100 });
        const list = Array.isArray(data.folders)
          ? data.folders
          : Array.isArray(data.items)
            ? data.items
            : [];
        return list.filter((f) => f.kind !== "sealed");
      } catch {
        // Fallback: try list_artifacts which returns folders when listing a folder, or return []
        try {
          const data = await this.mcpCallTool<{
            folders?: FolderItem[];
          }>("list_artifacts", { scope: "mine", limit: 100 });
          return Array.isArray(data.folders)
            ? data.folders.filter((f) => f.kind !== "sealed")
            : [];
        } catch {
          return [];
        }
      }
    }

    const res = await this.authedFetch("/api/v1/folders?limit=100", {
      method: "GET",
    });
    if (res.status === 404) {
      return [];
    }
    if (!res.ok) {
      throw new Error(
        `Failed to load folders: ${await extractErrorMessage(res)}`,
      );
    }
    const data = (await res.json()) as {
      items?: FolderItem[];
      folders?: FolderItem[];
    };
    const list = Array.isArray(data.items)
      ? data.items
      : Array.isArray(data.folders)
        ? data.folders
        : [];
    return list.filter((f) => f.kind !== "sealed");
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
      throw new Error(`Upload init failed: ${await extractErrorMessage(res)}`);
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
    const res = await this.fetchFn(safeUrl, {
      method: "PUT",
      redirect: "manual",
      headers: { "Content-Type": contentType },
      body: copy,
    });
    if (isRedirectResponse(res)) {
      throw new Error(
        `File upload refused unexpected redirect (HTTP ${res.status || 302}).`,
      );
    }
    if (!res.ok) {
      throw new Error(`File upload failed: ${await extractErrorMessage(res)}`);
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
        throw new Error(`Publish failed: ${await extractErrorMessage(res)}`);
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
