import { OaApiClient, type PublishResult } from "./lib/api-client.ts";
import { CONTEXT_MENU_IDS } from "./lib/constants.ts";
import { sanitizeHtmlDocument } from "./lib/dom-sanitizer.ts";
import {
  assertFileSizeWithinLimit,
  deriveFilename,
  detectRawFileType,
} from "./lib/file-capture.ts";
import { refreshAccessToken, signInWithOAuth } from "./lib/oauth.ts";
import { renderSelectionHtml } from "./lib/selection-template.ts";
import {
  getActiveInstance,
  getLastFolderId,
  getUrlArtifactMapping,
  type InstanceConfig,
  listInstances,
  setUrlArtifactMapping,
  updateInstanceAuth,
} from "./lib/storage.ts";

export type BackgroundMessage =
  | {
      type: "CAPTURE_ACTIVE_TAB";
      folderId?: string | null;
      publishAsNew?: boolean;
    }
  | {
      type: "START_OAUTH";
      instanceId: string;
    };

export interface BackgroundResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: string;
}

const TOKEN_REFRESH_MARGIN_MS = 60_000;

async function getValidClient(instance: InstanceConfig): Promise<OaApiClient> {
  if (!instance.auth?.accessToken) {
    throw new Error(
      "Not signed in to this instance. Open Extension Options to sign in.",
    );
  }

  let auth = instance.auth;
  if (
    auth.kind === "oauth" &&
    auth.refreshToken &&
    typeof auth.expiresAt === "number" &&
    Date.now() >= auth.expiresAt - TOKEN_REFRESH_MARGIN_MS
  ) {
    auth = await refreshAccessToken({
      instanceUrl: instance.url,
      refreshToken: auth.refreshToken,
    });
    await updateInstanceAuth(instance.id, auth);
  }

  return new OaApiClient({
    instanceUrl: instance.url,
    accessToken: auth.accessToken,
  });
}

async function openInNextTab(
  url: string,
  sourceTab?: chrome.tabs.Tab,
): Promise<void> {
  const createProps: { url: string; index?: number; active: boolean } = {
    url,
    active: true,
  };
  if (typeof sourceTab?.index === "number") {
    createProps.index = sourceTab.index + 1;
  }
  await chrome.tabs.create(createProps);
}

/**
 * Captures the active tab:
 * - If the tab is a PDF, image, Markdown, or CSV file, uploads raw bytes directly (up to 25 MB).
 * - Otherwise captures and strictly sanitizes the HTML document.
 * - Uses `normalizedUrl -> artifactId` to publish as v2+ by default unless `publishAsNew` is true.
 * - Opens the published private artifact in the next tab.
 */
async function captureTab(
  tab: chrome.tabs.Tab,
  options: { folderId?: string | null; publishAsNew?: boolean } = {},
): Promise<PublishResult> {
  const instance = await getActiveInstance();
  if (!instance) {
    throw new Error(
      "No Open Artifacts instance configured. Open Extension Options to add one.",
    );
  }
  const client = await getValidClient(instance);

  const tabUrl = tab.url;
  if (
    !tabUrl ||
    (!tabUrl.startsWith("http://") && !tabUrl.startsWith("https://"))
  ) {
    throw new Error("Only http:// and https:// tabs can be captured.");
  }

  const existingMapping = options.publishAsNew
    ? null
    : await getUrlArtifactMapping(instance.url, tabUrl);
  const existingArtifactId = existingMapping?.artifactId;
  const folderId =
    options.folderId !== undefined
      ? options.folderId
      : await getLastFolderId(instance.url);

  // Fetch the tab resource to check content-type and capture bytes/HTML
  const res = await fetch(tabUrl, { credentials: "include" });
  if (!res.ok) {
    throw new Error(`Could not fetch tab content (HTTP ${res.status}).`);
  }
  const contentTypeHeader = res.headers.get("content-type");
  const detectedRaw = detectRawFileType(tabUrl, contentTypeHeader);

  let result: PublishResult;
  const pageTitle = (tab.title ?? "").trim() || tabUrl;

  if (detectedRaw) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    assertFileSizeWithinLimit(
      bytes.byteLength,
      deriveFilename(tabUrl, detectedRaw.extension),
    );
    const filename = deriveFilename(tabUrl, detectedRaw.extension);
    result = await client.publishFiles({
      title: pageTitle,
      format: detectedRaw.format,
      entry: filename,
      files: [
        {
          path: filename,
          bytes,
          contentType: detectedRaw.contentType,
        },
      ],
      existingArtifactId,
      folderId: existingArtifactId ? undefined : folderId,
      message: existingArtifactId
        ? `Updated from ${tabUrl}`
        : `Captured from ${tabUrl}`,
    });
  } else {
    const rawHtml = await res.text();
    const sanitizedHtml = sanitizeHtmlDocument(rawHtml);
    const bytes = new TextEncoder().encode(sanitizedHtml);
    assertFileSizeWithinLimit(bytes.byteLength, "Captured page");
    result = await client.publishFiles({
      title: pageTitle,
      format: "html",
      entry: "index.html",
      files: [
        {
          path: "index.html",
          bytes,
          contentType: "text/html; charset=utf-8",
        },
      ],
      existingArtifactId,
      folderId: existingArtifactId ? undefined : folderId,
      message: existingArtifactId
        ? `Updated from ${tabUrl}`
        : `Captured from ${tabUrl}`,
    });
  }

  await setUrlArtifactMapping(instance.url, tabUrl, {
    artifactId: result.id,
    lastVersion: result.version,
    title: result.title ?? pageTitle,
    url: result.url,
    updatedAt: new Date().toISOString(),
  });

  await openInNextTab(result.url, tab);
  return result;
}

async function captureSelection(
  selectionText: string,
  pageUrl: string | undefined,
  tab?: chrome.tabs.Tab,
): Promise<PublishResult> {
  const instance = await getActiveInstance();
  if (!instance) {
    throw new Error(
      "No Open Artifacts instance configured. Open Extension Options to add one.",
    );
  }
  const client = await getValidClient(instance);
  const folderId = await getLastFolderId(instance.url);

  const pageTitle = (tab?.title ?? "").trim() || "Captured Selection";
  const html = renderSelectionHtml({
    selectionText,
    pageTitle,
    sourceUrl: pageUrl ?? tab?.url,
  });
  const bytes = new TextEncoder().encode(html);

  const result = await client.publishFiles({
    title: `${pageTitle} (Selection)`.slice(0, 200),
    format: "html",
    entry: "index.html",
    files: [
      {
        path: "index.html",
        bytes,
        contentType: "text/html; charset=utf-8",
      },
    ],
    folderId,
    message: pageUrl ? `Selection from ${pageUrl}` : "Captured selection",
  });

  await openInNextTab(result.url, tab);
  return result;
}

function registerContextMenus(): void {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: CONTEXT_MENU_IDS.captureSelection,
      title: "Publish selection to Open Artifacts",
      contexts: ["selection"],
    });
    chrome.contextMenus.create({
      id: CONTEXT_MENU_IDS.capturePage,
      title: "Publish page to Open Artifacts",
      contexts: ["page"],
    });
    chrome.contextMenus.create({
      id: CONTEXT_MENU_IDS.publishLocalFolder,
      title: "Publish local folder…",
      contexts: ["page", "action"],
    });
  });
}

chrome.runtime.onInstalled.addListener(() => {
  registerContextMenus();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === CONTEXT_MENU_IDS.publishLocalFolder) {
    void openInNextTab(chrome.runtime.getURL("folder-picker.html"), tab);
    return;
  }

  if (info.menuItemId === CONTEXT_MENU_IDS.captureSelection) {
    if (info.selectionText) {
      void captureSelection(info.selectionText, info.pageUrl, tab).catch(
        (err: unknown) => {
          console.error(
            "[Open Artifacts] Selection capture failed:",
            err instanceof Error ? err.message : String(err),
          );
        },
      );
    }
    return;
  }

  if (info.menuItemId === CONTEXT_MENU_IDS.capturePage && tab) {
    void captureTab(tab).catch((err: unknown) => {
      console.error(
        "[Open Artifacts] Page capture failed:",
        err instanceof Error ? err.message : String(err),
      );
    });
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const msg = message as BackgroundMessage | undefined;
  if (!msg || typeof msg !== "object" || !("type" in msg)) {
    return undefined;
  }

  if (msg.type === "CAPTURE_ACTIVE_TAB") {
    void (async () => {
      try {
        const [tab] = await chrome.tabs.query({
          active: true,
          currentWindow: true,
        });
        if (!tab) {
          throw new Error("No active tab found.");
        }
        const data = await captureTab(tab, {
          folderId: msg.folderId,
          publishAsNew: msg.publishAsNew,
        });
        sendResponse({
          ok: true,
          data,
        } satisfies BackgroundResponse<PublishResult>);
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        } satisfies BackgroundResponse);
      }
    })();
    return true;
  }

  if (msg.type === "START_OAUTH") {
    void (async () => {
      try {
        const instances = await listInstances();
        const target = instances.find((i) => i.id === msg.instanceId);
        if (!target) {
          throw new Error("Instance not found.");
        }
        const auth = await signInWithOAuth(target.url);
        await updateInstanceAuth(target.id, auth);
        sendResponse({ ok: true } satisfies BackgroundResponse);
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        } satisfies BackgroundResponse);
      }
    })();
    return true;
  }

  return undefined;
});
