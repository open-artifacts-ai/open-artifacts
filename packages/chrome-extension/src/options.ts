import type { BackgroundResponse } from "./background.ts";
import { OaApiError } from "./lib/api-client.ts";
import { getValidAuthClient } from "./lib/auth-client.ts";
import {
  DEFAULT_CAPTURES_FOLDER_NAME,
  ROOT_FOLDER_SENTINEL,
} from "./lib/constants.ts";
import { requestInstanceOriginPermission } from "./lib/permissions.ts";
import {
  clearUrlArtifactMappings,
  getActiveInstance,
  getActiveInstanceId,
  getLastFolderId,
  type InstanceConfig,
  listInstances,
  removeInstance,
  setActiveInstanceId,
  setLastFolderId,
  updateInstanceAuth,
  upsertInstance,
} from "./lib/storage.ts";
import { validateInstanceUrl } from "./lib/url.ts";

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element #${id}`);
  return node as T;
}

const workspacesHeading = el<HTMLHeadingElement>("workspaces-heading");
const showAddBtn = el<HTMLButtonElement>("show-add-btn");
const emptyHint = el<HTMLParagraphElement>("workspaces-empty-hint");
const addForm = el<HTMLFormElement>("add-instance-form");
const cancelAddBtn = el<HTMLButtonElement>("cancel-add-btn");
const patDetails = el<HTMLDetailsElement>("pat-details");
const labelInput = el<HTMLInputElement>("instance-label");
const urlInput = el<HTMLInputElement>("instance-url");
const patInput = el<HTMLInputElement>("instance-pat");
const addFeedbackEl = el<HTMLDivElement>("add-feedback");
const listContainer = el<HTMLDivElement>("instances-list");

const captureDefaultsSection = el<HTMLElement>("capture-defaults");
const defaultsDescription = el<HTMLParagraphElement>("defaults-description");
const defaultFolderSelect = el<HTMLSelectElement>("default-folder-select");
const saveDefaultsBtn = el<HTMLButtonElement>("save-defaults-btn");
const resetDefaultsBtn = el<HTMLButtonElement>("reset-defaults-btn");
const defaultsFeedbackEl = el<HTMLDivElement>("defaults-feedback");

const clearHistoryBtn = el<HTMLButtonElement>("clear-history-btn");
const historyFeedbackEl = el<HTMLDivElement>("history-feedback");

const ROOT_VALUE = ROOT_FOLDER_SENTINEL;
const DEFAULT_CAPTURES_VALUE = "__captures__";

type MessageKind = "info" | "ok" | "bad";
type MessageTarget =
  | { scope: "add" | "df" | "cl" }
  | { scope: "ws"; id: string };

interface SectionMessage {
  target: MessageTarget;
  kind: MessageKind;
  text: string;
}

type WorkspaceStatus = "in" | "pat" | "exp" | "out";

const STATUS_META: Record<WorkspaceStatus, { cls: string; text: string }> = {
  in: { cls: "ok", text: "Signed in" },
  pat: { cls: "ok", text: "Signed in with an access token" },
  exp: {
    cls: "bad",
    text: "Your session expired. Sign in again to keep saving.",
  },
  out: { cls: "", text: "Not signed in" },
};

let currentDefaultValue = DEFAULT_CAPTURES_VALUE;
let activeDefaultInstance: InstanceConfig | null = null;
let isAdding = false;
let currentMessage: SectionMessage | null = null;
const serverExpiredIds = new Set<string>();

function isExpiredOAuth(inst: InstanceConfig): boolean {
  return (
    inst.auth?.kind === "oauth" &&
    !inst.auth.refreshToken &&
    typeof inst.auth.expiresAt === "number" &&
    Date.now() >= inst.auth.expiresAt
  );
}

function getWorkspaceStatus(inst: InstanceConfig): WorkspaceStatus {
  if (!inst.auth?.accessToken) return "out";
  if (isExpiredOAuth(inst) || serverExpiredIds.has(inst.id)) return "exp";
  if (inst.auth.kind === "pat") return "pat";
  return "in";
}

function isSignedInStatus(status: WorkspaceStatus): boolean {
  return status === "in" || status === "pat";
}

function applyMessageToEl(
  node: HTMLElement,
  msg: { kind: MessageKind; text: string } | null,
): void {
  if (!msg?.text) {
    node.textContent = "";
    node.classList.remove("bad", "ok");
    delete node.dataset.kind;
    node.setAttribute("role", "status");
    node.hidden = true;
    return;
  }
  node.textContent = msg.text;
  node.classList.toggle("bad", msg.kind === "bad");
  node.classList.toggle("ok", msg.kind === "ok");
  node.dataset.kind =
    msg.kind === "bad" ? "error" : msg.kind === "ok" ? "success" : "info";
  node.setAttribute("role", msg.kind === "bad" ? "alert" : "status");
  node.hidden = false;
}

function syncStaticMessages(): void {
  applyMessageToEl(
    addFeedbackEl,
    currentMessage?.target.scope === "add" ? currentMessage : null,
  );
  applyMessageToEl(
    defaultsFeedbackEl,
    currentMessage?.target.scope === "df" ? currentMessage : null,
  );
  applyMessageToEl(
    historyFeedbackEl,
    currentMessage?.target.scope === "cl" ? currentMessage : null,
  );
}

function setSectionMessage(
  target: MessageTarget,
  kind: MessageKind,
  text: string,
): void {
  currentMessage = text ? { target, kind, text } : null;
  syncStaticMessages();
  for (const wsEl of listContainer.querySelectorAll<HTMLElement>(".ws")) {
    const msgEl = wsEl.querySelector<HTMLElement>(".ws-msg");
    if (!msgEl) continue;
    const isMatch =
      currentMessage?.target.scope === "ws" &&
      currentMessage.target.id === wsEl.dataset.workspaceId;
    applyMessageToEl(msgEl, isMatch ? currentMessage : null);
  }
}

function clearMessages(): void {
  currentMessage = null;
  syncStaticMessages();
  for (const msgEl of listContainer.querySelectorAll<HTMLElement>(".ws-msg")) {
    applyMessageToEl(msgEl, null);
  }
}

function renderWorkspaceRow(
  inst: InstanceConfig,
  isActive: boolean,
  totalCount: number,
): HTMLElement {
  const status = getWorkspaceStatus(inst);
  const meta = STATUS_META[status];
  const signedIn = isSignedInStatus(status);

  const row = document.createElement("div");
  row.className = "ws";
  row.dataset.workspaceId = inst.id;

  const nameRow = document.createElement("div");
  nameRow.className = "wn";
  const nameEl = document.createElement("b");
  nameEl.textContent = inst.label;
  nameRow.appendChild(nameEl);
  if (isActive && totalCount > 1) {
    const tag = document.createElement("span");
    tag.className = "tag";
    tag.textContent = "In use";
    nameRow.appendChild(tag);
  }

  const urlEl = document.createElement("div");
  urlEl.className = "url";
  urlEl.textContent = inst.url;

  const statusEl = document.createElement("div");
  statusEl.className = meta.cls ? `st ${meta.cls}` : "st";
  statusEl.textContent = meta.text;

  const actions = document.createElement("div");
  actions.className = "act";

  if (!isActive) {
    const useBtn = document.createElement("button");
    useBtn.type = "button";
    useBtn.textContent = "Use this workspace";
    useBtn.addEventListener("click", () => {
      void (async () => {
        await setActiveInstanceId(inst.id);
        currentMessage = {
          target: { scope: "ws", id: inst.id },
          kind: "ok",
          text: `New captures go to ${inst.label}.`,
        };
        await renderInstances();
      })();
    });
    actions.appendChild(useBtn);
  }

  const runSignIn = async (btn: HTMLButtonElement): Promise<void> => {
    btn.disabled = true;
    setSectionMessage(
      { scope: "ws", id: inst.id },
      "info",
      `Signing in to ${inst.label}...`,
    );
    try {
      const granted = await requestInstanceOriginPermission(inst.url);
      if (!granted) {
        throw new Error(
          `Allow site access for ${inst.url} to sign in to this workspace.`,
        );
      }
      const res = await chrome.runtime.sendMessage<BackgroundResponse>({
        type: "START_OAUTH",
        instanceId: inst.id,
      });
      if (!res?.ok) {
        throw new Error(res?.error ?? "Sign-in failed.");
      }
      serverExpiredIds.delete(inst.id);
      currentMessage = {
        target: { scope: "ws", id: inst.id },
        kind: "ok",
        text: `Signed in to ${inst.label}.`,
      };
      await renderInstances();
    } catch (err) {
      setSectionMessage(
        { scope: "ws", id: inst.id },
        "bad",
        err instanceof Error ? err.message : String(err),
      );
    } finally {
      btn.disabled = false;
    }
  };

  if (signedIn) {
    const checkBtn = document.createElement("button");
    checkBtn.type = "button";
    checkBtn.textContent = "Check connection";
    checkBtn.addEventListener("click", () => {
      void (async () => {
        checkBtn.disabled = true;
        try {
          const granted = await requestInstanceOriginPermission(inst.url);
          if (!granted) {
            throw new Error(
              `Allow site access for ${inst.url} to check this connection.`,
            );
          }
          const client = await getValidAuthClient(inst);
          const me = await client.getMe();
          serverExpiredIds.delete(inst.id);
          setSectionMessage(
            { scope: "ws", id: inst.id },
            "ok",
            `Connected as ${me.name ?? me.email ?? me.id}.`,
          );
        } catch (err) {
          if (err instanceof OaApiError && err.kind === "unauthorized") {
            serverExpiredIds.add(inst.id);
            currentMessage = {
              target: { scope: "ws", id: inst.id },
              kind: "bad",
              text: err.message,
            };
            await renderInstances();
            return;
          }
          setSectionMessage(
            { scope: "ws", id: inst.id },
            "bad",
            err instanceof Error ? err.message : String(err),
          );
        } finally {
          checkBtn.disabled = false;
        }
      })();
    });
    actions.appendChild(checkBtn);

    const reauthBtn = document.createElement("button");
    reauthBtn.type = "button";
    reauthBtn.textContent = "Sign in again";
    reauthBtn.addEventListener("click", () => {
      void runSignIn(reauthBtn);
    });
    actions.appendChild(reauthBtn);
  } else {
    const signInBtn = document.createElement("button");
    signInBtn.type = "button";
    signInBtn.className = "go";
    signInBtn.textContent = status === "exp" ? "Sign in again" : "Sign in";
    signInBtn.addEventListener("click", () => {
      void runSignIn(signInBtn);
    });
    actions.appendChild(signInBtn);
  }

  if (status !== "out") {
    const signOutBtn = document.createElement("button");
    signOutBtn.type = "button";
    signOutBtn.textContent = "Sign out";
    signOutBtn.addEventListener("click", () => {
      void (async () => {
        serverExpiredIds.delete(inst.id);
        await updateInstanceAuth(inst.id, undefined);
        currentMessage = {
          target: { scope: "ws", id: inst.id },
          kind: "info",
          text: `Signed out of ${inst.label}.`,
        };
        await renderInstances();
      })();
    });
    actions.appendChild(signOutBtn);
  }

  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "ghost rm";
  removeBtn.textContent = "Remove";
  removeBtn.addEventListener("click", () => {
    void (async () => {
      serverExpiredIds.delete(inst.id);
      await removeInstance(inst.id);
      currentMessage = {
        target: { scope: "add" },
        kind: "info",
        text: `Removed ${inst.label}.`,
      };
      await renderInstances();
    })();
  });
  actions.appendChild(removeBtn);

  const msgEl = document.createElement("div");
  msgEl.className = "msg ws-msg";
  msgEl.setAttribute("role", "status");
  msgEl.setAttribute("aria-live", "polite");
  const isMatch =
    currentMessage?.target.scope === "ws" &&
    currentMessage.target.id === inst.id;
  applyMessageToEl(msgEl, isMatch ? currentMessage : null);

  row.append(nameRow, urlEl, statusEl, actions, msgEl);
  return row;
}

function renderWorkspacesChrome(count: number): void {
  const hasWorkspaces = count > 0;
  workspacesHeading.textContent = hasWorkspaces
    ? "Workspaces"
    : "Add your workspace";
  showAddBtn.hidden = !hasWorkspaces || isAdding;
  emptyHint.hidden = hasWorkspaces;
  addForm.hidden = hasWorkspaces && !isAdding;
  cancelAddBtn.hidden = !hasWorkspaces;
  listContainer.hidden = !hasWorkspaces;
}

async function renderInstances(skipFolderReload = false): Promise<void> {
  const [instances, activeId] = await Promise.all([
    listInstances(),
    getActiveInstanceId(),
  ]);
  if (instances.length === 0) {
    isAdding = false;
  }
  renderWorkspacesChrome(instances.length);
  listContainer.replaceChildren();

  const effectiveActive = activeId ?? instances[0]?.id ?? null;
  for (const inst of instances) {
    listContainer.appendChild(
      renderWorkspaceRow(inst, inst.id === effectiveActive, instances.length),
    );
  }
  syncStaticMessages();

  if (!skipFolderReload) {
    await renderCaptureDefaults();
  }
}

function setDefaultsDisabled(): void {
  defaultsDescription.textContent = "Sign in to choose a default folder.";
  defaultFolderSelect.replaceChildren();
  const opt = document.createElement("option");
  opt.value = DEFAULT_CAPTURES_VALUE;
  opt.textContent = DEFAULT_CAPTURES_FOLDER_NAME;
  defaultFolderSelect.appendChild(opt);
  defaultFolderSelect.value = DEFAULT_CAPTURES_VALUE;
  defaultFolderSelect.disabled = true;
  saveDefaultsBtn.disabled = true;
  resetDefaultsBtn.disabled = true;
}

async function renderCaptureDefaults(): Promise<void> {
  const active = await getActiveInstance();
  activeDefaultInstance = active;

  if (!active || !isSignedInStatus(getWorkspaceStatus(active))) {
    setDefaultsDisabled();
    return;
  }

  defaultsDescription.textContent = `New captures in ${active.label} go here. You can pick another folder each time you save.`;
  defaultFolderSelect.replaceChildren();

  const savedDefaultId = await getLastFolderId(active.url);
  let folders: Array<{
    id: string;
    name: string;
    depth?: number;
    kind?: string;
  }> = [];
  try {
    const client = await getValidAuthClient(active);
    folders = await client.listFolders();
  } catch (err) {
    if (err instanceof OaApiError && err.kind === "unauthorized") {
      serverExpiredIds.add(active.id);
      currentMessage = {
        target: { scope: "ws", id: active.id },
        kind: "bad",
        text: `Session expired for ${active.label}. Sign in again to keep saving.`,
      };
      setDefaultsDisabled();
      await renderInstances(true);
      return;
    }
    // Keep Captures and Library root selectable if offline.
  }

  const existingCaptures = folders.find(
    (f) =>
      f.kind !== "sealed" &&
      f.name.trim().toLowerCase() ===
        DEFAULT_CAPTURES_FOLDER_NAME.toLowerCase(),
  );

  const capturesOpt = document.createElement("option");
  capturesOpt.value = existingCaptures?.id ?? DEFAULT_CAPTURES_VALUE;
  capturesOpt.textContent =
    existingCaptures?.name ?? DEFAULT_CAPTURES_FOLDER_NAME;
  defaultFolderSelect.appendChild(capturesOpt);

  const rootOpt = document.createElement("option");
  rootOpt.value = ROOT_VALUE;
  rootOpt.textContent = "None (Library root)";
  defaultFolderSelect.appendChild(rootOpt);

  for (const folder of folders) {
    if (folder.kind === "sealed") continue;
    if (existingCaptures && folder.id === existingCaptures.id) continue;
    const opt = document.createElement("option");
    opt.value = folder.id;
    const prefix = "\u00A0\u00A0".repeat(
      Math.max(0, Math.min(folder.depth ?? 0, 6)),
    );
    opt.textContent = `${prefix}${folder.name}`;
    defaultFolderSelect.appendChild(opt);
  }

  const nextValue =
    savedDefaultId === ROOT_VALUE ||
    (savedDefaultId &&
      Array.from(defaultFolderSelect.options).some(
        (o) => o.value === savedDefaultId,
      ))
      ? savedDefaultId
      : (existingCaptures?.id ?? DEFAULT_CAPTURES_VALUE);
  currentDefaultValue = nextValue;
  defaultFolderSelect.value = nextValue;
  defaultFolderSelect.disabled = false;
  saveDefaultsBtn.disabled = false;
  resetDefaultsBtn.disabled = false;
}

showAddBtn.addEventListener("click", () => {
  isAdding = true;
  clearMessages();
  void renderInstances(true).then(() => {
    urlInput.focus();
  });
});

cancelAddBtn.addEventListener("click", () => {
  isAdding = false;
  labelInput.value = "";
  urlInput.value = "";
  patInput.value = "";
  patDetails.open = false;
  clearMessages();
  void renderInstances(true);
});

addForm.addEventListener("submit", (event) => {
  event.preventDefault();
  void (async () => {
    try {
      const normalizedUrl = validateInstanceUrl(urlInput.value);
      const label = labelInput.value.trim() || new URL(normalizedUrl).host;
      const pat = patInput.value.trim();

      const granted = await requestInstanceOriginPermission(normalizedUrl);

      const saved = await upsertInstance({
        label,
        url: normalizedUrl,
        auth: pat ? { kind: "pat", accessToken: pat } : undefined,
      });

      serverExpiredIds.delete(saved.id);
      labelInput.value = "";
      urlInput.value = "";
      patInput.value = "";
      patDetails.open = false;
      isAdding = false;

      if (pat) {
        currentMessage = {
          target: { scope: "ws", id: saved.id },
          kind: granted ? "ok" : "info",
          text: granted
            ? "Workspace added."
            : "Workspace added. Allow site access when prompted to connect.",
        };
      } else {
        currentMessage = {
          target: { scope: "ws", id: saved.id },
          kind: "ok",
          text: "Workspace added. Sign in to start saving.",
        };
      }
      await renderInstances();
    } catch (err) {
      setSectionMessage(
        { scope: "add" },
        "bad",
        err instanceof Error ? err.message : String(err),
      );
    }
  })();
});

clearHistoryBtn.addEventListener("click", () => {
  void (async () => {
    await clearUrlArtifactMappings();
    setSectionMessage({ scope: "cl" }, "ok", "History cleared.");
  })();
});

saveDefaultsBtn.addEventListener("click", () => {
  void (async () => {
    if (!activeDefaultInstance) return;
    const value = defaultFolderSelect.value || DEFAULT_CAPTURES_VALUE;
    await setLastFolderId(
      activeDefaultInstance.url,
      value === DEFAULT_CAPTURES_VALUE ? null : value,
    );
    currentDefaultValue = value;
    setSectionMessage({ scope: "df" }, "ok", "Saved. Applies to new captures.");
  })();
});

resetDefaultsBtn.addEventListener("click", () => {
  defaultFolderSelect.value = currentDefaultValue;
  if (currentMessage?.target.scope === "df") {
    clearMessages();
  }
});

void renderInstances().then(() => {
  if (location.hash === "#capture-defaults") {
    captureDefaultsSection.scrollIntoView?.({ block: "start" });
    defaultFolderSelect.focus?.();
  }
});
