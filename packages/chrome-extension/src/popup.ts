import type { BackgroundResponse } from "./background.ts";
import type { FolderItem, PublishResult } from "./lib/api-client.ts";
import { getValidAuthClient } from "./lib/auth-client.ts";
import { requestInstanceOriginPermission } from "./lib/permissions.ts";
import {
  getActiveInstance,
  getLastFolderId,
  getUrlArtifactMapping,
  type InstanceConfig,
  listInstances,
  setActiveInstanceId,
  setLastFolderId,
} from "./lib/storage.ts";

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

const instanceSelect = el<HTMLSelectElement>("instance-select");
const authBanner = el<HTMLDivElement>("auth-banner");
const folderSelect = el<HTMLSelectElement>("folder-select");
const versionBanner = el<HTMLDivElement>("version-banner");
const publishAsNewCheckbox = el<HTMLInputElement>("publish-as-new");
const captureBtn = el<HTMLButtonElement>("capture-btn");
const folderUploadBtn = el<HTMLButtonElement>("folder-upload-btn");
const optionsBtn = el<HTMLButtonElement>("options-btn");
const statusEl = el<HTMLDivElement>("status");

let currentInstance: InstanceConfig | null = null;
let activeTabUrl: string | null = null;

function setStatus(
  message: string,
  kind: "info" | "error" | "success" = "info",
): void {
  statusEl.textContent = message;
  statusEl.dataset.kind = kind;
  statusEl.hidden = !message;
}

async function loadFoldersForInstance(instance: InstanceConfig): Promise<void> {
  folderSelect.innerHTML = '<option value="">My Artifacts (root)</option>';
  folderSelect.disabled = true;

  if (!instance.auth?.accessToken) return;

  try {
    const client = await getValidAuthClient(instance);
    const [folders, lastFolderId] = await Promise.all([
      client.listFolders(),
      getLastFolderId(instance.url),
    ]);
    populateFolders(folders, lastFolderId);
    folderSelect.disabled = false;
  } catch {
    folderSelect.disabled = false;
  }
}

function populateFolders(
  folders: FolderItem[],
  selectedId: string | null,
): void {
  folderSelect.innerHTML = '<option value="">My Artifacts (root)</option>';
  for (const folder of folders) {
    const opt = document.createElement("option");
    opt.value = folder.id;
    opt.textContent = folder.name;
    if (selectedId && folder.id === selectedId) {
      opt.selected = true;
    }
    folderSelect.appendChild(opt);
  }
}

async function refreshVersionState(): Promise<void> {
  if (
    !currentInstance ||
    !activeTabUrl ||
    (!activeTabUrl.startsWith("http://") &&
      !activeTabUrl.startsWith("https://"))
  ) {
    versionBanner.hidden = true;
    captureBtn.textContent = "Capture Page (Private)";
    return;
  }

  try {
    const mapping = await getUrlArtifactMapping(
      currentInstance.url,
      activeTabUrl,
    );
    if (mapping) {
      versionBanner.hidden = false;
      const nextVersion = mapping.lastVersion + 1;
      captureBtn.textContent = publishAsNewCheckbox.checked
        ? "Publish as New Artifact"
        : `Publish v${nextVersion} (Update)`;
    } else {
      versionBanner.hidden = true;
      captureBtn.textContent = "Capture Page (Private)";
    }
  } catch {
    versionBanner.hidden = true;
    captureBtn.textContent = "Capture Page (Private)";
  }
}

async function refreshUI(): Promise<void> {
  setStatus("");
  const [instances, active, tabs] = await Promise.all([
    listInstances(),
    getActiveInstance(),
    chrome.tabs.query({ active: true, currentWindow: true }),
  ]);
  activeTabUrl = tabs[0]?.url ?? null;
  currentInstance = active;

  instanceSelect.innerHTML = "";
  if (instances.length === 0) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "No instance configured";
    instanceSelect.appendChild(opt);
    instanceSelect.disabled = true;
    authBanner.hidden = false;
    authBanner.textContent =
      "Configure an Open Artifacts instance in Options to begin.";
    captureBtn.disabled = true;
    folderUploadBtn.disabled = true;
    folderSelect.disabled = true;
    versionBanner.hidden = true;
    return;
  }

  instanceSelect.disabled = false;
  for (const inst of instances) {
    const opt = document.createElement("option");
    opt.value = inst.id;
    opt.textContent = `${inst.label} (${new URL(inst.url).host})`;
    if (active && inst.id === active.id) {
      opt.selected = true;
    }
    instanceSelect.appendChild(opt);
  }

  const isSignedIn = Boolean(active?.auth?.accessToken);
  authBanner.hidden = isSignedIn;
  if (!isSignedIn) {
    authBanner.textContent =
      "Not signed in to this instance. Open Options to sign in.";
  }
  captureBtn.disabled = !isSignedIn;
  folderUploadBtn.disabled = !isSignedIn;

  if (active) {
    await Promise.all([loadFoldersForInstance(active), refreshVersionState()]);
  }
}

instanceSelect.addEventListener("change", () => {
  void (async () => {
    await setActiveInstanceId(instanceSelect.value || null);
    await refreshUI();
  })();
});

folderSelect.addEventListener("change", () => {
  if (!currentInstance) return;
  const folderId = folderSelect.value || null;
  void setLastFolderId(currentInstance.url, folderId);
});

publishAsNewCheckbox.addEventListener("change", () => {
  void refreshVersionState();
});

captureBtn.addEventListener("click", () => {
  void (async () => {
    captureBtn.disabled = true;
    setStatus("Capturing and publishing privately…", "info");
    try {
      const folderId = folderSelect.value || null;
      if (currentInstance) {
        const granted = await requestInstanceOriginPermission(
          currentInstance.url,
        );
        if (!granted) {
          throw new Error(
            `Permission to connect to ${currentInstance.url} was denied.`,
          );
        }
        await setLastFolderId(currentInstance.url, folderId);
      }
      const res = await chrome.runtime.sendMessage<
        BackgroundResponse<PublishResult>
      >({
        type: "CAPTURE_ACTIVE_TAB",
        folderId,
        publishAsNew: publishAsNewCheckbox.checked,
      });
      if (!res?.ok) {
        throw new Error(res?.error ?? "Capture failed.");
      }
      setStatus(`Published v${res.data?.version ?? 1}!`, "success");
      await refreshVersionState();
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err), "error");
    } finally {
      captureBtn.disabled = false;
    }
  })();
});

folderUploadBtn.addEventListener("click", () => {
  void chrome.tabs.create({
    url: chrome.runtime.getURL("folder-picker.html"),
    active: true,
  });
});

optionsBtn.addEventListener("click", () => {
  void chrome.runtime.openOptionsPage();
});

void refreshUI();
