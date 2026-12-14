import { createHash } from "node:crypto";
import { LIMITS } from "@oa/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHttpRemoteSyncClient } from "../src/remote-client.ts";
import { OfflineSyncError, VersionConflictError } from "../src/sync-engine.ts";

describe("createHttpRemoteSyncClient Open Artifacts REST adapter (real server schemas)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("parses real ArtifactSummarySchema (currentVersion, title, format), refuses unbound listings, rejects unsafe paths, and throws on truncated listings", async () => {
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
                  format: "markdown",
                  currentVersion: 4,
                  deletedAt: null,
                },
                {
                  id: "art_evil",
                  title: "../escape.md",
                  format: "markdown",
                  currentVersion: 1,
                  deletedAt: null,
                },
                {
                  id: "art_secret",
                  title: ".env",
                  format: "code",
                  currentVersion: 1,
                  deletedAt: null,
                },
                {
                  id: "art_renamed",
                  title: "Q3 Plan",
                  format: "markdown",
                  currentVersion: 3,
                  deletedAt: null,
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
                currentVersion: 2,
                deletedAt: null,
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

    await expect(
      client.listRemoteFiles({
        instanceOrigin: "https://artifacts.example.com",
        remoteFolderId: null,
      }),
    ).rejects.toThrow(/workspace folder/);
    expect(fetchFn).not.toHaveBeenCalled();
    const listed = await client.listRemoteFiles({
      instanceOrigin: "https://artifacts.example.com",
      remoteFolderId: "fld_1",
    });

    expect(listed).toMatchObject([
      {
        artifactId: "art_1",
        relPath: "notes/plan.md",
        format: "doc",
        remoteFormat: "markdown",
        version: 4,
        contentHash: null,
        deleted: undefined,
      },
      {
        artifactId: "art_evil",
        relPath: null,
        format: "doc",
        remoteFormat: "markdown",
        version: 1,
        contentHash: null,
        deleted: undefined,
      },
      {
        artifactId: "art_secret",
        relPath: null,
        format: "text",
        remoteFormat: "code",
        version: 1,
        contentHash: null,
        deleted: undefined,
      },
      {
        artifactId: "art_renamed",
        relPath: "Q3 Plan.md",
        format: "doc",
        remoteFormat: "markdown",
        version: 3,
        contentHash: null,
        deleted: undefined,
      },
      {
        artifactId: "art_2",
        relPath: "report.pdf",
        format: "pdf",
        remoteFormat: "pdf",
        version: 2,
        contentHash: null,
        deleted: undefined,
      },
    ]);
    expect(calls[0]?.url).toContain("folderId=fld_1");
    expect(calls[0]?.init?.redirect).toBe("error");
    expect(
      (calls[0]?.init?.headers as Record<string, string>)?.Authorization,
    ).toBe("Bearer oat_secret_token");

    // A repeated cursor must never turn a partial listing into deletions.
    const endlessClient = createHttpRemoteSyncClient({
      getToken: () => "oat_secret_token",
      fetchFn: vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              items: [
                {
                  id: "art_loop",
                  title: "a.md",
                  format: "markdown",
                  currentVersion: 1,
                  deletedAt: null,
                },
              ],
              nextCursor: "always_more",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      ) as unknown as typeof fetch,
    });

    await expect(
      endlessClient.listRemoteFiles({
        instanceOrigin: "https://artifacts.example.com",
        remoteFolderId: "fld_1",
      }),
    ).rejects.toThrow(/cursor/i);
  });

  it("follows opaque cursors through 2,501 items with the same folder on every request", async () => {
    let offset = 0;
    const client = createHttpRemoteSyncClient({
      getToken: () => "test",
      fetchFn: async (input) => {
        const q = new URL(String(input)).searchParams;
        expect(q.get("folderId")).toBe("dedicated");
        expect(q.get("cursor")).toBe(offset ? `opaque +/${offset}` : null);
        const items = Array.from(
          { length: Math.min(100, 2501 - offset) },
          () => {
            const id = String(++offset);
            return {
              id,
              title: `${id}.txt`,
              access: offset === 1 ? "manager" : "owner",
              currentVersion: 1,
              format: "code",
            };
          },
        );
        return Response.json({
          items,
          nextCursor: offset < 2501 ? `opaque +/${offset}` : null,
        });
      },
    });
    const result = await client.listRemoteFiles({
      instanceOrigin: "https://example.test",
      remoteFolderId: "dedicated",
    });
    expect(result).toHaveLength(2501);
    expect(result[0].owned).toBe(false);
    expect(result.at(-1)).toMatchObject({ artifactId: "2501", owned: true });
  });

  it("titles a new document by filename and rejects unbound or conflict uploads before reserving bytes", async () => {
    const fetchFn = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) =>
        Response.json({ id: "hello", version: 1 }),
    );
    const client = createHttpRemoteSyncClient({
      getToken: () => "test",
      fetchFn,
    });
    const input = {
      instanceOrigin: "https://example.test",
      remoteFolderId: "folder",
      artifactId: null,
      relPath: "sub/My plan.md",
      format: "doc",
      bytes: Buffer.from("# Body"),
      expectedVersion: null,
    } as const;
    await expect(
      client.publishFile({ ...input, remoteFolderId: null }),
    ).rejects.toThrow(/workspace folder/);
    await expect(
      client.publishFile({
        ...input,
        relPath: "plan (conflict 2026-12-10 15-12).pdf",
        format: "pdf",
      }),
    ).rejects.toThrow(/conflict/i);
    expect(fetchFn).not.toHaveBeenCalled();
    await client.publishFile(input);
    expect(JSON.parse(String(fetchFn.mock.calls[0][1]?.body))).toMatchObject({
      title: "My plan",
      format: "doc",
      content: "# Body",
      folderId: "folder",
      visibility: "private",
    });
  });

  const markdownCreate = {
    instanceOrigin: "https://example.test",
    remoteFolderId: "folder",
    artifactId: null,
    relPath: "sub/Plan.md",
    format: "doc",
    bytes: Buffer.from("# Plan"),
    expectedVersion: null,
  } as const;

  it.each(["docs_unavailable", "docs_need_paid"])(
    "creates static Markdown when Doc creation returns 400 %s",
    async (code) => {
      const fetchFn = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          Response.json({ error: { code } }, { status: 400 }),
        )
        .mockResolvedValueOnce(Response.json({ id: "static", version: 1 }));
      const client = createHttpRemoteSyncClient({
        getToken: () => "test",
        fetchFn,
      });
      const result = await client.publishFile(markdownCreate);
      expect(result.artifactId).toBe("static");
      expect(result.liveDoc).toBeUndefined();
      expect(fetchFn).toHaveBeenCalledTimes(2);
      for (const [index, format] of ["doc", "markdown"].entries()) {
        const [url, init] = fetchFn.mock.calls[index];
        expect(String(url)).toBe("https://example.test/api/v1/artifacts");
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({
          title: "Plan",
          visibility: "private",
          folderId: "folder",
          format,
          content: "# Plan",
        });
      }
    },
  );

  it.each(["docs_unavailable", "docs_need_paid"])(
    "does not replace New Doc with static Markdown for %s",
    async (code) => {
      const fetchFn = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          Response.json({ error: { code } }, { status: 400 }),
        );
      const client = createHttpRemoteSyncClient({
        getToken: () => "test",
        fetchFn,
      });
      await expect(
        client.publishFile({
          ...markdownCreate,
          requireLiveDoc: true,
          bytes: Buffer.alloc(0),
        }),
      ).rejects.toThrow("Could not create live Doc (400)");
      expect(fetchFn).toHaveBeenCalledTimes(1);
    },
  );

  it("uploads the full Markdown file when the empty Doc seed is refused", async () => {
    const bytes = Buffer.alloc(LIMITS.inlineBytes + 1, "x");
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ error: { code: "docs_unavailable" } }, { status: 400 }),
      )
      .mockResolvedValueOnce(
        Response.json({
          uploadId: "upload",
          artifactId: "reserved",
          url: "https://example.test/api/v1/uploads/upload",
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({ id: "reserved", version: 1 }));
    const client = createHttpRemoteSyncClient({
      getToken: () => "test",
      fetchFn,
    });
    const result = await client.publishFile({ ...markdownCreate, bytes });
    expect(result.liveDoc).toBeUndefined();
    expect(result.contentHash).toBe(
      createHash("sha256").update(bytes).digest("hex"),
    );
    const [seed, reserve, put, create] = fetchFn.mock.calls;
    expect(JSON.parse(String(seed[1]?.body))).toMatchObject({
      format: "doc",
      content: "",
    });
    expect(String(reserve[0])).toBe("https://example.test/api/v1/uploads");
    expect(put[1]?.method).toBe("PUT");
    expect(Buffer.from(put[1]?.body as Uint8Array).equals(bytes)).toBe(true);
    expect(String(create[0])).toBe("https://example.test/api/v1/artifacts");
    expect(JSON.parse(String(create[1]?.body))).toMatchObject({
      id: "reserved",
      folderId: "folder",
      format: "markdown",
      entry: "Plan.md",
      files: { "Plan.md": { uploadId: "upload" } },
    });
  });

  it.each([
    [400, "invalid_request"],
    [403, "docs_need_paid"],
    [500, "docs_unavailable"],
  ] as const)(
    "does not retry a Doc create after %i %s",
    async (status, code) => {
      const fetchFn = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(Response.json({ error: { code } }, { status }));
      const client = createHttpRemoteSyncClient({
        getToken: () => "test",
        fetchFn,
      });
      await expect(client.publishFile(markdownCreate)).rejects.toThrow(
        `Could not create live Doc (${status})`,
      );
      expect(fetchFn).toHaveBeenCalledTimes(1);
    },
  );

  it("downloads version files using real VersionInfo.entry (never hardcoding index.md) and enforces 25 MB LIMITS.fileBytes cap", async () => {
    const htmlBytes = Buffer.from("<h1>Dashboard</h1>", "utf8");
    const fetchFn = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/api/v1/artifacts/art_html/versions")) {
        return new Response(
          JSON.stringify([
            {
              version: 3,
              entry: "index.html",
              format: "html",
              contentHash: createHash("sha256").update(htmlBytes).digest("hex"),
              files: [{ path: "index.html", size: htmlBytes.byteLength }],
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.endsWith("/api/v1/artifacts/art_html/versions/3/files/index.html")
      ) {
        return new Response(htmlBytes, { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    });

    const client = createHttpRemoteSyncClient({
      getToken: () => "oat_token",
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const meta = await client.fetchRemoteVersionMeta?.({
      instanceOrigin: "https://artifacts.example.com",
      artifactId: "art_html",
    });
    expect(meta).toEqual({
      version: 3,
      entry: "index.html",
      contentHash: createHash("sha256").update(htmlBytes).digest("hex"),
    });

    const res = await client.fetchRemoteContent({
      instanceOrigin: "https://artifacts.example.com",
      artifactId: "art_html",
    });
    expect(res.version).toBe(3);
    expect(Buffer.from(res.bytes).toString("utf8")).toBe("<h1>Dashboard</h1>");

    // Oversized file exceeding 25 MB default cap is rejected fail-closed.
    const oversizePayload = new Uint8Array(LIMITS.fileBytes + 1);
    await expect(
      client.publishFile({
        instanceOrigin: "https://artifacts.example.com",
        remoteFolderId: "fld_1",
        artifactId: null,
        relPath: "too-big.pdf",
        format: "pdf",
        bytes: oversizePayload,
        expectedVersion: null,
      }),
    ).rejects.toThrow(/exceeds/i);
  });

  it("posts new reserved uploads to R.artifacts (with id+folderId), updates to R.versions (without folderId), handles non-UTF-8 via upload, and classifies timeout/redirect/abort accurately", async () => {
    const seen: Array<{
      method: string;
      url: string;
      json?: Record<string, unknown>;
    }> = [];
    const fetchFn = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        const json =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        seen.push({ method, url, json });

        if (method === "POST" && url.endsWith("/api/v1/uploads")) {
          const requestedId =
            typeof json?.artifactId === "string"
              ? json.artifactId
              : "art_reserved_1";
          return new Response(
            JSON.stringify({
              uploadId: "upl_1",
              artifactId: requestedId,
              url: "https://artifacts.example.com/api/v1/uploads/upl_1?exp=999&sig=abc",
              expiresAt: "2026-12-11T00:00:00Z",
            }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (method === "PUT" && url.includes("/api/v1/uploads/upl_1")) {
          return new Response(null, { status: 204 });
        }
        if (method === "POST" && url.endsWith("/api/v1/artifacts")) {
          return new Response(
            JSON.stringify({ id: json?.id ?? "art_new_inline", version: 1 }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (
          method === "POST" &&
          url.endsWith("/api/v1/artifacts/art_existing/versions")
        ) {
          return new Response(
            JSON.stringify({ id: "art_existing", version: 2 }),
            { status: 201, headers: { "content-type": "application/json" } },
          );
        }
        if (
          method === "POST" &&
          url.endsWith("/api/v1/artifacts/art_409/versions")
        ) {
          return new Response(
            JSON.stringify({
              error: {
                code: "version_conflict",
                message:
                  "Version 7 is current. Read it with get_artifact and apply your change to it.",
                details: { currentVersion: 7 },
              },
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
        }
        if (method === "DELETE" && url.endsWith("/api/v1/artifacts/art_del")) {
          return new Response(null, { status: 204 });
        }
        return new Response("Unavailable", { status: 503 });
      },
    );

    const client = createHttpRemoteSyncClient({
      getToken: () => "oat_token",
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    // 1. New binary upload reserves artifactId via /api/v1/uploads and creates via POST /api/v1/artifacts with { id, folderId } (NEVER /versions!).
    const createdPdf = await client.publishFile({
      instanceOrigin: "https://artifacts.example.com",
      remoteFolderId: "fld_1",
      artifactId: null,
      relPath: "reports/deck.pdf",
      format: "pdf",
      bytes: Buffer.from("%PDF-1.4"),
      expectedVersion: null,
    });
    expect(createdPdf.artifactId).toBe("art_reserved_1");
    const createCall = seen.find(
      (s) => s.method === "POST" && s.url.endsWith("/api/v1/artifacts"),
    );
    expect(createCall?.json).toMatchObject({
      id: "art_reserved_1",
      title: "deck.pdf",
      visibility: "private",
      folderId: "fld_1",
      format: "pdf",
    });
    expect(createCall?.json?.expectedVersion).toBeUndefined();

    // 2. Updating an existing artifact hits POST /api/v1/artifacts/:id/versions WITHOUT folderId and WITH expectedVersion!
    const updatedMd = await client.publishFile({
      instanceOrigin: "https://artifacts.example.com",
      remoteFolderId: "fld_1",
      artifactId: "art_existing",
      relPath: "notes/hello.md",
      format: "doc",
      bytes: Buffer.from("# Updated\n", "utf8"),
      expectedVersion: 1,
    });
    expect(updatedMd.version).toBe(2);
    const updateCall = seen.find(
      (s) =>
        s.method === "POST" &&
        s.url.endsWith("/api/v1/artifacts/art_existing/versions"),
    );
    expect(updateCall?.json?.folderId).toBeUndefined();
    expect(updateCall?.json?.title).toBeUndefined();
    expect(updateCall?.json?.expectedVersion).toBe(1);
    expect(updateCall?.json?.format).toBe("markdown");

    // 3. Invalid UTF-8 text file automatically uses 2-step upload (never corrupts bytes with U+FFFD).
    seen.length = 0;
    await client.publishFile({
      instanceOrigin: "https://artifacts.example.com",
      remoteFolderId: "fld_1",
      artifactId: null,
      relPath: "latin1.txt",
      format: "text",
      bytes: new Uint8Array([0xff, 0xfe, 0x41]),
      expectedVersion: null,
    });
    expect(
      seen.some(
        (s) => s.method === "POST" && s.url.endsWith("/api/v1/uploads"),
      ),
    ).toBe(true);

    // 4. Updating a live DocRoom artifact via REST is refused cleanly instead of sending invalid POST R.versions.
    await expect(
      client.publishFile({
        instanceOrigin: "https://artifacts.example.com",
        remoteFolderId: "fld_1",
        artifactId: "art_existing",
        relPath: "live.md",
        format: "doc",
        remoteFormat: "doc",
        bytes: Buffer.from("# Live"),
        expectedVersion: 1,
      }),
    ).rejects.toThrow(/WebSocket Yjs sync/i);

    // 5. 409 nested server error shape maps to VersionConflictError with exact currentVersion.
    const conflictErr = await client
      .publishFile({
        instanceOrigin: "https://artifacts.example.com",
        remoteFolderId: "fld_1",
        artifactId: "art_409",
        relPath: "doc.md",
        format: "doc",
        bytes: Buffer.from("x"),
        expectedVersion: 1,
      })
      .catch((e) => e);
    expect(conflictErr).toBeInstanceOf(VersionConflictError);
    expect((conflictErr as VersionConflictError).currentVersion).toBe(7);

    // 6. Redirect errors are NOT misclassified as OfflineSyncError.
    const redirectClient = createHttpRemoteSyncClient({
      getToken: () => "oat_token",
      fetchFn: vi.fn(async () => {
        throw new TypeError("unexpected redirect");
      }) as unknown as typeof fetch,
    });
    const redirectErr = await redirectClient
      .listRemoteFiles({
        instanceOrigin: "https://artifacts.example.com",
        remoteFolderId: "fld_1",
      })
      .catch((e) => e);
    expect(redirectErr).toBeInstanceOf(Error);
    expect(redirectErr).not.toBeInstanceOf(OfflineSyncError);

    // 7. Per-request timeout aborts hung fetches and throws OfflineSyncError (fake timers, 0 sleeps).
    vi.useFakeTimers();
    const hungClient = createHttpRemoteSyncClient({
      getToken: () => "oat_token",
      requestTimeoutMs: 500,
      fetchFn: vi.fn(
        (_url: string | URL | Request, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const e = new Error("aborted");
              e.name = "AbortError";
              reject(e);
            });
          }),
      ) as unknown as typeof fetch,
    });
    const hungPromise = hungClient.listRemoteFiles({
      instanceOrigin: "https://artifacts.example.com",
      remoteFolderId: "fld_1",
    });
    const hungExpectation =
      expect(hungPromise).rejects.toThrow(OfflineSyncError);
    await vi.advanceTimersByTimeAsync(500);
    await hungExpectation;

    // 8. Caller AbortSignal throws AbortError (not OfflineSyncError).
    const callerAc = new AbortController();
    callerAc.abort("cancelled");
    const abortErr = await hungClient
      .listRemoteFiles({
        instanceOrigin: "https://artifacts.example.com",
        remoteFolderId: "fld_1",
        signal: callerAc.signal,
      })
      .catch((e) => e);
    expect(abortErr).toBeInstanceOf(Error);
    expect((abortErr as Error).name).toBe("AbortError");
    expect(abortErr).not.toBeInstanceOf(OfflineSyncError);
  });
});
