import type {
  MarkdownClipPayload,
  TabCapturePayload,
} from "./capture-content.ts";
import {
  OaApiError,
  type PublishResult,
  sanitizeCommitMessage,
} from "./lib/api-client.ts";
import { getValidAuthClient } from "./lib/auth-client.ts";
import {
  CONTEXT_MENU_IDS,
  DEFAULT_CAPTURES_FOLDER_NAME,
  MAX_FILE_BYTES,
} from "./lib/constants.ts";
import { sanitizeHtmlDocument } from "./lib/dom-sanitizer.ts";
import {
  assertFileSizeWithinLimit,
  deriveFilename,
  detectRawFileType,
  readResponseBytesCapped,
} from "./lib/file-capture.ts";
import {
  clipHtmlToMarkdown,
  clipSelectionToMarkdown,
} from "./lib/markdown-clipper.ts";
import { signInWithOAuth } from "./lib/oauth.ts";
import { normalizeScreenshotPayload } from "./lib/screenshot-capture.ts";
import { renderSelectionHtml } from "./lib/selection-template.ts";
import {
  clearLastCaptureError,
  getActiveInstance,
  getLastFolderId,
  getUrlArtifactMapping,
  listInstances,
  normalizeStoredFolderId,
  resolveDefaultCaptureFolderId,
  setLastCaptureError,
  setUrlArtifactMapping,
  updateInstanceAuth,
} from "./lib/storage.ts";
import { assertInstanceTargetUrl } from "./lib/url.ts";

export { normalizeStoredFolderId, resolveDefaultCaptureFolderId };

export type BackgroundMessage =
  | {
      type: "CAPTURE_ACTIVE_TAB";
      folderId?: string | null;
      publishAsNew?: boolean;
    }
  | {
      type: "CLIP_MARKDOWN";
      folderId?: string | null;
      selectionOnly?: boolean;
      note?: string;
      publishAsNew?: boolean;
    }
  | {
      type: "CAPTURE_SCREENSHOT";
      folderId?: string | null;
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

function setActionErrorBadge(hasError: boolean): void {
  if (!hasError) {
    void clearLastCaptureError().catch(() => {});
  }
  if (typeof chrome === "undefined" || !chrome.action?.setBadgeText) return;
  try {
    void chrome.action.setBadgeText({ text: hasError ? "!" : "" });
    if (hasError && chrome.action.setBadgeBackgroundColor) {
      void chrome.action.setBadgeBackgroundColor({ color: "#a43d22" });
    }
  } catch {
    // Ignore badge API errors in restricted contexts
  }
}

export function reportContextMenuCaptureError(
  context: "Selection" | "Page",
  err: unknown,
): void {
  const message = err instanceof Error ? err.message : String(err);
  void setLastCaptureError(message).catch(() => {});
  setActionErrorBadge(true);
  console.error(`[Open Artifacts] ${context} capture failed:`, message);
}

async function saveCaptureOrExplain404<T>(
  existingArtifactId: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (err) {
    if (existingArtifactId && err instanceof OaApiError && err.status === 404) {
      throw new Error(
        "Previously captured page was deleted or is no longer accessible. Check 'Publish as new' to save a new copy.",
      );
    }
    throw err;
  }
}

/**
 * Executes `capture-content.js` inside the active tab via `chrome.scripting.executeScript`
 * (using the `activeTab` grant) so `captureDomDocument` runs against the live rendered DOM
 * with a real `Document` and `DOMParser`. Returns `null` if script injection is unavailable
 * (e.g., Chrome's built-in PDF viewer).
 */
async function captureLiveTabViaScripting(
  tabId: number,
): Promise<TabCapturePayload | null> {
  if (typeof chrome === "undefined" || !chrome.scripting?.executeScript) {
    return null;
  }
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["capture-content.js"],
    });
    const results = await chrome.scripting.executeScript<
      Promise<TabCapturePayload | null>
    >({
      target: { tabId },
      func: () => {
        const fn = (
          globalThis as typeof globalThis & {
            __oaCaptureTabPage?: () => Promise<TabCapturePayload>;
          }
        ).__oaCaptureTabPage;
        return fn ? fn() : Promise.resolve(null);
      },
    });
    return (await results[0]?.result) ?? null;
  } catch {
    return null;
  }
}

/**
 * Fetches a raw-file tab's bytes from inside the active tab via
 * `chrome.scripting.executeScript` (activeTab grant, same-origin) so sites
 * without CORS headers still succeed. Returns `null` if script injection is
 * unavailable (e.g., Chrome's built-in PDF viewer).
 */
async function fetchRawTabViaScripting(
  tabId: number,
  tabUrl: string,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; contentType: string | null } | null> {
  if (typeof chrome === "undefined" || !chrome.scripting?.executeScript) {
    return null;
  }
  try {
    const results = await chrome.scripting.executeScript<
      Promise<{ base64: string; contentType: string | null } | null>,
      [string, number]
    >({
      target: { tabId },
      args: [tabUrl, maxBytes],
      func: async (url: string, cap: number) => {
        const res = await fetch(url, { credentials: "include" });
        if (!res.ok) return null;
        const cl = res.headers.get("content-length");
        if (cl) {
          const parsed = Number.parseInt(cl, 10);
          if (Number.isFinite(parsed) && parsed > cap) {
            throw new Error(
              `File exceeds the ${Math.round(cap / (1024 * 1024))} MB limit.`,
            );
          }
        }
        const reader = res.body?.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            total += value.byteLength;
            if (total > cap) {
              await reader.cancel().catch(() => {});
              throw new Error(
                `File exceeds the ${Math.round(cap / (1024 * 1024))} MB limit.`,
              );
            }
            chunks.push(value);
          }
        } else {
          const buf = new Uint8Array(await res.arrayBuffer());
          if (buf.byteLength > cap) {
            throw new Error(
              `File exceeds the ${Math.round(cap / (1024 * 1024))} MB limit.`,
            );
          }
          chunks.push(buf);
          total = buf.byteLength;
        }
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        let binary = "";
        const chunkSize = 0x8000;
        for (let i = 0; i < merged.length; i += chunkSize) {
          binary += String.fromCharCode(...merged.subarray(i, i + chunkSize));
        }
        return {
          base64: btoa(binary),
          contentType: res.headers.get("content-type"),
        };
      },
    });
    const payload = await results[0]?.result;
    if (!payload) return null;
    const bin = atob(payload.base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return { bytes, contentType: payload.contentType };
  } catch (err) {
    if (err instanceof Error && err.message.includes("MB limit")) {
      throw err;
    }
    return null;
  }
}

/**
 * Captures the active tab:
 * - For web pages, runs `captureDomDocument` inside the live tab via `chrome.scripting.executeScript`
 *   so the live rendered DOM is captured and DOM-sanitized without CORS issues.
 * - For direct-file tabs (PDF, image, Markdown, CSV), stream-fetches with a strict 25 MB cap.
 * - Uses `normalizedUrl -> artifactId` to publish as v2+ by default unless `publishAsNew` is true.
 * - Validates `result.url` is same-origin + safe protocol before opening in the next tab.
 */
async function captureTab(
  tab: chrome.tabs.Tab,
  options: { folderId?: string | null; publishAsNew?: boolean } = {},
): Promise<PublishResult> {
  const instance = await getActiveInstance();
  if (!instance) {
    throw new Error(
      "No Open Artifacts workspace configured. Open Extension settings to add one.",
    );
  }
  const client = await getValidAuthClient(instance);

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
      : resolveDefaultCaptureFolderId(await getLastFolderId(instance.url));

  let result: PublishResult;
  let pageTitle = (tab.title ?? "").trim() || tabUrl;
  const commitMessage = sanitizeCommitMessage(
    existingArtifactId ? `Updated from ${tabUrl}` : `Captured from ${tabUrl}`,
  );

  // If the URL doesn't obviously point to a raw file, try capturing the live rendered DOM first
  const urlRawHint = detectRawFileType(tabUrl);
  let scriptedCapture: TabCapturePayload | null = null;
  if (!urlRawHint && typeof tab.id === "number") {
    scriptedCapture = await captureLiveTabViaScripting(tab.id);
  }

  if (scriptedCapture && scriptedCapture.kind === "html") {
    pageTitle = scriptedCapture.title.trim() || pageTitle;
    const bytes = new TextEncoder().encode(scriptedCapture.html);
    assertFileSizeWithinLimit(bytes.byteLength, "Captured page");
    result = await saveCaptureOrExplain404(existingArtifactId, () =>
      client.saveCapture({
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
        defaultFolderName: DEFAULT_CAPTURES_FOLDER_NAME,
        message: commitMessage,
      }),
    );
  } else {
    // Direct raw-file tab (PDF/image/MD/CSV) or fallback when scripting is unavailable.
    // Try activeTab-compatible same-origin fetch inside the tab first; fall back to
    // service-worker fetch (e.g. for Chrome's built-in PDF viewer).
    let rawBytes: Uint8Array;
    let contentTypeHeader: string | null =
      scriptedCapture?.kind === "raw" ? scriptedCapture.contentType : null;

    const scriptedRaw =
      typeof tab.id === "number"
        ? await fetchRawTabViaScripting(tab.id, tabUrl, MAX_FILE_BYTES)
        : null;

    if (scriptedRaw) {
      rawBytes = scriptedRaw.bytes;
      contentTypeHeader = scriptedRaw.contentType ?? contentTypeHeader;
    } else {
      let res: Response;
      try {
        res = await fetch(tabUrl, { credentials: "include" });
      } catch {
        throw new Error(
          "Could not read this raw file tab (blocked by site permissions or CORS). Download the file and use 'Publish local folder...' instead.",
        );
      }
      if (!res.ok) {
        throw new Error(`Could not fetch tab content (HTTP ${res.status}).`);
      }
      contentTypeHeader = res.headers.get("content-type") ?? contentTypeHeader;
      rawBytes = await readResponseBytesCapped(
        res,
        MAX_FILE_BYTES,
        "Captured page",
      );
    }

    const detectedRaw = detectRawFileType(tabUrl, contentTypeHeader);

    if (detectedRaw) {
      const filename = deriveFilename(tabUrl, detectedRaw.extension);
      assertFileSizeWithinLimit(rawBytes.byteLength, filename);
      result = await saveCaptureOrExplain404(existingArtifactId, () =>
        client.saveCapture({
          title: pageTitle,
          format: detectedRaw.format,
          entry: filename,
          files: [
            {
              path: filename,
              bytes: rawBytes,
              contentType: detectedRaw.contentType,
            },
          ],
          existingArtifactId,
          folderId: existingArtifactId ? undefined : folderId,
          defaultFolderName: DEFAULT_CAPTURES_FOLDER_NAME,
          message: commitMessage,
        }),
      );
    } else {
      const rawHtml = new TextDecoder().decode(rawBytes);
      const sanitizedHtml = sanitizeHtmlDocument(rawHtml);
      const bytes = new TextEncoder().encode(sanitizedHtml);
      assertFileSizeWithinLimit(bytes.byteLength, "Captured page");
      result = await saveCaptureOrExplain404(existingArtifactId, () =>
        client.saveCapture({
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
          defaultFolderName: DEFAULT_CAPTURES_FOLDER_NAME,
          message: commitMessage,
        }),
      );
    }
  }

  const safeResultUrl = assertInstanceTargetUrl(
    instance.url,
    result.url,
    "artifact URL",
  );

  await setUrlArtifactMapping(instance.url, tabUrl, {
    artifactId: result.id,
    lastVersion: result.version,
    title: result.title ?? pageTitle,
    url: safeResultUrl,
    updatedAt: new Date().toISOString(),
  });

  await openInNextTab(safeResultUrl, tab);
  setActionErrorBadge(false);
  return { ...result, url: safeResultUrl };
}

async function captureSelection(
  selectionText: string,
  pageUrl: string | undefined,
  tab?: chrome.tabs.Tab,
): Promise<PublishResult> {
  const instance = await getActiveInstance();
  if (!instance) {
    throw new Error(
      "No Open Artifacts workspace configured. Open Extension settings to add one.",
    );
  }
  const client = await getValidAuthClient(instance);
  const folderId = resolveDefaultCaptureFolderId(
    await getLastFolderId(instance.url),
  );

  const pageTitle = (tab?.title ?? "").trim() || "Captured Selection";
  const html = renderSelectionHtml({
    selectionText,
    pageTitle,
    sourceUrl: pageUrl ?? tab?.url,
  });
  const bytes = new TextEncoder().encode(html);

  const result = await client.saveCapture({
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
    defaultFolderName: DEFAULT_CAPTURES_FOLDER_NAME,
    message: sanitizeCommitMessage(
      pageUrl ? `Selection from ${pageUrl}` : "Captured selection",
    ),
  });

  const safeResultUrl = assertInstanceTargetUrl(
    instance.url,
    result.url,
    "artifact URL",
  );
  await openInNextTab(safeResultUrl, tab);
  setActionErrorBadge(false);
  return { ...result, url: safeResultUrl };
}

export function registerContextMenus(): void {
  if (typeof chrome === "undefined" || !chrome.contextMenus) return;
  const ignoreLastError = () => {
    void chrome.runtime?.lastError;
  };
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime?.lastError;
    chrome.contextMenus.create(
      {
        id: CONTEXT_MENU_IDS.captureSelection,
        title: "Save selection to Open Artifacts",
        contexts: ["selection"],
      },
      ignoreLastError,
    );
    chrome.contextMenus.create(
      {
        id: CONTEXT_MENU_IDS.capturePage,
        title: "Save page to Open Artifacts",
        contexts: ["page"],
      },
      ignoreLastError,
    );
    chrome.contextMenus.create(
      {
        id: CONTEXT_MENU_IDS.publishLocalFolder,
        title: "Publish local folder...",
        contexts: ["page", "action"],
      },
      ignoreLastError,
    );
  });
}

if (typeof chrome !== "undefined" && chrome.runtime?.onInstalled) {
  chrome.runtime.onInstalled.addListener(() => {
    registerContextMenus();
  });
}

if (typeof chrome !== "undefined" && chrome.runtime?.onStartup) {
  chrome.runtime.onStartup.addListener(() => {
    registerContextMenus();
  });
}

if (typeof chrome !== "undefined" && chrome.contextMenus?.onClicked) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === CONTEXT_MENU_IDS.publishLocalFolder) {
      void openInNextTab(chrome.runtime.getURL("folder-picker.html"), tab);
      return;
    }

    if (info.menuItemId === CONTEXT_MENU_IDS.captureSelection) {
      if (info.selectionText) {
        void captureSelection(info.selectionText, info.pageUrl, tab).catch(
          (err: unknown) => {
            reportContextMenuCaptureError("Selection", err);
          },
        );
      }
      return;
    }

    if (info.menuItemId === CONTEXT_MENU_IDS.capturePage && tab) {
      void captureTab(tab).catch((err: unknown) => {
        reportContextMenuCaptureError("Page", err);
      });
    }
  });
}

export async function clipTabAsMarkdown(
  tab: chrome.tabs.Tab,
  options: {
    folderId?: string | null;
    selectionOnly?: boolean;
    note?: string;
    publishAsNew?: boolean;
  } = {},
): Promise<PublishResult> {
  const instance = await getActiveInstance();
  if (!instance) {
    throw new Error(
      "No Open Artifacts workspace configured. Open Extension settings to add one.",
    );
  }
  const client = await getValidAuthClient(instance);
  const tabUrl = tab.url;
  if (
    !tabUrl ||
    (!tabUrl.startsWith("http://") && !tabUrl.startsWith("https://"))
  ) {
    throw new Error("Only http:// and https:// tabs can be clipped.");
  }

  let clipPayload: MarkdownClipPayload | null = null;
  if (typeof tab.id === "number" && chrome.scripting?.executeScript) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["capture-content.js"],
      });
      const results = await chrome.scripting.executeScript<
        MarkdownClipPayload | null,
        [{ selectionOnly?: boolean }]
      >({
        target: { tabId: tab.id },
        args: [{ selectionOnly: options.selectionOnly }],
        func: (opts: { selectionOnly?: boolean }) => {
          const fn = (
            globalThis as typeof globalThis & {
              __oaClipTabMarkdown?: (arg?: {
                selectionOnly?: boolean;
              }) => MarkdownClipPayload;
            }
          ).__oaClipTabMarkdown;
          return fn ? fn(opts) : null;
        },
      });
      clipPayload = results[0]?.result ?? null;
    } catch {
      clipPayload = null;
    }
  }

  if (!clipPayload) {
    const rawHint = !options.selectionOnly ? detectRawFileType(tabUrl) : null;
    if (rawHint) {
      const scriptedRaw =
        typeof tab.id === "number"
          ? await fetchRawTabViaScripting(tab.id, tabUrl, MAX_FILE_BYTES)
          : null;
      let rawBytes: Uint8Array;
      let contentTypeHeader: string | null = scriptedRaw?.contentType ?? null;
      if (scriptedRaw) {
        rawBytes = scriptedRaw.bytes;
      } else {
        let res: Response;
        try {
          res = await fetch(tabUrl, { credentials: "include" });
        } catch {
          throw new Error(
            "Could not read this raw file tab (blocked by site permissions or CORS).",
          );
        }
        if (!res.ok) {
          throw new Error(`Could not fetch tab content (HTTP ${res.status}).`);
        }
        contentTypeHeader = res.headers.get("content-type");
        rawBytes = await readResponseBytesCapped(
          res,
          MAX_FILE_BYTES,
          "Captured file",
        );
      }
      const detected = detectRawFileType(tabUrl, contentTypeHeader) ?? rawHint;
      const filename = deriveFilename(tabUrl, detected.extension);
      assertFileSizeWithinLimit(rawBytes.byteLength, filename);
      const existingMapping = options.publishAsNew
        ? null
        : await getUrlArtifactMapping(instance.url, tabUrl);
      const existingArtifactId = existingMapping?.artifactId;
      const pageTitle = (tab.title ?? "").trim() || filename;
      let result: PublishResult;
      try {
        result = await client.saveCapture({
          title: pageTitle,
          format: detected.format,
          entry: filename,
          files: [
            {
              path: filename,
              bytes: rawBytes,
              contentType: detected.contentType,
            },
          ],
          existingArtifactId,
          folderId: existingArtifactId ? undefined : options.folderId,
          defaultFolderName: DEFAULT_CAPTURES_FOLDER_NAME,
          message: sanitizeCommitMessage(
            existingArtifactId
              ? `Updated from ${tabUrl}`
              : `Captured from ${tabUrl}`,
          ),
        });
      } catch (err) {
        if (
          existingArtifactId &&
          err instanceof OaApiError &&
          err.status === 404
        ) {
          throw new Error(
            "Previously captured page was deleted or is no longer accessible. Check 'Publish as new' to save a new copy.",
          );
        }
        throw err;
      }
      const safeResultUrl = assertInstanceTargetUrl(
        instance.url,
        result.url,
        "artifact URL",
      );
      await setUrlArtifactMapping(instance.url, tabUrl, {
        artifactId: result.id,
        lastVersion: result.version,
        title: result.title ?? pageTitle,
        url: safeResultUrl,
        updatedAt: new Date().toISOString(),
      });
      return { ...result, url: safeResultUrl };
    }
    throw new Error("Could not read rendered content from this tab.");
  }

  if (options.selectionOnly && !clipPayload.selectionText.trim()) {
    throw new Error("Select text on the page before clipping a selection.");
  }

  const clipped =
    clipPayload.mode === "selection" && !clipPayload.html.trim()
      ? clipSelectionToMarkdown(clipPayload.selectionText, {
          sourceUrl: tabUrl,
          pageTitle: clipPayload.title || tab.title,
          note: options.note,
          capturedAt: clipPayload.capturedAt,
        })
      : clipHtmlToMarkdown(clipPayload.html, {
          sourceUrl: tabUrl,
          pageTitle: clipPayload.title || tab.title,
          selectionText: clipPayload.selectionText || undefined,
          note: options.note,
          capturedAt: clipPayload.capturedAt,
          mode: clipPayload.mode,
        });

  const existingMapping =
    options.publishAsNew || clipped.mode === "selection"
      ? null
      : await getUrlArtifactMapping(instance.url, tabUrl);
  const existingArtifactId = existingMapping?.artifactId;
  const bytes = new TextEncoder().encode(clipped.markdown);

  let result: PublishResult;
  try {
    result = await client.saveCapture({
      title: clipped.title,
      format: "markdown",
      entry: "capture.md",
      files: [
        {
          path: "capture.md",
          bytes,
          contentType: "text/markdown; charset=utf-8",
        },
      ],
      existingArtifactId,
      folderId: existingArtifactId ? undefined : options.folderId,
      defaultFolderName: DEFAULT_CAPTURES_FOLDER_NAME,
      message: sanitizeCommitMessage(
        existingArtifactId
          ? `Updated clip from ${clipped.sourceUrl ?? tabUrl}`
          : `Clipped from ${clipped.sourceUrl ?? tabUrl}`,
      ),
    });
  } catch (err) {
    if (existingArtifactId && err instanceof OaApiError && err.status === 404) {
      throw new Error(
        "Previously captured page was deleted or is no longer accessible. Check 'Publish as new' to save a new copy.",
      );
    }
    throw err;
  }

  const safeResultUrl = assertInstanceTargetUrl(
    instance.url,
    result.url,
    "artifact URL",
  );
  if (clipped.mode !== "selection") {
    await setUrlArtifactMapping(instance.url, tabUrl, {
      artifactId: result.id,
      lastVersion: result.version,
      title: result.title ?? clipped.title,
      url: safeResultUrl,
      updatedAt: clipped.capturedAt,
    });
  }
  setActionErrorBadge(false);
  return { ...result, url: safeResultUrl };
}

async function captureVisibleScreenshot(
  tab: chrome.tabs.Tab,
  options: { folderId?: string | null } = {},
): Promise<PublishResult> {
  const instance = await getActiveInstance();
  if (!instance) {
    throw new Error(
      "No Open Artifacts workspace configured. Open Extension settings to add one.",
    );
  }
  const client = await getValidAuthClient(instance);
  const tabUrl = tab.url;
  if (
    !tabUrl ||
    (!tabUrl.startsWith("http://") && !tabUrl.startsWith("https://"))
  ) {
    throw new Error("Only http:// and https:// tabs can be captured.");
  }
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
    format: "png",
  });
  const normalized = normalizeScreenshotPayload({
    dataUrl,
    sourceUrl: tabUrl,
    pageTitle: tab.title,
  });
  const result = await client.saveCapture({
    title: normalized.title,
    format: "image",
    entry: normalized.filename,
    files: [
      {
        path: normalized.filename,
        bytes: normalized.bytes,
        contentType: normalized.contentType,
      },
    ],
    folderId: options.folderId,
    defaultFolderName: DEFAULT_CAPTURES_FOLDER_NAME,
    message: sanitizeCommitMessage(
      `Screenshot from ${normalized.sourceUrl ?? tabUrl}`,
    ),
  });
  const safeResultUrl = assertInstanceTargetUrl(
    instance.url,
    result.url,
    "artifact URL",
  );
  setActionErrorBadge(false);
  return { ...result, url: safeResultUrl };
}

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_NOTE_CHARS = 2000;

/**
 * Verifies a `chrome.runtime.onMessage` sender originates strictly from an
 * extension page (popup or extension tab such as `options.html` with
 * `open_in_tab: true`) belonging to this extension ID, never from a content
 * script or a web tab / external extension.
 */
export function isTrustedExtensionSender(
  sender: chrome.runtime.MessageSender | undefined,
  runtimeId: string,
  extensionBaseUrl: string,
): boolean {
  if (!sender || typeof sender !== "object") return false;
  if (!runtimeId || sender.id !== runtimeId) return false;
  if (typeof sender.url !== "string" || !extensionBaseUrl) return false;
  if (!sender.url.startsWith(extensionBaseUrl)) return false;
  if (sender.tab !== undefined) {
    if (
      typeof sender.tab.url !== "string" ||
      !sender.tab.url.startsWith(extensionBaseUrl)
    ) {
      return false;
    }
  }
  return true;
}

function validateOptionalFolderId(
  value: unknown,
): string | null | undefined | symbol {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "string" && SAFE_ID_RE.test(value)) return value;
  return INVALID_MESSAGE;
}

const INVALID_MESSAGE = Symbol("invalid_message");

/**
 * Validates runtime shape and field bounds of messages sent to the MV3
 * background service worker. Returns `null` for unknown or malformed payloads.
 */
export function parseBackgroundMessage(raw: unknown): BackgroundMessage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.type === "CAPTURE_ACTIVE_TAB") {
    const folderId = validateOptionalFolderId(obj.folderId);
    if (folderId === INVALID_MESSAGE) return null;
    if (
      obj.publishAsNew !== undefined &&
      typeof obj.publishAsNew !== "boolean"
    ) {
      return null;
    }
    return {
      type: "CAPTURE_ACTIVE_TAB",
      ...(folderId !== undefined
        ? { folderId: folderId as string | null }
        : {}),
      ...(obj.publishAsNew !== undefined
        ? { publishAsNew: obj.publishAsNew }
        : {}),
    };
  }
  if (obj.type === "CLIP_MARKDOWN") {
    const folderId = validateOptionalFolderId(obj.folderId);
    if (folderId === INVALID_MESSAGE) return null;
    if (
      obj.selectionOnly !== undefined &&
      typeof obj.selectionOnly !== "boolean"
    ) {
      return null;
    }
    if (
      obj.publishAsNew !== undefined &&
      typeof obj.publishAsNew !== "boolean"
    ) {
      return null;
    }
    if (
      obj.note !== undefined &&
      (typeof obj.note !== "string" || obj.note.length > MAX_NOTE_CHARS)
    ) {
      return null;
    }
    return {
      type: "CLIP_MARKDOWN",
      ...(folderId !== undefined
        ? { folderId: folderId as string | null }
        : {}),
      ...(obj.selectionOnly !== undefined
        ? { selectionOnly: obj.selectionOnly }
        : {}),
      ...(obj.note !== undefined ? { note: obj.note } : {}),
      ...(obj.publishAsNew !== undefined
        ? { publishAsNew: obj.publishAsNew }
        : {}),
    };
  }
  if (obj.type === "CAPTURE_SCREENSHOT") {
    const folderId = validateOptionalFolderId(obj.folderId);
    if (folderId === INVALID_MESSAGE) return null;
    return {
      type: "CAPTURE_SCREENSHOT",
      ...(folderId !== undefined
        ? { folderId: folderId as string | null }
        : {}),
    };
  }
  if (obj.type === "START_OAUTH") {
    if (
      typeof obj.instanceId !== "string" ||
      !SAFE_ID_RE.test(obj.instanceId)
    ) {
      return null;
    }
    return { type: "START_OAUTH", instanceId: obj.instanceId };
  }
  return null;
}

if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (
      !isTrustedExtensionSender(
        sender,
        chrome.runtime.id,
        chrome.runtime.getURL(""),
      )
    ) {
      sendResponse({
        ok: false,
        error: "Unauthorized message sender.",
      } satisfies BackgroundResponse);
      return false;
    }

    const msg = parseBackgroundMessage(message);
    if (!msg) {
      sendResponse({
        ok: false,
        error: "Invalid background message payload.",
      } satisfies BackgroundResponse);
      return false;
    }

    if (msg.type === "CLIP_MARKDOWN") {
      void (async () => {
        try {
          const [tab] = await chrome.tabs.query({
            active: true,
            currentWindow: true,
          });
          if (!tab) {
            throw new Error("No active tab found.");
          }
          const data = await clipTabAsMarkdown(tab, {
            folderId: msg.folderId,
            selectionOnly: msg.selectionOnly,
            note: msg.note,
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

    if (msg.type === "CAPTURE_SCREENSHOT") {
      void (async () => {
        try {
          const [tab] = await chrome.tabs.query({
            active: true,
            currentWindow: true,
          });
          if (!tab) {
            throw new Error("No active tab found.");
          }
          const data = await captureVisibleScreenshot(tab, {
            folderId: msg.folderId,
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
            throw new Error("Workspace not found.");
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
}
