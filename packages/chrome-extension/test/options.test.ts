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

describe("chrome-extension options UI", () => {
  it("resets Capture destinations to disabled state when no instances exist or last instance is removed", async () => {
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
      folders: [{ id: "fld_1", name: "Notes", parentId: null }],
    });

    await import("../src/options.ts");
    await flushUi();

    const select = document.getElementById(
      "default-folder-select",
    ) as HTMLSelectElement;
    const saveBtn = document.getElementById(
      "save-defaults-btn",
    ) as HTMLButtonElement;
    expect(select.disabled).toBe(false);
    expect(saveBtn.disabled).toBe(false);

    // Click Remove on the only instance
    const removeBtn =
      document.querySelector<HTMLButtonElement>("button.danger");
    removeBtn?.click();
    await flushUi();

    expect(select.disabled).toBe(true);
    expect(saveBtn.disabled).toBe(true);
    expect(select.options[0]?.textContent).toBe(
      "Sign in to choose a default folder",
    );
  });

  it("preserves saved Library root default when folder fetch fails offline and avoids em dashes", async () => {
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

    // Submit a new instance with ungranted host permission and check clean copy
    (document.getElementById("instance-label") as HTMLInputElement).value =
      "Self-Hosted";
    (document.getElementById("instance-url") as HTMLInputElement).value =
      "https://artifacts.example.com";
    document
      .getElementById("add-instance-form")
      ?.dispatchEvent(new Event("submit", { cancelable: true }));
    await flushUi();

    const feedback = document.getElementById("feedback")?.textContent ?? "";
    expect(feedback).toContain("Saved instance");
    expect(feedback).not.toContain("\u2014");
  });

  it("flags expired OAuth sessions clearly and sets alert role on error feedback", async () => {
    setupOptionsMocks({
      instances: [
        {
          id: "inst_oauth",
          label: "HQ OAuth",
          url: "https://hq.open-artifacts.app",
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

    const authText =
      document.querySelector(".instance-auth")?.textContent ?? "";
    expect(authText).toMatch(/OAuth session expired/i);
    const feedback = document.getElementById("feedback");
    expect(feedback?.hidden).toBe(false);
    expect(feedback?.getAttribute("role")).toBe("alert");
    expect(feedback?.textContent).toMatch(/Session expired for HQ OAuth/i);
  });
});
