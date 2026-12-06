import type { BackgroundResponse } from "./background.ts";
import { getValidAuthClient } from "./lib/auth-client.ts";
import { requestInstanceOriginPermission } from "./lib/permissions.ts";
import {
  clearUrlArtifactMappings,
  getActiveInstanceId,
  type InstanceConfig,
  listInstances,
  removeInstance,
  setActiveInstanceId,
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

function showFeedback(
  message: string,
  kind: "info" | "error" | "success" = "info",
): void {
  feedbackEl.textContent = message;
  feedbackEl.dataset.kind = kind;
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
  authText.textContent = inst.auth?.accessToken
    ? inst.auth.kind === "oauth"
      ? "Signed in via OAuth 2.1 (publish scope)"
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
        `Starting OAuth 2.1 + PKCE sign-in for ${inst.label}…`,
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
  listContainer.innerHTML = "";
  if (instances.length === 0) {
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent =
      "No instances saved yet. Add your Open Artifacts instance above.";
    listContainer.appendChild(empty);
    return;
  }

  const effectiveActive = activeId ?? instances[0]?.id ?? null;
  for (const inst of instances) {
    listContainer.appendChild(
      renderInstanceCard(inst, inst.id === effectiveActive),
    );
  }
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
          : `Saved instance "${saved.label}" (${saved.url}). Note: host permission was not granted yet — click Sign in or Verify to grant access.`,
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

void renderInstances();
