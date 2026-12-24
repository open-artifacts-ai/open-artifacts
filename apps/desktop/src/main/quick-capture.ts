import { createHash } from "node:crypto";
import {
  buildQuickCaptureMarkdown,
  normalizeQuickCaptureImage,
  QUICK_CAPTURE_FOLDER_NAME,
  type QuickCapturePayload,
} from "@oa/desktop-core";
import { R } from "@oa/shared";
import { artifactUrl } from "./desktop-feed.ts";

export interface SaveQuickCaptureInput {
  readonly origin: string | null;
  readonly token: string | null;
  readonly payload: QuickCapturePayload;
  readonly fetchFn?: typeof fetch;
  readonly capturedAt?: string;
}

export interface SaveQuickCaptureResult {
  readonly id: string;
  readonly version: number;
  readonly url: string;
  readonly title: string;
  readonly folderId: string | null;
  readonly visibility: "private";
}

interface FolderRecord {
  id?: unknown;
  name?: unknown;
  kind?: unknown;
}

function classifyCaptureHttpError(status: number, context: string): Error {
  if (status === 401) {
    return new Error(`${context}: sign in again (HTTP 401).`);
  }
  if (status === 403) {
    return new Error(`${context}: permission denied (HTTP 403).`);
  }
  if (status === 413) {
    return new Error(
      `${context}: capture exceeds server size limit (HTTP 413).`,
    );
  }
  if (status === 429) {
    return new Error(
      `${context}: rate limited, please retry shortly (HTTP 429).`,
    );
  }
  if (status >= 500) {
    return new Error(`${context}: server error (HTTP ${status}).`);
  }
  return new Error(`${context}: HTTP ${status}.`);
}

function isSameOriginUrl(origin: string, candidate: string): boolean {
  try {
    return new URL(origin).origin === new URL(candidate).origin;
  } catch {
    return false;
  }
}

async function resolveOrCreateCapturesFolder(
  origin: string,
  token: string,
  fetchFn: typeof fetch,
  folderName: string = QUICK_CAPTURE_FOLDER_NAME,
): Promise<string | null> {
  const listRes = await fetchFn(
    new URL(`${R.folders}?limit=100`, origin).href,
    {
      method: "GET",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(15_000),
    },
  );
  if (listRes.status === 404) {
    return null;
  }
  if (!listRes.ok) {
    throw classifyCaptureHttpError(listRes.status, "Could not list folders");
  }
  const body = (await listRes.json()) as {
    items?: FolderRecord[];
    folders?: FolderRecord[];
  };
  const folders = Array.isArray(body.items)
    ? body.items
    : Array.isArray(body.folders)
      ? body.folders
      : [];
  const target = folderName.trim().toLowerCase();
  const match = folders.find(
    (f) =>
      f.kind !== "sealed" &&
      typeof f.id === "string" &&
      typeof f.name === "string" &&
      f.name.trim().toLowerCase() === target,
  );
  if (match && typeof match.id === "string") {
    return match.id;
  }

  const createRes = await fetchFn(new URL(R.folders, origin).href, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ name: folderName }),
    signal: AbortSignal.timeout(15_000),
  });
  if (createRes.status === 404) {
    return null;
  }
  if (!createRes.ok) {
    throw classifyCaptureHttpError(
      createRes.status,
      "Could not create Captures folder",
    );
  }
  const created = (await createRes.json()) as FolderRecord;
  return typeof created.id === "string" ? created.id : null;
}

/**
 * Saves a Desktop quick capture into the active signed-in workspace as a
 * private (`visibility: "private"`) artifact inside `Captures` (unless an
 * explicit `folderId` is supplied). Fails closed when signed out.
 */
export async function saveQuickCapture(
  input: SaveQuickCaptureInput,
): Promise<SaveQuickCaptureResult> {
  const origin = input.origin?.replace(/\/$/, "");
  const token = input.token?.trim();
  if (!origin || !token) {
    throw new Error("Sign in to save a quick capture.");
  }
  const fetchFn = input.fetchFn ?? fetch;
  const capturedAt = input.capturedAt ?? new Date().toISOString();

  const folderId =
    input.payload.folderId !== undefined
      ? input.payload.folderId
      : await resolveOrCreateCapturesFolder(
          origin,
          token,
          fetchFn,
          QUICK_CAPTURE_FOLDER_NAME,
        );

  if (input.payload.kind === "image") {
    const bytes = normalizeQuickCaptureImage(input.payload.imageDataUrl);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const stamp = capturedAt
      .replace(/[:.]/g, "-")
      .replace(/[^0-9A-Za-z-]/g, "")
      .slice(0, 19);
    const filename = `capture-${stamp || "screenshot"}.png`;
    const title = (input.payload.title?.trim() || "Quick Screenshot").slice(
      0,
      200,
    );

    const initRes = await fetchFn(new URL(R.uploads, origin).href, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        path: filename,
        size: bytes.byteLength,
        contentType: "image/png",
        sha256,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!initRes.ok) {
      throw classifyCaptureHttpError(
        initRes.status,
        "Could not start screenshot upload",
      );
    }
    const createdUpload = (await initRes.json()) as {
      uploadId?: unknown;
      artifactId?: unknown;
      url?: unknown;
    };
    if (
      typeof createdUpload.uploadId !== "string" ||
      typeof createdUpload.artifactId !== "string" ||
      typeof createdUpload.url !== "string" ||
      !isSameOriginUrl(origin, createdUpload.url)
    ) {
      throw new Error("Invalid upload reservation response.");
    }

    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const putRes = await fetchFn(createdUpload.url, {
      method: "PUT",
      redirect: "error",
      headers: { "Content-Type": "image/png" },
      body: copy,
      signal: AbortSignal.timeout(30_000),
    });
    if (!putRes.ok) {
      throw classifyCaptureHttpError(
        putRes.status,
        "Could not upload screenshot",
      );
    }

    const body: Record<string, unknown> = {
      id: createdUpload.artifactId,
      title,
      format: "image",
      entry: filename,
      files: { [filename]: { uploadId: createdUpload.uploadId } },
      visibility: "private",
      message: "Quick capture screenshot",
    };
    if (folderId) body.folderId = folderId;

    const commitRes = await fetchFn(new URL(R.artifacts, origin).href, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!commitRes.ok) {
      throw classifyCaptureHttpError(
        commitRes.status,
        "Could not save screenshot",
      );
    }
    const saved = (await commitRes.json()) as {
      id?: unknown;
      version?: unknown;
      url?: unknown;
      title?: unknown;
    };
    const id = typeof saved.id === "string" ? saved.id : null;
    const safeUrl =
      id &&
      artifactUrl(
        origin,
        id,
        typeof saved.url === "string" ? saved.url : undefined,
      );
    if (!id || !safeUrl) {
      throw new Error("Invalid saved capture response.");
    }
    return {
      id,
      version: typeof saved.version === "number" ? saved.version : 1,
      url: safeUrl,
      title: typeof saved.title === "string" ? saved.title : title,
      folderId: folderId ?? null,
      visibility: "private",
    };
  }

  const formatted = buildQuickCaptureMarkdown(input.payload, capturedAt);
  const body: Record<string, unknown> = {
    title: formatted.title,
    format: "markdown",
    content: formatted.markdown,
    visibility: "private",
    message: `Quick capture (${input.payload.kind})`,
  };
  if (folderId) body.folderId = folderId;

  const response = await fetchFn(new URL(R.artifacts, origin).href, {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw classifyCaptureHttpError(response.status, "Could not save capture");
  }
  const saved = (await response.json()) as {
    id?: unknown;
    version?: unknown;
    url?: unknown;
    title?: unknown;
  };
  const id = typeof saved.id === "string" ? saved.id : null;
  const safeUrl =
    id &&
    artifactUrl(
      origin,
      id,
      typeof saved.url === "string" ? saved.url : undefined,
    );
  if (!id || !safeUrl) {
    throw new Error("Invalid saved capture response.");
  }
  return {
    id,
    version: typeof saved.version === "number" ? saved.version : 1,
    url: safeUrl,
    title: typeof saved.title === "string" ? saved.title : formatted.title,
    folderId: folderId ?? null,
    visibility: "private",
  };
}
