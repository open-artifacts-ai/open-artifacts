import {
  formatUserError,
  OaApiError,
  sanitizeCommitMessage,
} from "./lib/api-client.ts";
import { getValidAuthClient } from "./lib/auth-client.ts";
import { STORAGE_KEYS } from "./lib/constants.ts";
import {
  readDirectoryHandle,
  readWebkitDirectoryFiles,
  type ValidatedFolderBundle,
} from "./lib/folder-upload.ts";
import {
  hasInstanceOriginPermission,
  requestInstanceOriginPermission,
} from "./lib/permissions.ts";
import {
  getActiveInstance,
  getLastFolderId,
  type InstanceConfig,
  resolveDefaultCaptureFolderId,
} from "./lib/storage.ts";
import { assertInstanceTargetUrl } from "./lib/url.ts";

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

const pickBtn = el<HTMLButtonElement>("pick-folder-btn");
const openSettingsBtn = el<HTMLButtonElement>("open-settings-btn");
const openPageBtn = el<HTMLButtonElement>("open-page-btn");
const folderInput = el<HTMLInputElement>("folder-input");
const titleInput = el<HTMLInputElement>("artifact-title");
const progressBar = el<HTMLProgressElement>("progress-bar");
const statusEl = el<HTMLDivElement>("status");
const instanceEl = el<HTMLParagraphElement>("instance-info");

let hasSignedInInstance = false;
let cachedInstance: InstanceConfig | null = null;
let cachedHostPermission = false;
let pendingPermissionPromise: Promise<boolean> | null = null;
let pendingPickWorkspace: { id: string; url: string } | null = null;
let lastPublishedUrl: string | null = null;
let rejectedAuthKey: string | null = null;
let isBusy = false;

function isUnauthorizedError(err: unknown): boolean {
  return (
    err instanceof OaApiError &&
    (err.kind === "unauthorized" || err.status === 401)
  );
}

function workspaceAuthKey(instance: InstanceConfig): string {
  const auth = instance.auth;
  return [
    instance.id,
    instance.url,
    auth?.kind ?? "",
    auth?.accessToken ?? "",
    auth?.refreshToken ?? "",
    auth?.expiresAt ?? "",
  ].join("::");
}

function isExpiredOAuth(instance: InstanceConfig): boolean {
  return (
    instance.auth?.kind === "oauth" &&
    !instance.auth.refreshToken &&
    typeof instance.auth.expiresAt === "number" &&
    Date.now() >= instance.auth.expiresAt
  );
}

function setStatus(
  message: string,
  kind: "info" | "error" | "success" = "info",
): void {
  statusEl.textContent = message;
  statusEl.className =
    kind === "error" ? "msg bad" : kind === "success" ? "msg ok" : "msg";
  statusEl.dataset.kind = kind;
  statusEl.setAttribute("role", kind === "error" ? "alert" : "status");
  statusEl.hidden = !message;
}

function setBusy(busy: boolean): void {
  isBusy = busy;
  progressBar.hidden = !busy;
  titleInput.disabled = busy || !hasSignedInInstance;
  pickBtn.disabled = busy || !hasSignedInInstance;
}

function setActionMode(mode: "blocked" | "ready" | "done"): void {
  if (mode === "blocked") {
    openSettingsBtn.hidden = false;
    openPageBtn.hidden = true;
    pickBtn.hidden = true;
    pickBtn.disabled = true;
    titleInput.disabled = true;
    progressBar.hidden = true;
    return;
  }

  openSettingsBtn.hidden = true;
  if (mode === "done") {
    openPageBtn.hidden = false;
    pickBtn.hidden = false;
    pickBtn.className = "";
    pickBtn.textContent = "Choose another folder...";
  } else {
    openPageBtn.hidden = true;
    pickBtn.hidden = false;
    pickBtn.className = "go";
    pickBtn.textContent = "Choose folder...";
  }
  titleInput.disabled = isBusy || !hasSignedInInstance;
  pickBtn.disabled = isBusy || !hasSignedInInstance;
}

async function init(): Promise<void> {
  const instance = await getActiveInstance();
  cachedInstance = instance;
  if (!instance) {
    rejectedAuthKey = null;
    hasSignedInInstance = false;
    instanceEl.textContent =
      "Turn a folder of web files into one private page.";
    setStatus(
      "Add a workspace in Extension settings before you publish.",
      "error",
    );
    setActionMode("blocked");
    return;
  }
  instanceEl.textContent = `Turn a folder of web files into one private page in ${instance.label}.`;
  if (!instance.auth?.accessToken || isExpiredOAuth(instance)) {
    rejectedAuthKey = null;
    hasSignedInInstance = false;
    setStatus(
      `Sign in to ${instance.label} in Extension settings before you publish.`,
      "error",
    );
    setActionMode("blocked");
    return;
  }
  if (
    rejectedAuthKey !== null &&
    workspaceAuthKey(instance) === rejectedAuthKey
  ) {
    hasSignedInInstance = false;
    setStatus("Your session expired. Sign in again to keep saving.", "error");
    setActionMode("blocked");
    return;
  }
  rejectedAuthKey = null;
  hasSignedInInstance = true;
  cachedHostPermission = await hasInstanceOriginPermission(instance.url);
  if (!lastPublishedUrl) {
    setStatus("", "info");
    setActionMode("ready");
  }
}

interface FailedUploadContext {
  id: string;
  url: string;
  usedAuthKey: string;
}

async function handleUnauthorizedError(
  err: unknown,
  failed: FailedUploadContext | null,
): Promise<void> {
  const latest = await getActiveInstance();
  if (
    !failed ||
    !latest ||
    latest.id !== failed.id ||
    latest.url !== failed.url ||
    !latest.auth?.accessToken ||
    isExpiredOAuth(latest) ||
    workspaceAuthKey(latest) !== failed.usedAuthKey
  ) {
    rejectedAuthKey = null;
    setBusy(false);
    lastPublishedUrl = null;
    await init();
    return;
  }
  cachedInstance = latest;
  hasSignedInInstance = false;
  rejectedAuthKey = failed.usedAuthKey;
  setBusy(false);
  setStatus(
    formatUserError(err, {
      workspaceUrl: latest.url,
    }),
    "error",
  );
  setActionMode("blocked");
}

async function uploadFolderBundle(params: {
  instance: InstanceConfig;
  folderName: string;
  bundle: ValidatedFolderBundle;
  onAuthKey?: (authKey: string) => void;
}): Promise<void> {
  const { instance, folderName, bundle, onAuthKey } = params;
  const title =
    titleInput.value.trim() || folderName || "Local Folder Artifact";
  const folderId = resolveDefaultCaptureFolderId(
    await getLastFolderId(instance.url),
  );
  const skippedCount = bundle.skippedEmptyFiles?.length ?? 0;
  const skippedSentence =
    skippedCount > 0
      ? ` Skipped ${skippedCount} empty file${skippedCount === 1 ? "" : "s"}.`
      : "";
  const formattedKb = (bundle.totalBytes / 1024).toLocaleString("en-US", {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });

  setStatus(
    `Uploading ${bundle.files.length} file${bundle.files.length === 1 ? "" : "s"} (${formattedKb} KB).${skippedSentence}`,
    "info",
  );

  const client = await getValidAuthClient(instance, {
    onAuthResolved: (resolvedAuth) => {
      onAuthKey?.(workspaceAuthKey({ ...instance, auth: resolvedAuth }));
    },
  });
  const result = await client.saveCapture({
    title,
    format: bundle.format,
    entry: bundle.entry,
    files: bundle.files,
    folderId,
    message: sanitizeCommitMessage(
      `Published local folder "${folderName || title}"`,
    ),
  });

  const safeResultUrl = assertInstanceTargetUrl(
    instance.url,
    result.url,
    "artifact URL",
  );
  lastPublishedUrl = safeResultUrl;
  setBusy(false);
  setStatus(
    `Published privately.${skippedSentence} It opened in a new tab.`,
    "success",
  );
  setActionMode("done");
  await chrome.tabs.create({ url: safeResultUrl, active: true });
}

openSettingsBtn.addEventListener("click", () => {
  if (typeof chrome.runtime?.openOptionsPage === "function") {
    void chrome.runtime.openOptionsPage();
  } else if (
    typeof chrome.runtime?.getURL === "function" &&
    typeof chrome.tabs?.create === "function"
  ) {
    void chrome.tabs.create({
      url: chrome.runtime.getURL("options.html"),
      active: true,
    });
  }
});

openPageBtn.addEventListener("click", () => {
  if (!lastPublishedUrl) return;
  void chrome.tabs.create({ url: lastPublishedUrl, active: true });
});

async function resolveBoundWorkspace(expected: {
  id: string;
  url: string;
}): Promise<InstanceConfig | null> {
  const active = await getActiveInstance();
  if (!active || active.id !== expected.id || active.url !== expected.url) {
    setBusy(false);
    lastPublishedUrl = null;
    await init();
    if (hasSignedInInstance) {
      setStatus(
        "Active workspace changed while selecting a folder. Choose the folder again to publish.",
        "error",
      );
      setActionMode("ready");
    }
    return null;
  }
  if (!active.auth?.accessToken || isExpiredOAuth(active)) {
    setBusy(false);
    hasSignedInInstance = false;
    cachedInstance = active;
    setStatus(
      `Sign in to ${active.label} in Extension settings before you publish.`,
      "error",
    );
    setActionMode("blocked");
    return null;
  }
  return active;
}

pickBtn.addEventListener("click", () => {
  const targetInstance = cachedInstance;
  if (!targetInstance?.auth?.accessToken || isExpiredOAuth(targetInstance)) {
    hasSignedInInstance = false;
    setStatus(
      targetInstance
        ? `Sign in to ${targetInstance.label} in Extension settings before you publish.`
        : "Add a workspace in Extension settings before you publish.",
      "error",
    );
    setActionMode("blocked");
    return;
  }

  const clickedWorkspace = {
    id: targetInstance.id,
    url: targetInstance.url,
  };

  // Invoke permissions.request() synchronously inside the click handler with
  // zero prior `await` so Firefox preserves the user input gesture.
  const permissionPromise = requestInstanceOriginPermission(targetInstance.url);

  const showDirectoryPicker = window.showDirectoryPicker;
  // Firefox lacks the File System Access API (`window.showDirectoryPicker`).
  // Fall back to the hidden `<input type="file" webkitdirectory multiple>`.
  if (typeof showDirectoryPicker !== "function") {
    if (cachedHostPermission) {
      pendingPermissionPromise = permissionPromise;
      pendingPickWorkspace = clickedWorkspace;
      folderInput.value = "";
      folderInput.click();
      return;
    }
    void (async () => {
      try {
        const granted = await permissionPromise;
        if (!granted) {
          throw new Error(
            `Access to ${targetInstance.url} was not granted. Allow site access when prompted or in Extension settings.`,
          );
        }
        cachedHostPermission = true;
        pendingPermissionPromise = Promise.resolve(true);
        pendingPickWorkspace = clickedWorkspace;
        folderInput.value = "";
        folderInput.click();
      } catch (err) {
        pendingPickWorkspace = null;
        setStatus(
          formatUserError(err, { workspaceUrl: targetInstance.url }),
          "error",
        );
        setActionMode("ready");
      }
    })();
    return;
  }

  void (async () => {
    let uploadContext: FailedUploadContext | null = null;
    try {
      const granted = await permissionPromise;
      if (!granted) {
        throw new Error(
          `Access to ${targetInstance.url} was not granted. Allow site access when prompted or in Extension settings.`,
        );
      }
      cachedHostPermission = true;

      let dirHandle: FileSystemDirectoryHandle;
      try {
        dirHandle = await showDirectoryPicker.call(window, { mode: "read" });
      } catch (pickerErr) {
        if (
          pickerErr instanceof DOMException &&
          pickerErr.name === "SecurityError"
        ) {
          setStatus(
            "Access allowed. Choose the folder again to continue.",
            "info",
          );
          setActionMode("ready");
          return;
        }
        throw pickerErr;
      }

      const instance = await resolveBoundWorkspace(clickedWorkspace);
      if (!instance) {
        return;
      }

      lastPublishedUrl = null;
      setActionMode("ready");
      setBusy(true);
      setStatus("Checking your files...", "info");

      const bundle = await readDirectoryHandle(dirHandle);
      const verifiedInstance = await resolveBoundWorkspace(clickedWorkspace);
      if (!verifiedInstance) {
        return;
      }
      uploadContext = {
        id: verifiedInstance.id,
        url: verifiedInstance.url,
        usedAuthKey: workspaceAuthKey(verifiedInstance),
      };
      await uploadFolderBundle({
        instance: verifiedInstance,
        folderName: dirHandle.name,
        bundle,
        onAuthKey: (authKey) => {
          if (uploadContext) {
            uploadContext.usedAuthKey = authKey;
          }
        },
      });
    } catch (err) {
      if (isUnauthorizedError(err)) {
        await handleUnauthorizedError(err, uploadContext);
        return;
      }
      setBusy(false);
      if (err instanceof DOMException && err.name === "AbortError") {
        setStatus("Folder selection cancelled.", "info");
      } else {
        setStatus(
          formatUserError(err, { workspaceUrl: targetInstance.url }),
          "error",
        );
      }
      setActionMode(hasSignedInInstance ? "ready" : "blocked");
    } finally {
      if (isBusy) {
        setBusy(false);
      }
    }
  })();
});

folderInput.addEventListener("cancel", () => {
  pendingPermissionPromise = null;
  pendingPickWorkspace = null;
  setStatus("Folder selection cancelled.", "info");
  if (hasSignedInInstance) {
    setActionMode("ready");
  }
});

folderInput.addEventListener("change", () => {
  void (async () => {
    const permissionPromise = pendingPermissionPromise;
    const expectedWorkspace =
      pendingPickWorkspace ??
      (cachedInstance
        ? { id: cachedInstance.id, url: cachedInstance.url }
        : null);
    pendingPermissionPromise = null;
    pendingPickWorkspace = null;
    let uploadContext: FailedUploadContext | null = null;
    try {
      const files = folderInput.files;
      if (!files || files.length === 0) {
        setStatus("Folder selection cancelled.", "info");
        if (hasSignedInInstance) {
          setActionMode("ready");
        }
        return;
      }

      if (!expectedWorkspace) {
        await init();
        return;
      }

      const instance = await resolveBoundWorkspace(expectedWorkspace);
      if (!instance) {
        return;
      }

      const granted = permissionPromise
        ? await permissionPromise
        : await hasInstanceOriginPermission(instance.url);
      if (!granted) {
        throw new Error(
          `Access to ${instance.url} was not granted. Allow site access when prompted or in Extension settings.`,
        );
      }
      cachedHostPermission = true;

      lastPublishedUrl = null;
      setActionMode("ready");
      setBusy(true);
      setStatus("Checking your files...", "info");

      const { folderName, bundle } = await readWebkitDirectoryFiles(files);
      const verifiedInstance = await resolveBoundWorkspace(expectedWorkspace);
      if (!verifiedInstance) {
        return;
      }
      uploadContext = {
        id: verifiedInstance.id,
        url: verifiedInstance.url,
        usedAuthKey: workspaceAuthKey(verifiedInstance),
      };
      await uploadFolderBundle({
        instance: verifiedInstance,
        folderName,
        bundle,
        onAuthKey: (authKey) => {
          if (uploadContext) {
            uploadContext.usedAuthKey = authKey;
          }
        },
      });
    } catch (err) {
      if (isUnauthorizedError(err)) {
        await handleUnauthorizedError(err, uploadContext);
        return;
      }
      setBusy(false);
      setStatus(
        formatUserError(err, { workspaceUrl: expectedWorkspace?.url }),
        "error",
      );
      setActionMode(hasSignedInInstance ? "ready" : "blocked");
    } finally {
      folderInput.value = "";
      if (isBusy) {
        setBusy(false);
      }
    }
  })();
});

if (typeof chrome.storage?.onChanged?.addListener === "function") {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (
      !(STORAGE_KEYS.instances in changes) &&
      !(STORAGE_KEYS.activeInstanceId in changes)
    ) {
      return;
    }
    if (!isBusy) {
      lastPublishedUrl = null;
      void init();
    }
  });
}

void init();
