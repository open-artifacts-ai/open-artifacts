// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORAGE_KEYS } from "../src/lib/constants.ts";
import type {
  DirectoryHandleLike,
  FileHandleLike,
} from "../src/lib/folder-upload.ts";

const FOLDER_PICKER_HTML = readFileSync(
  resolve(import.meta.dirname, "../public/folder-picker.html"),
  "utf8",
)
  .replace(/<link[^>]*>/gi, "")
  .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "");

async function flushUi(): Promise<void> {
  for (let i = 0; i < 24; i += 1) {
    await Promise.resolve();
  }
}

function makeWebkitFile(relativePath: string, content: string): File {
  const name = relativePath.split("/").pop() ?? relativePath;
  const file = new File([content], name);
  Object.defineProperty(file, "webkitRelativePath", {
    value: relativePath,
    configurable: true,
  });
  return file;
}

function setupFolderPickerMocks(opts: {
  signedIn?: boolean;
  showDirectoryPicker?: () => Promise<FileSystemDirectoryHandle>;
}) {
  const store: Record<string, unknown> =
    opts.signedIn === false
      ? {}
      : {
          [STORAGE_KEYS.instances]: [
            {
              id: "inst_1",
              label: "Studio",
              url: "https://oa.example.com",
              auth: { kind: "pat", accessToken: "oa_pat_test" },
            },
          ],
          [STORAGE_KEYS.activeInstanceId]: "inst_1",
        };

  vi.stubGlobal("chrome", {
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
      contains: vi.fn(async () => true),
      request: vi.fn(async () => true),
    },
    tabs: {
      create: vi.fn(async () => ({})),
    },
    runtime: {
      openOptionsPage: vi.fn(async () => {}),
      getURL: vi.fn((p: string) => `chrome-extension://test/${p}`),
    },
  });

  if (opts.showDirectoryPicker) {
    Object.defineProperty(window, "showDirectoryPicker", {
      value: opts.showDirectoryPicker,
      configurable: true,
      writable: true,
    });
  }
}

function setupFolderPickerEnv() {
  const store: Record<string, unknown> = {
    [STORAGE_KEYS.instances]: [
      {
        id: "inst_1",
        label: "HQ",
        url: "https://hq.open-artifacts.app",
        auth: { kind: "pat", accessToken: "oa_pat_test" },
      },
    ],
    [STORAGE_KEYS.activeInstanceId]: "inst_1",
  };

  const uploadedPayloads: Array<{ url: string; body: string | null }> = [];
  let resolveTabCreated: (() => void) | undefined;
  const tabCreated = new Promise<void>((res) => {
    resolveTabCreated = res;
  });
  const tabsCreate = vi.fn(async () => {
    resolveTabCreated?.();
    return {};
  });
  let uploadCounter = 0;

  vi.stubGlobal(
    "fetch",
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/api/v1/folders")) {
        return new Response(
          JSON.stringify({
            items: [{ id: "fld_cap", name: "Captures", parentId: null }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/api/v1/uploads")) {
        uploadCounter += 1;
        return new Response(
          JSON.stringify({
            uploadId: `upl_${uploadCounter}`,
            artifactId: "art_folder_1",
            url: `https://hq.open-artifacts.app/api/v1/uploads/upl_${uploadCounter}/data`,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/api/v1/uploads/") && url.endsWith("/data")) {
        return new Response(null, { status: 200 });
      }
      if (url.endsWith("/api/v1/artifacts")) {
        uploadedPayloads.push({
          url,
          body: typeof init?.body === "string" ? init.body : null,
        });
        return new Response(
          JSON.stringify({
            id: "art_folder_1",
            version: 1,
            url: "https://hq.open-artifacts.app/a/art_folder_1",
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not Found", { status: 404 });
    },
  );

  const permissionsRequest = vi.fn(async () => true);
  const permissionsContains = vi.fn(async () => true);

  vi.stubGlobal("chrome", {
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
      contains: permissionsContains,
      request: permissionsRequest,
    },
    tabs: {
      create: tabsCreate,
    },
  });

  return {
    uploadedPayloads,
    tabsCreate,
    tabCreated,
    permissionsRequest,
    permissionsContains,
  };
}

beforeEach(() => {
  vi.resetModules();
  document.documentElement.innerHTML = FOLDER_PICKER_HTML;
  delete (window as { showDirectoryPicker?: unknown }).showDirectoryPicker;
});

afterEach(() => {
  delete (window as { showDirectoryPicker?: unknown }).showDirectoryPicker;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("folder-picker SecurityError scoping & signed-out state", () => {
  it("shows click-again guidance only when showDirectoryPicker itself throws SecurityError", async () => {
    setupFolderPickerMocks({
      showDirectoryPicker: async () => {
        throw new DOMException(
          "Must be handling a user gesture",
          "SecurityError",
        );
      },
    });

    await import("../src/folder-picker.ts");
    await flushUi();

    document.getElementById("pick-folder-btn")?.click();
    await flushUi();

    const status = document.getElementById("status");
    expect(status?.hidden).toBe(false);
    expect(status?.dataset.kind).toBe("info");
    expect(status?.textContent).toBe(
      "Access allowed. Choose the folder again to continue.",
    );
  });

  it("surfaces SecurityError thrown during directory reading as an error instead of click-again guidance", async () => {
    setupFolderPickerMocks({
      showDirectoryPicker: async () =>
        ({
          kind: "directory",
          name: "site",
          entries() {
            return {
              [Symbol.asyncIterator]() {
                return this;
              },
              async next() {
                throw new DOMException(
                  "Read permission denied by OS",
                  "SecurityError",
                );
              },
            };
          },
        }) as unknown as FileSystemDirectoryHandle,
    });

    await import("../src/folder-picker.ts");
    await flushUi();

    document.getElementById("pick-folder-btn")?.click();
    await flushUi();

    const status = document.getElementById("status");
    expect(status?.hidden).toBe(false);
    expect(status?.dataset.kind).toBe("error");
    expect(status?.getAttribute("role")).toBe("alert");
    expect(status?.textContent).toContain("Read permission denied by OS");
    expect(status?.textContent).not.toMatch(/Access allowed/i);
  });

  it("shows Open settings and disables title when no signed-in workspace is configured", async () => {
    setupFolderPickerMocks({ signedIn: false });
    await import("../src/folder-picker.ts");
    await flushUi();

    const pickBtn = document.getElementById(
      "pick-folder-btn",
    ) as HTMLButtonElement;
    const openSettingsBtn = document.getElementById(
      "open-settings-btn",
    ) as HTMLButtonElement;
    const titleInput = document.getElementById(
      "artifact-title",
    ) as HTMLInputElement;
    const status = document.getElementById("status") as HTMLDivElement;

    expect(pickBtn.disabled).toBe(true);
    expect(pickBtn.hidden).toBe(true);
    expect(openSettingsBtn.hidden).toBe(false);
    expect(titleInput.disabled).toBe(true);
    expect(status.getAttribute("role")).toBe("alert");
    expect(status.textContent).toBe(
      "Add a workspace in Extension settings before you publish.",
    );
  });
});

describe("folder-picker UI (showDirectoryPicker + Firefox webkitdirectory fallback)", () => {
  it("uses window.showDirectoryPicker when available (Chrome/Chromium)", async () => {
    const { uploadedPayloads, tabsCreate, tabCreated, permissionsRequest } =
      setupFolderPickerEnv();
    const makeHandle = (name: string, content: string): FileHandleLike => ({
      kind: "file",
      name,
      async getFile() {
        return new File([content], name);
      },
    });
    const dirHandle: DirectoryHandleLike = {
      kind: "directory",
      name: "chrome-site",
      async *entries() {
        yield ["index.html", makeHandle("index.html", "<h1>Chrome</h1>")];
        yield ["app.js", makeHandle("app.js", "console.log(1);")];
      },
    };
    const pickerSpy = vi.fn(async () => dirHandle);
    window.showDirectoryPicker =
      pickerSpy as unknown as Window["showDirectoryPicker"];

    await import("../src/folder-picker.ts");
    await flushUi();

    const pickBtn = document.getElementById(
      "pick-folder-btn",
    ) as HTMLButtonElement;
    pickBtn.click();
    // Firefox user-gesture guarantee: permissions.request() must fire synchronously on tick 0
    expect(permissionsRequest).toHaveBeenCalledTimes(1);
    await tabCreated;

    expect(pickerSpy).toHaveBeenCalledTimes(1);
    expect(uploadedPayloads).toHaveLength(1);
    const publishBody = JSON.parse(uploadedPayloads[0]?.body ?? "{}") as {
      title: string;
      entry: string;
      files: Record<string, unknown>;
    };
    expect(publishBody.title).toBe("chrome-site");
    expect(publishBody.entry).toBe("index.html");
    expect(Object.keys(publishBody.files).sort()).toEqual([
      "app.js",
      "index.html",
    ]);
    expect(tabsCreate).toHaveBeenCalledWith({
      url: "https://hq.open-artifacts.app/a/art_folder_1",
      active: true,
    });
  });

  it("falls back to hidden <input type='file' webkitdirectory multiple> when showDirectoryPicker is unavailable (Firefox)", async () => {
    const { uploadedPayloads, tabsCreate, tabCreated, permissionsRequest } =
      setupFolderPickerEnv();

    await import("../src/folder-picker.ts");
    await flushUi();

    const pickBtn = document.getElementById(
      "pick-folder-btn",
    ) as HTMLButtonElement;
    const folderInput = document.getElementById(
      "folder-input",
    ) as HTMLInputElement;
    expect(folderInput).toBeTruthy();
    expect(folderInput.hidden).toBe(true);
    expect(folderInput.hasAttribute("webkitdirectory")).toBe(true);
    expect(folderInput.multiple).toBe(true);

    const clickSpy = vi.spyOn(folderInput, "click");
    pickBtn.click();
    // Both permissions.request() and folderInput.click() run synchronously in the click gesture
    expect(permissionsRequest).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);

    // Simulate Firefox returning files with webkitRelativePath
    const selectedFiles = [
      makeWebkitFile("firefox-site/.DS_Store", "ignored"),
      makeWebkitFile("firefox-site/.git/HEAD", "ref: refs/heads/main"),
      makeWebkitFile("firefox-site/index.html", "<h1>Firefox</h1>"),
      makeWebkitFile("firefox-site/assets/style.css", "body { margin: 0; }"),
      makeWebkitFile("firefox-site/empty.txt", ""),
    ];
    Object.defineProperty(folderInput, "files", {
      value: selectedFiles,
      configurable: true,
    });
    folderInput.dispatchEvent(new Event("change"));
    await tabCreated;

    // change handler must NEVER call permissions.request() outside a click gesture
    expect(permissionsRequest).toHaveBeenCalledTimes(1);

    expect(uploadedPayloads).toHaveLength(1);
    const publishBody = JSON.parse(uploadedPayloads[0]?.body ?? "{}") as {
      title: string;
      entry: string;
      files: Record<string, unknown>;
    };
    expect(publishBody.title).toBe("firefox-site");
    expect(publishBody.entry).toBe("index.html");
    expect(Object.keys(publishBody.files).sort()).toEqual([
      "assets/style.css",
      "index.html",
    ]);
    expect(tabsCreate).toHaveBeenCalledWith({
      url: "https://hq.open-artifacts.app/a/art_folder_1",
      active: true,
    });
    const status = document.getElementById("status") as HTMLDivElement;
    const openPageBtn = document.getElementById(
      "open-page-btn",
    ) as HTMLButtonElement;
    expect(status.dataset.kind).toBe("success");
    expect(status.classList.contains("ok")).toBe(true);
    expect(status.textContent).toContain("Skipped 1 empty file.");
    expect(status.textContent).toContain("Published privately.");
    expect(openPageBtn.hidden).toBe(false);
    expect(pickBtn.textContent).toBe("Choose another folder...");
  });

  it("handles cancel and path traversal errors cleanly in webkitdirectory fallback mode", async () => {
    const { uploadedPayloads } = setupFolderPickerEnv();

    await import("../src/folder-picker.ts");
    await flushUi();

    const folderInput = document.getElementById(
      "folder-input",
    ) as HTMLInputElement;
    const status = document.getElementById("status") as HTMLDivElement;

    folderInput.dispatchEvent(new Event("cancel"));
    expect(status.textContent).toBe("Folder selection cancelled.");
    expect(status.dataset.kind).toBe("info");

    // Traversal in webkitRelativePath fails closed before any upload
    Object.defineProperty(folderInput, "files", {
      value: [makeWebkitFile("site/../etc/passwd", "nope")],
      configurable: true,
    });
    folderInput.dispatchEvent(new Event("change"));
    await flushUi();

    expect(uploadedPayloads).toHaveLength(0);
    expect(status.dataset.kind).toBe("error");
    expect(status.textContent).toMatch(/traversal/i);
  });
});
