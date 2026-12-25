import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clipTabAsMarkdown,
  isTrustedExtensionSender,
  normalizeStoredFolderId,
  parseBackgroundMessage,
} from "../src/background.ts";
import { ROOT_FOLDER_SENTINEL, STORAGE_KEYS } from "../src/lib/constants.ts";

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

    // Content script (sender.tab set)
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

  it("normalizes ROOT_FOLDER_SENTINEL to null for context-menu captures", () => {
    expect(normalizeStoredFolderId(ROOT_FOLDER_SENTINEL)).toBeNull();
    expect(normalizeStoredFolderId("__root__")).toBeNull();
    expect(normalizeStoredFolderId(null)).toBeNull();
    expect(normalizeStoredFolderId(undefined)).toBeNull();
    expect(normalizeStoredFolderId("fld_notes")).toBe("fld_notes");
  });
});
