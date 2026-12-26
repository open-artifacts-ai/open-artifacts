import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clipTabAsMarkdown,
  isTrustedExtensionSender,
  normalizeStoredFolderId,
  parseBackgroundMessage,
  registerContextMenus,
  reportContextMenuCaptureError,
  resolveDefaultCaptureFolderId,
} from "../src/background.ts";
import {
  CONTEXT_MENU_IDS,
  ROOT_FOLDER_SENTINEL,
  STORAGE_KEYS,
} from "../src/lib/constants.ts";

const EXT_ID = "ext_open_artifacts_test";
const EXT_BASE = `chrome-extension://${EXT_ID}/`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("background message sender & payload validation", () => {
  it("accepts only trusted extension page senders matching runtime.id without sender.tab", () => {
    expect(
      isTrustedExtensionSender(
        { id: EXT_ID, url: `${EXT_BASE}popup.html` },
        EXT_ID,
        EXT_BASE,
      ),
    ).toBe(true);

    // Extension tab (e.g. options.html opened with open_in_tab: true)
    expect(
      isTrustedExtensionSender(
        {
          id: EXT_ID,
          url: `${EXT_BASE}options.html`,
          tab: { id: 2, url: `${EXT_BASE}options.html` },
        },
        EXT_ID,
        EXT_BASE,
      ),
    ).toBe(true);

    // Content script or extension iframe inside a web tab
    expect(
      isTrustedExtensionSender(
        {
          id: EXT_ID,
          url: `${EXT_BASE}popup.html`,
          tab: { id: 1, url: "https://evil.example/page" },
        },
        EXT_ID,
        EXT_BASE,
      ),
    ).toBe(false);

    // Content script (sender.tab set without extension URL)
    expect(
      isTrustedExtensionSender(
        { id: EXT_ID, url: `${EXT_BASE}popup.html`, tab: { id: 1 } },
        EXT_ID,
        EXT_BASE,
      ),
    ).toBe(false);

    // Wrong extension ID
    expect(
      isTrustedExtensionSender(
        { id: "evil_ext", url: `${EXT_BASE}popup.html` },
        EXT_ID,
        EXT_BASE,
      ),
    ).toBe(false);

    // Untrusted web URL
    expect(
      isTrustedExtensionSender(
        { id: EXT_ID, url: "https://evil.example/page" },
        EXT_ID,
        EXT_BASE,
      ),
    ).toBe(false);

    // Missing sender / URL
    expect(isTrustedExtensionSender(undefined, EXT_ID, EXT_BASE)).toBe(false);
    expect(isTrustedExtensionSender({ id: EXT_ID }, EXT_ID, EXT_BASE)).toBe(
      false,
    );
  });

  it("validates message payloads strictly at runtime", () => {
    expect(
      parseBackgroundMessage({
        type: "CLIP_MARKDOWN",
        folderId: "fld_1",
        selectionOnly: true,
        note: "Quick thought",
        publishAsNew: false,
      }),
    ).toEqual({
      type: "CLIP_MARKDOWN",
      folderId: "fld_1",
      selectionOnly: true,
      note: "Quick thought",
      publishAsNew: false,
    });

    // Rejects unknown type, traversal folderId, non-boolean flags, oversized note
    expect(parseBackgroundMessage({ type: "EVIL" })).toBeNull();
    expect(
      parseBackgroundMessage({ type: "CLIP_MARKDOWN", folderId: "../etc" }),
    ).toBeNull();
    expect(
      parseBackgroundMessage({
        type: "CLIP_MARKDOWN",
        selectionOnly: "yes",
      }),
    ).toBeNull();
    expect(
      parseBackgroundMessage({
        type: "CLIP_MARKDOWN",
        note: "x".repeat(2001),
      }),
    ).toBeNull();
    expect(
      parseBackgroundMessage({
        type: "START_OAUTH",
        instanceId: "bad/id",
      }),
    ).toBeNull();
  });

  it("never overwrites an existing full-page artifact mapping when clipping a selection", async () => {
    const store: Record<string, unknown> = {
      [STORAGE_KEYS.instances]: [
        {
          id: "inst_1",
          label: "OA",
          url: "https://oa.example.com",
          auth: { kind: "pat", accessToken: "oa_pat_test" },
        },
      ],
      [STORAGE_KEYS.activeInstanceId]: "inst_1",
      [STORAGE_KEYS.urlArtifacts]: {
        "https://oa.example.com::https://docs.example.com/guide": {
          artifactId: "art_full_page",
          lastVersion: 1,
          title: "Full Guide",
          url: "https://oa.example.com/a/art_full_page",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
      },
    };

    const artifactEndpoints: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.includes("/api/v1/folders")) {
          return new Response(
            JSON.stringify({
              items: [{ id: "fld_cap", name: "Captures", parentId: null }],
              nextCursor: null,
            }),
            { status: 200 },
          );
        }
        if (method === "POST" && url.endsWith("/api/v1/uploads")) {
          return new Response(
            JSON.stringify({
              uploadId: "up_sel_1",
              artifactId: "art_sel_new",
              url: "https://oa.example.com/api/v1/uploads/up_sel_1",
              expiresAt: "2026-12-24T05:00:00.000Z",
            }),
            { status: 201 },
          );
        }
        if (method === "PUT") {
          return new Response(null, { status: 204 });
        }
        if (method === "POST" && url.includes("/api/v1/artifacts")) {
          artifactEndpoints.push(url);
          return new Response(
            JSON.stringify({
              id: "art_sel_new",
              version: 1,
              url: "https://oa.example.com/a/art_sel_new",
              title: "Guide",
            }),
            { status: 201 },
          );
        }
        return new Response("Not Found", { status: 404 });
      }),
    );

    let callCount = 0;
    vi.stubGlobal("chrome", {
      runtime: { id: EXT_ID, getURL: (p: string) => `${EXT_BASE}${p}` },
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
      scripting: {
        async executeScript() {
          callCount += 1;
          if (callCount === 1) return [{ result: undefined }];
          return [
            {
              result: {
                title: "Guide",
                sourceUrl: "https://docs.example.com/guide",
                html: "<p>Selected quote</p>",
                selectionText: "Selected quote",
                mode: "selection",
                capturedAt: "2026-12-24T04:00:00.000Z",
              },
            },
          ];
        },
      },
    });

    const result = await clipTabAsMarkdown(
      { id: 7, url: "https://docs.example.com/guide", title: "Guide" },
      { selectionOnly: true },
    );

    expect(result.id).toBe("art_sel_new");
    // Must POST to /api/v1/artifacts (new private artifact), NEVER /api/v1/artifacts/art_full_page/versions
    expect(artifactEndpoints).toEqual([
      "https://oa.example.com/api/v1/artifacts",
    ]);
    // Existing full-page mapping stays intact
    const map = store[STORAGE_KEYS.urlArtifacts] as Record<
      string,
      { artifactId: string }
    >;
    expect(
      map["https://oa.example.com::https://docs.example.com/guide"]?.artifactId,
    ).toBe("art_full_page");
  });

  it("normalizes ROOT_FOLDER_SENTINEL to null and resolves default capture folder semantics", () => {
    expect(normalizeStoredFolderId(ROOT_FOLDER_SENTINEL)).toBeNull();
    expect(normalizeStoredFolderId("__root__")).toBeNull();
    expect(normalizeStoredFolderId(null)).toBeNull();
    expect(normalizeStoredFolderId(undefined)).toBeNull();
    expect(normalizeStoredFolderId("fld_notes")).toBe("fld_notes");

    expect(resolveDefaultCaptureFolderId(ROOT_FOLDER_SENTINEL)).toBeNull();
    expect(resolveDefaultCaptureFolderId(null)).toBeUndefined();
    expect(resolveDefaultCaptureFolderId(undefined)).toBeUndefined();
    expect(resolveDefaultCaptureFolderId("fld_notes")).toBe("fld_notes");
  });

  it("registers clean context menu actions for saving page, selection, and local folder", () => {
    const created: Array<{ id: string; title: string; contexts: string[] }> =
      [];
    vi.stubGlobal("chrome", {
      runtime: { lastError: undefined },
      contextMenus: {
        removeAll(cb?: () => void) {
          cb?.();
        },
        create(
          props: { id: string; title: string; contexts: string[] },
          cb?: () => void,
        ) {
          created.push(props);
          cb?.();
        },
      },
    });

    registerContextMenus();

    expect(created).toEqual([
      {
        id: CONTEXT_MENU_IDS.captureSelection,
        title: "Save selection to Open Artifacts",
        contexts: ["selection"],
      },
      {
        id: CONTEXT_MENU_IDS.capturePage,
        title: "Save page to Open Artifacts",
        contexts: ["page"],
      },
      {
        id: CONTEXT_MENU_IDS.publishLocalFolder,
        title: "Publish local folder...",
        contexts: ["page", "action"],
      },
    ]);
  });

  it("falls back to raw PDF capture when executeScript is unavailable on a PDF tab", async () => {
    const store: Record<string, unknown> = {
      [STORAGE_KEYS.instances]: [
        {
          id: "inst_1",
          label: "OA",
          url: "https://oa.example.com",
          auth: { kind: "pat", accessToken: "oa_pat_test" },
        },
      ],
      [STORAGE_KEYS.activeInstanceId]: "inst_1",
    };

    const publishedBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "https://docs.example.com/spec.pdf") {
          return new Response(
            new Uint8Array([37, 80, 68, 70, 45, 49, 46, 55]),
            {
              status: 200,
              headers: { "Content-Type": "application/pdf" },
            },
          );
        }
        if (method === "GET" && url.includes("/api/v1/folders")) {
          return new Response(
            JSON.stringify({
              items: [{ id: "fld_cap", name: "Captures", parentId: null }],
              nextCursor: null,
            }),
            { status: 200 },
          );
        }
        if (method === "POST" && url.endsWith("/api/v1/uploads")) {
          return new Response(
            JSON.stringify({
              uploadId: "up_pdf_1",
              artifactId: "art_pdf_1",
              url: "https://oa.example.com/api/v1/uploads/up_pdf_1",
              expiresAt: "2026-12-25T05:00:00.000Z",
            }),
            { status: 201 },
          );
        }
        if (method === "PUT") {
          return new Response(null, { status: 204 });
        }
        if (method === "POST" && url.endsWith("/api/v1/artifacts")) {
          publishedBodies.push(
            JSON.parse(String(init?.body)) as Record<string, unknown>,
          );
          return new Response(
            JSON.stringify({
              id: "art_pdf_1",
              version: 1,
              url: "https://oa.example.com/a/art_pdf_1",
              title: "Spec PDF",
            }),
            { status: 201 },
          );
        }
        return new Response("Not Found", { status: 404 });
      }),
    );

    vi.stubGlobal("chrome", {
      runtime: { id: EXT_ID, getURL: (p: string) => `${EXT_BASE}${p}` },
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
      scripting: {
        async executeScript() {
          throw new Error("Cannot access PDF viewer tab");
        },
      },
    });

    const result = await clipTabAsMarkdown({
      id: 9,
      url: "https://docs.example.com/spec.pdf",
      title: "Spec PDF",
    });

    expect(result.id).toBe("art_pdf_1");
    expect(publishedBodies[0]).toMatchObject({
      format: "pdf",
      entry: "spec.pdf",
      visibility: "private",
      folderId: "fld_cap",
    });
  });

  it("surfaces a clear actionable error when updating a previously captured artifact returns 404", async () => {
    const store: Record<string, unknown> = {
      [STORAGE_KEYS.instances]: [
        {
          id: "inst_1",
          label: "OA",
          url: "https://oa.example.com",
          auth: { kind: "pat", accessToken: "oa_pat_test" },
        },
      ],
      [STORAGE_KEYS.activeInstanceId]: "inst_1",
      [STORAGE_KEYS.urlArtifacts]: {
        "https://oa.example.com::https://docs.example.com/deleted": {
          artifactId: "art_deleted",
          lastVersion: 1,
          title: "Old Page",
          url: "https://oa.example.com/a/art_deleted",
          updatedAt: "2026-12-24T00:00:00.000Z",
        },
      },
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: { code: "not_found", message: "Not found" },
            }),
            { status: 404, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );

    let callCount = 0;
    vi.stubGlobal("chrome", {
      runtime: { id: EXT_ID, getURL: (p: string) => `${EXT_BASE}${p}` },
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
      scripting: {
        async executeScript() {
          callCount += 1;
          if (callCount === 1) return [{ result: undefined }];
          return [
            {
              result: {
                title: "Deleted",
                sourceUrl: "https://docs.example.com/deleted",
                html: "<article><p>Body</p></article>",
                selectionText: "",
                mode: "article",
                capturedAt: "2026-12-25T04:00:00.000Z",
              },
            },
          ];
        },
      },
    });

    await expect(
      clipTabAsMarkdown({
        id: 10,
        url: "https://docs.example.com/deleted",
        title: "Deleted",
      }),
    ).rejects.toThrow(/Publish as new/i);
  });

  it("persists context-menu capture errors and sets the action error badge", async () => {
    const store: Record<string, unknown> = {};
    const setBadgeText = vi.fn(async () => {});
    const setBadgeBackgroundColor = vi.fn(async () => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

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
      action: {
        setBadgeText,
        setBadgeBackgroundColor,
      },
    });

    reportContextMenuCaptureError(
      "Page",
      new Error("Check 'Publish as new' to save a new copy."),
    );
    await Promise.resolve();

    expect(store[STORAGE_KEYS.lastCaptureError]).toBe(
      "Check 'Publish as new' to save a new copy.",
    );
    expect(setBadgeText).toHaveBeenCalledWith({ text: "!" });
    expect(errSpy).toHaveBeenCalledTimes(1);
  });

  it("uses workspace and Extension settings copy when no workspace is configured", async () => {
    const store: Record<string, unknown> = {};
    vi.stubGlobal("chrome", {
      runtime: { id: EXT_ID, getURL: (p: string) => `${EXT_BASE}${p}` },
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
    });

    await expect(
      clipTabAsMarkdown({
        id: 11,
        url: "https://docs.example.com/intro",
        title: "Intro",
      }),
    ).rejects.toThrow(
      "No Open Artifacts workspace configured. Open Extension settings to add one.",
    );
  });
});
