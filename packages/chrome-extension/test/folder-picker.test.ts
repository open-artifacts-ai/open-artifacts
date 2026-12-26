// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STORAGE_KEYS } from "../src/lib/constants.ts";

const FOLDER_PICKER_HTML = readFileSync(
  resolve(import.meta.dirname, "../public/folder-picker.html"),
  "utf8",
)
  .replace(/<link[^>]*>/gi, "")
  .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "");

async function flushUi(): Promise<void> {
  for (let i = 0; i < 16; i += 1) {
    await Promise.resolve();
  }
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
  });

  if (opts.showDirectoryPicker) {
    Object.defineProperty(window, "showDirectoryPicker", {
      value: opts.showDirectoryPicker,
      configurable: true,
      writable: true,
    });
  }
}

beforeEach(() => {
  vi.resetModules();
  document.documentElement.innerHTML = FOLDER_PICKER_HTML;
});

afterEach(() => {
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
    expect(status?.textContent).toMatch(/Site access was granted/i);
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
    expect(status?.textContent).not.toMatch(/Site access was granted/i);
  });

  it("keeps pick button disabled when no signed-in instance is configured", async () => {
    setupFolderPickerMocks({ signedIn: false });
    await import("../src/folder-picker.ts");
    await flushUi();

    const pickBtn = document.getElementById(
      "pick-folder-btn",
    ) as HTMLButtonElement;
    expect(pickBtn.disabled).toBe(true);
  });
});
