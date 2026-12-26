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

function setupFolderPickerEnv(opts?: {
  instances?: unknown[];
  activeInstanceId?: string;
  uploadsStatus?: number;
  uploadsBody?: unknown;
}) {
  const store: Record<string, unknown> = {
    [STORAGE_KEYS.instances]: opts?.instances ?? [
      {
        id: "inst_1",
        label: "HQ",
        url: "https://hq.open-artifacts.app",
        auth: { kind: "pat", accessToken: "oa_pat_test" },
      },
    ],
    [STORAGE_KEYS.activeInstanceId]: opts?.activeInstanceId ?? "inst_1",
  };

  const uploadedPayloads: Array<{ url: string; body: string | null }> = [];
  const storageListeners: Array<
    (changes: Record<string, unknown>, areaName: string) => void
  > = [];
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
        if (opts?.uploadsStatus && opts.uploadsStatus >= 400) {
          return new Response(
            JSON.stringify(
              opts.uploadsBody ?? { error: "Upload server error" },
            ),
            {
              status: opts.uploadsStatus,
              headers: { "Content-Type": "application/json" },
            },
          );
        }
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
  const openOptionsPage = vi.fn(async () => {});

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
      onChanged: {
        addListener(
          cb: (changes: Record<string, unknown>, areaName: string) => void,
        ) {
          storageListeners.push(cb);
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
    runtime: {
      openOptionsPage,
      getURL: vi.fn((p: string) => `chrome-extension://test/${p}`),
    },
  });

  return {
    store,
    uploadedPayloads,
    tabsCreate,
    tabCreated,
    permissionsRequest,
    permissionsContains,
    openOptionsPage,
    emitStorageChange(changes: Record<string, unknown>, areaName = "local") {
      for (const cb of storageListeners) cb(changes, areaName);
    },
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

  it("refuses cross-workspace upload if active workspace switches while the folder picker is open", async () => {
    const { store, uploadedPayloads, permissionsRequest } =
      setupFolderPickerEnv({
        instances: [
          {
            id: "inst_a",
            label: "Workspace A",
            url: "https://a.open-artifacts.app",
            auth: { kind: "pat", accessToken: "oa_pat_a" },
          },
          {
            id: "inst_b",
            label: "Workspace B",
            url: "https://b.open-artifacts.app",
            auth: { kind: "pat", accessToken: "oa_pat_b" },
          },
        ],
        activeInstanceId: "inst_a",
      });

    const makeHandle = (name: string, content: string): FileHandleLike => ({
      kind: "file",
      name,
      async getFile() {
        return new File([content], name);
      },
    });
    const dirHandle: DirectoryHandleLike = {
      kind: "directory",
      name: "demo-site",
      async *entries() {
        yield ["index.html", makeHandle("index.html", "<h1>Hi</h1>")];
      },
    };

    // Simulate switching active workspace to B while showDirectoryPicker is open
    window.showDirectoryPicker = vi.fn(async () => {
      store[STORAGE_KEYS.activeInstanceId] = "inst_b";
      return dirHandle;
    }) as unknown as Window["showDirectoryPicker"];

    await import("../src/folder-picker.ts");
    await flushUi();

    document.getElementById("pick-folder-btn")?.click();
    await flushUi();

    expect(uploadedPayloads).toHaveLength(0);
    // Only the initial synchronous click-time permission request for A ran; never post-await for B
    expect(permissionsRequest).toHaveBeenCalledTimes(1);
    const status = document.getElementById("status") as HTMLDivElement;
    expect(status.hidden).toBe(false);
    expect(status.dataset.kind).toBe("error");
    expect(status.textContent).toMatch(/Active workspace changed/i);
    expect(document.getElementById("instance-info")?.textContent).toContain(
      "Workspace B",
    );
  });

  it("aborts upload with zero POSTs if the workspace is removed during async file reading", async () => {
    const { store, uploadedPayloads } = setupFolderPickerEnv({
      instances: [
        {
          id: "inst_a",
          label: "Workspace A",
          url: "https://a.open-artifacts.app",
          auth: { kind: "pat", accessToken: "oa_pat_a" },
        },
      ],
      activeInstanceId: "inst_a",
    });

    const uploadPostSpy = vi.fn();
    const baseFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (
          url.endsWith("/api/v1/uploads") ||
          url.endsWith("/api/v1/artifacts")
        ) {
          uploadPostSpy(url);
        }
        return baseFetch(input, init);
      },
    );

    // Simulate removing the workspace mid-read while handle.getFile() is resolving
    const dirHandle: DirectoryHandleLike = {
      kind: "directory",
      name: "demo-site",
      async *entries() {
        yield [
          "index.html",
          {
            kind: "file",
            name: "index.html",
            async getFile() {
              store[STORAGE_KEYS.instances] = [];
              delete store[STORAGE_KEYS.activeInstanceId];
              return new File(["<h1>Hi</h1>"], "index.html");
            },
          },
        ];
      },
    };
    window.showDirectoryPicker = vi.fn(
      async () => dirHandle,
    ) as unknown as Window["showDirectoryPicker"];

    await import("../src/folder-picker.ts");
    await flushUi();

    document.getElementById("pick-folder-btn")?.click();

    const openSettingsBtn = document.getElementById(
      "open-settings-btn",
    ) as HTMLButtonElement;
    const progressBar = document.getElementById(
      "progress-bar",
    ) as HTMLProgressElement;
    await vi.waitFor(() => {
      expect(openSettingsBtn.hidden).toBe(false);
    });

    expect(uploadPostSpy).not.toHaveBeenCalled();
    expect(uploadedPayloads).toHaveLength(0);
    expect(progressBar.hidden).toBe(true);
    expect(document.getElementById("status")?.textContent).toBe(
      "Add a workspace in Extension settings before you publish.",
    );
  });

  it("does not reflect echoed bearer tokens from HTTP 500 error bodies into the UI", async () => {
    setupFolderPickerEnv({
      uploadsStatus: 500,
      uploadsBody: {
        error: "Server failure echoing Bearer oa_pat_super_secret_42",
      },
    });

    await import("../src/folder-picker.ts");
    await flushUi();

    const folderInput = document.getElementById(
      "folder-input",
    ) as HTMLInputElement;
    document.getElementById("pick-folder-btn")?.click();
    Object.defineProperty(folderInput, "files", {
      value: [makeWebkitFile("site/index.html", "<h1>Hi</h1>")],
      configurable: true,
    });
    folderInput.dispatchEvent(new Event("change"));

    const status = document.getElementById("status") as HTMLDivElement;
    await vi.waitFor(() => {
      expect(status.hidden).toBe(false);
      expect(status.dataset.kind).toBe("error");
    });
    expect(status.getAttribute("role")).toBe("alert");
    expect(document.body.textContent).not.toContain("oa_pat_super_secret_42");
    expect(document.body.textContent).not.toContain("Bearer");
  });

  it("ignores unrelated chrome.storage.onChanged keys so published state and feedback stay intact", async () => {
    const { tabCreated, emitStorageChange, store } = setupFolderPickerEnv({
      instances: [
        {
          id: "inst_1",
          label: "HQ",
          url: "https://hq.open-artifacts.app",
          auth: { kind: "pat", accessToken: "oa_pat_test" },
        },
        {
          id: "inst_2",
          label: "Personal",
          url: "https://personal.open-artifacts.app",
          auth: { kind: "pat", accessToken: "oa_pat_2" },
        },
      ],
      activeInstanceId: "inst_1",
    });

    await import("../src/folder-picker.ts");
    await flushUi();

    const folderInput = document.getElementById(
      "folder-input",
    ) as HTMLInputElement;
    document.getElementById("pick-folder-btn")?.click();
    Object.defineProperty(folderInput, "files", {
      value: [makeWebkitFile("site/index.html", "<h1>Published</h1>")],
      configurable: true,
    });
    folderInput.dispatchEvent(new Event("change"));
    await tabCreated;

    const openPageBtn = document.getElementById(
      "open-page-btn",
    ) as HTMLButtonElement;
    const status = document.getElementById("status") as HTMLDivElement;
    expect(openPageBtn.hidden).toBe(false);
    expect(status.dataset.kind).toBe("success");

    // Unrelated urlArtifacts history write must NOT clear feedback or hide Open page
    emitStorageChange(
      { [STORAGE_KEYS.urlArtifacts]: { newValue: {} } },
      "local",
    );
    await flushUi();
    expect(openPageBtn.hidden).toBe(false);
    expect(status.hidden).toBe(false);
    expect(status.dataset.kind).toBe("success");

    // Active workspace change DOES refresh the page state
    store[STORAGE_KEYS.activeInstanceId] = "inst_2";
    emitStorageChange(
      {
        [STORAGE_KEYS.activeInstanceId]: {
          oldValue: "inst_1",
          newValue: "inst_2",
        },
      },
      "local",
    );
    await flushUi();
    expect(openPageBtn.hidden).toBe(true);
    expect(document.getElementById("instance-info")?.textContent).toContain(
      "Personal",
    );
  });

  it("shows Open settings on mid-publish 401 (showDirectoryPicker), opens settings on click, and clears after re-sign-in", async () => {
    const { store, openOptionsPage, emitStorageChange } = setupFolderPickerEnv({
      uploadsStatus: 401,
      uploadsBody: {
        error: "Invalid Bearer oa_pat_expired_secret",
      },
    });
    const dirHandle: DirectoryHandleLike = {
      kind: "directory",
      name: "demo-site",
      async *entries() {
        yield [
          "index.html",
          {
            kind: "file",
            name: "index.html",
            async getFile() {
              return new File(["<h1>Hi</h1>"], "index.html");
            },
          },
        ];
      },
    };
    window.showDirectoryPicker = vi.fn(
      async () => dirHandle,
    ) as unknown as Window["showDirectoryPicker"];

    await import("../src/folder-picker.ts");
    await flushUi();

    const pickBtn = document.getElementById(
      "pick-folder-btn",
    ) as HTMLButtonElement;
    const openSettingsBtn = document.getElementById(
      "open-settings-btn",
    ) as HTMLButtonElement;
    const openPageBtn = document.getElementById(
      "open-page-btn",
    ) as HTMLButtonElement;
    const titleInput = document.getElementById(
      "artifact-title",
    ) as HTMLInputElement;
    const progressBar = document.getElementById(
      "progress-bar",
    ) as HTMLProgressElement;
    const status = document.getElementById("status") as HTMLDivElement;

    pickBtn.click();

    await vi.waitFor(() => {
      expect(openSettingsBtn.hidden).toBe(false);
    });

    expect(status.hidden).toBe(false);
    expect(status.dataset.kind).toBe("error");
    expect(status.className).toBe("msg bad");
    expect(status.getAttribute("role")).toBe("alert");
    expect(status.textContent).toBe(
      "Your session expired. Sign in again to keep saving.",
    );
    expect(document.querySelectorAll(".msg:not([hidden])")).toHaveLength(1);
    expect(openSettingsBtn.textContent).toBe("Open settings");
    expect(openSettingsBtn.className).toBe("go");
    expect(pickBtn.hidden).toBe(true);
    expect(pickBtn.disabled).toBe(true);
    expect(openPageBtn.hidden).toBe(true);
    expect(titleInput.disabled).toBe(true);
    expect(progressBar.hidden).toBe(true);
    expect(document.body.textContent).not.toContain("oa_pat_expired_secret");

    openSettingsBtn.click();
    expect(openOptionsPage).toHaveBeenCalledTimes(1);

    // Unrelated workspace edit (without changing the active workspace's token) keeps 401 blocked state
    store[STORAGE_KEYS.instances] = [
      {
        id: "inst_1",
        label: "HQ",
        url: "https://hq.open-artifacts.app",
        auth: { kind: "pat", accessToken: "oa_pat_test" },
      },
      {
        id: "inst_2",
        label: "Other",
        url: "https://other.open-artifacts.app",
      },
    ];
    emitStorageChange(
      { [STORAGE_KEYS.instances]: { newValue: store[STORAGE_KEYS.instances] } },
      "local",
    );
    await flushUi();
    expect(openSettingsBtn.hidden).toBe(false);
    expect(status.hidden).toBe(false);
    expect(status.textContent).toBe(
      "Your session expired. Sign in again to keep saving.",
    );

    // Re-signing in updates storage with a fresh token and clears the error + Open settings button
    store[STORAGE_KEYS.instances] = [
      {
        id: "inst_1",
        label: "HQ",
        url: "https://hq.open-artifacts.app",
        auth: { kind: "oauth", accessToken: "oa_fresh_token" },
      },
    ];
    emitStorageChange(
      { [STORAGE_KEYS.instances]: { newValue: store[STORAGE_KEYS.instances] } },
      "local",
    );
    await flushUi();

    expect(openSettingsBtn.hidden).toBe(true);
    expect(pickBtn.hidden).toBe(false);
    expect(pickBtn.disabled).toBe(false);
    expect(pickBtn.textContent).toBe("Choose folder...");
    expect(titleInput.disabled).toBe(false);
    expect(status.hidden).toBe(true);
  });

  it("shows Open settings on mid-publish 401 in webkitdirectory fallback mode and clears after re-sign-in", async () => {
    const { store, openOptionsPage, emitStorageChange } = setupFolderPickerEnv({
      uploadsStatus: 401,
      uploadsBody: { error: "Token expired" },
    });

    await import("../src/folder-picker.ts");
    await flushUi();

    const pickBtn = document.getElementById(
      "pick-folder-btn",
    ) as HTMLButtonElement;
    const openSettingsBtn = document.getElementById(
      "open-settings-btn",
    ) as HTMLButtonElement;
    const folderInput = document.getElementById(
      "folder-input",
    ) as HTMLInputElement;
    const status = document.getElementById("status") as HTMLDivElement;

    pickBtn.click();
    Object.defineProperty(folderInput, "files", {
      value: [makeWebkitFile("site/index.html", "<h1>Hi</h1>")],
      configurable: true,
    });
    folderInput.dispatchEvent(new Event("change"));

    await vi.waitFor(() => {
      expect(openSettingsBtn.hidden).toBe(false);
    });

    expect(status.textContent).toBe(
      "Your session expired. Sign in again to keep saving.",
    );
    expect(status.getAttribute("role")).toBe("alert");
    expect(pickBtn.hidden).toBe(true);

    openSettingsBtn.click();
    expect(openOptionsPage).toHaveBeenCalledTimes(1);

    store[STORAGE_KEYS.instances] = [
      {
        id: "inst_1",
        label: "HQ",
        url: "https://hq.open-artifacts.app",
        auth: { kind: "pat", accessToken: "oa_pat_reauthed" },
      },
    ];
    emitStorageChange(
      { [STORAGE_KEYS.instances]: { newValue: store[STORAGE_KEYS.instances] } },
      "local",
    );
    await flushUi();

    expect(openSettingsBtn.hidden).toBe(true);
    expect(pickBtn.hidden).toBe(false);
    expect(status.hidden).toBe(true);
  });

  it("restores ready state without blocking fresh credentials when a delayed 401 arrives after mid-upload re-sign-in (showDirectoryPicker)", async () => {
    const { store, emitStorageChange } = setupFolderPickerEnv({
      instances: [
        {
          id: "inst_1",
          label: "HQ",
          url: "https://hq.open-artifacts.app",
          auth: { kind: "pat", accessToken: "oa_pat_old" },
        },
      ],
      activeInstanceId: "inst_1",
    });

    let resolveUploadResponse!: (res: Response) => void;
    let uploadStarted!: () => void;
    const uploadStartedPromise = new Promise<void>((resolve) => {
      uploadStarted = resolve;
    });
    const baseFetch = globalThis.fetch;
    let uploadFetchCount = 0;
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/v1/uploads")) {
          uploadFetchCount += 1;
          uploadStarted();
          return new Promise<Response>((resolve) => {
            resolveUploadResponse = resolve;
          });
        }
        return baseFetch(input, init);
      },
    );

    const dirHandle: DirectoryHandleLike = {
      kind: "directory",
      name: "demo-site",
      async *entries() {
        yield [
          "index.html",
          {
            kind: "file",
            name: "index.html",
            async getFile() {
              return new File(["<h1>Hi</h1>"], "index.html");
            },
          },
        ];
      },
    };
    window.showDirectoryPicker = vi.fn(
      async () => dirHandle,
    ) as unknown as Window["showDirectoryPicker"];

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
    const progressBar = document.getElementById(
      "progress-bar",
    ) as HTMLProgressElement;
    const status = document.getElementById("status") as HTMLDivElement;

    pickBtn.click();
    await uploadStartedPromise;
    expect(progressBar.hidden).toBe(false);

    // User re-signs in with fresh credentials while the old upload request is still in flight
    store[STORAGE_KEYS.instances] = [
      {
        id: "inst_1",
        label: "HQ",
        url: "https://hq.open-artifacts.app",
        auth: { kind: "pat", accessToken: "oa_pat_fresh" },
      },
    ];
    emitStorageChange(
      { [STORAGE_KEYS.instances]: { newValue: store[STORAGE_KEYS.instances] } },
      "local",
    );
    await flushUi();

    // Delayed 401 arrives for the old token
    resolveUploadResponse(
      new Response(JSON.stringify({ error: "Token expired" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await vi.waitFor(() => {
      expect(progressBar.hidden).toBe(true);
      expect(pickBtn.disabled).toBe(false);
    });

    expect(uploadFetchCount).toBe(1);
    expect(openSettingsBtn.hidden).toBe(true);
    expect(pickBtn.hidden).toBe(false);
    expect(pickBtn.textContent).toBe("Choose folder...");
    expect(titleInput.disabled).toBe(false);
    expect(status.hidden).toBe(true);

    // Subsequent storage event must NOT re-block the fresh credentials
    store[STORAGE_KEYS.instances] = [
      {
        id: "inst_1",
        label: "HQ",
        url: "https://hq.open-artifacts.app",
        auth: { kind: "pat", accessToken: "oa_pat_fresh" },
      },
      {
        id: "inst_2",
        label: "Other",
        url: "https://other.open-artifacts.app",
      },
    ];
    emitStorageChange(
      { [STORAGE_KEYS.instances]: { newValue: store[STORAGE_KEYS.instances] } },
      "local",
    );
    await flushUi();
    expect(openSettingsBtn.hidden).toBe(true);
    expect(pickBtn.hidden).toBe(false);
    expect(pickBtn.disabled).toBe(false);
  });

  it("restores ready state without blocking fresh credentials when a delayed 401 arrives after mid-upload re-sign-in (webkitdirectory)", async () => {
    const { store, emitStorageChange } = setupFolderPickerEnv({
      instances: [
        {
          id: "inst_1",
          label: "HQ",
          url: "https://hq.open-artifacts.app",
          auth: { kind: "pat", accessToken: "oa_pat_old" },
        },
      ],
      activeInstanceId: "inst_1",
    });

    let resolveUploadResponse!: (res: Response) => void;
    let uploadStarted!: () => void;
    const uploadStartedPromise = new Promise<void>((resolve) => {
      uploadStarted = resolve;
    });
    const baseFetch = globalThis.fetch;
    let uploadFetchCount = 0;
    vi.stubGlobal(
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith("/api/v1/uploads")) {
          uploadFetchCount += 1;
          uploadStarted();
          return new Promise<Response>((resolve) => {
            resolveUploadResponse = resolve;
          });
        }
        return baseFetch(input, init);
      },
    );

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
    const progressBar = document.getElementById(
      "progress-bar",
    ) as HTMLProgressElement;
    const folderInput = document.getElementById(
      "folder-input",
    ) as HTMLInputElement;
    const status = document.getElementById("status") as HTMLDivElement;

    pickBtn.click();
    Object.defineProperty(folderInput, "files", {
      value: [makeWebkitFile("site/index.html", "<h1>Hi</h1>")],
      configurable: true,
    });
    folderInput.dispatchEvent(new Event("change"));
    await uploadStartedPromise;
    expect(progressBar.hidden).toBe(false);

    // User re-signs in with fresh credentials while the old upload request is still in flight
    store[STORAGE_KEYS.instances] = [
      {
        id: "inst_1",
        label: "HQ",
        url: "https://hq.open-artifacts.app",
        auth: { kind: "pat", accessToken: "oa_pat_fresh" },
      },
    ];
    emitStorageChange(
      { [STORAGE_KEYS.instances]: { newValue: store[STORAGE_KEYS.instances] } },
      "local",
    );
    await flushUi();

    // Delayed 401 arrives for the old token
    resolveUploadResponse(
      new Response(JSON.stringify({ error: "Token expired" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await vi.waitFor(() => {
      expect(progressBar.hidden).toBe(true);
      expect(pickBtn.disabled).toBe(false);
    });

    expect(uploadFetchCount).toBe(1);
    expect(openSettingsBtn.hidden).toBe(true);
    expect(pickBtn.hidden).toBe(false);
    expect(pickBtn.textContent).toBe("Choose folder...");
    expect(titleInput.disabled).toBe(false);
    expect(status.hidden).toBe(true);
  });
});
