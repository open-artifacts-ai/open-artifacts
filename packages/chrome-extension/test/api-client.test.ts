import { describe, expect, it } from "vitest";
import { buildPublishPayload, OaApiClient } from "../src/lib/api-client.ts";
import { MAX_FILE_BYTES } from "../src/lib/constants.ts";
import {
  assertFileSizeWithinLimit,
  detectRawFileType,
} from "../src/lib/file-capture.ts";

describe("buildPublishPayload", () => {
  it("creates new artifacts as private with optional folderId and reserved id", () => {
    const payload = buildPublishPayload({
      title: "My Page",
      format: "html",
      uploadedFiles: { "index.html": { uploadId: "up_1" } },
      entry: "index.html",
      reservedArtifactId: "art_reserved",
      folderId: "fld_42",
    });

    expect(payload.endpoint).toBe("/api/v1/artifacts");
    expect(payload.body).toEqual({
      id: "art_reserved",
      title: "My Page",
      format: "html",
      files: { "index.html": { uploadId: "up_1" } },
      entry: "index.html",
      visibility: "private",
      folderId: "fld_42",
    });
  });

  it("publishes next version to /api/v1/artifacts/:id/versions without folderId", () => {
    const payload = buildPublishPayload({
      title: "My Page",
      format: "html",
      uploadedFiles: { "index.html": { uploadId: "up_2" } },
      entry: "index.html",
      existingArtifactId: "art_existing",
      folderId: "fld_42",
    });

    expect(payload.endpoint).toBe("/api/v1/artifacts/art_existing/versions");
    expect(payload.body.folderId).toBeUndefined();
    expect(payload.body.id).toBeUndefined();
    expect(payload.body.visibility).toBeUndefined();
  });
});

describe("OaApiClient", () => {
  it("uploads files via signed URL without sending Bearer token on PUT, then publishes privately", async () => {
    const calls: Array<{
      url: string;
      method: string;
      auth: string | null;
      body?: unknown;
    }> = [];
    let uploadCount = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const method = init?.method ?? "GET";
      const auth = headers.get("Authorization");
      calls.push({ url, method, auth });

      if (
        url === "https://oa.example.com/api/v1/uploads" &&
        method === "POST"
      ) {
        uploadCount += 1;
        return new Response(
          JSON.stringify({
            uploadId: `up_${uploadCount}`,
            artifactId: "art_new_1",
            url: `https://uploads.oa.example.com/api/v1/uploads/up_${uploadCount}?sig=abc`,
            expiresAt: "2026-12-07T00:00:00Z",
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }

      if (
        url.startsWith("https://uploads.oa.example.com/") &&
        method === "PUT"
      ) {
        return new Response(null, { status: 204 });
      }

      if (
        url === "https://oa.example.com/api/v1/artifacts" &&
        method === "POST"
      ) {
        const parsed = JSON.parse(String(init?.body)) as Record<
          string,
          unknown
        >;
        expect(parsed.visibility).toBe("private");
        expect(parsed.id).toBe("art_new_1");
        expect(parsed.folderId).toBe("fld_1");
        return new Response(
          JSON.stringify({
            id: "art_new_1",
            version: 1,
            url: "https://oa.example.com/a/art_new_1",
            title: "Report",
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response("Not Found", { status: 404 });
    };

    const client = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "secret_token_123",
      fetchFn: fakeFetch,
    });

    const result = await client.publishFiles({
      title: "Report",
      format: "pdf",
      entry: "report.pdf",
      folderId: "fld_1",
      files: [
        {
          path: "report.pdf",
          bytes: new Uint8Array([37, 80, 68, 70]),
          contentType: "application/pdf",
        },
      ],
    });

    expect(result.id).toBe("art_new_1");
    expect(result.version).toBe(1);
    expect(calls).toHaveLength(3);
    // POST /api/v1/uploads has Bearer token on instance origin
    expect(calls[0].auth).toBe("Bearer secret_token_123");
    // PUT signed URL must NOT receive Bearer token
    expect(calls[1].auth).toBeNull();
    // POST /api/v1/artifacts has Bearer token on instance origin
    expect(calls[2].auth).toBe("Bearer secret_token_123");
  });

  it("enforces 25 MB single-file upload limit", () => {
    expect(() =>
      assertFileSizeWithinLimit(MAX_FILE_BYTES + 1, "big.pdf"),
    ).toThrow(/25 MB/);
    expect(() => assertFileSizeWithinLimit(0, "empty.pdf")).toThrow(/empty/);
  });

  it("detects raw PDF, image, Markdown, and CSV files", () => {
    expect(detectRawFileType("https://example.com/paper.pdf")?.format).toBe(
      "pdf",
    );
    expect(detectRawFileType("https://example.com/photo.png")?.format).toBe(
      "image",
    );
    expect(detectRawFileType("https://example.com/notes.md")?.format).toBe(
      "markdown",
    );
    expect(detectRawFileType("https://example.com/data.csv")?.format).toBe(
      "code",
    );
    expect(
      detectRawFileType("https://example.com/download", "application/pdf")
        ?.format,
    ).toBe("pdf");
    expect(
      detectRawFileType("https://example.com/page", "text/html; charset=utf-8"),
    ).toBeNull();
  });

  it("filters out sealed folders and handles 404 when folders feature is off", async () => {
    const client = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "tok",
      fetchFn: async () =>
        new Response(
          JSON.stringify({
            items: [
              { id: "f1", name: "Work", parentId: null, kind: "normal" },
              { id: "f2", name: "Memory", parentId: null, kind: "sealed" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });

    const folders = await client.listFolders();
    expect(folders).toEqual([
      { id: "f1", name: "Work", parentId: null, kind: "normal" },
    ]);

    const disabledClient = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "tok",
      fetchFn: async () => new Response(null, { status: 404 }),
    });
    expect(await disabledClient.listFolders()).toEqual([]);
  });
});
