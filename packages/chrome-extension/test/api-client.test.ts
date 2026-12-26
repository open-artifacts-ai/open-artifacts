import { describe, expect, it } from "vitest";
import {
  buildPublishPayload,
  extractErrorMessage,
  OaApiClient,
  OaApiError,
  sanitizeCommitMessage,
} from "../src/lib/api-client.ts";
import { getValidAuthClient } from "../src/lib/auth-client.ts";
import { MAX_FILE_BYTES } from "../src/lib/constants.ts";
import {
  assertFileSizeWithinLimit,
  deriveFilename,
  detectRawFileType,
  readResponseBytesCapped,
} from "../src/lib/file-capture.ts";
import {
  type InstanceConfig,
  type StorageLike,
  setOAuthClientRegistration,
  upsertInstance,
} from "../src/lib/storage.ts";

function createMemoryStorage(): StorageLike {
  const map = new Map<string, unknown>();
  return {
    async get(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (map.has(k)) out[k] = map.get(k);
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        map.set(k, v);
      }
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) map.delete(k);
    },
  };
}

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

  it("publishes next version to /api/v1/artifacts/:id/versions without folderId and caps message at 500 chars", () => {
    const longMsg = "x".repeat(750);
    const payload = buildPublishPayload({
      title: "My Page",
      format: "html",
      uploadedFiles: { "index.html": { uploadId: "up_2" } },
      entry: "index.html",
      existingArtifactId: "art_existing",
      folderId: "fld_42",
      message: longMsg,
    });

    expect(payload.endpoint).toBe("/api/v1/artifacts/art_existing/versions");
    expect(payload.body.folderId).toBeUndefined();
    expect(payload.body.id).toBeUndefined();
    expect(payload.body.visibility).toBeUndefined();
    expect(payload.body.message?.length).toBe(500);
    expect(sanitizeCommitMessage(longMsg)?.length).toBe(500);
  });
});

describe("extractErrorMessage", () => {
  it("parses OA's { error: { code, message } } response shape and string fallbacks", async () => {
    const oaErr = new Response(
      JSON.stringify({
        error: { code: "unauthorized", message: "Invalid personal token" },
      }),
      { status: 401, headers: { "Content-Type": "application/json" } },
    );
    expect(await extractErrorMessage(oaErr)).toBe(
      "unauthorized: Invalid personal token",
    );

    const strErr = new Response(JSON.stringify({ error: "Bad request" }), {
      status: 400,
    });
    expect(await extractErrorMessage(strErr)).toBe("Bad request");

    const msgErr = new Response(JSON.stringify({ message: "Too large" }), {
      status: 413,
    });
    expect(await extractErrorMessage(msgErr)).toBe("Too large");
  });
});

describe("OaApiClient (PAT mode -> /api/v1/*)", () => {
  it("parses { user: { id, email, name } } from GET /api/v1/me", async () => {
    const client = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "oa_pat_secret",
      authMode: "pat",
      fetchFn: async (input, init) => {
        expect(String(input)).toBe("https://oa.example.com/api/v1/me");
        expect(init?.redirect).toBe("manual");
        return new Response(
          JSON.stringify({
            user: {
              id: "usr_1",
              email: "ada@example.com",
              name: "Ada Lovelace",
            },
            instance: { name: "Demo" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const me = await client.getMe();
    expect(me).toEqual({
      id: "usr_1",
      email: "ada@example.com",
      name: "Ada Lovelace",
    });
  });

  it("uploads files via same-origin signed URL without Bearer token and with redirect: manual, then publishes privately", async () => {
    const calls: Array<{
      url: string;
      method: string;
      auth: string | null;
      redirect?: RequestRedirect;
    }> = [];
    let uploadCount = 0;

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      const method = init?.method ?? "GET";
      const auth = headers.get("Authorization");
      calls.push({ url, method, auth, redirect: init?.redirect });

      if (
        url === "https://oa.example.com/api/v1/uploads" &&
        method === "POST"
      ) {
        uploadCount += 1;
        return new Response(
          JSON.stringify({
            uploadId: `up_${uploadCount}`,
            artifactId: "art_new_1",
            url: `https://oa.example.com/api/v1/uploads/up_${uploadCount}?sig=abc`,
            expiresAt: "2026-12-07T00:00:00Z",
          }),
          { status: 201, headers: { "Content-Type": "application/json" } },
        );
      }

      if (
        url.startsWith("https://oa.example.com/api/v1/uploads/") &&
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
      accessToken: "oa_pat_123",
      authMode: "pat",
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
    expect(calls[0].auth).toBe("Bearer oa_pat_123");
    expect(calls[0].redirect).toBe("manual");
    expect(calls[1].auth).toBeNull();
    expect(calls[1].redirect).toBe("manual");
    expect(calls[2].auth).toBe("Bearer oa_pat_123");
    expect(calls[2].redirect).toBe("manual");
  });

  it("refuses cross-origin signedUrl, cross-origin result.url, and unexpected redirects", async () => {
    const crossOriginSigned = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "oa_pat_123",
      authMode: "pat",
      fetchFn: async () => new Response(null, { status: 204 }),
    });
    await expect(
      crossOriginSigned.putSignedUpload(
        "https://evil.example.com/upload",
        new Uint8Array([1, 2, 3]),
        "application/octet-stream",
      ),
    ).rejects.toThrow(/outside configured workspace origin/i);

    await expect(
      crossOriginSigned.putSignedUpload(
        "javascript:alert(1)",
        new Uint8Array([1, 2, 3]),
        "application/octet-stream",
      ),
    ).rejects.toThrow(/unsafe protocol/i);

    const redirectClient = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "oa_pat_123",
      authMode: "pat",
      fetchFn: async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example.com" },
        }),
    });
    await expect(redirectClient.getMe()).rejects.toThrow(/redirect/i);

    const badResultUrlClient = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "oa_pat_123",
      authMode: "pat",
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/api/v1/uploads") && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              uploadId: "up_1",
              artifactId: "art_1",
              url: "https://oa.example.com/api/v1/uploads/up_1",
              expiresAt: "2026-12-07T00:00:00Z",
            }),
            { status: 201 },
          );
        }
        if (init?.method === "PUT") {
          return new Response(null, { status: 204 });
        }
        return new Response(
          JSON.stringify({
            id: "art_1",
            version: 1,
            url: "https://evil.example.com/phish",
          }),
          { status: 201 },
        );
      },
    });
    await expect(
      badResultUrlClient.publishFiles({
        title: "Test",
        format: "html",
        entry: "index.html",
        files: [
          {
            path: "index.html",
            bytes: new TextEncoder().encode("<h1>hi</h1>"),
            contentType: "text/html",
          },
        ],
      }),
    ).rejects.toThrow(/outside configured workspace origin/i);
  });

  it("filters out sealed folders and handles 404 when folders feature is off", async () => {
    const client = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "oa_pat_tok",
      authMode: "pat",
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
      accessToken: "oa_pat_tok",
      authMode: "pat",
      fetchFn: async () => new Response(null, { status: 404 }),
    });
    expect(await disabledClient.listFolders()).toEqual([]);

    // Paginates nextCursor cleanly and deduplicates
    const pagedClient = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "oa_pat_tok",
      authMode: "pat",
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("cursor=c2")) {
          return new Response(
            JSON.stringify({
              items: [
                { id: "f1", name: "Work", parentId: null, kind: "normal" },
                { id: "f3", name: "Archive", parentId: null, kind: "normal" },
              ],
              nextCursor: null,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            items: [{ id: "f1", name: "Work", parentId: null, kind: "normal" }],
            nextCursor: "c2",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    expect(await pagedClient.listFolders()).toEqual([
      { id: "f1", name: "Work", parentId: null, kind: "normal" },
      { id: "f3", name: "Archive", parentId: null, kind: "normal" },
    ]);
  });

  it("always sets credentials: 'omit' so browser cookies are never sent to OA", async () => {
    const credentialsSeen: Array<RequestCredentials | undefined> = [];
    const client = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "oa_pat_tok",
      authMode: "pat",
      fetchFn: async (_input, init) => {
        credentialsSeen.push(init?.credentials);
        return new Response(
          JSON.stringify({ user: { id: "u1", email: null, name: "Ada" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    await client.getMe();
    expect(credentialsSeen).toEqual(["omit"]);
  });

  it("binds default globalThis.fetch receiver to avoid Chromium Illegal invocation errors", async () => {
    const origFetch = globalThis.fetch;
    try {
      globalThis.fetch = function (this: unknown) {
        if (this !== globalThis) {
          throw new TypeError(
            "Failed to execute 'fetch' on 'Window': Illegal invocation",
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({ user: { id: "u1", email: null, name: "Ada" } }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      } as typeof fetch;

      const client = new OaApiClient({
        instanceUrl: "https://oa.example.com",
        accessToken: "oa_pat_tok",
        authMode: "pat",
      });
      const me = await client.getMe();
      expect(me.id).toBe("u1");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("maps 401, 403, 413, 429 (with Retry-After), and 5xx responses to typed OaApiError", async () => {
    const cases: Array<{
      status: number;
      kind: OaApiError["kind"];
      headers?: Record<string, string>;
      expectedRetryAfterMs?: number;
    }> = [
      { status: 401, kind: "unauthorized" },
      { status: 403, kind: "forbidden" },
      { status: 413, kind: "payload_too_large" },
      {
        status: 429,
        kind: "rate_limited",
        headers: { "Retry-After": "12" },
        expectedRetryAfterMs: 12_000,
      },
      { status: 503, kind: "server_error" },
    ];

    for (const tc of cases) {
      const client = new OaApiClient({
        instanceUrl: "https://oa.example.com",
        accessToken: "oa_pat_tok",
        authMode: "pat",
        fetchFn: async () =>
          new Response(JSON.stringify({ message: `err-${tc.status}` }), {
            status: tc.status,
            headers: tc.headers,
          }),
      });
      try {
        await client.getMe();
        expect.unreachable(`Expected HTTP ${tc.status} to throw`);
      } catch (err) {
        expect(err).toBeInstanceOf(OaApiError);
        const apiErr = err as OaApiError;
        expect(apiErr.status).toBe(tc.status);
        expect(apiErr.kind).toBe(tc.kind);
        if (tc.expectedRetryAfterMs !== undefined) {
          expect(apiErr.retryAfterMs).toBe(tc.expectedRetryAfterMs);
        }
      }
    }
  });

  it("auto-resolves or creates the Captures folder and saves privately via saveCapture", async () => {
    const requests: Array<{
      method: string;
      url: string;
      body?: Record<string, unknown>;
    }> = [];
    const client = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "oa_pat_tok",
      authMode: "pat",
      fetchFn: async (input, init) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const body =
          method === "POST" && init?.body
            ? (JSON.parse(String(init.body)) as Record<string, unknown>)
            : undefined;
        requests.push({ method, url, body });

        if (method === "GET" && url.includes("/api/v1/folders")) {
          return new Response(JSON.stringify({ items: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "POST" && url.endsWith("/api/v1/folders")) {
          return new Response(
            JSON.stringify({
              id: "fld_captures",
              name: "Captures",
              parentId: null,
            }),
            { status: 201, headers: { "Content-Type": "application/json" } },
          );
        }
        if (method === "POST" && url.endsWith("/api/v1/uploads")) {
          return new Response(
            JSON.stringify({
              uploadId: "up_cap_1",
              artifactId: "art_cap_1",
              url: "https://oa.example.com/api/v1/uploads/up_cap_1",
              expiresAt: "2026-12-24T05:00:00Z",
            }),
            { status: 201, headers: { "Content-Type": "application/json" } },
          );
        }
        if (method === "PUT") {
          return new Response(null, { status: 204 });
        }
        if (method === "POST" && url.endsWith("/api/v1/artifacts")) {
          return new Response(
            JSON.stringify({
              id: "art_cap_1",
              version: 1,
              url: "https://oa.example.com/a/art_cap_1",
              title: "Clip",
            }),
            { status: 201, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    const saved = await client.saveCapture({
      title: "Clip",
      format: "markdown",
      entry: "capture.md",
      files: [
        {
          path: "capture.md",
          bytes: new TextEncoder().encode("# Hello\n"),
          contentType: "text/markdown; charset=utf-8",
        },
      ],
    });

    expect(saved.id).toBe("art_cap_1");
    expect(
      requests.find(
        (r) => r.method === "POST" && r.url.endsWith("/api/v1/folders"),
      )?.body,
    ).toEqual({ name: "Captures" });
    const artifactPost = requests.find(
      (r) => r.method === "POST" && r.url.endsWith("/api/v1/artifacts"),
    )?.body;
    expect(artifactPost?.visibility).toBe("private");
    expect(artifactPost?.folderId).toBe("fld_captures");
  });

  it("paginates nextCursor, recovers from 409 create race, and treats create 404 as null", async () => {
    // 1) Pagination finds Captures on page 2
    const pagedClient = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "oa_pat_tok",
      authMode: "pat",
      fetchFn: async (input) => {
        const url = String(input);
        if (url.includes("cursor=page2")) {
          return new Response(
            JSON.stringify({
              items: [{ id: "fld_p2", name: "Captures", parentId: null }],
              nextCursor: null,
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            items: [{ id: "fld_p1", name: "Work", parentId: null }],
            nextCursor: "page2",
          }),
          { status: 200 },
        );
      },
    });
    expect((await pagedClient.resolveOrCreateCapturesFolder())?.id).toBe(
      "fld_p2",
    );

    // 2) 409 Conflict re-lists once and returns winner
    let listCount = 0;
    const raceClient = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "oa_pat_tok",
      authMode: "pat",
      fetchFn: async (input, init) => {
        const method = init?.method ?? "GET";
        if (method === "GET") {
          listCount += 1;
          return new Response(
            JSON.stringify({
              items:
                listCount === 1
                  ? []
                  : [{ id: "fld_winner", name: "Captures", parentId: null }],
              nextCursor: null,
            }),
            { status: 200 },
          );
        }
        if (method === "POST" && String(input).endsWith("/api/v1/folders")) {
          return new Response(JSON.stringify({ message: "Already exists" }), {
            status: 409,
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    });
    expect((await raceClient.resolveOrCreateCapturesFolder())?.id).toBe(
      "fld_winner",
    );
    expect(listCount).toBe(2);

    // 3) Create 404 degrades gracefully to null
    const disabledCreateClient = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "oa_pat_tok",
      authMode: "pat",
      fetchFn: async (_input, init) => {
        if ((init?.method ?? "GET") === "GET") {
          return new Response(JSON.stringify({ items: [], nextCursor: null }), {
            status: 200,
          });
        }
        return new Response(null, { status: 404 });
      },
    });
    expect(
      await disabledCreateClient.resolveOrCreateCapturesFolder(),
    ).toBeNull();
  });
});

describe("OaApiClient (OAuth 2.1 mode -> POST /mcp JSON-RPC 2.0)", () => {
  it("verifies connection via initialize + tools/list on /mcp (supporting SSE responses)", async () => {
    const methods: string[] = [];
    const client = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "oauth_bearer_tok",
      authMode: "oauth",
      fetchFn: async (input, init) => {
        expect(String(input)).toBe("https://oa.example.com/mcp");
        expect(init?.method).toBe("POST");
        expect(init?.redirect).toBe("manual");
        const headers = new Headers(init?.headers);
        expect(headers.get("Authorization")).toBe("Bearer oauth_bearer_tok");
        expect(headers.get("Accept")).toContain("text/event-stream");

        const rpc = JSON.parse(String(init?.body)) as {
          id: number;
          method: string;
        };
        methods.push(rpc.method);

        if (rpc.method === "initialize") {
          const sse = `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { serverInfo: { name: "Open Artifacts", version: "1.0" } },
          })}\n\n`;
          return new Response(sse, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { tools: [{ name: "publish_artifact" }] },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const me = await client.getMe();
    expect(methods).toEqual(["initialize", "tools/list"]);
    expect(me.name).toBe("Open Artifacts (OAuth)");
  });

  it("listFolders(folderId) calls list_artifacts with { folderId, limit: 100 } (never nonexistent list_folders) and filters sealed folders", async () => {
    const seenCalls: Array<{
      name: string;
      arguments: Record<string, unknown>;
    }> = [];
    const client = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "oauth_bearer_tok",
      authMode: "oauth",
      fetchFn: async (_input, init) => {
        const rpc = JSON.parse(String(init?.body)) as {
          id: number;
          method: string;
          params: { name: string; arguments: Record<string, unknown> };
        };
        expect(rpc.method).toBe("tools/call");
        seenCalls.push(rpc.params);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [{ type: "text", text: "2 folders, 0 artifacts" }],
              structuredContent: {
                folders: [
                  {
                    id: "f1",
                    name: "Docs",
                    parentId: "fld_parent",
                    kind: "normal",
                  },
                  {
                    id: "f2",
                    name: "Memory",
                    parentId: "fld_parent",
                    kind: "sealed",
                  },
                ],
                items: [],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    // Omitting folderId returns [] without calling nonexistent list_folders
    expect(await client.listFolders()).toEqual([]);
    expect(seenCalls).toHaveLength(0);

    // Passing folderId calls list_artifacts with exact server args
    const folders = await client.listFolders("fld_parent");
    expect(seenCalls).toEqual([
      {
        name: "list_artifacts",
        arguments: { folderId: "fld_parent", limit: 100 },
      },
    ]);
    expect(folders).toEqual([
      { id: "f1", name: "Docs", parentId: "fld_parent", kind: "normal" },
    ]);
  });

  it("publishes via /mcp tools/call create_upload + signed PUT + publish_artifact without touching /api/v1/*", async () => {
    const seenUrls: string[] = [];
    const seenTools: string[] = [];

    const client = new OaApiClient({
      instanceUrl: "https://oa.example.com",
      accessToken: "oauth_bearer_tok",
      authMode: "oauth",
      fetchFn: async (input, init) => {
        const url = String(input);
        seenUrls.push(url);
        const headers = new Headers(init?.headers);

        if (url === "https://oa.example.com/mcp" && init?.method === "POST") {
          const rpc = JSON.parse(String(init?.body)) as {
            id: number;
            method: string;
            params: { name: string; arguments: Record<string, unknown> };
          };
          expect(rpc.method).toBe("tools/call");
          seenTools.push(rpc.params.name);

          if (rpc.params.name === "create_upload") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  content: [{ type: "text", text: "Upload reserved" }],
                  structuredContent: {
                    uploadId: "up_mcp_1",
                    artifactId: "art_mcp_1",
                    url: "https://oa.example.com/api/v1/uploads/up_mcp_1?sig=ok",
                    expiresAt: "2026-12-07T00:00:00Z",
                  },
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }

          if (rpc.params.name === "publish_artifact") {
            expect(rpc.params.arguments.id).toBe("art_mcp_1");
            expect(rpc.params.arguments.visibility).toBe("private");
            expect(rpc.params.arguments.folderId).toBe("fld_9");
            expect(
              (rpc.params.arguments.message as string | undefined)?.length,
            ).toBeLessThanOrEqual(500);
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  content: [{ type: "text", text: "Published" }],
                  structuredContent: {
                    id: "art_mcp_1",
                    version: 1,
                    url: "https://oa.example.com/a/art_mcp_1",
                    title: "MCP Capture",
                  },
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
        }

        if (
          url.startsWith("https://oa.example.com/api/v1/uploads/") &&
          init?.method === "PUT"
        ) {
          expect(headers.get("Authorization")).toBeNull();
          return new Response(null, { status: 204 });
        }

        return new Response("Unexpected request", { status: 500 });
      },
    });

    const result = await client.publishFiles({
      title: "MCP Capture",
      format: "html",
      entry: "index.html",
      folderId: "fld_9",
      message: "m".repeat(600),
      files: [
        {
          path: "index.html",
          bytes: new TextEncoder().encode("<h1>Hello</h1>"),
          contentType: "text/html; charset=utf-8",
        },
      ],
    });

    expect(seenTools).toEqual(["create_upload", "publish_artifact"]);
    expect(seenUrls).toEqual([
      "https://oa.example.com/mcp",
      "https://oa.example.com/api/v1/uploads/up_mcp_1?sig=ok",
      "https://oa.example.com/mcp",
    ]);
    expect(result).toEqual({
      id: "art_mcp_1",
      version: 1,
      url: "https://oa.example.com/a/art_mcp_1",
      title: "MCP Capture",
    });
  });

  it("refreshes expired OAuth tokens via getValidAuthClient", async () => {
    const storage = createMemoryStorage();
    const inst: InstanceConfig = await upsertInstance(
      {
        label: "Prod",
        url: "https://oa.example.com",
        auth: {
          kind: "oauth",
          accessToken: "expired_tok",
          refreshToken: "ref_tok_1",
          expiresAt: Date.now() - 5000,
        },
      },
      storage,
    );
    await setOAuthClientRegistration(
      "https://oa.example.com",
      {
        clientId: "cid_1",
        redirectUri: "https://ext.chromiumapp.org/oauth-callback",
        registeredAt: new Date().toISOString(),
      },
      storage,
    );

    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/.well-known/oauth-authorization-server")) {
        return new Response(
          JSON.stringify({
            authorization_endpoint: "https://oa.example.com/oauth/authorize",
            token_endpoint: "https://oa.example.com/oauth/token",
            registration_endpoint: "https://oa.example.com/oauth/register",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.endsWith("/oauth/token")) {
        return new Response(
          JSON.stringify({
            access_token: "fresh_tok",
            refresh_token: "ref_tok_2",
            expires_in: 3600,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(null, { status: 404 });
    };

    const client = await getValidAuthClient(inst, {
      storage,
      fetchFn: fakeFetch,
    });
    expect(client.authMode).toBe("oauth");
  });

  it("deduplicates concurrent OAuth refreshes and maps 400 invalid_grant to 401 unauthorized", async () => {
    const storage = createMemoryStorage();
    const inst: InstanceConfig = await upsertInstance(
      {
        label: "Prod",
        url: "https://oa.example.com",
        auth: {
          kind: "oauth",
          accessToken: "expired_tok",
          refreshToken: "ref_tok_single_use",
          expiresAt: Date.now() - 5000,
        },
      },
      storage,
    );
    await setOAuthClientRegistration(
      "https://oa.example.com",
      {
        clientId: "cid_1",
        redirectUri: "https://ext.chromiumapp.org/oauth-callback",
        registeredAt: new Date().toISOString(),
      },
      storage,
    );

    let tokenCalls = 0;
    const dedupFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/.well-known/oauth-authorization-server")) {
        return new Response(
          JSON.stringify({
            authorization_endpoint: "https://oa.example.com/oauth/authorize",
            token_endpoint: "https://oa.example.com/oauth/token",
            registration_endpoint: "https://oa.example.com/oauth/register",
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/oauth/token")) {
        tokenCalls += 1;
        return new Response(
          JSON.stringify({
            access_token: "fresh_dedup_tok",
            refresh_token: "ref_tok_next",
            expires_in: 3600,
          }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 404 });
    };

    const [c1, c2] = await Promise.all([
      getValidAuthClient(inst, { storage, fetchFn: dedupFetch }),
      getValidAuthClient(inst, { storage, fetchFn: dedupFetch }),
    ]);
    expect(c1.authMode).toBe("oauth");
    expect(c2.authMode).toBe("oauth");
    expect(tokenCalls).toBe(1);

    // Revoked refresh token (HTTP 400 invalid_grant) surfaces as OaApiError 401 "Sign in again"
    const revokedFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/.well-known/oauth-authorization-server")) {
        return new Response(null, { status: 404 });
      }
      return new Response(
        JSON.stringify({
          error: "invalid_grant",
          error_description: "Refresh token expired",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      );
    };
    await expect(
      getValidAuthClient(inst, { storage, fetchFn: revokedFetch }),
    ).rejects.toMatchObject({
      name: "OaApiError",
      status: 401,
      kind: "unauthorized",
    });
  });
});

describe("file-capture helpers", () => {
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

  it("sanitizes derived filenames, rejecting reserved keys and capping length <= 128", () => {
    expect(deriveFilename("https://example.com/__proto__", "pdf")).toBe(
      "capture.pdf",
    );
    expect(deriveFilename("https://example.com/constructor", "pdf")).toBe(
      "capture.pdf",
    );
    expect(deriveFilename("https://example.com/prototype", "png")).toBe(
      "capture.png",
    );
    expect(deriveFilename("https://example.com/..", "csv")).toBe("capture.csv");

    const longName = `${"a".repeat(200)}.pdf`;
    const derived = deriveFilename(`https://example.com/${longName}`, "pdf");
    expect(derived.length).toBeLessThanOrEqual(128);
    expect(derived.endsWith(".pdf")).toBe(true);
  });

  it("caps response reads at Content-Length and mid-stream without buffering past limit", async () => {
    const oversizedHeaderRes = new Response("small", {
      status: 200,
      headers: { "Content-Length": String(1024) },
    });
    await expect(
      readResponseBytesCapped(oversizedHeaderRes, 100, "big.pdf"),
    ).rejects.toThrow(/exceeds/i);

    let pulledChunks = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        if (pulledChunks <= 5) {
          controller.enqueue(new Uint8Array(60));
        } else {
          controller.close();
        }
      },
    });
    const streamingRes = new Response(stream, { status: 200 });
    await expect(
      readResponseBytesCapped(streamingRes, 100, "stream.pdf"),
    ).rejects.toThrow(/exceeds/i);
    // Must stop immediately once 120 > 100 bytes instead of reading all 5 chunks
    expect(pulledChunks).toBeLessThanOrEqual(2);
  });

  it("rejects expired OAuth tokens without a refresh token as 401 unauthorized", async () => {
    const storage = createMemoryStorage();
    const inst: InstanceConfig = {
      id: "inst_exp",
      label: "Expired",
      url: "https://oa.example.com",
      auth: {
        kind: "oauth",
        accessToken: "expired_tok",
        expiresAt: Date.now() - 10_000,
      },
    };
    await expect(getValidAuthClient(inst, { storage })).rejects.toMatchObject({
      status: 401,
      kind: "unauthorized",
    });
  });

  it("distinguishes missing optional host permission from general network failures", async () => {
    const prevChrome = (globalThis as { chrome?: unknown }).chrome;
    try {
      (globalThis as { chrome?: unknown }).chrome = {
        permissions: {
          contains: async () => false,
        },
      };
      const noPermClient = new OaApiClient({
        instanceUrl: "https://oa.example.com",
        accessToken: "oa_pat_tok",
        authMode: "pat",
        fetchFn: async () => {
          throw new TypeError("Failed to fetch");
        },
      });
      await expect(noPermClient.getMe()).rejects.toMatchObject({
        kind: "permission_required",
        message: expect.stringMatching(/not granted yet/i),
      });

      (globalThis as { chrome?: unknown }).chrome = {
        permissions: {
          contains: async () => true,
        },
      };
      const offlineClient = new OaApiClient({
        instanceUrl: "https://oa.example.com",
        accessToken: "oa_pat_tok",
        authMode: "pat",
        fetchFn: async () => {
          throw new TypeError("Failed to fetch");
        },
      });
      await expect(offlineClient.getMe()).rejects.toMatchObject({
        kind: "network_error",
        message: expect.stringMatching(/Couldn't reach oa\.example\.com/i),
        cause: expect.any(TypeError),
      });

      // Non-TypeError rejections (e.g. AbortError or programming errors) are never swallowed
      const abortErr = new DOMException(
        "The operation was aborted.",
        "AbortError",
      );
      const abortClient = new OaApiClient({
        instanceUrl: "https://oa.example.com",
        accessToken: "oa_pat_tok",
        authMode: "pat",
        fetchFn: async () => {
          throw abortErr;
        },
      });
      await expect(abortClient.getMe()).rejects.toBe(abortErr);
    } finally {
      if (prevChrome === undefined) {
        delete (globalThis as { chrome?: unknown }).chrome;
      } else {
        (globalThis as { chrome?: unknown }).chrome = prevChrome;
      }
    }
  });
});
