import type { BackgroundResponse } from "./background.ts";
import type { FolderItem, PublishResult } from "./lib/api-client.ts";
import { getValidAuthClient } from "./lib/auth-client.ts";
import { DEFAULT_CAPTURES_FOLDER_NAME } from "./lib/constants.ts";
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
import { assertInstanceTargetUrl } from "./lib/url.ts";

export type CaptureMode = "full" | "selection" | "screenshot";
type ViewState = "form" | "signed-out" | "busy" | "saved";

interface FolderChoice {
  /** Empty string = Library root (explicit `null`), `"__captures__"` = default Captures folder (`undefined`). */
  value: string;
  label: string;
  isRoot?: boolean;
  isDefaultCaptures?: boolean;
}

const DEFAULT_CAPTURES_VALUE = "__captures__";

function el<T extends Element>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as unknown as T;
}

const viewForm = el<HTMLDivElement>("view-form");
const viewSignedOut = el<HTMLDivElement>("view-signed-out");
const viewBusy = el<HTMLDivElement>("view-busy");
const viewSaved = el<HTMLDivElement>("view-saved");

const tabFull = el<HTMLButtonElement>("tab-full");
const tabSelection = el<HTMLButtonElement>("tab-selection");
const tabScreenshot = el<HTMLButtonElement>("tab-screenshot");

const modeIssue = el<HTMLDivElement>("mode-issue");
const previewCard = el<HTMLDivElement>("preview-card");
const previewThumb = el<HTMLDivElement>("preview-thumb");
const previewThumbIcon = el<SVGElement>("preview-thumb-icon");
const previewThumbImg = el<HTMLImageElement>("preview-thumb-img");
const previewTitle = el<HTMLElement>("preview-title");
const previewSubtitle = el<HTMLParagraphElement>("preview-subtitle");
const minihelp = el<HTMLDivElement>("minihelp");
const minihelpText = el<HTMLSpanElement>("minihelp-text");

const instanceSelect = el<HTMLSelectElement>("instance-select");
const folderBtn = el<HTMLButtonElement>("folder-btn");
const folderBtnLabel = el<HTMLSpanElement>("folder-btn-label");
const folderList = el<HTMLDivElement>("folder-list");
const folderHint = el<HTMLElement>("folder-hint");
const optionsBtn = el<HTMLButtonElement>("options-btn");

const versionBanner = el<HTMLDivElement>("version-banner");
const versionText = el<HTMLSpanElement>("version-text");
const publishAsNewCheckbox = el<HTMLInputElement>("publish-as-new");
const errorBanner = el<HTMLDivElement>("error-banner");

const captureBtn = el<HTMLButtonElement>("capture-btn");
const captureBtnLabel = el<HTMLSpanElement>("capture-btn-label");

const signedOutTitle = el<HTMLSpanElement>("signed-out-title");
const signedOutCopy = el<HTMLParagraphElement>("signed-out-copy");
const signinBtn = el<HTMLButtonElement>("signin-btn");

const busyTitle = el<HTMLSpanElement>("busy-title");
const busyMeta = el<HTMLParagraphElement>("busy-meta");
const cancelBusyBtn = el<HTMLButtonElement>("cancel-busy-btn");

const savedTitle = el<HTMLSpanElement>("saved-title");
const savedMeta = el<HTMLParagraphElement>("saved-meta");
const openSavedBtn = el<HTMLButtonElement>("open-saved-btn");

let currentMode: CaptureMode = "full";
let currentInstance: InstanceConfig | null = null;
let activeTab: chrome.tabs.Tab | null = null;
let folderChoices: FolderChoice[] = [
  { value: "", label: "None (Library root)", isRoot: true },
  {
    value: DEFAULT_CAPTURES_VALUE,
    label: DEFAULT_CAPTURES_FOLDER_NAME,
    isDefaultCaptures: true,
  },
];
let selectedFolderValue = DEFAULT_CAPTURES_VALUE;
let selectionPreviewText: string | null = null;
let selectionChecked = false;
let screenshotPreviewUrl: string | null = null;
let screenshotChecked = false;
let screenshotError = "";
let savedArtifactUrl: string | null = null;
let captureAttemptId = 0;

function isHttpTab(tab: chrome.tabs.Tab | null): boolean {
  const url = tab?.url ?? "";
  return url.startsWith("http://") || url.startsWith("https://");
}

function hostOf(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function workspaceName(inst: InstanceConfig | null): string {
  if (!inst) return "your workspace";
  return inst.label?.trim() || hostOf(inst.url) || "your workspace";
}

function selectedFolderChoice(): FolderChoice {
  return (
    folderChoices.find((c) => c.value === selectedFolderValue) ??
    folderChoices.find((c) => c.isDefaultCaptures) ??
    folderChoices[0] ?? {
      value: DEFAULT_CAPTURES_VALUE,
      label: DEFAULT_CAPTURES_FOLDER_NAME,
      isDefaultCaptures: true,
    }
  );
}

function selectedFolderPayloadId(): string | null | undefined {
  if (selectedFolderValue === DEFAULT_CAPTURES_VALUE) return undefined;
  if (selectedFolderValue === "") return null;
  return selectedFolderValue;
}

function setView(next: ViewState): void {
  viewForm.hidden = next !== "form";
  viewSignedOut.hidden = next !== "signed-out";
  viewBusy.hidden = next !== "busy";
  viewSaved.hidden = next !== "saved";
  if (next !== "form") {
    closeFolderMenu(false);
  }
}

function setError(message: string): void {
  errorBanner.textContent = message;
  errorBanner.hidden = !message;
}

function setModeIssue(message: string): void {
  modeIssue.textContent = message;
  modeIssue.hidden = !message;
}

function closeFolderMenu(restoreFocus = false): void {
  if (folderList.hidden) return;
  folderList.hidden = true;
  folderBtn.setAttribute("aria-expanded", "false");
  if (restoreFocus) {
    folderBtn.focus();
  }
}

function buildFolderChoices(folders: FolderItem[]): FolderChoice[] {
  const choices: FolderChoice[] = [
    { value: "", label: "None (Library root)", isRoot: true },
  ];
  const existingCaptures = folders.find(
    (f) =>
      f.kind !== "sealed" &&
      f.name.trim().toLowerCase() ===
        DEFAULT_CAPTURES_FOLDER_NAME.toLowerCase(),
  );
  if (!existingCaptures) {
    choices.push({
      value: DEFAULT_CAPTURES_VALUE,
      label: DEFAULT_CAPTURES_FOLDER_NAME,
      isDefaultCaptures: true,
    });
  }
  for (const folder of folders) {
    if (folder.kind === "sealed") continue;
    choices.push({
      value: folder.id,
      label: folder.name,
      isDefaultCaptures: existingCaptures?.id === folder.id,
    });
  }
  return choices;
}

function renderFolderButton(): void {
  const chosen = selectedFolderChoice();
  folderBtnLabel.textContent = chosen.label;
  folderBtn.title = chosen.label;
  folderHint.textContent = chosen.isDefaultCaptures
    ? "Default folder"
    : "This capture only";
}

function createCheckSvg(): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M20 6 9 17l-5-5");
  svg.appendChild(path);
  return svg;
}

function createFolderIconSvg(isRoot: boolean): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("width", "15");
  svg.setAttribute("height", "15");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.75");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  if (isRoot) {
    for (const [x, y] of [
      ["3", "3"],
      ["14", "3"],
      ["14", "14"],
      ["3", "14"],
    ]) {
      const rect = document.createElementNS(
        "http://www.w3.org/2000/svg",
        "rect",
      );
      rect.setAttribute("width", "7");
      rect.setAttribute("height", "7");
      rect.setAttribute("x", x);
      rect.setAttribute("y", y);
      rect.setAttribute("rx", "1");
      svg.appendChild(rect);
    }
  } else {
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute(
      "d",
      "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z",
    );
    svg.appendChild(path);
  }
  return svg;
}

function chooseFolder(value: string): void {
  selectedFolderValue = value;
  renderFolderButton();
  closeFolderMenu(true);
  if (currentInstance) {
    const toStore = value === DEFAULT_CAPTURES_VALUE ? null : value;
    void setLastFolderId(currentInstance.url, toStore);
  }
}

function openFolderMenu(): void {
  if (folderBtn.disabled) return;
  folderList.replaceChildren();
  folderChoices.forEach((choice, idx) => {
    const option = document.createElement("div");
    option.setAttribute("role", "option");
    option.setAttribute("tabindex", "-1");
    const isSelected = choice.value === selectedFolderValue;
    option.setAttribute("aria-selected", String(isSelected));
    option.className = choice.isRoot
      ? "folder-option root-opt"
      : "folder-option";
    option.dataset.value = choice.value;
    option.dataset.index = String(idx);
    option.title = choice.label;
    option.appendChild(createFolderIconSvg(Boolean(choice.isRoot)));
    const labelSpan = document.createElement("span");
    labelSpan.textContent = choice.label;
    option.appendChild(labelSpan);
    if (isSelected) {
      option.appendChild(createCheckSvg());
    }
    option.addEventListener("click", (ev) => {
      ev.stopPropagation();
      chooseFolder(choice.value);
    });
    folderList.appendChild(option);
  });
  folderList.hidden = false;
  folderBtn.setAttribute("aria-expanded", "true");
  const selectedEl = folderList.querySelector<HTMLElement>(
    '[aria-selected="true"]',
  );
  (selectedEl ?? (folderList.firstElementChild as HTMLElement | null))?.focus();
}

async function readSelectionPreview(): Promise<void> {
  selectionChecked = true;
  selectionPreviewText = null;
  if (!isHttpTab(activeTab) || typeof activeTab?.id !== "number") return;
  if (typeof chrome === "undefined" || !chrome.scripting?.executeScript) {
    return;
  }
  try {
    const results = await chrome.scripting.executeScript<string>({
      target: { tabId: activeTab.id },
      func: () => {
        const sel = window.getSelection?.();
        if (!sel || sel.isCollapsed) return "";
        return sel.toString().trim().slice(0, 400);
      },
    });
    const text = results[0]?.result;
    selectionPreviewText =
      typeof text === "string" && text.trim() ? text.trim() : null;
  } catch {
    selectionPreviewText = null;
  }
}

async function readScreenshotPreview(): Promise<void> {
  screenshotChecked = true;
  screenshotPreviewUrl = null;
  screenshotError = "";
  if (!isHttpTab(activeTab) || typeof activeTab?.windowId !== "number") {
    screenshotError =
      "Open an http:// or https:// tab to capture a screenshot.";
    return;
  }
  if (typeof chrome === "undefined" || !chrome.tabs?.captureVisibleTab) {
    screenshotError = "Allow screen capture to preview this image.";
    return;
  }
  try {
    const dataUrl = await chrome.tabs.captureVisibleTab(activeTab.windowId, {
      format: "png",
    });
    if (
      typeof dataUrl === "string" &&
      dataUrl.startsWith("data:image/png;base64,")
    ) {
      screenshotPreviewUrl = dataUrl;
    } else {
      screenshotError = "Could not capture the visible tab preview.";
    }
  } catch {
    screenshotError = "Allow screen capture to preview this image.";
  }
}

function renderMode(): void {
  tabFull.setAttribute("aria-pressed", String(currentMode === "full"));
  tabSelection.setAttribute(
    "aria-pressed",
    String(currentMode === "selection"),
  );
  tabScreenshot.setAttribute(
    "aria-pressed",
    String(currentMode === "screenshot"),
  );

  const host = hostOf(activeTab?.url);
  const title = (activeTab?.title ?? "").trim() || host || "Current page";
  const httpTab = isHttpTab(activeTab);

  previewThumb.className = "thumb";
  previewThumbIcon.removeAttribute("hidden");
  previewThumbImg.hidden = true;
  previewThumbImg.removeAttribute("src");
  setModeIssue("");
  previewCard.hidden = false;
  minihelp.hidden = false;

  if (!httpTab) {
    previewCard.hidden = true;
    minihelp.hidden = true;
    setModeIssue("Only http:// and https:// pages can be clipped.");
    captureBtn.disabled = true;
    return;
  }

  let canSave = true;
  if (currentMode === "full") {
    previewTitle.textContent = title;
    previewSubtitle.textContent = host;
    minihelpText.textContent = `Page text and images · ${host}`;
  } else if (currentMode === "selection") {
    if (selectionChecked && !selectionPreviewText) {
      previewCard.hidden = true;
      minihelp.hidden = true;
      setModeIssue("Select text on the page first, or choose Full page.");
      canSave = false;
    } else {
      previewTitle.textContent = title;
      previewSubtitle.textContent = selectionPreviewText
        ? `\u201C${selectionPreviewText}\u201D`
        : "Reading selected text...";
      minihelpText.textContent = `Selection only · ${host}`;
    }
  } else {
    if (screenshotChecked && screenshotError) {
      previewCard.hidden = true;
      minihelp.hidden = true;
      setModeIssue(screenshotError);
      canSave = false;
    } else {
      previewThumb.className = "thumb screen";
      previewTitle.textContent = "Visible screenshot";
      previewSubtitle.textContent = "Visible area · 1 image";
      minihelpText.textContent = `Visible tab only · ${host}`;
      if (screenshotPreviewUrl) {
        previewThumbIcon.setAttribute("hidden", "");
        previewThumbImg.src = screenshotPreviewUrl;
        previewThumbImg.hidden = false;
      }
    }
  }

  captureBtn.disabled = !canSave || !currentInstance?.auth?.accessToken;
}

async function refreshVersionState(): Promise<void> {
  if (currentMode !== "full" || !currentInstance || !isHttpTab(activeTab)) {
    versionBanner.hidden = true;
    captureBtnLabel.textContent = "Save";
    return;
  }
  const tabUrl = activeTab?.url;
  if (!tabUrl) {
    versionBanner.hidden = true;
    captureBtnLabel.textContent = "Save";
    return;
  }
  try {
    const mapping = await getUrlArtifactMapping(currentInstance.url, tabUrl);
    if (mapping) {
      versionBanner.hidden = false;
      const nextVersion = mapping.lastVersion + 1;
      versionText.textContent = `Previously captured. Will save as v${nextVersion}.`;
      captureBtnLabel.textContent = publishAsNewCheckbox.checked
        ? "Save new"
        : `Save v${nextVersion}`;
    } else {
      versionBanner.hidden = true;
      captureBtnLabel.textContent = "Save";
    }
  } catch {
    versionBanner.hidden = true;
    captureBtnLabel.textContent = "Save";
  }
}

async function loadFoldersForInstance(instance: InstanceConfig): Promise<void> {
  folderChoices = buildFolderChoices([]);
  selectedFolderValue = DEFAULT_CAPTURES_VALUE;
  renderFolderButton();
  folderBtn.disabled = true;

  if (!instance.auth?.accessToken) return;

  try {
    const client = await getValidAuthClient(instance);
    const [folders, lastFolderId] = await Promise.all([
      client.listFolders(),
      getLastFolderId(instance.url),
    ]);
    folderChoices = buildFolderChoices(folders);
    const capturesChoice = folderChoices.find((c) => c.isDefaultCaptures);
    if (lastFolderId && folderChoices.some((c) => c.value === lastFolderId)) {
      selectedFolderValue = lastFolderId;
    } else if (capturesChoice) {
      selectedFolderValue = capturesChoice.value;
    } else {
      selectedFolderValue = DEFAULT_CAPTURES_VALUE;
    }
    renderFolderButton();
    folderBtn.disabled = false;
  } catch {
    folderBtn.disabled = false;
  }
}

async function refreshUI(): Promise<void> {
  setError("");
  const [instances, active, tabs] = await Promise.all([
    listInstances(),
    getActiveInstance(),
    chrome.tabs.query({ active: true, currentWindow: true }),
  ]);
  activeTab = tabs[0] ?? null;
  currentInstance = active;

  instanceSelect.replaceChildren();
  if (instances.length === 0) {
    signedOutTitle.textContent = "Sign in to save";
    signedOutCopy.textContent =
      "Connect an Open Artifacts workspace in Options to start saving captures.";
    setView("signed-out");
    return;
  }

  for (const inst of instances) {
    const opt = document.createElement("option");
    opt.value = inst.id;
    opt.textContent = inst.label?.trim() || hostOf(inst.url) || inst.url;
    if (active && inst.id === active.id) {
      opt.selected = true;
    }
    instanceSelect.appendChild(opt);
  }
  instanceSelect.disabled = instances.length <= 1;

  if (!active?.auth?.accessToken) {
    signedOutTitle.textContent = "Sign in to save";
    signedOutCopy.textContent = `Sign in to ${workspaceName(active)} to continue. Review the destination before saving.`;
    setView("signed-out");
    return;
  }

  setView("form");
  renderMode();
  await Promise.all([loadFoldersForInstance(active), refreshVersionState()]);
  renderMode();
}

async function selectMode(mode: CaptureMode): Promise<void> {
  currentMode = mode;
  setError("");
  renderMode();
  if (mode === "selection" && !selectionChecked) {
    await readSelectionPreview();
    if (currentMode === "selection") renderMode();
  } else if (mode === "screenshot" && !screenshotChecked) {
    await readScreenshotPreview();
    if (currentMode === "screenshot") renderMode();
  }
  await refreshVersionState();
}

function handleSave(): void {
  if (!currentInstance?.auth?.accessToken) {
    setView("signed-out");
    return;
  }
  if (
    currentMode === "selection" &&
    selectionChecked &&
    !selectionPreviewText
  ) {
    setModeIssue("Select text on the page first, or choose Full page.");
    return;
  }
  if (currentMode === "screenshot" && screenshotChecked && screenshotError) {
    setModeIssue(screenshotError);
    return;
  }

  const attemptId = ++captureAttemptId;
  const folderChoice = selectedFolderChoice();
  const folderId = selectedFolderPayloadId();
  const wsName = workspaceName(currentInstance);

  setError("");
  busyTitle.textContent = "Saving privately...";
  busyMeta.textContent = `${folderChoice.label} · Only me`;
  setView("busy");

  void (async () => {
    try {
      const granted = await requestInstanceOriginPermission(
        currentInstance.url,
      );
      if (!granted) {
        throw new Error(
          `Permission to connect to ${currentInstance.url} was denied.`,
        );
      }

      const payload =
        currentMode === "screenshot"
          ? {
              type: "CAPTURE_SCREENSHOT" as const,
              folderId,
            }
          : {
              type: "CLIP_MARKDOWN" as const,
              folderId,
              selectionOnly: currentMode === "selection",
              publishAsNew:
                currentMode === "full"
                  ? publishAsNewCheckbox.checked
                  : undefined,
            };

      const res =
        await chrome.runtime.sendMessage<BackgroundResponse<PublishResult>>(
          payload,
        );
      if (attemptId !== captureAttemptId) return;
      if (!res?.ok || !res.data) {
        throw new Error(res?.error ?? "Could not save. Try again.");
      }

      savedArtifactUrl = assertInstanceTargetUrl(
        currentInstance.url,
        res.data.url,
        "artifact URL",
      );
      savedTitle.textContent = `Saved to ${folderChoice.label}`;
      savedMeta.textContent = `${wsName} · ${folderChoice.label}`;
      setView("saved");
    } catch (err) {
      if (attemptId !== captureAttemptId) return;
      setView("form");
      setError(err instanceof Error ? err.message : String(err));
      renderMode();
    }
  })();
}

tabFull.addEventListener("click", () => {
  void selectMode("full");
});
tabSelection.addEventListener("click", () => {
  void selectMode("selection");
});
tabScreenshot.addEventListener("click", () => {
  void selectMode("screenshot");
});

instanceSelect.addEventListener("change", () => {
  void (async () => {
    await setActiveInstanceId(instanceSelect.value || null);
    await refreshUI();
  })();
});

folderBtn.addEventListener("click", (ev) => {
  ev.stopPropagation();
  if (folderList.hidden) {
    openFolderMenu();
  } else {
    closeFolderMenu(true);
  }
});

folderBtn.addEventListener("keydown", (ev) => {
  if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
    ev.preventDefault();
    if (folderList.hidden) openFolderMenu();
  }
});

folderList.addEventListener("keydown", (ev) => {
  const options = Array.from(
    folderList.querySelectorAll<HTMLElement>('[role="option"]'),
  );
  if (options.length === 0) return;
  const activeIdx = Math.max(
    0,
    options.indexOf(document.activeElement as HTMLElement),
  );
  if (ev.key === "Escape") {
    ev.preventDefault();
    ev.stopPropagation();
    closeFolderMenu(true);
  } else if (ev.key === "Tab") {
    closeFolderMenu(false);
  } else if (ev.key === "ArrowDown") {
    ev.preventDefault();
    options[(activeIdx + 1) % options.length]?.focus();
  } else if (ev.key === "ArrowUp") {
    ev.preventDefault();
    options[(activeIdx - 1 + options.length) % options.length]?.focus();
  } else if (ev.key === "Home") {
    ev.preventDefault();
    options[0]?.focus();
  } else if (ev.key === "End") {
    ev.preventDefault();
    options[options.length - 1]?.focus();
  } else if (ev.key === "Enter" || ev.key === " ") {
    ev.preventDefault();
    const target = options[activeIdx];
    if (target?.dataset.value !== undefined) {
      chooseFolder(target.dataset.value);
    }
  }
});

document.addEventListener("pointerdown", (ev) => {
  const target = ev.target as Node | null;
  if (
    !folderList.hidden &&
    target &&
    !folderBtn.contains(target) &&
    !folderList.contains(target)
  ) {
    closeFolderMenu(false);
  }
});

document.addEventListener("keydown", (ev) => {
  if (ev.key === "Escape") {
    if (!folderList.hidden) {
      ev.preventDefault();
      closeFolderMenu(true);
      return;
    }
    window.close();
  }
});

publishAsNewCheckbox.addEventListener("change", () => {
  void refreshVersionState();
});

captureBtn.addEventListener("click", handleSave);

cancelBusyBtn.addEventListener("click", () => {
  captureAttemptId += 1;
  setView("form");
  renderMode();
});

openSavedBtn.addEventListener("click", () => {
  if (!savedArtifactUrl) return;
  void chrome.tabs.create({ url: savedArtifactUrl, active: true });
  window.close();
});

optionsBtn.addEventListener("click", () => {
  void chrome.runtime.openOptionsPage();
});

signinBtn.addEventListener("click", () => {
  void chrome.runtime.openOptionsPage();
});

for (const id of [
  "close-btn",
  "close-signed-out-btn",
  "close-busy-btn",
  "close-saved-btn",
]) {
  el<HTMLButtonElement>(id).addEventListener("click", () => {
    window.close();
  });
}

void refreshUI();
