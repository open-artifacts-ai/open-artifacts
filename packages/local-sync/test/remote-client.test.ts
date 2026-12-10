import { createHash } from "node:crypto";
import { LIMITS } from "@oa/shared";
import { describe, expect, it, vi } from "vitest";
import { createHttpRemoteSyncClient } from "../src/remote-client.ts";
import { OfflineSyncError, VersionConflictError } from "../src/sync-engine.ts";

describe("createHttpRemoteSyncClient Open Artifacts REST adapter", () => {
  it("enforces HTTPS (or dev loopback), redirect:error, Bearer auth, pagination, and rejects unsafe remote paths", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchFn = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.includes("/api/v1/artifacts") && !url.includes("cursor=")) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  id: "art_1",
                  title: "notes/plan.md",
                  format: "doc",
                  latestVersion: 2,
                  contentHash: "a".repeat(64),
                },
                {
                  id: "art_evil",
                  title: "../escape.md",
                  format: "doc",
                  latestVersion: 1,
                  contentHash: "b".repeat(64),
                },
                {
                  id: "art_secret",
                  title: ".env",
                  format: "text",
                  latestVersion: 1,
                  contentHash: "c".repeat(64),
                },
              ],
              nextCursor: "cur_2",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            items: [
              {
                id: "art_2",
                title: "report.pdf",
                format: "pdf",
                latestVersion: 1,
                contentHash: "d".repeat(64),
              },
            ],
            nextCursor: null,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const client = createHttpRemoteSyncClient({
      getToken: () => "oat_secret_token",
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    await expect(
      client.listRemoteFiles({
        instanceOrigin: "http://evil.example.com",
        remoteFolderId: "fld_1",
      }),
    ).rejects.toThrow(/Disallowed/i);

    const listed = await client.listRemoteFiles({
      instanceOrigin: "https://artifacts.example.com",
      remoteFolderId: "fld_1",
    });

    expect(listed).toEqual([
      {
        artifactId: "art_1",
        relPath: "notes/plan.md",
        format: "doc",
        version: 2,
        contentHash: "a".repeat(64),
      },
      {
        artifactId: "art_2",
        relPath: "report.pdf",
        format: "pdf",
        version: 1,
        contentHash: "d".repeat(64),
      },
    ]);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.init?.redirect).toBe("error");
    expect(
      (calls[0]?.init?.headers as Record<string, string>)?.Authorization,
    ).toBe("Bearer oat_secret_token");
  });

  it("fetches remote version file content with size cap and computes SHA-256", async () => {
    const fileBytes = Buffer.from("# Remote Doc\n", "utf8");
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/v1/artifacts/art_1")) {
        return new Response(
          JSON.stringify({
            id: "art_1",
            latestVersion: 3,
            entry: "index.md",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.endsWith("/api/v1/artifacts/art_1/versions/3/files/index.md")) {
        return new Response(fileBytes, { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    });

    const client = createHttpRemoteSyncClient({
      getToken: () => "oat_token",
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const res = await client.fetchRemoteContent({
      instanceOrigin: "https://artifacts.example.com",
      artifactId: "art_1",
    });
    expect(res.version).toBe(3);
    expect(Buffer.from(res.bytes).toString("utf8")).toBe("# Remote Doc\n");
    expect(res.contentHash).toBe(
      createHash("sha256").update(fileBytes).digest("hex"),
    );

    // Enforces maxFileBytes fail-closed.
    const tinyClient = createHttpRemoteSyncClient({
      getToken: () => "oat_token",
      maxFileBytes: 4,
      fetchFn: fetchFn as unknown as typeof fetch,
    });
    await expect(
      tinyClient.fetchRemoteContent({
        instanceOrigin: "https://artifacts.example.com",
        artifactId: "art_1",
      }),
    ).rejects.toThrow(/exceeds/i);
  });

  it("publishes small text inline, large/binary via 2-step /api/v1/uploads, maps 409 & 503 errors, and soft-archives via DELETE", async () => {
    const seen: Array<{ method: string; url: string; body?: unknown }> = [];
    const fetchFn = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        seen.push({ method, url, body: init?.body });

        if (method === "POST" && url.endsWith("/api/v1/artifacts")) {
          return new Response(JSON.stringify({ id: "art_new", version: 1 }), {
            status: 201,
            headers: { "content-type": "application/json" },
          });
        }
        if (method === "POST" && url.endsWith("/api/v1/uploads")) {
          return new Response(
            JSON.stringify({
              uploadId: "upl_1",
              artifactId: "art_bin",
              url: "https://artifacts.example.com/api/v1/uploads/upl_1?exp=999&sig=abc",
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (method === "PUT" && url.includes("/api/v1/uploads/upl_1")) {
          return new Response(null, { status: 204 });
        }
        if (
          method === "POST" &&
          url.endsWith("/api/v1/artifacts/art_409/versions")
        ) {
          return new Response(
            JSON.stringify({ error: "version_conflict", currentVersion: 5 }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        if (
          method === "POST" &&
          url.endsWith("/api/v1/artifacts/art_503/versions")
        ) {
          return new Response("Unavailable", { status: 503 });
        }
        if (method === "DELETE" && url.endsWith("/api/v1/artifacts/art_del")) {
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({ id: "art_bin", version: 2 }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
    );

    const client = createHttpRemoteSyncClient({
      getToken: () => "oat_token",
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    // Small markdown publishes inline via POST /api/v1/artifacts.
    const small = await client.publishFile({
      instanceOrigin: "https://artifacts.example.com",
      remoteFolderId: "fld_1",
      artifactId: null,
      relPath: "notes/hello.md",
      format: "doc",
      bytes: Buffer.from("# Hello\n", "utf8"),
      expectedVersion: null,
    });
    expect(small.artifactId).toBe("art_new");
    expect(small.version).toBe(1);

    // Large or binary file uses 2-step POST /api/v1/uploads -> PUT signedUrl -> POST versions.
    const bigPdf = Buffer.alloc(LIMITS.inlineBytes + 16, 0x25);
    const big = await client.publishFile({
      instanceOrigin: "https://artifacts.example.com",
      remoteFolderId: "fld_1",
      artifactId: "art_bin",
      relPath: "deck.pdf",
      format: "pdf",
      bytes: bigPdf,
      expectedVersion: 1,
    });
    expect(big.artifactId).toBe("art_bin");
    expect(big.version).toBe(2);
    expect(
      seen.some(
        (s) => s.method === "POST" && s.url.endsWith("/api/v1/uploads"),
      ),
    ).toBe(true);
    expect(
      seen.some(
        (s) => s.method === "PUT" && s.url.includes("/api/v1/uploads/upl_1"),
      ),
    ).toBe(true);

    // 409 maps to VersionConflictError.
    await expect(
      client.publishFile({
        instanceOrigin: "https://artifacts.example.com",
        remoteFolderId: "fld_1",
        artifactId: "art_409",
        relPath: "doc.md",
        format: "doc",
        bytes: Buffer.from("x"),
        expectedVersion: 2,
      }),
    ).rejects.toThrow(VersionConflictError);

    // 503 maps to OfflineSyncError.
    await expect(
      client.publishFile({
        instanceOrigin: "https://artifacts.example.com",
        remoteFolderId: "fld_1",
        artifactId: "art_503",
        relPath: "doc.md",
        format: "doc",
        bytes: Buffer.from("x"),
        expectedVersion: 1,
      }),
    ).rejects.toThrow(OfflineSyncError);

    // Soft archive sends DELETE.
    await client.archiveRemoteFile?.({
      instanceOrigin: "https://artifacts.example.com",
      artifactId: "art_del",
    });
    expect(
      seen.some(
        (s) =>
          s.method === "DELETE" && s.url.endsWith("/api/v1/artifacts/art_del"),
      ),
    ).toBe(true);
  });
});
