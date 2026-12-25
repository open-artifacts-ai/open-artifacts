import { IpcValidationError, validateIpcRequest } from "@oa/desktop-core";
import { describe, expect, it } from "vitest";
import {
  listQuickCaptureFolders,
  saveQuickCapture,
} from "../src/main/quick-capture.ts";

const VALID_SENDER = {
  url: "app://desktop/index.html",
  isMainFrame: true,
} as const;

const SAMPLE_PNG_DATA_URL = `data:image/png;base64,${Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]).toString("base64")}`;

describe("Desktop Quick Capture IPC & save path", () => {
  it("validates capture:open-quick-capture and capture:quick-save with pinned sender", () => {
    expect(
      validateIpcRequest(
        "capture:open-quick-capture",
        {},
        { sender: VALID_SENDER },
      ),
    ).toEqual({});
    expect(
      validateIpcRequest(
        "capture:quick-save",
        { kind: "note", content: "Remember this" },
        { sender: VALID_SENDER },
      ),
    ).toEqual({ kind: "note", content: "Remember this" });

    expect(() =>
      validateIpcRequest(
        "capture:quick-save",
        { kind: "note", content: "hi" },
        { sender: { url: "https://evil.example", isMainFrame: true } },
      ),
    ).toThrow(IpcValidationError);

    expect(() =>
      validateIpcRequest(
        "capture:quick-save",
        { kind: "url", content: "javascript:alert(1)" },
        { sender: VALID_SENDER },
      ),
    ).toThrow(IpcValidationError);
  });

  it("fails closed when no active signed-in workspace is present", async () => {
    await expect(
      saveQuickCapture({
        origin: null,
        token: "tok",
        payload: { kind: "text", content: "hello" },
      }),
    ).rejects.toThrow(/Sign in/i);

    await expect(
      saveQuickCapture({
        origin: "https://oa.example.com",
        token: "",
        payload: { kind: "text", content: "hello" },
      }),
    ).rejects.toThrow(/Sign in/i);
  });

  it("auto-creates private Captures folder and saves text capture privately", async () => {
    const calls: Array<{
      method: string;
      url: string;
      body?: Record<string, unknown>;
    }> = [];
    const saved = await saveQuickCapture({
      origin: "https://oa.example.com",
      token: "oa_pat_desktop",
      capturedAt: "2026-12-24T04:00:00.000Z",
      payload: {
        kind: "url",
        content: "https://example.com/article?utm_source=x",
        note: "Read later",
      },
      fetchFn: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body =
          method === "POST" && init?.body
            ? (JSON.parse(String(init.body)) as Record<string, unknown>)
            : undefined;
        calls.push({ method, url, body });

        if (method === "GET" && url.includes("/api/v1/folders")) {
          return new Response(JSON.stringify({ items: [] }), { status: 200 });
        }
        if (method === "POST" && url.endsWith("/api/v1/folders")) {
          return new Response(
            JSON.stringify({ id: "fld_cap", name: "Captures" }),
            { status: 201 },
          );
        }
        if (method === "POST" && url.endsWith("/api/v1/artifacts")) {
          return new Response(
            JSON.stringify({
              id: "art_cap_1",
              version: 1,
              url: "https://oa.example.com/a/art_cap_1",
              title: "example.com",
            }),
            { status: 201 },
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    expect(saved).toEqual({
      id: "art_cap_1",
      version: 1,
      url: "https://oa.example.com/a/art_cap_1",
      title: "example.com",
      folderId: "fld_cap",
      visibility: "private",
    });

    const createArtifact = calls.find(
      (c) => c.method === "POST" && c.url.endsWith("/api/v1/artifacts"),
    )?.body;
    expect(createArtifact?.visibility).toBe("private");
    expect(createArtifact?.format).toBe("markdown");
    expect(createArtifact?.folderId).toBe("fld_cap");
    expect(String(createArtifact?.content)).toContain("visibility: private");
    expect(String(createArtifact?.content)).toContain("> **Note:** Read later");
  });

  it("uploads PNG screenshot via signed upload without Bearer header and commits privately", async () => {
    const authHeaders: Array<{
      url: string;
      method: string;
      auth: string | null;
    }> = [];
    const saved = await saveQuickCapture({
      origin: "https://oa.example.com",
      token: "oa_pat_desktop",
      capturedAt: "2026-12-24T04:00:00.000Z",
      payload: {
        kind: "image",
        title: "UI Snap",
        imageDataUrl: SAMPLE_PNG_DATA_URL,
      },
      fetchFn: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const auth = new Headers(init?.headers).get("Authorization");
        authHeaders.push({ url, method, auth });

        if (method === "GET" && url.includes("/api/v1/folders")) {
          return new Response(
            JSON.stringify({ items: [{ id: "fld_cap", name: "Captures" }] }),
            { status: 200 },
          );
        }
        if (method === "POST" && url.endsWith("/api/v1/uploads")) {
          return new Response(
            JSON.stringify({
              uploadId: "up_img_1",
              artifactId: "art_img_1",
              url: "https://oa.example.com/api/v1/uploads/up_img_1",
            }),
            { status: 201 },
          );
        }
        if (method === "PUT") {
          return new Response(null, { status: 204 });
        }
        if (method === "POST" && url.endsWith("/api/v1/artifacts")) {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          expect(body.visibility).toBe("private");
          expect(body.format).toBe("image");
          expect(body.folderId).toBe("fld_cap");
          return new Response(
            JSON.stringify({
              id: "art_img_1",
              version: 1,
              url: "https://oa.example.com/a/art_img_1",
              title: "UI Snap",
            }),
            { status: 201 },
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    expect(saved.id).toBe("art_img_1");
    expect(saved.visibility).toBe("private");
    expect(authHeaders.find((h) => h.method === "PUT")?.auth).toBeNull();
  });

  it("maps 401/403/413/429/5xx errors cleanly", async () => {
    for (const status of [401, 403, 413, 429, 502]) {
      await expect(
        saveQuickCapture({
          origin: "https://oa.example.com",
          token: "oa_pat_desktop",
          payload: { kind: "text", content: "hi", folderId: null },
          fetchFn: async () => new Response("err", { status }),
        }),
      ).rejects.toThrow(new RegExp(`HTTP ${status}`));
    }
  });

  it("routes >128 KB Markdown captures through signed upload with credentials: 'omit'", async () => {
    const seen: Array<{
      method: string;
      url: string;
      credentials?: RequestCredentials;
      auth: string | null;
    }> = [];
    const bigText = "a".repeat(150 * 1024);
    const saved = await saveQuickCapture({
      origin: "https://oa.example.com",
      token: "oa_pat_desktop",
      capturedAt: "2026-12-24T04:00:00.000Z",
      payload: { kind: "text", content: bigText, folderId: "fld_cap" },
      fetchFn: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        seen.push({
          method,
          url,
          credentials: init?.credentials,
          auth: new Headers(init?.headers).get("Authorization"),
        });
        if (method === "POST" && url.endsWith("/api/v1/uploads")) {
          return new Response(
            JSON.stringify({
              uploadId: "up_md_1",
              artifactId: "art_md_1",
              url: "https://oa.example.com/api/v1/uploads/up_md_1",
            }),
            { status: 201 },
          );
        }
        if (method === "PUT") {
          return new Response(null, { status: 204 });
        }
        if (method === "POST" && url.endsWith("/api/v1/artifacts")) {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          expect(body.id).toBe("art_md_1");
          expect(body.entry).toBe("capture.md");
          expect(body.files).toEqual({
            "capture.md": { uploadId: "up_md_1" },
          });
          expect(body.content).toBeUndefined();
          expect(body.visibility).toBe("private");
          return new Response(
            JSON.stringify({
              id: "art_md_1",
              version: 1,
              url: "https://oa.example.com/a/art_md_1",
              title: "Big",
            }),
            { status: 201 },
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    expect(saved.id).toBe("art_md_1");
    expect(seen.map((s) => s.method)).toEqual(["POST", "PUT", "POST"]);
    expect(seen.every((s) => s.credentials === "omit")).toBe(true);
    expect(seen[1]?.auth).toBeNull();
  });

  it("paginates nextCursor, recovers from 409 folder race, and rejects credentialed upload URLs", async () => {
    let listCalls = 0;
    const saved = await saveQuickCapture({
      origin: "https://oa.example.com",
      token: "oa_pat_desktop",
      payload: { kind: "text", content: "race test" },
      fetchFn: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "GET" && url.includes("/api/v1/folders")) {
          listCalls += 1;
          if (listCalls === 1) {
            return new Response(
              JSON.stringify({
                items: [{ id: "fld_1", name: "Work" }],
                nextCursor: "p2",
              }),
              { status: 200 },
            );
          }
          if (url.includes("cursor=p2") && listCalls === 2) {
            return new Response(
              JSON.stringify({ items: [], nextCursor: null }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              items: [{ id: "fld_winner", name: "Captures" }],
              nextCursor: null,
            }),
            { status: 200 },
          );
        }
        if (method === "POST" && url.endsWith("/api/v1/folders")) {
          return new Response("conflict", { status: 409 });
        }
        if (method === "POST" && url.endsWith("/api/v1/artifacts")) {
          const body = JSON.parse(String(init?.body)) as Record<
            string,
            unknown
          >;
          expect(body.folderId).toBe("fld_winner");
          return new Response(
            JSON.stringify({
              id: "art_race",
              version: 1,
              url: "https://oa.example.com/a/art_race",
            }),
            { status: 201 },
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    expect(saved.folderId).toBe("fld_winner");

    await expect(
      saveQuickCapture({
        origin: "https://oa.example.com",
        token: "oa_pat_desktop",
        payload: {
          kind: "image",
          imageDataUrl: SAMPLE_PNG_DATA_URL,
          folderId: "fld_cap",
        },
        fetchFn: async (_input, init) => {
          if (init?.method === "POST") {
            return new Response(
              JSON.stringify({
                uploadId: "up_bad",
                artifactId: "art_bad",
                url: "https://user:pass@oa.example.com/api/v1/uploads/up_bad",
              }),
              { status: 201 },
            );
          }
          return new Response(null, { status: 204 });
        },
      }),
    ).rejects.toThrow(/Invalid upload reservation/i);
  });

  it("lists writable workspace folders in nested hierarchy order and filters sealed folders", async () => {
    const folders = await listQuickCaptureFolders({
      origin: "https://oa.example.com",
      token: "oa_pat_desktop",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [
              { id: "f_cap", name: "Captures", parentId: null },
              { id: "f_notes", name: "Research notes", parentId: "f_cap" },
              {
                id: "f_sealed",
                name: "Sealed",
                parentId: null,
                kind: "sealed",
              },
              { id: "f_deep", name: "Interviews", parentId: "f_notes" },
            ],
            nextCursor: null,
          }),
          { status: 200 },
        ),
    });
    expect(folders).toEqual([
      {
        id: "f_cap",
        name: "Captures",
        parentId: null,
        depth: 0,
        path: "Captures",
      },
      {
        id: "f_notes",
        name: "Research notes",
        parentId: "f_cap",
        depth: 1,
        path: "Captures / Research notes",
      },
      {
        id: "f_deep",
        name: "Interviews",
        parentId: "f_notes",
        depth: 2,
        path: "Captures / Research notes / Interviews",
      },
    ]);

    const disabled = await listQuickCaptureFolders({
      origin: "https://oa.example.com",
      token: "oa_pat_desktop",
      fetchFn: async () => new Response("Not Found", { status: 404 }),
    });
    expect(disabled).toEqual([]);
  });
});
