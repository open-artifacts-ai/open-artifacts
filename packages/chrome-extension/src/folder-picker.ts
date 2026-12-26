import { sanitizeCommitMessage } from "./lib/api-client.ts";
import { getValidAuthClient } from "./lib/auth-client.ts";
import { readDirectoryHandle } from "./lib/folder-upload.ts";
import { requestInstanceOriginPermission } from "./lib/permissions.ts";
import {
  getActiveInstance,
  getLastFolderId,
  resolveDefaultCaptureFolderId,
} from "./lib/storage.ts";
import { assertInstanceTargetUrl } from "./lib/url.ts";

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

const pickBtn = el<HTMLButtonElement>("pick-folder-btn");
const titleInput = el<HTMLInputElement>("artifact-title");
const statusEl = el<HTMLDivElement>("status");
const instanceEl = el<HTMLDivElement>("instance-info");

let hasSignedInInstance = false;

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
  instanceEl.textContent = `Publishing privately to ${instance.label} (${instance.url})`;
}

pickBtn.addEventListener("click", () => {
  void (async () => {
    try {
      if (typeof window.showDirectoryPicker !== "function") {
        throw new Error("Your browser does not support showDirectoryPicker().");
      }
      const instance = await getActiveInstance();
      if (!instance?.auth?.accessToken) {
        throw new Error("Sign in to an Open Artifacts instance first.");
      }

      const granted = await requestInstanceOriginPermission(instance.url);
      if (!granted) {
        throw new Error(
          `Access to ${instance.url} was not granted. Allow site access when prompted or in Extension Options.`,
        );
      }

      let dirHandle: FileSystemDirectoryHandle;
      try {
        dirHandle = await window.showDirectoryPicker({ mode: "read" });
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
      const title =
        titleInput.value.trim() || dirHandle.name || "Local Folder Artifact";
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
          `Published local folder "${dirHandle.name}"`,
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

void init();
