import { DEFAULT_VISIBILITY, MAX_FILE_BYTES } from "./constants.ts";
import {
  type ArtifactFormat,
  assertFileSizeWithinLimit,
} from "./file-capture.ts";
import { isSameOrigin, validateInstanceUrl } from "./url.ts";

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
  fetchFn?: typeof fetch;
}

/**
 * Pure builder for the publish JSON payload and endpoint.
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

  if (params.existingArtifactId) {
    const body: PublishPayload["body"] = {
      title,
      format: params.format,
      files: params.uploadedFiles,
    };
    if (params.entry) body.entry = params.entry;
    if (params.message) body.message = params.message;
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
  if (params.message) body.message = params.message;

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

async function extractErrorMessage(res: Response): Promise<string> {
  try {
    const json = (await res.json()) as {
      error?: string;
      message?: string;
    };
    if (typeof json.message === "string" && json.message.trim()) {
      return json.message;
    }
    if (typeof json.error === "string" && json.error.trim()) {
      return json.error;
    }
  } catch {
    // Ignore non-JSON body
  }
  return `HTTP ${res.status} ${res.statusText}`.trim();
}

export class OaApiClient {
  readonly origin: string;
  private readonly accessToken: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: OaApiClientOptions) {
    this.origin = validateInstanceUrl(options.instanceUrl);
    if (!options.accessToken?.trim()) {
      throw new Error("Access token is required.");
    }
    this.accessToken = options.accessToken.trim();
    this.fetchFn = options.fetchFn ?? fetch;
  }

  /**
   * Sends an authenticated request strictly to this instance's origin.
   * Refuses to attach the Authorization header if the resolved URL is not same-origin.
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
    return this.fetchFn(targetUrl, { ...init, headers });
  }

  async getMe(): Promise<MeResponse> {
    const res = await this.authedFetch("/api/v1/me", { method: "GET" });
    if (!res.ok) {
      throw new Error(
        `Authentication check failed: ${await extractErrorMessage(res)}`,
      );
    }
    return (await res.json()) as MeResponse;
  }

  /**
   * Lists top-level folders for the compact folder picker.
   * Returns an empty list gracefully if folders are disabled (404) on the instance.
   */
  async listFolders(): Promise<FolderItem[]> {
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
   */
  async putSignedUpload(
    signedUrl: string,
    bytes: Uint8Array,
    contentType: string,
  ): Promise<void> {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const res = await this.fetchFn(signedUrl, {
      method: "PUT",
      headers: { "Content-Type": contentType },
      body: copy,
    });
    if (!res.ok) {
      throw new Error(`File upload failed: ${await extractErrorMessage(res)}`);
    }
  }

  /**
   * Uploads one or more files via signed uploads and publishes either a new
   * private artifact or the next version of an existing artifact.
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
    return (await res.json()) as PublishResult;
  }
}
