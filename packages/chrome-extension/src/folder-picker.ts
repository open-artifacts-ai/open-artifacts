import { sanitizeCommitMessage } from "./lib/api-client.ts";
import { getValidAuthClient } from "./lib/auth-client.ts";
import {
  readDirectoryHandle,
  readWebkitDirectoryFiles,
  type ValidatedFolderBundle,
} from "./lib/folder-upload.ts";
import { requestInstanceOriginPermission } from "./lib/permissions.ts";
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

function setStatus(
  message: string,
  kind: "info" | "error" | "success" = "info",
): void {
  statusEl.textContent = message;
  statusEl.dataset.kind = kind;
  statusEl.hidden = !message;
}

async function init(): Promise<void> {
  const instance = await getActiveInstance();
  if (!instance) {
    instanceEl.textContent =
      "No instance configured. Open Extension Options first.";
    pickBtn.disabled = true;
    return;
  }
  if (!instance.auth?.accessToken) {
    instanceEl.textContent = `Instance: ${instance.label} (${instance.url}). Not signed in.`;
    pickBtn.disabled = true;
    return;
  }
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
    `Uploading ${bundle.files.length} files (${(bundle.totalBytes / 1024).toFixed(1)} KB)${skippedNote}…`,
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
    `Published privately${skippedNote}! Opening ${safeResultUrl}…`,
    "success",
  );
  await chrome.tabs.create({ url: safeResultUrl, active: true });
}

pickBtn.addEventListener("click", () => {
  const showDirectoryPicker = window.showDirectoryPicker;
  // Firefox lacks the File System Access API (`window.showDirectoryPicker`).
  // Trigger the hidden `<input type="file" webkitdirectory multiple>` synchronously
  // inside the click event so transient user activation is preserved.
  if (typeof showDirectoryPicker !== "function") {
    folderInput.value = "";
    folderInput.click();
    return;
  }

  void (async () => {
    try {
      const instance = await getActiveInstance();
      if (!instance?.auth?.accessToken) {
        throw new Error("Sign in to an Open Artifacts instance first.");
      }

      const granted = await requestInstanceOriginPermission(instance.url);
      if (!granted) {
        throw new Error(`Permission to connect to ${instance.url} was denied.`);
      }

      const dirHandle = await showDirectoryPicker.call(window, {
        mode: "read",
      });
      pickBtn.disabled = true;
      setStatus("Validating folder contents…", "info");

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
      pickBtn.disabled = false;
    }
  })();
});

folderInput.addEventListener("cancel", () => {
  setStatus("Folder selection cancelled.", "info");
});

folderInput.addEventListener("change", () => {
  void (async () => {
    try {
      const files = folderInput.files;
      if (!files || files.length === 0) {
        setStatus("Folder selection cancelled.", "info");
        return;
      }

      const instance = await getActiveInstance();
      if (!instance?.auth?.accessToken) {
        throw new Error("Sign in to an Open Artifacts instance first.");
      }

      const granted = await requestInstanceOriginPermission(instance.url);
      if (!granted) {
        throw new Error(`Permission to connect to ${instance.url} was denied.`);
      }

      pickBtn.disabled = true;
      setStatus("Validating folder contents…", "info");

      const { folderName, bundle } = await readWebkitDirectoryFiles(files);
      await uploadFolderBundle({ instance, folderName, bundle });
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), "error");
    } finally {
      folderInput.value = "";
      pickBtn.disabled = false;
    }
  })();
});

void init();
