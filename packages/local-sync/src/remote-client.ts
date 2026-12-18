import { createHash } from "node:crypto";
import { MAX_DOC_BYTES } from "@oa/doc-ops";
import { DOC_STATE_HEADERS, LIMITS, R } from "@oa/shared";
import { writeDocUpdate } from "./doc-room.ts";
import {
  classifyLocalPath,
  isConflictCopy,
  LocalSafetyError,
  parseSafeRelativeSegments,
  type SyncFileKind,
} from "./safety.ts";
import {
  isOfflineSyncError,
  OfflineSyncError,
  type RemoteArtifactContent,
  type RemoteArtifactEntry,
  type RemotePublishResult,
  type RemoteSyncClient,
  type RemoteVersionMeta,
  VersionConflictError,
} from "./sync-engine.ts";
import { mergeYjsUpdates } from "./yjs-doc-sync.ts";

export interface HttpRemoteSyncClientOptions {
  readonly getToken: () => string | null | Promise<string | null>;
  readonly allowDevHttp?: boolean;
  /** Defaults to `LIMITS.fileBytes` (25 MB, matching server upload cap). */
  readonly maxFileBytes?: number;
  /** Per-request timeout in ms (defaults to 30_000 ms). */
  readonly requestTimeoutMs?: number;
  readonly fetchFn?: typeof fetch;
  readonly platform?: NodeJS.Platform;
  readonly scheduleTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export const DEFAULT_REMOTE_REQUEST_TIMEOUT_MS = 30_000;
const MAX_VERSION_PAGES = 20;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const TRANSIENT_STATUSES = new Set([408, 429, 502, 503, 504]);
const FATAL_UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

function normalizeOrigin(raw: string, allowDevHttp: boolean): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid instanceOrigin: ${raw}`);
  }
  if (url.username || url.password) {
    throw new Error("instanceOrigin must not contain credentials");
  }
  const isHttps = url.protocol === "https:";
  const isDevLoopback =
    allowDevHttp &&
    url.protocol === "http:" &&
    LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  if (!isHttps && !isDevLoopback) {
    throw new Error(`Disallowed instanceOrigin scheme: ${url.protocol}`);
  }
  if (!url.hostname || url.origin === "null") {
    throw new Error(`Invalid instanceOrigin hostname: ${raw}`);
  }
  return url.origin;
}

function normalizeUploadUrl(
  raw: string,
  instanceOrigin: string,
  allowDevHttp: boolean,
): string {
  let url: URL;
  try {
    url = new URL(raw, instanceOrigin);
  } catch {
    throw new Error("Invalid signed upload URL");
  }
  if (url.username || url.password) {
    throw new Error("Signed upload URL must not include credentials");
  }
  const isHttps = url.protocol === "https:";
  const isSameDevOrigin = allowDevHttp && url.origin === instanceOrigin;
  if (!isHttps && !isSameDevOrigin) {
    throw new Error(`Disallowed signed upload URL scheme: ${url.protocol}`);
  }
  return url.href;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function mapFormatToRemote(
  kind: SyncFileKind,
): "markdown" | "html" | "pdf" | "image" | "code" {
  switch (kind) {
    case "doc":
      // Pre-existing static Markdown pages cannot change format in place.
      return "markdown";
    case "html":
      return "html";
    case "pdf":
      return "pdf";
    case "image":
      return "image";
    case "docx":
    case "text":
      return "code";
  }
}

function mapRemoteFormatToKind(
  format: unknown,
  relPath: string | null,
): SyncFileKind | null {
  if (relPath !== null) {
    const classified = classifyLocalPath(relPath);
    if (classified.allowed) return classified.kind;
  }
  if (format === "doc" || format === "markdown") return "doc";
  if (format === "html") return "html";
  if (format === "pdf") return "pdf";
  if (format === "image") return "image";
  if (format === "code") return "text";
  return null;
}

function isBinaryKind(kind: SyncFileKind): boolean {
  return kind === "pdf" || kind === "docx" || kind === "image";
}

function tryDecodeStrictUtf8(bytes: Uint8Array): string | null {
  try {
    return FATAL_UTF8_DECODER.decode(bytes);
  } catch {
    return null;
  }
}

function contentTypeForKind(kind: SyncFileKind, relPath: string): string {
  const lower = relPath.toLowerCase();
  if (kind === "doc") return "text/markdown; charset=utf-8";
  if (kind === "html") return "text/html; charset=utf-8";
  if (kind === "pdf") return "application/pdf";
  if (kind === "docx") {
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  }
  if (kind === "image") {
    if (lower.endsWith(".png")) return "image/png";
    if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
    if (lower.endsWith(".webp")) return "image/webp";
    if (lower.endsWith(".gif")) return "image/gif";
    if (lower.endsWith(".svg")) return "image/svg+xml";
    return "application/octet-stream";
  }
  return "text/plain; charset=utf-8";
}

function artifactTitle(relPath: string): string {
  const name = relPath.split("/").at(-1) ?? relPath;
  return name.replace(/\.(md|markdown)$/i, "").trim() || name;
}

function safeRemoteRelPath(
  raw: unknown,
  platform?: NodeJS.Platform,
): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const segments = parseSafeRelativeSegments(trimmed, { platform });
  if (!segments) return null;
  const normalized = segments.join("/");
  const classified = classifyLocalPath(normalized, { platform });
  if (!classified.allowed) return null;
  return normalized;
}

async function readResponseBytesBounded(
  res: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const clHeader = res.headers.get("content-length");
  if (clHeader !== null) {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      throw new LocalSafetyError(
        "oversized",
        `Remote file (${cl} bytes) exceeds limit (${maxBytes} bytes)`,
      );
    }
  }
  const ab = await res.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    throw new LocalSafetyError(
      "oversized",
      `Remote file (${ab.byteLength} bytes) exceeds limit (${maxBytes} bytes)`,
    );
  }
  return new Uint8Array(ab);
}

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  const err = new Error(
    typeof reason === "string" && reason ? reason : "The operation was aborted",
  );
  err.name = "AbortError";
  return err;
}

function isRedirectFetchError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return /redirect/i.test(err.message);
}

/**
 * Production HTTPS REST adapter implementing `RemoteSyncClient` against the real
 * Open Artifacts server schemas (`ArtifactSummarySchema`, `VersionInfoSchema`,
 * `UploadCreatedSchema`, `R.artifacts`, `R.versions`, `R.versionFile`, `R.uploads`).
 */
export function createHttpRemoteSyncClient(
  opts: HttpRemoteSyncClientOptions,
): RemoteSyncClient {
  const allowDevHttp = opts.allowDevHttp ?? false;
  const maxFileBytes = opts.maxFileBytes ?? LIMITS.fileBytes;
  const requestTimeoutMs =
    opts.requestTimeoutMs ?? DEFAULT_REMOTE_REQUEST_TIMEOUT_MS;
  const doFetch = opts.fetchFn ?? fetch;
  const scheduleTimer = opts.scheduleTimer ?? setTimeout;
  const clearTimer =
    opts.clearTimer ??
    ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

  async function requireAuthHeaders(
    extra: Record<string, string> = {},
  ): Promise<Record<string, string>> {
    const token = (await opts.getToken())?.trim();
    if (!token) {
      throw new Error("Missing Open Artifacts authentication token");
    }
    return {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      ...extra,
    };
  }

  async function fetchChecked(
    url: string,
    init: RequestInit,
  ): Promise<Response> {
    const callerSignal = init.signal;
    if (callerSignal?.aborted) {
      throw makeAbortError(callerSignal.reason);
    }

    const timeoutController = new AbortController();
    let timedOut = false;
    const timeoutHandle = scheduleTimer(() => {
      timedOut = true;
      timeoutController.abort("timeout");
    }, requestTimeoutMs);

    const combinedSignal = callerSignal
      ? AbortSignal.any([callerSignal, timeoutController.signal])
      : timeoutController.signal;

    let res: Response;
    try {
      res = await doFetch(url, {
        ...init,
        signal: combinedSignal,
        redirect: "error",
      });
    } catch (err) {
      if (callerSignal?.aborted) {
        throw makeAbortError(callerSignal.reason);
      }
      if (timedOut) {
        throw new OfflineSyncError("Remote request timed out", 408);
      }
      if (isRedirectFetchError(err)) {
        throw new Error(
          err instanceof Error
            ? `Refused unexpected HTTP redirect: ${err.message}`
            : "Refused unexpected HTTP redirect",
        );
      }
      if (isOfflineSyncError(err)) {
        throw new OfflineSyncError(
          err instanceof Error ? err.message : "Network request failed",
        );
      }
      throw err instanceof Error ? err : new Error(String(err));
    } finally {
      clearTimer(timeoutHandle);
    }

    if (TRANSIENT_STATUSES.has(res.status)) {
      throw new OfflineSyncError(
        `Server temporarily unavailable (${res.status})`,
        res.status,
      );
    }
    return res;
  }

  async function resolveVersionInfo(optsIn: {
    origin: string;
    artifactId: string;
    version?: number;
    signal?: AbortSignal;
  }): Promise<RemoteVersionMeta> {
    const headers = await requireAuthHeaders();
    let before: number | undefined;

    for (let page = 0; page < MAX_VERSION_PAGES; page += 1) {
      const url = new URL(R.versions(optsIn.artifactId, before), optsIn.origin)
        .href;
      const res = await fetchChecked(url, {
        method: "GET",
        headers,
        signal: optsIn.signal,
      });
      if (!res.ok) {
        throw new Error(
          `Failed to load remote artifact versions (${res.status})`,
        );
      }
      const list = (await res.json()) as Array<Record<string, unknown>>;
      if (!Array.isArray(list) || list.length === 0) {
        break;
      }

      const match =
        optsIn.version !== undefined
          ? list.find((v) => v.version === optsIn.version)
          : list[0];

      if (match) {
        const resolvedVersion =
          typeof match.version === "number" ? match.version : 1;
        const entry =
          typeof match.entry === "string" && match.entry.trim()
            ? match.entry.trim()
            : null;
        if (!entry) {
          throw new Error(
            `Remote artifact ${optsIn.artifactId} v${resolvedVersion} omitted entry path`,
          );
        }
        const contentHash =
          typeof match.contentHash === "string" && match.contentHash.length > 0
            ? match.contentHash
            : null;
        return {
          version: resolvedVersion,
          entry,
          contentHash,
        };
      }

      if (optsIn.version === undefined) break;
      const last = list[list.length - 1];
      const oldestVersion =
        typeof last?.version === "number" ? last.version : 0;
      if (oldestVersion <= 1 || oldestVersion <= optsIn.version) break;
      before = oldestVersion;
    }

    throw new Error(
      `Remote artifact ${optsIn.artifactId} version ${optsIn.version ?? "latest"} not found`,
    );
  }

  async function mutate(
    origin: string,
    path: string,
    method: string,
    signal?: AbortSignal,
    body?: object,
  ) {
    return fetchChecked(
      new URL(path, normalizeOrigin(origin, allowDevHttp)).href,
      {
        method,
        signal,
        headers: await requireAuthHeaders({
          "Content-Type": "application/json",
        }),
        body: body && JSON.stringify(body),
      },
    );
  }

  return {
    async createRemoteFolder({ instanceOrigin, name, signal }) {
      // A name collision is never permission to adopt an existing folder.
      for (let n = 1; n <= 100; n++) {
        const suffix = n === 1 ? "" : ` (${n})`;
        const candidate =
          [...name].slice(0, 120 - suffix.length).join("") + suffix;
        const res = await mutate(instanceOrigin, R.folders, "POST", signal, {
          name: candidate,
        });
        if (
          res.status === 409 &&
          ((await res.json()) as { error?: { code?: string } }).error?.code ===
            "folder_name_taken"
        )
          continue;
        if (!res.ok)
          throw new Error(`Could not create workspace folder (${res.status})`);
        const { id } = (await res.json()) as { id?: string };
        if (!id?.trim()) throw new Error("Missing workspace folder id");
        return id;
      }
      throw new Error("Choose another workspace folder name");
    },
    async renameRemoteFile({ instanceOrigin, artifactId, relPath, signal }) {
      const res = await mutate(
        instanceOrigin,
        R.artifact(artifactId),
        "PATCH",
        signal,
        { title: artifactTitle(relPath) },
      );
      if (!res.ok) throw new Error(`Could not rename the page (${res.status})`);
    },
    async restoreRemoteFile({ instanceOrigin, artifactId, signal }) {
      const res = await mutate(
        instanceOrigin,
        R.restoreDeleted(artifactId),
        "POST",
        signal,
      );
      if (!res.ok)
        throw new Error(`Could not restore the page (${res.status})`);
    },
    async listRemoteFiles({
      instanceOrigin,
      remoteFolderId,
      signal,
    }): Promise<readonly RemoteArtifactEntry[]> {
      const origin = normalizeOrigin(instanceOrigin, allowDevHttp);
      if (!remoteFolderId?.trim())
        throw new Error("Choose a workspace folder first");
      const headers = await requireAuthHeaders();
      const out: RemoteArtifactEntry[] = [];
      let cursor: string | null = null;
      const seen = new Set<string>();
      for (;;) {
        const url = new URL(R.artifacts, origin);
        url.searchParams.set("limit", "100");
        url.searchParams.set("folderId", remoteFolderId);
        if (cursor) url.searchParams.set("cursor", cursor);

        const res = await fetchChecked(url.href, {
          method: "GET",
          headers,
          signal,
        });
        if (!res.ok) {
          throw new Error(`Failed to list remote artifacts (${res.status})`);
        }
        const body = (await res.json()) as {
          items?: Array<Record<string, unknown>>;
          nextCursor?: string | null;
        };
        if (!Array.isArray(body.items))
          throw new Error("Invalid workspace folder listing");
        const items = body.items;
        for (const item of items) {
          const id = typeof item.id === "string" ? item.id : null;
          if (
            !id ||
            typeof item.title !== "string" ||
            (item.folder &&
              (item.folder as { id?: string }).id !== remoteFolderId)
          )
            throw new Error("Invalid workspace folder entry");
          const title = item.title;
          const doc = item.format === "doc" || item.format === "markdown";
          const relPath = safeRemoteRelPath(
            doc && !/\.(md|markdown)$/i.test(title) ? `${title}.md` : title,
            opts.platform,
          );
          const kind = mapRemoteFormatToKind(item.format, relPath);
          if (!kind && relPath !== null) continue;
          const version =
            typeof item.currentVersion === "number" ? item.currentVersion : 1;
          const remoteFormat =
            typeof item.format === "string" ? item.format : undefined;
          out.push({
            artifactId: id,
            owned: item.access === "owner",
            relPath,
            format: kind ?? "text",
            remoteFormat,
            version,
            contentHash: null,
            deleted: item.deletedAt != null ? true : undefined,
          });
        }

        if (body.nextCursor === null) break;
        if (
          typeof body.nextCursor !== "string" ||
          !body.nextCursor ||
          seen.has(body.nextCursor)
        ) {
          throw new Error("Invalid cursor in workspace folder listing");
        }
        seen.add(body.nextCursor);
        cursor = body.nextCursor;
      }
      return out;
    },

    async fetchLiveDoc({ instanceOrigin, artifactId, signal }) {
      const origin = normalizeOrigin(instanceOrigin, allowDevHttp);
      const res = await fetchChecked(
        new URL(R.docState(artifactId), origin).href,
        {
          method: "GET",
          signal,
          headers: await requireAuthHeaders({
            Accept: "application/octet-stream",
          }),
        },
      );
      if (!res.ok) throw new Error(`Could not read live Doc (${res.status})`);
      const version = Number(res.headers.get(DOC_STATE_HEADERS.version));
      if (!Number.isSafeInteger(version) || version < 1)
        throw new Error("Missing live Doc version");
      const state = await readResponseBytesBounded(res, MAX_DOC_BYTES);
      if (!state.length) throw new Error("Missing live Doc state");
      const bytes = Buffer.from(mergeYjsUpdates([state]).markdown);
      if (bytes.length > Math.min(maxFileBytes, MAX_DOC_BYTES))
        throw new LocalSafetyError("oversized", "Doc exceeds local sync limit");
      return {
        artifactId,
        version,
        bytes,
        contentHash: sha256Hex(bytes),
        yjsUpdate: state,
      };
    },
    async fetchRemoteVersionMeta({
      instanceOrigin,
      artifactId,
      version,
      signal,
    }): Promise<RemoteVersionMeta> {
      const origin = normalizeOrigin(instanceOrigin, allowDevHttp);
      return resolveVersionInfo({ origin, artifactId, version, signal });
    },

    async fetchRemoteContent({
      instanceOrigin,
      artifactId,
      version,
      signal,
    }): Promise<RemoteArtifactContent> {
      const origin = normalizeOrigin(instanceOrigin, allowDevHttp);
      const info = await resolveVersionInfo({
        origin,
        artifactId,
        version,
        signal,
      });

      const fileRes = await fetchChecked(
        new URL(R.versionFile(artifactId, info.version, info.entry), origin)
          .href,
        {
          method: "GET",
          headers: await requireAuthHeaders({ Accept: "*/*" }),
          signal,
        },
      );
      if (!fileRes.ok) {
        throw new Error(
          `Failed to download remote artifact file (${fileRes.status})`,
        );
      }
      const bytes = await readResponseBytesBounded(fileRes, maxFileBytes);
      return {
        artifactId,
        version: info.version,
        contentHash: sha256Hex(bytes),
        bytes,
      };
    },

    async publishFile({
      requireLiveDoc,
      instanceOrigin,
      remoteFolderId,
      artifactId,
      relPath,
      format,
      remoteFormat: existingRemoteFormat,
      yjsUpdate,
      bytes,
      expectedVersion,
      signal,
    }): Promise<RemotePublishResult> {
      const origin = normalizeOrigin(instanceOrigin, allowDevHttp);
      if (bytes.byteLength > maxFileBytes) {
        throw new LocalSafetyError(
          "oversized",
          `File ${relPath} (${bytes.byteLength} bytes) exceeds limit (${maxFileBytes} bytes)`,
        );
      }

      if (!remoteFolderId?.trim())
        throw new Error("Choose a workspace folder first");
      if (isConflictCopy(relPath))
        throw new Error("Conflict copies stay on this computer");
      const isUpdate = artifactId !== null;
      if (artifactId && existingRemoteFormat === "doc") {
        if (!yjsUpdate?.length || format !== "doc")
          throw new Error("WebSocket Yjs sync needs a Doc update");
        const { state, version } = await writeDocUpdate({
          origin,
          artifactId,
          authorization: (await requireAuthHeaders()).Authorization,
          update: yjsUpdate,
          signal,
          timeoutMs: requestTimeoutMs,
          saveVersion: async () => {
            const save = await mutate(
              origin,
              R.docSaveVersion(artifactId),
              "POST",
              signal,
              {},
            );
            if (!save.ok)
              throw new Error(`Could not save Doc version (${save.status})`);
            const { version } = (await save.json()) as { version: number };
            return version;
          },
        });
        const markdown = mergeYjsUpdates([state]).markdown;
        return {
          artifactId,
          version,
          contentHash: sha256Hex(Buffer.from(markdown)),
          yjsState: state,
        };
      }

      const headers = await requireAuthHeaders({
        "Content-Type": "application/json",
      });
      const remoteFormat = mapFormatToRemote(format);
      const strictUtf8 = isBinaryKind(format)
        ? null
        : tryDecodeStrictUtf8(bytes);
      if (!isUpdate && format === "doc") {
        if (strictUtf8 === null) throw new Error("Markdown must be UTF-8");
        if (bytes.length > MAX_DOC_BYTES)
          throw new LocalSafetyError(
            "oversized",
            "Doc exceeds local sync limit",
          );
        // Docs accept inline content only. Seed larger files through the
        // room once the engine has durably bound the new id.
        const seed = bytes.length > LIMITS.inlineBytes ? "" : strictUtf8;
        const res = await mutate(origin, R.artifacts, "POST", signal, {
          title: artifactTitle(relPath),
          visibility: "private",
          folderId: remoteFolderId,
          format: "doc",
          content: seed,
        });
        if (res.ok) {
          const { id, version } = (await res.json()) as {
            id: string;
            version: number;
          };
          if (!id) throw new Error("Missing live Doc id");
          return {
            artifactId: id,
            version,
            contentHash: sha256Hex(Buffer.from(seed)),
            liveDoc: true,
          };
        }
        // Only explicit creation restrictions permit a static Markdown retry.
        // An ambiguous failure could otherwise create a duplicate artifact.
        const refusal =
          res.status === 400
            ? ((await res.json().catch(() => null)) as {
                error?: { code?: unknown };
              } | null)
            : null;
        const code = refusal?.error?.code;
        if (
          requireLiveDoc ||
          (code !== "docs_unavailable" && code !== "docs_need_paid")
        )
          throw new Error(`Could not create live Doc (${res.status})`);
      }
      const useUpload =
        isBinaryKind(format) ||
        strictUtf8 === null ||
        bytes.byteLength > LIMITS.inlineBytes;

      // Existing versions are addressed by their bound id. The server
      // rejects folderId on updates, and including title would undo web edits.
      const metadata = isUpdate
        ? expectedVersion === null
          ? {}
          : { expectedVersion }
        : {
            title: artifactTitle(relPath),
            visibility: "private",
            folderId: remoteFolderId,
          };
      let payload: Record<string, unknown>;
      let reservedArtifactId: string | null = null;

      if (useUpload) {
        const entryName =
          relPath.split("/")[relPath.split("/").length - 1] ?? "file";
        const uploadRes = await fetchChecked(new URL(R.uploads, origin).href, {
          method: "POST",
          headers,
          signal,
          body: JSON.stringify({
            ...(isUpdate ? { artifactId } : {}),
            path: entryName,
            contentType: contentTypeForKind(format, relPath),
            size: bytes.byteLength,
            sha256: sha256Hex(bytes),
          }),
        });
        if (!uploadRes.ok) {
          throw new Error(
            `Failed to reserve remote upload (${uploadRes.status})`,
          );
        }
        const upload = (await uploadRes.json()) as {
          uploadId: string;
          artifactId?: string;
          url: string;
        };
        const putUrl = normalizeUploadUrl(upload.url, origin, allowDevHttp);
        const putRes = await fetchChecked(putUrl, {
          method: "PUT",
          headers: {
            "Content-Type": contentTypeForKind(format, relPath),
          },
          body: new Uint8Array(bytes),
          signal,
        });
        if (!putRes.ok) {
          throw new Error(`Failed to PUT remote upload (${putRes.status})`);
        }
        if (!isUpdate && upload.artifactId) {
          reservedArtifactId = upload.artifactId;
        }
        payload = {
          ...(reservedArtifactId ? { id: reservedArtifactId } : {}),
          ...metadata,
          format: remoteFormat,
          entry: entryName,
          files: { [entryName]: { uploadId: upload.uploadId } },
        };
      } else {
        payload = {
          ...metadata,
          format: remoteFormat,
          content: strictUtf8,
        };
      }

      // Creating with a reserved upload ID MUST hit POST R.artifacts with `id`;
      // ONLY existing artifacts hit POST R.versions(artifactId).
      const publishPath = isUpdate ? R.versions(artifactId) : R.artifacts;
      const pubRes = await fetchChecked(new URL(publishPath, origin).href, {
        method: "POST",
        headers,
        signal,
        body: JSON.stringify(payload),
      });

      if (pubRes.status === 409) {
        let currentVersion: number | null = null;
        try {
          const errBody = (await pubRes.json()) as {
            error?: { details?: { currentVersion?: unknown } };
            details?: { currentVersion?: unknown };
            currentVersion?: unknown;
          };
          const candidate =
            errBody.error?.details?.currentVersion ??
            errBody.details?.currentVersion ??
            errBody.currentVersion;
          if (
            typeof candidate === "number" &&
            Number.isInteger(candidate) &&
            candidate > 0
          ) {
            currentVersion = candidate;
          }
        } catch {
          // Ignore non-JSON 409 response body.
        }
        throw new VersionConflictError(currentVersion);
      }

      if (!pubRes.ok) {
        throw new Error(`Failed to publish remote artifact (${pubRes.status})`);
      }

      const published = (await pubRes.json()) as {
        id?: string;
        version?: number;
      };
      const finalId = published.id ?? artifactId ?? reservedArtifactId;
      if (!finalId) {
        throw new Error("Remote publish response omitted artifact id");
      }
      return {
        artifactId: finalId,
        version: typeof published.version === "number" ? published.version : 1,
        contentHash: sha256Hex(bytes),
      };
    },

    async archiveRemoteFile({
      instanceOrigin,
      artifactId,
      signal,
    }): Promise<void> {
      const origin = normalizeOrigin(instanceOrigin, allowDevHttp);
      const headers = await requireAuthHeaders();
      const res = await fetchChecked(
        new URL(R.artifact(artifactId), origin).href,
        {
          method: "DELETE",
          headers,
          signal,
        },
      );
      if (res.status === 404 || res.ok) return;
      throw new Error(`Failed to archive remote artifact (${res.status})`);
    },
  };
}
