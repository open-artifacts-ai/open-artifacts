// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORAGE_KEYS } from "../src/lib/constants.ts";

const OPTIONS_HTML = readFileSync(
  resolve(import.meta.dirname, "../public/options.html"),
  "utf8",
)
  .replace(/<link[^>]*>/gi, "")
  .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "");

async function flushUi(): Promise<void> {
  for (let i = 0; i < 24; i += 1) {
    await Promise.resolve();
  }
}

function setupOptionsMocks(opts: {
  instances?: unknown[];
  activeInstanceId?: string;
  lastFolderByInstance?: Record<string, string>;
  foldersStatus?: number;
  folders?: Array<{ id: string; name: string; parentId: string | null }>;
  permissionGranted?: boolean;
  meResponse?: { status?: number; body?: unknown };
}) {
  const store: Record<string, unknown> = {
    [STORAGE_KEYS.instances]: opts.instances ?? [],
    ...(opts.activeInstanceId
      ? { [STORAGE_KEYS.activeInstanceId]: opts.activeInstanceId }
      : {}),
    ...(opts.lastFolderByInstance
      ? { [STORAGE_KEYS.lastFolderByInstance]: opts.lastFolderByInstance }
      : {}),
  };

  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/v1/folders")) {
      return new Response(JSON.stringify({ items: opts.folders ?? [] }), {
        status: opts.foldersStatus ?? 200,
      });
    }
    if (url.includes("/api/v1/me")) {
      return new Response(
        JSON.stringify(
          opts.meResponse?.body ?? {
            user: { id: "usr_1", name: "Maya Chen", email: "maya@example.com" },
          },
        ),
        { status: opts.meResponse?.status ?? 200 },
      );
    }
    return new Response("Not Found", { status: 404 });
  });

  vi.stubGlobal("chrome", {
    runtime: {
      sendMessage: vi.fn(async () => ({ ok: true })),
    },
    storage: {
      local: {
        async get(keys: string | string[]) {
          const list = Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          for (const k of list) if (k in store) out[k] = store[k];
          return out;
        },
        async set(items: Record<string, unknown>) {
          Object.assign(store, items);
        },
        async remove(keys: string | string[]) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) delete store[k];
        },
      },
    },
    permissions: {
      contains: vi.fn(async () => opts.permissionGranted ?? true),
      request: vi.fn(async () => opts.permissionGranted ?? true),
    },
  });

  return { store };
}

beforeEach(() => {
  vi.resetModules();
  document.documentElement.innerHTML = OPTIONS_HTML;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("chrome-extension options UI (Studio design)", () => {
  it("lists workspaces first, hides Add form behind button when populated, and removes immediately without confirmation", async () => {
    setupOptionsMocks({
      instances: [
        {
          id: "inst_1",
          label: "Acme",
          url: "https://acme.open-artifacts.app",
          auth: { kind: "pat", accessToken: "oa_pat_test" },
        },
      ],
      activeInstanceId: "inst_1",
      folders: [{ id: "fld_1", name: "Notes", parentId: null }],
    });

    await import("../src/options.ts");
    await flushUi();

    const heading = document.getElementById("workspaces-heading");
    const showAddBtn = document.getElementById(
      "show-add-btn",
    ) as HTMLButtonElement;
    const addForm = document.getElementById(
      "add-instance-form",
    ) as HTMLFormElement;
    const select = document.getElementById(
      "default-folder-select",
    ) as HTMLSelectElement;
    const saveBtn = document.getElementById(
      "save-defaults-btn",
    ) as HTMLButtonElement;
    const resetBtn = document.getElementById(
      "reset-defaults-btn",
    ) as HTMLButtonElement;

    expect(heading?.textContent).toBe("Workspaces");
    expect(showAddBtn.hidden).toBe(false);
    expect(addForm.hidden).toBe(true);
    expect(select.disabled).toBe(false);
    expect(saveBtn.disabled).toBe(false);
    expect(resetBtn.disabled).toBe(false);
    // Single workspace does not show the "In use" tag
    expect(document.querySelector(".tag")).toBeNull();

    // Remove acts at once without any confirmation prompt
    const removeBtn =
      document.querySelector<HTMLButtonElement>("button.ghost.rm");
    expect(removeBtn?.textContent).toBe("Remove");
    removeBtn?.click();
    await flushUi();

    expect(heading?.textContent).toBe("Add your workspace");
    expect(showAddBtn.hidden).toBe(true);
    expect(addForm.hidden).toBe(false);
    expect(document.getElementById("add-feedback")?.textContent).toBe(
      "Removed Acme.",
    );
    expect(select.disabled).toBe(true);
    expect(saveBtn.disabled).toBe(true);
    expect(resetBtn.disabled).toBe(true);
    expect(document.getElementById("defaults-description")?.textContent).toBe(
      "Sign in to choose a default folder.",
    );
  });

  it("shows 'In use' tag when multiple workspaces exist, switches active workspace, and shows per-section messages", async () => {
    setupOptionsMocks({
      instances: [
        {
          id: "inst_1",
          label: "Acme",
          url: "https://acme.open-artifacts.app",
          auth: { kind: "oauth", accessToken: "tok_1" },
        },
        {
          id: "inst_2",
          label: "Northwind Research and Design",
          url: "https://artifacts.northwind-research.example",
          auth: { kind: "pat", accessToken: "oa_pat_2" },
        },
      ],
      activeInstanceId: "inst_1",
      folders: [{ id: "fld_q4", name: "Q4 Launch", parentId: null }],
    });

    await import("../src/options.ts");
    await flushUi();

    const rows = document.querySelectorAll<HTMLElement>(".ws");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.querySelector(".tag")?.textContent).toBe("In use");
    expect(rows[1]?.querySelector(".tag")).toBeNull();
    expect(rows[0]?.querySelector(".st.ok")?.textContent).toBe("Signed in");
    expect(rows[1]?.querySelector(".st.ok")?.textContent).toBe(
      "Signed in with an access token",
    );

    // Click "Use this workspace" on the second workspace
    const useBtn = Array.from(rows[1]?.querySelectorAll("button") ?? []).find(
      (b) => b.textContent === "Use this workspace",
    );
    expect(useBtn).toBeTruthy();
    useBtn?.click();
    await flushUi();

    const updatedRows = document.querySelectorAll<HTMLElement>(".ws");
    expect(updatedRows[1]?.querySelector(".tag")?.textContent).toBe("In use");
    expect(updatedRows[1]?.querySelector(".ws-msg")?.textContent).toBe(
      "New captures go to Northwind Research and Design.",
    );
    expect(
      document.getElementById("defaults-description")?.textContent,
    ).toContain("New captures in Northwind Research and Design go here.");
  });

  it("preserves saved Library root default when folder fetch fails offline and uses workspace copy with zero em dashes", async () => {
    setupOptionsMocks({
      instances: [
        {
          id: "inst_1",
          label: "HQ",
          url: "https://hq.open-artifacts.app",
          auth: { kind: "pat", accessToken: "oa_pat_test" },
        },
      ],
      activeInstanceId: "inst_1",
      lastFolderByInstance: {
        "https://hq.open-artifacts.app": "__root__",
      },
      foldersStatus: 503,
      permissionGranted: false,
    });

    await import("../src/options.ts");
    await flushUi();

    const select = document.getElementById(
      "default-folder-select",
    ) as HTMLSelectElement;
    expect(select.value).toBe("__root__");

    // Open Add workspace form and submit a new workspace
    document.getElementById("show-add-btn")?.click();
    await flushUi();
    (document.getElementById("instance-label") as HTMLInputElement).value =
      "Self-Hosted";
    (document.getElementById("instance-url") as HTMLInputElement).value =
      "https://artifacts.example.com";
    document
      .getElementById("add-instance-form")
      ?.dispatchEvent(new Event("submit", { cancelable: true }));
    await flushUi();

    const rows = document.querySelectorAll<HTMLElement>(".ws");
    expect(rows).toHaveLength(2);
    const addedMsg = rows[1]?.querySelector(".ws-msg")?.textContent ?? "";
    expect(addedMsg).toBe("Workspace added. Sign in to start saving.");
    expect(addedMsg).not.toContain("\u2014");
    expect(document.body.textContent?.toLowerCase()).not.toContain("instance");
  });

  it("flags expired OAuth sessions with a primary Sign in again button and disables Default folder", async () => {
    setupOptionsMocks({
      instances: [
        {
          id: "inst_oauth",
          label: "Acme",
          url: "https://acme.open-artifacts.app",
          auth: {
            kind: "oauth",
            accessToken: "expired_tok",
            expiresAt: Date.now() - 60_000,
          },
        },
      ],
      activeInstanceId: "inst_oauth",
    });

    await import("../src/options.ts");
    await flushUi();

    const statusText = document.querySelector(".st.bad")?.textContent ?? "";
    expect(statusText).toBe(
      "Your session expired. Sign in again to keep saving.",
    );
    const primaryBtn =
      document.querySelector<HTMLButtonElement>(".ws button.go");
    expect(primaryBtn?.textContent).toBe("Sign in again");
    const select = document.getElementById(
      "default-folder-select",
    ) as HTMLSelectElement;
    expect(select.disabled).toBe(true);
  });

  it("shows server-rejected expired session only once in the workspace row with no duplicate red box", async () => {
    setupOptionsMocks({
      instances: [
        {
          id: "inst_revoked",
          label: "Acme",
          url: "https://acme.open-artifacts.app",
          auth: { kind: "pat", accessToken: "oa_pat_revoked" },
        },
      ],
      activeInstanceId: "inst_revoked",
      foldersStatus: 401,
    });

    await import("../src/options.ts");
    await flushUi();

    const statusText = document.querySelector(".st.bad")?.textContent ?? "";
    expect(statusText).toBe(
      "Your session expired. Sign in again to keep saving.",
    );
    const primaryBtn =
      document.querySelector<HTMLButtonElement>(".ws button.go");
    expect(primaryBtn?.textContent).toBe("Sign in again");
    const wsMsg = document.querySelector<HTMLElement>(".ws .ws-msg");
    expect(wsMsg?.hidden).toBe(true);
    const select = document.getElementById(
      "default-folder-select",
    ) as HTMLSelectElement;
    expect(select.disabled).toBe(true);
  });

  it("surfaces Check connection error in the clicked workspace section without reflecting echoed bearer tokens", async () => {
    setupOptionsMocks({
      instances: [
        {
          id: "inst_1",
          label: "Acme",
          url: "https://acme.open-artifacts.app",
          auth: { kind: "pat", accessToken: "oa_pat_secret_token_999" },
        },
      ],
      activeInstanceId: "inst_1",
      meResponse: {
        status: 500,
        body: {
          error:
            "Upstream crashed with Authorization: Bearer oa_pat_secret_token_999",
        },
      },
    });

    await import("../src/options.ts");
    await flushUi();

    const checkBtn = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".ws button"),
    ).find((b) => b.textContent === "Check connection");
    checkBtn?.click();
    await flushUi();

    const msg = document.querySelector<HTMLElement>(".ws .ws-msg");
    expect(msg?.hidden).toBe(false);
    expect(msg?.classList.contains("bad")).toBe(true);
    expect(msg?.getAttribute("role")).toBe("alert");
    expect(msg?.textContent).toContain("acme.open-artifacts.app");
    expect(document.body.textContent).not.toContain("oa_pat_secret_token_999");
    expect(document.body.textContent).not.toContain("Bearer");
  });

  it("clears saved page history and shows confirmation inside Saved page history section", async () => {
    setupOptionsMocks({ instances: [] });
    await import("../src/options.ts");
    await flushUi();

    document.getElementById("clear-history-btn")?.click();
    await flushUi();

    const msg = document.getElementById("history-feedback");
    expect(msg?.hidden).toBe(false);
    expect(msg?.classList.contains("ok")).toBe(true);
    expect(msg?.textContent).toBe("History cleared.");
  });
});
