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

const addForm = el<HTMLFormElement>("add-instance-form");
const labelInput = el<HTMLInputElement>("instance-label");
const urlInput = el<HTMLInputElement>("instance-url");
const patInput = el<HTMLInputElement>("instance-pat");
const listContainer = el<HTMLDivElement>("instances-list");
const clearHistoryBtn = el<HTMLButtonElement>("clear-history-btn");
const feedbackEl = el<HTMLDivElement>("feedback");
const captureDefaultsSection = el<HTMLElement>("capture-defaults");
const defaultFolderSelect = el<HTMLSelectElement>("default-folder-select");
const saveDefaultsBtn = el<HTMLButtonElement>("save-defaults-btn");
const resetDefaultsBtn = el<HTMLButtonElement>("reset-defaults-btn");

const ROOT_VALUE = ROOT_FOLDER_SENTINEL;
const DEFAULT_CAPTURES_VALUE = "__captures__";
let currentDefaultValue = DEFAULT_CAPTURES_VALUE;
let activeDefaultInstance: InstanceConfig | null = null;

function showFeedback(
  message: string,
  kind: "info" | "error" | "success" = "info",
): void {
  feedbackEl.textContent = message;
  feedbackEl.dataset.kind = kind;
  feedbackEl.setAttribute("role", kind === "error" ? "alert" : "status");
  feedbackEl.hidden = !message;
}

function renderInstanceCard(
  inst: InstanceConfig,
  isActive: boolean,
): HTMLElement {
  const card = document.createElement("div");
  card.className = "instance-card";

  const header = document.createElement("div");
  header.className = "instance-header";

  const titleWrap = document.createElement("div");
  const title = document.createElement("strong");
  title.textContent = inst.label;
  const badge = document.createElement("span");
  badge.className = isActive ? "badge active" : "badge";
  badge.textContent = isActive ? "Active" : "Saved";
  titleWrap.append(title, " ", badge);

  const urlText = document.createElement("div");
  urlText.className = "instance-url";
  urlText.textContent = inst.url;

  const authText = document.createElement("div");
  authText.className = "instance-auth";
  const isExpiredNoRefresh =
    inst.auth?.kind === "oauth" &&
    !inst.auth.refreshToken &&
    typeof inst.auth.expiresAt === "number" &&
    Date.now() >= inst.auth.expiresAt;
  authText.textContent = inst.auth?.accessToken
    ? inst.auth.kind === "oauth"
      ? isExpiredNoRefresh
        ? "OAuth session expired. Click Re-authenticate to sign in again."
        : "Signed in via OAuth 2.1 (publish scope)"
      : "Signed in via Personal Access Token"
    : "Not signed in";

  header.append(titleWrap);
  card.append(header, urlText, authText);

  const actions = document.createElement("div");
  actions.className = "instance-actions";

  if (!isActive) {
    const activateBtn = document.createElement("button");
    activateBtn.type = "button";
    activateBtn.textContent = "Set Active";
    activateBtn.addEventListener("click", () => {
      void (async () => {
        await setActiveInstanceId(inst.id);
        showFeedback(`Switched active instance to ${inst.label}.`, "success");
        await renderInstances();
      })();
    });
    actions.appendChild(activateBtn);
  }

  const oauthBtn = document.createElement("button");
  oauthBtn.type = "button";
  oauthBtn.className = "primary";
  oauthBtn.textContent = inst.auth?.accessToken
    ? "Re-authenticate (OAuth)"
    : "Sign in with OAuth";
  oauthBtn.addEventListener("click", () => {
    void (async () => {
      oauthBtn.disabled = true;
      showFeedback(
        `Starting OAuth 2.1 + PKCE sign-in for ${inst.label}...`,
        "info",
      );
      try {
        const granted = await requestInstanceOriginPermission(inst.url);
        if (!granted) {
          throw new Error(
            `Host permission for ${inst.url} is required to sign in.`,
          );
        }
        const res = await chrome.runtime.sendMessage<BackgroundResponse>({
          type: "START_OAUTH",
          instanceId: inst.id,
        });
        if (!res?.ok) {
          throw new Error(res?.error ?? "OAuth sign-in failed.");
        }
        showFeedback(`Signed in to ${inst.label}.`, "success");
        await renderInstances();
      } catch (err) {
        showFeedback(err instanceof Error ? err.message : String(err), "error");
      } finally {
        oauthBtn.disabled = false;
      }
    })();
  });
  actions.appendChild(oauthBtn);

  if (inst.auth?.accessToken) {
    const testBtn = document.createElement("button");
    testBtn.type = "button";
    testBtn.textContent = "Verify";
    testBtn.addEventListener("click", () => {
      void (async () => {
        testBtn.disabled = true;
        try {
          const granted = await requestInstanceOriginPermission(inst.url);
          if (!granted) {
            throw new Error(
              `Host permission for ${inst.url} is required to verify connection.`,
            );
          }
          const client = await getValidAuthClient(inst);
          const me = await client.getMe();
          showFeedback(
            `Connected to ${inst.label} as ${me.name ?? me.email ?? me.id}.`,
            "success",
          );
        } catch (err) {
          showFeedback(
            err instanceof Error ? err.message : String(err),
            "error",
          );
        } finally {
          testBtn.disabled = false;
        }
      })();
    });
    actions.appendChild(testBtn);

    const signOutBtn = document.createElement("button");
    signOutBtn.type = "button";
    signOutBtn.textContent = "Sign out";
    signOutBtn.addEventListener("click", () => {
      void (async () => {
        await updateInstanceAuth(inst.id, undefined);
        showFeedback(`Signed out of ${inst.label}.`, "info");
        await renderInstances();
      })();
    });
    actions.appendChild(signOutBtn);
  }

  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "danger";
  removeBtn.textContent = "Remove";
  removeBtn.addEventListener("click", () => {
    void (async () => {
      await removeInstance(inst.id);
      showFeedback(`Removed ${inst.label}.`, "info");
      await renderInstances();
    })();
  });
  actions.appendChild(removeBtn);

  card.appendChild(actions);
  return card;
}

async function renderInstances(): Promise<void> {
  const [instances, activeId] = await Promise.all([
    listInstances(),
    getActiveInstanceId(),
  ]);
  listContainer.replaceChildren();
  if (instances.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent =
      "No instances saved yet. Add your Open Artifacts instance above.";
    listContainer.appendChild(empty);
    await renderCaptureDefaults();
    return;
  }

  const effectiveActive = activeId ?? instances[0]?.id ?? null;
  for (const inst of instances) {
    listContainer.appendChild(
      renderInstanceCard(inst, inst.id === effectiveActive),
    );
  }
  await renderCaptureDefaults();
}

async function renderCaptureDefaults(): Promise<void> {
  const active = await getActiveInstance();
  activeDefaultInstance = active;
  defaultFolderSelect.replaceChildren();

  if (!active?.auth?.accessToken) {
    const opt = document.createElement("option");
    opt.value = DEFAULT_CAPTURES_VALUE;
    opt.textContent = "Sign in to choose a default folder";
    defaultFolderSelect.appendChild(opt);
    defaultFolderSelect.disabled = true;
    saveDefaultsBtn.disabled = true;
    resetDefaultsBtn.disabled = true;
    return;
  }

  const rootOpt = document.createElement("option");
  rootOpt.value = ROOT_VALUE;
  rootOpt.textContent = "None (Library root)";
  defaultFolderSelect.appendChild(rootOpt);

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
      showFeedback(
        `Session expired for ${active.label}. Click Re-authenticate (OAuth) or update your token.`,
        "error",
      );
    }
    // Keep Captures and Library root selectable if offline.
  }

  const existingCaptures = folders.find(
    (f) =>
      f.kind !== "sealed" &&
      f.name.trim().toLowerCase() ===
        DEFAULT_CAPTURES_FOLDER_NAME.toLowerCase(),
  );
  if (!existingCaptures) {
    const capOpt = document.createElement("option");
    capOpt.value = DEFAULT_CAPTURES_VALUE;
    capOpt.textContent = DEFAULT_CAPTURES_FOLDER_NAME;
    defaultFolderSelect.appendChild(capOpt);
  }
  for (const folder of folders) {
    if (folder.kind === "sealed") continue;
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

      labelInput.value = "";
      urlInput.value = "";
      patInput.value = "";
      showFeedback(
        granted
          ? `Saved instance "${saved.label}" (${saved.url}).`
          : `Saved instance "${saved.label}" (${saved.url}). Note: host permission was not granted yet. Click Sign in or Verify to grant access.`,
        granted ? "success" : "info",
      );
      await renderInstances();
    } catch (err) {
      showFeedback(err instanceof Error ? err.message : String(err), "error");
    }
  })();
});

clearHistoryBtn.addEventListener("click", () => {
  void (async () => {
    await clearUrlArtifactMappings();
    showFeedback("Cleared saved URL-to-artifact version history.", "success");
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
    showFeedback("Changes saved. Applies to new captures.", "success");
  })();
});

resetDefaultsBtn.addEventListener("click", () => {
  defaultFolderSelect.value = currentDefaultValue;
});

void renderInstances().then(() => {
  if (location.hash === "#capture-defaults") {
    captureDefaultsSection.scrollIntoView?.({ block: "start" });
    defaultFolderSelect.focus?.();
  }
});
