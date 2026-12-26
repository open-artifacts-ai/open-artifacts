import { sanitizeCommitMessage } from "./lib/api-client.ts";
import { getValidAuthClient } from "./lib/auth-client.ts";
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
const folderInput = el<HTMLInputElement>("folder-input");
const titleInput = el<HTMLInputElement>("artifact-title");
const statusEl = el<HTMLDivElement>("status");
const instanceEl = el<HTMLDivElement>("instance-info");

let hasSignedInInstance = false;
let cachedInstance: InstanceConfig | null = null;
let cachedHostPermission = false;
let pendingPermissionPromise: Promise<boolean> | null = null;

function setStatus(
  message: string,
  kind: "info" | "error" | "success" = "info",
): void {
  statusEl.textContent = message;
  statusEl.dataset.kind = kind;
  statusEl.setAttribute("role", kind === "error" ? "alert" : "status");
  statusEl.hidden = !message;
}

async function init(): Promise<void> {
  const instance = await getActiveInstance();
  cachedInstance = instance;
  if (!instance) {
    hasSignedInInstance = false;
    instanceEl.textContent =
      "No instance configured. Open Extension Options first.";
    pickBtn.disabled = true;
    return;
  }
  if (!instance.auth?.accessToken) {
    hasSignedInInstance = false;
    instanceEl.textContent = `Instance: ${instance.label} (${instance.url}). Not signed in.`;
    pickBtn.disabled = true;
    return;
  }
  hasSignedInInstance = true;
  cachedHostPermission = await hasInstanceOriginPermission(instance.url);
  instanceEl.textContent = `Publishing privately to ${instance.label} (${instance.url})`;
}

async function uploadFolderBundle(params: {
  instance: InstanceConfig;
  folderName: string;
  bundle: ValidatedFolderBundle;
}): Promise<void> {
  const { instance, folderName, bundle } = params;
  const title =
    titleInput.value.trim() || folderName || "Local Folder Artifact";
  const folderId = resolveDefaultCaptureFolderId(
    await getLastFolderId(instance.url),
  );
  const skippedNote =
    bundle.skippedEmptyFiles && bundle.skippedEmptyFiles.length > 0
      ? ` (skipped ${bundle.skippedEmptyFiles.length} empty file${bundle.skippedEmptyFiles.length === 1 ? "" : "s"})`
      : "";

  setStatus(
    `Uploading ${bundle.files.length} files (${(bundle.totalBytes / 1024).toFixed(1)} KB)${skippedNote}...`,
    "info",
  );

  const client = await getValidAuthClient(instance);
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
  setStatus(
    `Published privately${skippedNote}! Opening ${safeResultUrl}...`,
    "success",
  );
  await chrome.tabs.create({ url: safeResultUrl, active: true });
}

pickBtn.addEventListener("click", () => {
  const targetInstance = cachedInstance;
  if (!targetInstance?.auth?.accessToken) {
    setStatus("Sign in to an Open Artifacts instance first.", "error");
    return;
  }

  // Invoke permissions.request() synchronously inside the click handler with
  // zero prior `await` so Firefox preserves the user input gesture.
  const permissionPromise = requestInstanceOriginPermission(targetInstance.url);

  const showDirectoryPicker = window.showDirectoryPicker;
  // Firefox lacks the File System Access API (`window.showDirectoryPicker`).
  // Fall back to the hidden `<input type="file" webkitdirectory multiple>`.
  if (typeof showDirectoryPicker !== "function") {
    if (cachedHostPermission) {
      pendingPermissionPromise = permissionPromise;
      folderInput.value = "";
      folderInput.click();
      return;
    }
    void (async () => {
      try {
        const granted = await permissionPromise;
        if (!granted) {
          throw new Error(
            `Access to ${targetInstance.url} was not granted. Allow site access when prompted or in Extension Options.`,
          );
        }
        cachedHostPermission = true;
        pendingPermissionPromise = Promise.resolve(true);
        folderInput.value = "";
        folderInput.click();
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err), "error");
      }
    })();
    return;
  }

  void (async () => {
    try {
      const granted = await permissionPromise;
      if (!granted) {
        throw new Error(
          `Access to ${targetInstance.url} was not granted. Allow site access when prompted or in Extension Options.`,
        );
      }
      cachedHostPermission = true;

      const instance = (await getActiveInstance()) ?? targetInstance;
      if (!instance?.auth?.accessToken) {
        hasSignedInInstance = false;
        throw new Error("Sign in to an Open Artifacts instance first.");
      }

      if (instance.url !== targetInstance.url) {
        const switchedGranted = await requestInstanceOriginPermission(
          instance.url,
        );
        if (!switchedGranted) {
          throw new Error(
            `Access to ${instance.url} was not granted. Allow site access when prompted or in Extension Options.`,
          );
        }
      }

      let dirHandle: FileSystemDirectoryHandle;
      try {
        dirHandle = await showDirectoryPicker.call(window, { mode: "read" });
      } catch (pickerErr) {
        if (
          pickerErr instanceof DOMException &&
          pickerErr.name === "SecurityError"
        ) {
          setStatus(
            "Site access was granted. Click 'Choose Local Folder...' again to select your folder.",
            "info",
          );
          return;
        }
        throw pickerErr;
      }
      pickBtn.disabled = true;
      setStatus("Validating folder contents...", "info");

      const bundle = await readDirectoryHandle(dirHandle);
      await uploadFolderBundle({
        instance,
        folderName: dirHandle.name,
        bundle,
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        setStatus("Folder selection cancelled.", "info");
      } else {
        setStatus(err instanceof Error ? err.message : String(err), "error");
      }
    } finally {
      pickBtn.disabled = !hasSignedInInstance;
    }
  })();
});

folderInput.addEventListener("cancel", () => {
  pendingPermissionPromise = null;
  setStatus("Folder selection cancelled.", "info");
});

folderInput.addEventListener("change", () => {
  void (async () => {
    const permissionPromise = pendingPermissionPromise;
    pendingPermissionPromise = null;
    try {
      const files = folderInput.files;
      if (!files || files.length === 0) {
        setStatus("Folder selection cancelled.", "info");
        return;
      }

      const instance = (await getActiveInstance()) ?? cachedInstance;
      if (!instance?.auth?.accessToken) {
        hasSignedInInstance = false;
        throw new Error("Sign in to an Open Artifacts instance first.");
      }

      const granted = permissionPromise
        ? await permissionPromise
        : await hasInstanceOriginPermission(instance.url);
      if (!granted) {
        throw new Error(
          `Access to ${instance.url} was not granted. Allow site access when prompted or in Extension Options.`,
        );
      }
      cachedHostPermission = true;

      pickBtn.disabled = true;
      setStatus("Validating folder contents...", "info");

      const { folderName, bundle } = await readWebkitDirectoryFiles(files);
      await uploadFolderBundle({ instance, folderName, bundle });
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), "error");
    } finally {
      folderInput.value = "";
      pickBtn.disabled = !hasSignedInInstance;
    }
  })();
});

void init();
