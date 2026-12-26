// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORAGE_KEYS } from "../src/lib/constants.ts";

const POPUP_HTML = readFileSync(
  resolve(import.meta.dirname, "../public/popup.html"),
  "utf8",
).replace(/<link[^>]*>/gi, "");

async function flushUi(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
    await Promise.resolve();
  }
}

function setupChromeMock(opts: {
  instances?: unknown[];
  activeInstanceId?: string;
  urlArtifacts?: Record<string, unknown>;
  lastFolderByInstance?: Record<string, string>;
  tab?: { id: number; windowId: number; url: string; title: string };
  selectionText?: string;
  selectionPromise?: () => Promise<Array<{ result: string }>>;
  screenshotDataUrl?: string | Error;
  folders?: Array<{
    id: string;
    name: string;
    parentId: string | null;
    depth?: number;
  }>;
  foldersStatus?: number;
  permissionPromise?: () => Promise<boolean>;
  sendMessageImpl?: (msg: unknown) => Promise<unknown>;
}) {
  const store: Record<string, unknown> = {
    [STORAGE_KEYS.instances]: opts.instances ?? [
      {
        id: "inst_1",
        label: "Studio",
        url: "https://oa.example.com",
        auth: { kind: "pat", accessToken: "oa_pat_test" },
      },
    ],
    [STORAGE_KEYS.activeInstanceId]: opts.activeInstanceId ?? "inst_1",
    ...(opts.urlArtifacts
      ? { [STORAGE_KEYS.urlArtifacts]: opts.urlArtifacts }
      : {}),
    ...(opts.lastFolderByInstance
      ? { [STORAGE_KEYS.lastFolderByInstance]: opts.lastFolderByInstance }
      : {}),
  };

  const tab = opts.tab ?? {
    id: 42,
    windowId: 1,
    url: "https://example.org/field-notes",
    title: "A quieter way to launch",
  };

  const sendMessage = vi.fn(
    opts.sendMessageImpl ??
      (async () => ({
        ok: true,
        data: {
          id: "art_1",
          version: 1,
          url: "https://oa.example.com/a/art_1",
          title: tab.title,
        },
      })),
  );
  const openOptionsPage = vi.fn(async () => {});
  const tabsCreate = vi.fn(async () => ({}));
  const windowClose = vi.fn();
  const storageSet = vi.fn(async (items: Record<string, unknown>) => {
    Object.assign(store, items);
  });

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
      sendMessage,
      openOptionsPage,
      getURL: (p: string) => `chrome-extension://ext_test/${p}`,
    },
    storage: {
      local: {
        async get(keys: string | string[]) {
          const list = Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          for (const k of list) if (k in store) out[k] = store[k];
          return out;
        },
        set: storageSet,
        async remove(keys: string | string[]) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) delete store[k];
        },
      },
    },
    permissions: {
      contains: vi.fn(async () => !opts.permissionPromise),
      request: vi.fn(opts.permissionPromise ?? (async () => true)),
    },
    tabs: {
      query: vi.fn(async () => [tab]),
      create: tabsCreate,
      captureVisibleTab: vi.fn(async () => {
        if (opts.screenshotDataUrl instanceof Error) {
          throw opts.screenshotDataUrl;
        }
        return (
          opts.screenshotDataUrl ??
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        );
      }),
    },
    scripting: {
      executeScript: vi.fn(
        opts.selectionPromise ??
          (async () => [{ result: opts.selectionText ?? "" }]),
      ),
    },
  });

  vi.spyOn(window, "close").mockImplementation(windowClose);

  return { sendMessage, openOptionsPage, tabsCreate, windowClose, storageSet };
}

beforeEach(() => {
  vi.resetModules();
  document.documentElement.innerHTML = POPUP_HTML;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("chrome-extension popup UI (#5726 DoR v6)", () => {
  it("renders Clip to Library with private-by-default Captures target and saves full page", async () => {
    const mocks = setupChromeMock({
      folders: [{ id: "fld_notes", name: "Research notes", parentId: null }],
    });
    await import("../src/popup.ts");
    await flushUi();

    expect(document.getElementById("popup-title")?.textContent).toContain(
      "Clip to Library",
    );
    expect(document.body.textContent).toContain("Only me");
    expect(document.body.textContent).toContain("Saving uses no AI credits.");
    expect(document.getElementById("folder-btn-label")?.textContent).toBe(
      "Captures",
    );
    expect(document.getElementById("preview-title")?.textContent).toBe(
      "A quieter way to launch",
    );
    expect(document.getElementById("minihelp-text")?.textContent).toBe(
      "Page text and images · example.org",
    );
    expect(document.body.textContent).not.toContain("—");

    document.getElementById("capture-btn")?.click();
    await flushUi();

    expect(mocks.sendMessage).toHaveBeenCalledWith({
      type: "CLIP_MARKDOWN",
      folderId: undefined,
      selectionOnly: false,
      publishAsNew: false,
    });
    expect(document.getElementById("view-saved")?.hidden).toBe(false);
    expect(document.getElementById("saved-title")?.textContent).toBe(
      "Saved to Captures",
    );

    document.getElementById("open-saved-btn")?.click();
    expect(mocks.tabsCreate).toHaveBeenCalledWith({
      url: "https://oa.example.com/a/art_1",
      active: true,
    });
  });

  it("shows Update existing page with inherited access and hides folder picker until Publish as new is checked", async () => {
    const mocks = setupChromeMock({
      urlArtifacts: {
        "https://oa.example.com::https://example.org/field-notes": {
          artifactId: "art_existing",
          lastVersion: 1,
          title: "A quieter way to launch",
          url: "https://oa.example.com/a/art_existing",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
      },
      sendMessageImpl: async () => ({
        ok: true,
        data: {
          id: "art_existing",
          version: 2,
          url: "https://oa.example.com/a/art_existing",
          title: "A quieter way to launch",
        },
      }),
    });
    await import("../src/popup.ts");
    await flushUi();

    expect(document.getElementById("version-banner")?.hidden).toBe(false);
    expect(document.getElementById("version-heading")?.textContent).toBe(
      "Update existing page",
    );
    expect(document.getElementById("destination-box")?.hidden).toBe(true);
    expect(document.getElementById("capture-btn-label")?.textContent).toBe(
      "Save v2",
    );

    // Toggling Publish as new reveals destination controls, replaces heading, hides Inherited access
    const checkbox = document.getElementById(
      "publish-as-new",
    ) as HTMLInputElement;
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event("change"));
    expect(document.getElementById("destination-box")?.hidden).toBe(false);
    expect(document.getElementById("version-heading")?.textContent).toBe(
      "Publish as new page",
    );
    expect(document.getElementById("inherited-badge")?.hidden).toBe(true);
    expect(document.getElementById("capture-btn-label")?.textContent).toBe(
      "Save new",
    );

    // Toggle back to update in place
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change"));
    expect(document.getElementById("destination-box")?.hidden).toBe(true);
    expect(document.getElementById("version-heading")?.textContent).toBe(
      "Update existing page",
    );
    expect(document.getElementById("inherited-badge")?.hidden).toBe(false);

    document.getElementById("capture-btn")?.click();
    await flushUi();

    expect(mocks.sendMessage).toHaveBeenCalledWith({
      type: "CLIP_MARKDOWN",
      folderId: undefined,
      selectionOnly: false,
      publishAsNew: false,
    });
    expect(document.getElementById("saved-title")?.textContent).toBe(
      "Updated to v2",
    );
    expect(document.getElementById("saved-private")?.hidden).toBe(true);
    expect(document.getElementById("saved-meta")?.textContent).toBe(
      "Studio · Access unchanged",
    );
  });

  it("blocks Save while Selection preview is loading and when no text is selected", async () => {
    let resolveSel!: (v: Array<{ result: string }>) => void;
    const mocks = setupChromeMock({
      selectionPromise: () =>
        new Promise((r) => {
          resolveSel = r;
        }),
    });
    await import("../src/popup.ts");
    await flushUi();

    document.getElementById("tab-selection")?.click();
    await flushUi();

    expect(
      (document.getElementById("capture-btn") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(document.getElementById("preview-subtitle")?.textContent).toBe(
      "Reading selected text...",
    );

    resolveSel([{ result: "" }]);
    await flushUi();

    expect(document.getElementById("mode-issue")?.hidden).toBe(false);
    expect(document.getElementById("mode-issue")?.textContent).toBe(
      "Select text on the page first, or choose Full page.",
    );
    expect(
      (document.getElementById("capture-btn") as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it("previews selection text and sends CLIP_MARKDOWN with selectionOnly=true", async () => {
    const mocks = setupChromeMock({
      selectionText: "Start with a small group.",
    });
    await import("../src/popup.ts");
    await flushUi();

    document.getElementById("tab-selection")?.click();
    await flushUi();

    expect(document.getElementById("preview-subtitle")?.textContent).toContain(
      "Start with a small group.",
    );
    document.getElementById("capture-btn")?.click();
    await flushUi();

    expect(mocks.sendMessage).toHaveBeenCalledWith({
      type: "CLIP_MARKDOWN",
      folderId: undefined,
      selectionOnly: true,
    });
  });

  it("previews visible screenshot and sends CAPTURE_SCREENSHOT", async () => {
    const mocks = setupChromeMock({});
    await import("../src/popup.ts");
    await flushUi();

    document.getElementById("tab-screenshot")?.click();
    await flushUi();

    const img = document.getElementById(
      "preview-thumb-img",
    ) as HTMLImageElement;
    expect(img.hidden).toBe(false);
    expect(img.src.startsWith("data:image/png;base64,")).toBe(true);

    document.getElementById("capture-btn")?.click();
    await flushUi();

    expect(mocks.sendMessage).toHaveBeenCalledWith({
      type: "CAPTURE_SCREENSHOT",
      folderId: undefined,
    });
  });

  it("shows signed-out view when active instance has no token and transitions to Sign in again on 401", async () => {
    const mocks = setupChromeMock({
      instances: [
        { id: "inst_1", label: "Studio", url: "https://oa.example.com" },
      ],
    });
    await import("../src/popup.ts");
    await flushUi();

    expect(document.getElementById("view-signed-out")?.hidden).toBe(false);
    expect(document.getElementById("signed-out-title")?.textContent).toBe(
      "Sign in to save",
    );
    expect(document.activeElement?.id).not.toBe("signin-btn");
    document.getElementById("signin-btn")?.click();
    expect(mocks.openOptionsPage).toHaveBeenCalledTimes(1);
  });

  it("transitions to Sign in again on 401 during save", async () => {
    setupChromeMock({
      sendMessageImpl: async () => ({
        ok: false,
        error: "HTTP 401 authentication required",
      }),
    });
    await import("../src/popup.ts");
    await flushUi();

    document.getElementById("capture-btn")?.click();
    await flushUi();

    expect(document.getElementById("view-signed-out")?.hidden).toBe(false);
    expect(document.getElementById("signed-out-title")?.textContent).toBe(
      "Sign in again",
    );
  });

  it("cancels save cleanly if user cancels while permission prompt is pending", async () => {
    let resolvePerm!: (v: boolean) => void;
    const mocks = setupChromeMock({
      permissionPromise: () =>
        new Promise((r) => {
          resolvePerm = r;
        }),
    });
    await import("../src/popup.ts");
    await flushUi();

    document.getElementById("capture-btn")?.click();
    await flushUi();
    expect(document.getElementById("view-busy")?.hidden).toBe(false);

    document.getElementById("cancel-busy-btn")?.click();
    expect(document.getElementById("view-form")?.hidden).toBe(false);

    resolvePerm(true);
    await flushUi();
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it("keeps per-capture folder override local without persisting it as default, and uses Library copy for root", async () => {
    const mocks = setupChromeMock({});
    await import("../src/popup.ts");
    await flushUi();

    document.getElementById("folder-btn")?.click();
    const list = document.getElementById("folder-list") as HTMLDivElement;
    expect(list.hidden).toBe(false);

    const rootOption = list.querySelector<HTMLElement>(
      '[data-value="__root__"]',
    );
    rootOption?.click();
    await flushUi();

    expect(document.getElementById("folder-hint")?.textContent).toBe(
      "This capture only",
    );
    expect(mocks.storageSet).not.toHaveBeenCalled();

    document.getElementById("capture-btn")?.click();
    await flushUi();

    expect(mocks.sendMessage).toHaveBeenCalledWith({
      type: "CLIP_MARKDOWN",
      folderId: null,
      selectionOnly: false,
      publishAsNew: false,
    });
    expect(document.getElementById("saved-title")?.textContent).toBe(
      "Saved to Library",
    );
    expect(document.getElementById("saved-meta")?.textContent).toBe(
      "Studio · Library",
    );
  });

  it("keeps form and shows error alert when save fails", async () => {
    setupChromeMock({
      sendMessageImpl: async () => ({
        ok: false,
        error: "Could not save. Try again.",
      }),
    });
    await import("../src/popup.ts");
    await flushUi();

    document.getElementById("capture-btn")?.click();
    await flushUi();

    expect(document.getElementById("view-form")?.hidden).toBe(false);
    expect(document.getElementById("error-banner")?.hidden).toBe(false);
    expect(document.getElementById("error-banner")?.textContent).toBe(
      "Could not save. Try again.",
    );
  });

  it("re-runs selection preview when switching workspaces while in Selection mode", async () => {
    setupChromeMock({
      instances: [
        {
          id: "inst_1",
          label: "Studio",
          url: "https://studio.open-artifacts.app",
          auth: { kind: "pat", accessToken: "oa_pat_1" },
        },
        {
          id: "inst_2",
          label: "HQ",
          url: "https://hq.open-artifacts.app",
          auth: { kind: "pat", accessToken: "oa_pat_2" },
        },
      ],
      activeInstanceId: "inst_1",
      selectionText: "Highlighted paragraph",
    });
    await import("../src/popup.ts");
    await flushUi();

    document.getElementById("tab-selection")?.click();
    await flushUi();
    expect(document.getElementById("preview-subtitle")?.textContent).toContain(
      "Highlighted paragraph",
    );

    const select = document.getElementById(
      "instance-select",
    ) as HTMLSelectElement;
    select.value = "inst_2";
    select.dispatchEvent(new Event("change"));
    await flushUi();

    expect(document.getElementById("preview-subtitle")?.textContent).toContain(
      "Highlighted paragraph",
    );
    expect(
      (document.getElementById("capture-btn") as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it("honors saved Library root default even when folder listing fails offline", async () => {
    setupChromeMock({
      foldersStatus: 503,
      lastFolderByInstance: {
        "https://oa.example.com": "__root__",
      },
    });
    await import("../src/popup.ts");
    await flushUi();

    expect(document.getElementById("folder-btn-label")?.textContent).toBe(
      "None (Library root)",
    );
    expect(document.getElementById("folder-hint")?.textContent).toBe(
      "Default folder",
    );
  });

  it("supports keyboard navigation across capture modes and Ctrl+Enter to save", async () => {
    const mocks = setupChromeMock({
      selectionText: "Keyboard clipped quote",
    });
    await import("../src/popup.ts");
    await flushUi();

    const tabFull = document.getElementById("tab-full") as HTMLButtonElement;
    const tabSelection = document.getElementById(
      "tab-selection",
    ) as HTMLButtonElement;
    tabFull.focus();
    tabFull.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
    await flushUi();

    expect(tabSelection.getAttribute("aria-pressed")).toBe("true");
    expect(document.getElementById("preview-subtitle")?.textContent).toContain(
      "Keyboard clipped quote",
    );

    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        bubbles: true,
      }),
    );
    await flushUi();

    expect(mocks.sendMessage).toHaveBeenCalledWith({
      type: "CLIP_MARKDOWN",
      folderId: undefined,
      selectionOnly: true,
    });
    expect(document.getElementById("view-saved")?.hidden).toBe(false);
    expect(document.activeElement?.id).toBe("open-saved-btn");
  });

  it("shows a clear error when optional host permission is denied on Save", async () => {
    setupChromeMock({
      permissionPromise: async () => false,
    });
    await import("../src/popup.ts");
    await flushUi();

    document.getElementById("capture-btn")?.click();
    await flushUi();

    expect(document.getElementById("view-form")?.hidden).toBe(false);
    expect(document.getElementById("error-banner")?.hidden).toBe(false);
    expect(document.getElementById("error-banner")?.textContent).toMatch(
      /Allow site access when prompted or in Extension settings/i,
    );
  });

  it("does not focus Cancel on Save and ignores repeated Ctrl+Enter keydown events", async () => {
    let resolvePerm!: (v: boolean) => void;
    const mocks = setupChromeMock({
      permissionPromise: () =>
        new Promise((r) => {
          resolvePerm = r;
        }),
    });
    await import("../src/popup.ts");
    await flushUi();

    // Repeated Ctrl+Enter must be ignored
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        repeat: true,
        bubbles: true,
      }),
    );
    await flushUi();
    expect(document.getElementById("view-busy")?.hidden).toBe(true);

    // Non-repeated Ctrl+Enter starts Save without moving focus onto Cancel
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        repeat: false,
        bubbles: true,
      }),
    );
    await flushUi();
    expect(document.getElementById("view-busy")?.hidden).toBe(false);
    expect(document.activeElement?.id).not.toBe("cancel-busy-btn");

    resolvePerm(true);
    await flushUi();
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("surfaces and clears a pending context-menu capture error when popup opens", async () => {
    setupChromeMock({});
    await chrome.storage.local.set({
      [STORAGE_KEYS.lastCaptureError]:
        "Previously captured page was deleted or is no longer accessible. Check 'Publish as new' to save a new copy.",
    });

    await import("../src/popup.ts");
    await flushUi();

    expect(document.getElementById("view-form")?.hidden).toBe(false);
    expect(document.getElementById("error-banner")?.hidden).toBe(false);
    expect(document.getElementById("error-banner")?.textContent).toContain(
      "Check 'Publish as new'",
    );
    const remaining = await chrome.storage.local.get(
      STORAGE_KEYS.lastCaptureError,
    );
    expect(remaining[STORAGE_KEYS.lastCaptureError]).toBeUndefined();
  });

  it("uses Extension settings and workspace copy when no workspace is configured", async () => {
    setupChromeMock({ instances: [], activeInstanceId: "" });
    await import("../src/popup.ts");
    await flushUi();

    expect(document.getElementById("view-signed-out")?.hidden).toBe(false);
    const copy = document.getElementById("signed-out-copy")?.textContent ?? "";
    expect(copy).toBe(
      "Connect an Open Artifacts workspace in Extension settings to start saving captures.",
    );
    expect(copy).not.toMatch(/Extension Options|\binstance\b|—/i);
  });

  it("uses Extension settings copy when folder loading hits missing host permission", async () => {
    setupChromeMock({});
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });
    vi.spyOn(chrome.permissions, "contains").mockResolvedValue(false);

    await import("../src/popup.ts");
    await flushUi();

    const banner = document.getElementById("error-banner");
    expect(banner?.hidden).toBe(false);
    expect(banner?.textContent).toBe(
      "Site access for oa.example.com is not granted yet. Click Save to grant access, or allow it in Extension settings.",
    );
    expect(banner?.textContent).not.toMatch(
      /Extension Options|\binstance\b|—/i,
    );
  });
});
