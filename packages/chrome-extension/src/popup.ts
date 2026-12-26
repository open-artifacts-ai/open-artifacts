import type { BackgroundResponse } from "./background.ts";
import {
  type FolderItem,
  OaApiError,
  type PublishResult,
} from "./lib/api-client.ts";
import { getValidAuthClient } from "./lib/auth-client.ts";
import {
  DEFAULT_CAPTURES_FOLDER_NAME,
  ROOT_FOLDER_SENTINEL,
} from "./lib/constants.ts";
import { requestInstanceOriginPermission } from "./lib/permissions.ts";
import {
  clearLastCaptureError,
  getActiveInstance,
  getLastCaptureError,
  getLastFolderId,
  getUrlArtifactMapping,
  type InstanceConfig,
  listInstances,
  setActiveInstanceId,
} from "./lib/storage.ts";
import { assertInstanceTargetUrl } from "./lib/url.ts";

export type CaptureMode = "full" | "selection" | "screenshot";
type ViewState = "form" | "signed-out" | "busy" | "saved";
type PreviewStatus = "idle" | "loading" | "ready";

interface FolderChoice {
  /** `"__root__"` = Library root (explicit `null`), `"__captures__"` = default Captures folder (`undefined`). */
  value: string;
  label: string;
  depth: number;
  isRoot?: boolean;
  isDefaultCaptures?: boolean;
}

const DEFAULT_CAPTURES_VALUE = "__captures__";
const ROOT_VALUE = ROOT_FOLDER_SENTINEL;
const AUTH_ERROR_RE =
  /\b401\b|unauthorized|authentication required|token expired|sign in again/i;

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
const previewThumbIcon = el<Element>("preview-thumb-icon");
const previewThumbImg = el<HTMLImageElement>("preview-thumb-img");
const previewTitle = el<HTMLElement>("preview-title");
const previewSubtitle = el<HTMLParagraphElement>("preview-subtitle");
const minihelp = el<HTMLDivElement>("minihelp");
const minihelpText = el<HTMLSpanElement>("minihelp-text");

const destinationBox = el<HTMLDivElement>("destination-box");
const instanceSelect = el<HTMLSelectElement>("instance-select");
const folderBtn = el<HTMLButtonElement>("folder-btn");
const folderBtnLabel = el<HTMLSpanElement>("folder-btn-label");
const folderList = el<HTMLDivElement>("folder-list");
const folderHint = el<HTMLElement>("folder-hint");
const optionsBtn = el<HTMLButtonElement>("options-btn");

const versionBanner = el<HTMLDivElement>("version-banner");
const versionHeading = el<HTMLElement>("version-heading");
const inheritedBadge = el<HTMLSpanElement>("inherited-badge");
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
const savedPrivate = el<HTMLSpanElement>("saved-private");
const savedMeta = el<HTMLParagraphElement>("saved-meta");
const openSavedBtn = el<HTMLButtonElement>("open-saved-btn");

let currentMode: CaptureMode = "full";
let currentInstance: InstanceConfig | null = null;
let activeTab: chrome.tabs.Tab | null = null;
let existingMappingVersion: number | null = null;
let defaultFolderValue = DEFAULT_CAPTURES_VALUE;
let folderChoices: FolderChoice[] = [
  { value: ROOT_VALUE, label: "None (Library root)", depth: 0, isRoot: true },
  {
    value: DEFAULT_CAPTURES_VALUE,
    label: DEFAULT_CAPTURES_FOLDER_NAME,
    depth: 0,
    isDefaultCaptures: true,
  },
];
let selectedFolderValue = DEFAULT_CAPTURES_VALUE;
let selectionPreviewText: string | null = null;
let selectionStatus: PreviewStatus = "idle";
let selectionPreviewGen = 0;
let screenshotPreviewUrl: string | null = null;
let screenshotStatus: PreviewStatus = "idle";
let screenshotError = "";
let screenshotPreviewGen = 0;
let savedArtifactUrl: string | null = null;
let captureAttemptId = 0;
let refreshGen = 0;

function isUnauthorizedError(err: unknown): boolean {
  const status = (err as { status?: unknown })?.status;
  if (status === 401) return true;
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return AUTH_ERROR_RE.test(msg);
}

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

function destinationLabel(choice: FolderChoice): string {
  return choice.isRoot ? "Library" : choice.label;
}

function isUpdatingExistingClip(): boolean {
  return (
    currentMode === "full" &&
    existingMappingVersion !== null &&
    !publishAsNewCheckbox.checked
  );
}

function selectedFolderChoice(): FolderChoice {
  return (
    folderChoices.find((c) => c.value === selectedFolderValue) ??
    folderChoices.find((c) => c.isDefaultCaptures) ??
    folderChoices[0] ?? {
      value: DEFAULT_CAPTURES_VALUE,
      label: DEFAULT_CAPTURES_FOLDER_NAME,
      depth: 0,
      isDefaultCaptures: true,
    }
  );
}

function selectedFolderPayloadId(): string | null | undefined {
  if (selectedFolderValue === DEFAULT_CAPTURES_VALUE) return undefined;
  if (selectedFolderValue === ROOT_VALUE || selectedFolderValue === "") {
    return null;
  }
  return selectedFolderValue;
}

function setView(
  next: ViewState,
  options: { focusPrimary?: boolean } = {},
): void {
  viewForm.hidden = next !== "form";
  viewSignedOut.hidden = next !== "signed-out";
  viewBusy.hidden = next !== "busy";
  viewSaved.hidden = next !== "saved";
  if (next !== "form") {
    closeFolderMenu(false);
  }
  if (next === "saved") {
    openSavedBtn.focus?.();
  } else if (next === "signed-out") {
    signinBtn.focus?.();
  } else if (options.focusPrimary) {
    captureBtn.focus?.();
  }
}

function showReauthView(inst: InstanceConfig | null, expired: boolean): void {
  signedOutTitle.textContent = expired ? "Sign in again" : "Sign in to save";
  signedOutCopy.textContent = `Sign in to ${workspaceName(inst)} to continue. Review the destination before saving.`;
  setView("signed-out");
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
  folderList.classList.remove("open-up");
  folderBtn.setAttribute("aria-expanded", "false");
  if (restoreFocus) {
    folderBtn.focus();
  }
}

function buildFolderChoices(folders: FolderItem[]): FolderChoice[] {
  const choices: FolderChoice[] = [
    { value: ROOT_VALUE, label: "None (Library root)", depth: 0, isRoot: true },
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
      depth: 0,
      isDefaultCaptures: true,
    });
  }
  for (const folder of folders) {
    if (folder.kind === "sealed") continue;
    choices.push({
      value: folder.id,
      label: folder.name,
      depth: Math.max(0, Math.min(folder.depth ?? 0, 6)),
      isDefaultCaptures: existingCaptures?.id === folder.id,
    });
  }
  return choices;
}

function renderFolderButton(): void {
  const chosen = selectedFolderChoice();
  folderBtnLabel.textContent = chosen.label;
  folderBtn.title = chosen.label;
  const isDefault = chosen.value === defaultFolderValue;
  folderHint.textContent = isDefault ? "Default folder" : "This capture only";
}

function renderVersionAndDestination(): void {
  const updating = isUpdatingExistingClip();
  const hasExisting = currentMode === "full" && existingMappingVersion !== null;
  versionBanner.hidden = !hasExisting;
  destinationBox.hidden = updating;

  if (hasExisting && existingMappingVersion !== null) {
    const nextVersion = existingMappingVersion + 1;
    if (updating) {
      versionHeading.textContent = "Update existing page";
      inheritedBadge.hidden = false;
      versionText.textContent = `Previously captured. Saving updates v${nextVersion} in place.`;
      captureBtnLabel.textContent = `Save v${nextVersion}`;
    } else {
      versionHeading.textContent = "Publish as new page";
      inheritedBadge.hidden = true;
      versionText.textContent = "Saving a separate private copy.";
      captureBtnLabel.textContent = "Save new";
    }
  } else {
    captureBtnLabel.textContent = "Save";
  }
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

/**
 * Per-capture override only. Changing the persistent default folder happens
 * explicitly in Options > Capture defaults (DoR v6).
 */
function chooseFolder(value: string): void {
  selectedFolderValue = value;
  renderFolderButton();
  closeFolderMenu(true);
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
    if (choice.depth > 0) {
      option.style.paddingLeft = `${10 + choice.depth * 14}px`;
    }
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

  const rect = folderBtn.getBoundingClientRect();
  const spaceBelow = window.innerHeight - rect.bottom - 12;
  folderList.classList.toggle("open-up", spaceBelow < 200);
  folderList.hidden = false;
  folderBtn.setAttribute("aria-expanded", "true");
  const selectedEl = folderList.querySelector<HTMLElement>(
    '[aria-selected="true"]',
  );
  (selectedEl ?? (folderList.firstElementChild as HTMLElement | null))?.focus();
}

async function readSelectionPreview(): Promise<void> {
  const gen = ++selectionPreviewGen;
  selectionStatus = "loading";
  selectionPreviewText = null;
  if (currentMode === "selection") renderMode();

  if (!isHttpTab(activeTab) || typeof activeTab?.id !== "number") {
    if (gen === selectionPreviewGen) {
      selectionStatus = "ready";
      if (currentMode === "selection") renderMode();
    }
    return;
  }
  if (typeof chrome === "undefined" || !chrome.scripting?.executeScript) {
    if (gen === selectionPreviewGen) {
      selectionStatus = "ready";
      if (currentMode === "selection") renderMode();
    }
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
    if (gen !== selectionPreviewGen) return;
    const text = results[0]?.result;
    selectionPreviewText =
      typeof text === "string" && text.trim() ? text.trim() : null;
  } catch {
    if (gen !== selectionPreviewGen) return;
    selectionPreviewText = null;
  } finally {
    if (gen === selectionPreviewGen) {
      selectionStatus = "ready";
      if (currentMode === "selection") renderMode();
    }
  }
}

async function readScreenshotPreview(): Promise<void> {
  const gen = ++screenshotPreviewGen;
  screenshotStatus = "loading";
  screenshotPreviewUrl = null;
  screenshotError = "";
  if (currentMode === "screenshot") renderMode();

  if (!isHttpTab(activeTab) || typeof activeTab?.windowId !== "number") {
    if (gen === screenshotPreviewGen) {
      screenshotError =
        "Open an http:// or https:// tab to capture a screenshot.";
      screenshotStatus = "ready";
      if (currentMode === "screenshot") renderMode();
    }
    return;
  }
  if (typeof chrome === "undefined" || !chrome.tabs?.captureVisibleTab) {
    if (gen === screenshotPreviewGen) {
      screenshotError = "Allow screen capture to preview this image.";
      screenshotStatus = "ready";
      if (currentMode === "screenshot") renderMode();
    }
    return;
  }
  try {
    const dataUrl = await chrome.tabs.captureVisibleTab(activeTab.windowId, {
      format: "png",
    });
    if (gen !== screenshotPreviewGen) return;
    if (
      typeof dataUrl === "string" &&
      dataUrl.startsWith("data:image/png;base64,")
    ) {
      screenshotPreviewUrl = dataUrl;
    } else {
      screenshotError = "Could not capture the visible tab preview.";
    }
  } catch {
    if (gen !== screenshotPreviewGen) return;
    screenshotError = "Allow screen capture to preview this image.";
  } finally {
    if (gen === screenshotPreviewGen) {
      screenshotStatus = "ready";
      if (currentMode === "screenshot") renderMode();
    }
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
    renderVersionAndDestination();
    return;
  }

  let canSave = true;
  if (currentMode === "full") {
    previewTitle.textContent = title;
    previewSubtitle.textContent = host;
    minihelpText.textContent = `Page text and images · ${host}`;
  } else if (currentMode === "selection") {
    if (selectionStatus !== "ready") {
      previewTitle.textContent = title;
      previewSubtitle.textContent = "Reading selected text...";
      minihelpText.textContent = `Selection only · ${host}`;
      canSave = false;
    } else if (!selectionPreviewText) {
      previewCard.hidden = true;
      minihelp.hidden = true;
      setModeIssue("Select text on the page first, or choose Full page.");
      canSave = false;
    } else {
      previewTitle.textContent = title;
      previewSubtitle.textContent = `\u201C${selectionPreviewText}\u201D`;
      minihelpText.textContent = `Selection only · ${host}`;
    }
  } else {
    previewThumb.className = "thumb screen";
    previewTitle.textContent = "Visible screenshot";
    previewSubtitle.textContent =
      screenshotStatus !== "ready"
        ? "Preparing preview..."
        : "Visible area · 1 image";
    minihelpText.textContent = `Visible tab only · ${host}`;
    if (screenshotStatus !== "ready") {
      canSave = false;
    } else if (screenshotError) {
      previewCard.hidden = true;
      minihelp.hidden = true;
      setModeIssue(screenshotError);
      canSave = false;
    } else if (screenshotPreviewUrl) {
      previewThumbIcon.setAttribute("hidden", "");
      previewThumbImg.src = screenshotPreviewUrl;
      previewThumbImg.hidden = false;
    }
  }

  renderVersionAndDestination();
  captureBtn.disabled = !canSave || !currentInstance?.auth?.accessToken;
}

async function refreshVersionState(
  instance: InstanceConfig | null,
  gen: number,
): Promise<void> {
  if (!instance || !isHttpTab(activeTab) || !activeTab?.url) {
    if (gen === refreshGen) {
      existingMappingVersion = null;
      renderVersionAndDestination();
    }
    return;
  }
  try {
    const mapping = await getUrlArtifactMapping(instance.url, activeTab.url);
    if (gen !== refreshGen) return;
    existingMappingVersion = mapping ? mapping.lastVersion : null;
  } catch {
    if (gen !== refreshGen) return;
    existingMappingVersion = null;
  }
  renderVersionAndDestination();
}

async function loadFoldersForInstance(
  instance: InstanceConfig,
  gen: number,
): Promise<void> {
  folderChoices = buildFolderChoices([]);
  defaultFolderValue = DEFAULT_CAPTURES_VALUE;
  selectedFolderValue = DEFAULT_CAPTURES_VALUE;
  renderFolderButton();
  folderBtn.disabled = true;

  if (!instance.auth?.accessToken) return;

  const savedDefaultId = await getLastFolderId(instance.url);
  if (gen !== refreshGen) return;
  if (savedDefaultId === ROOT_VALUE) {
    defaultFolderValue = ROOT_VALUE;
    selectedFolderValue = ROOT_VALUE;
    renderFolderButton();
  }

  try {
    const client = await getValidAuthClient(instance);
    const folders = await client.listFolders();
    if (gen !== refreshGen) return;

    folderChoices = buildFolderChoices(folders);
    const capturesChoice = folderChoices.find((c) => c.isDefaultCaptures);
    if (
      savedDefaultId === ROOT_VALUE ||
      (savedDefaultId && folderChoices.some((c) => c.value === savedDefaultId))
    ) {
      defaultFolderValue = savedDefaultId;
    } else if (capturesChoice) {
      defaultFolderValue = capturesChoice.value;
    } else {
      defaultFolderValue = DEFAULT_CAPTURES_VALUE;
    }
    selectedFolderValue = defaultFolderValue;
    renderFolderButton();
    folderBtn.disabled = false;
  } catch (err) {
    if (gen !== refreshGen) return;
    if (isUnauthorizedError(err)) {
      showReauthView(instance, true);
      return;
    }
    if (err instanceof OaApiError && err.kind === "permission_required") {
      setError(
        `Site access for ${hostOf(instance.url) || instance.url} is not granted yet. Click Save to grant access, or allow it in Extension Options.`,
      );
    }
    folderBtn.disabled = false;
  }
}

async function refreshUI(): Promise<void> {
  const gen = ++refreshGen;
  selectionPreviewGen += 1;
  screenshotPreviewGen += 1;
  selectionStatus = "idle";
  selectionPreviewText = null;
  screenshotStatus = "idle";
  screenshotPreviewUrl = null;
  screenshotError = "";
  existingMappingVersion = null;
  publishAsNewCheckbox.checked = false;
  setError("");

  const [instances, active, tabs, pendingCaptureError] = await Promise.all([
    listInstances(),
    getActiveInstance(),
    chrome.tabs.query({ active: true, currentWindow: true }),
    getLastCaptureError().catch(() => null),
  ]);
  if (gen !== refreshGen) return;

  if (pendingCaptureError) {
    void clearLastCaptureError().catch(() => {});
  }
  if (typeof chrome !== "undefined" && chrome.action?.setBadgeText) {
    void chrome.action.setBadgeText({ text: "" });
  }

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
    showReauthView(active, false);
    return;
  }

  if (pendingCaptureError && isUnauthorizedError(pendingCaptureError)) {
    showReauthView(active, true);
    return;
  }

  setView("form");
  if (pendingCaptureError) {
    setError(pendingCaptureError);
  }
  renderMode();
  if (currentMode === "selection" && selectionStatus === "idle") {
    void readSelectionPreview();
  } else if (currentMode === "screenshot" && screenshotStatus === "idle") {
    void readScreenshotPreview();
  }
  await Promise.all([
    loadFoldersForInstance(active, gen),
    refreshVersionState(active, gen),
  ]);
  if (gen !== refreshGen) return;
  if (!viewForm.hidden) {
    renderMode();
  }
}

async function selectMode(mode: CaptureMode): Promise<void> {
  currentMode = mode;
  setError("");
  renderMode();
  if (mode === "selection" && selectionStatus === "idle") {
    await readSelectionPreview();
  } else if (mode === "screenshot" && screenshotStatus === "idle") {
    await readScreenshotPreview();
  }
}

function handleSave(): void {
  const instance = currentInstance;
  if (!instance?.auth?.accessToken) {
    showReauthView(instance, false);
    return;
  }
  if (
    currentMode === "selection" &&
    (selectionStatus !== "ready" || !selectionPreviewText)
  ) {
    if (selectionStatus === "ready") {
      setModeIssue("Select text on the page first, or choose Full page.");
    }
    return;
  }
  if (
    currentMode === "screenshot" &&
    (screenshotStatus !== "ready" || screenshotError)
  ) {
    if (screenshotError) setModeIssue(screenshotError);
    return;
  }

  const attemptId = ++captureAttemptId;
  const updating = isUpdatingExistingClip();
  const folderChoice = selectedFolderChoice();
  const folderId = updating ? undefined : selectedFolderPayloadId();
  const destName = destinationLabel(folderChoice);
  const wsName = workspaceName(instance);
  const mode = currentMode;
  const publishAsNew = publishAsNewCheckbox.checked;

  setError("");
  busyTitle.textContent = updating
    ? "Updating existing page..."
    : "Saving privately...";
  busyMeta.textContent = updating
    ? `${wsName} · Inherited access`
    : `${destName} · Only me`;
  setView("busy");

  void (async () => {
    try {
      const granted = await requestInstanceOriginPermission(instance.url);
      if (attemptId !== captureAttemptId) return;
      if (!granted) {
        throw new Error(
          `Access to ${hostOf(instance.url) || instance.url} was not granted. Allow site access when prompted or in Extension Options to save captures.`,
        );
      }

      const payload =
        mode === "screenshot"
          ? {
              type: "CAPTURE_SCREENSHOT" as const,
              folderId,
            }
          : mode === "selection"
            ? {
                type: "CLIP_MARKDOWN" as const,
                folderId,
                selectionOnly: true,
              }
            : {
                type: "CLIP_MARKDOWN" as const,
                folderId,
                selectionOnly: false,
                publishAsNew,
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
        instance.url,
        res.data.url,
        "artifact URL",
      );
      if (updating) {
        savedTitle.textContent = `Updated to v${res.data.version}`;
        savedPrivate.hidden = true;
        savedMeta.textContent = `${wsName} · Access unchanged`;
      } else {
        savedTitle.textContent = `Saved to ${destName}`;
        savedPrivate.hidden = false;
        savedMeta.textContent = `${wsName} · ${destName}`;
      }
      setView("saved");
    } catch (err) {
      if (attemptId !== captureAttemptId) return;
      if (isUnauthorizedError(err)) {
        showReauthView(instance, true);
        return;
      }
      setView("form");
      setError(err instanceof Error ? err.message : String(err));
      renderMode();
    }
  })();
}

const modeButtons: Array<{ el: HTMLButtonElement; mode: CaptureMode }> = [
  { el: tabFull, mode: "full" },
  { el: tabSelection, mode: "selection" },
  { el: tabScreenshot, mode: "screenshot" },
];

for (let i = 0; i < modeButtons.length; i += 1) {
  const { el: btn, mode } = modeButtons[i];
  btn.addEventListener("click", () => {
    void selectMode(mode);
  });
  btn.addEventListener("keydown", (ev) => {
    let nextIdx = -1;
    if (ev.key === "ArrowRight") {
      nextIdx = (i + 1) % modeButtons.length;
    } else if (ev.key === "ArrowLeft") {
      nextIdx = (i - 1 + modeButtons.length) % modeButtons.length;
    } else if (ev.key === "Home") {
      nextIdx = 0;
    } else if (ev.key === "End") {
      nextIdx = modeButtons.length - 1;
    }
    if (nextIdx >= 0) {
      ev.preventDefault();
      const target = modeButtons[nextIdx];
      target.el.focus();
      void selectMode(target.mode);
    }
  });
}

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
  } else if (
    ev.key === "Enter" &&
    !ev.repeat &&
    (ev.ctrlKey || ev.metaKey) &&
    !viewForm.hidden &&
    folderList.hidden &&
    !captureBtn.disabled
  ) {
    ev.preventDefault();
    handleSave();
  }
});

publishAsNewCheckbox.addEventListener("change", () => {
  renderVersionAndDestination();
});

captureBtn.addEventListener("click", handleSave);

cancelBusyBtn.addEventListener("click", () => {
  captureAttemptId += 1;
  setView("form", { focusPrimary: true });
  renderMode();
});

openSavedBtn.addEventListener("click", () => {
  if (!savedArtifactUrl) return;
  void chrome.tabs.create({ url: savedArtifactUrl, active: true });
  window.close();
});

optionsBtn.addEventListener("click", () => {
  const url = chrome.runtime.getURL?.("options.html#capture-defaults");
  if (url && chrome.tabs?.create) {
    void chrome.tabs.create({ url, active: true });
    window.close();
  } else {
    void chrome.runtime.openOptionsPage();
  }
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
