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
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function setupChromeMock(opts: {
  instances?: unknown[];
  activeInstanceId?: string;
  tab?: { id: number; windowId: number; url: string; title: string };
  selectionText?: string;
  screenshotDataUrl?: string | Error;
  folders?: Array<{ id: string; name: string; parentId: string | null }>;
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

  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/api/v1/folders")) {
      return new Response(JSON.stringify({ items: opts.folders ?? [] }), {
        status: 200,
      });
    }
    return new Response("Not Found", { status: 404 });
  });

  vi.stubGlobal("chrome", {
    runtime: {
      sendMessage,
      openOptionsPage,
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
      contains: vi.fn(async () => true),
      request: vi.fn(async () => true),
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
      executeScript: vi.fn(async () => [{ result: opts.selectionText ?? "" }]),
    },
  });

  vi.spyOn(window, "close").mockImplementation(windowClose);

  return { sendMessage, openOptionsPage, tabsCreate, windowClose };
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

    // Zero em dashes in visible popup copy.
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

  it("blocks Save when Selection mode has no selected text and never falls back to full page", async () => {
    const mocks = setupChromeMock({ selectionText: "" });
    await import("../src/popup.ts");
    await flushUi();

    document.getElementById("tab-selection")?.click();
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
      publishAsNew: undefined,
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

  it("shows signed-out view when active instance has no token", async () => {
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
    document.getElementById("signin-btn")?.click();
    expect(mocks.openOptionsPage).toHaveBeenCalledTimes(1);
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

  it("allows selecting Library root from folder listbox and passes folderId=null", async () => {
    const mocks = setupChromeMock({});
    await import("../src/popup.ts");
    await flushUi();

    document.getElementById("folder-btn")?.click();
    const list = document.getElementById("folder-list") as HTMLDivElement;
    expect(list.hidden).toBe(false);

    const rootOption = list.querySelector<HTMLElement>('[data-value=""]');
    rootOption?.click();
    await flushUi();

    expect(document.getElementById("folder-btn-label")?.textContent).toBe(
      "None (Library root)",
    );
    document.getElementById("capture-btn")?.click();
    await flushUi();

    expect(mocks.sendMessage).toHaveBeenCalledWith({
      type: "CLIP_MARKDOWN",
      folderId: null,
      selectionOnly: false,
      publishAsNew: false,
    });
  });
});
