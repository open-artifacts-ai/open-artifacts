import { createHash, createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_URL } from "@oa/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkInstaller, releaseFiles } from "../scripts/desktop-release.mjs";
import {
  contentTypeForKey,
  DEFAULT_R2_BUCKET,
  IMMUTABLE_CACHE_CONTROL,
  MUTABLE_CACHE_CONTROL,
  mirrorReleaseToR2,
  putObject,
  r2ConfigFromEnv,
  signR2PutRequest,
} from "../scripts/r2-mirror.mjs";

const TEST_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const TEST_CONFIG = {
  accountId: TEST_ACCOUNT_ID,
  bucket: DEFAULT_R2_BUCKET,
  accessKeyId: "test-access-key-id",
  secretAccessKey: "test-secret-access-key-value",
  publicBaseUrl: "https://downloads.open-artifacts.com",
};

async function readBodyBytes(body: unknown): Promise<Buffer> {
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (body && typeof (body as ReadableStream).getReader === "function") {
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    const chunks: Buffer[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  throw new Error("Unsupported mock request body type");
}

describe("r2-mirror", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeReleaseFixture(
    signing: { mac: "signed" | "unsigned"; win: "signed" | "unsigned" } = {
      mac: "signed",
      win: "signed",
    },
    version = "1.2.3",
  ) {
    const dir = mkdtempSync(join(tmpdir(), "oa-r2-mirror-"));
    dirs.push(dir);
    for (const id of ["mac-arm64", "mac-x64", "win-x64"]) {
      const root = join(dir, id);
      mkdirSync(root);
      const name = `Open-Artifacts-${version}-${id}${id === "win-x64" ? "-setup.exe" : ".dmg"}`;
      const payload = `binary-payload-${id}-${version}`;
      const digest = createHash("sha256").update(payload).digest("hex");
      writeFileSync(join(root, name), payload);
      writeFileSync(join(root, `${name}.sha256`), `${digest}  ${name}\n`);
      if (id !== "win-x64" && signing.mac === "signed") {
        const zip = name.replace(".dmg", ".zip");
        const zipPayload = `zip-payload-${id}-${version}`;
        const zipDigest = createHash("sha256").update(zipPayload).digest("hex");
        writeFileSync(join(root, zip), zipPayload);
        writeFileSync(join(root, `${zip}.sha256`), `${zipDigest}  ${zip}\n`);
      }
      checkInstaller(root, id, version);
    }
    return dir;
  }

  it("parses R2 config from env, skipping only when both keys are unset and failing closed on partial or malformed env", () => {
    expect(r2ConfigFromEnv({})).toBeNull();
    expect(
      r2ConfigFromEnv({
        R2_DOWNLOADS_ACCESS_KEY_ID: "   ",
        R2_DOWNLOADS_SECRET_ACCESS_KEY: "",
        CLOUDFLARE_ACCOUNT_ID: "not-used-when-keys-absent",
      }),
    ).toBeNull();

    expect(
      r2ConfigFromEnv({
        R2_DOWNLOADS_ACCESS_KEY_ID: "ak_123",
        R2_DOWNLOADS_SECRET_ACCESS_KEY: "sk_456",
        CLOUDFLARE_ACCOUNT_ID: TEST_ACCOUNT_ID,
      }),
    ).toEqual({
      accountId: TEST_ACCOUNT_ID,
      bucket: "oa-desktop-downloads",
      accessKeyId: "ak_123",
      secretAccessKey: "sk_456",
      publicBaseUrl: "https://downloads.open-artifacts.com",
    });

    for (const badEnv of [
      {
        R2_DOWNLOADS_ACCESS_KEY_ID: "ak_only",
        CLOUDFLARE_ACCOUNT_ID: TEST_ACCOUNT_ID,
      },
      {
        R2_DOWNLOADS_SECRET_ACCESS_KEY: "sk_only",
        CLOUDFLARE_ACCOUNT_ID: TEST_ACCOUNT_ID,
      },
      {
        R2_DOWNLOADS_ACCESS_KEY_ID: "ak",
        R2_DOWNLOADS_SECRET_ACCESS_KEY: "sk",
      },
      {
        R2_DOWNLOADS_ACCESS_KEY_ID: "ak",
        R2_DOWNLOADS_SECRET_ACCESS_KEY: "sk",
        CLOUDFLARE_ACCOUNT_ID: "not-32-hex-chars",
      },
      {
        R2_DOWNLOADS_ACCESS_KEY_ID: "ak",
        R2_DOWNLOADS_SECRET_ACCESS_KEY: "sk",
        CLOUDFLARE_ACCOUNT_ID: TEST_ACCOUNT_ID,
        R2_DOWNLOADS_BUCKET: "INVALID_BUCKET",
      },
      {
        R2_DOWNLOADS_ACCESS_KEY_ID: "ak",
        R2_DOWNLOADS_SECRET_ACCESS_KEY: "sk",
        CLOUDFLARE_ACCOUNT_ID: TEST_ACCOUNT_ID,
        R2_DOWNLOADS_PUBLIC_BASE_URL: "http://downloads.open-artifacts.com",
      },
      {
        R2_DOWNLOADS_ACCESS_KEY_ID: "ak",
        R2_DOWNLOADS_SECRET_ACCESS_KEY: "sk",
        CLOUDFLARE_ACCOUNT_ID: TEST_ACCOUNT_ID,
        R2_DOWNLOADS_PUBLIC_BASE_URL:
          "https://downloads.open-artifacts.com/extra-path",
      },
    ]) {
      expect(() => r2ConfigFromEnv(badEnv), JSON.stringify(badEnv)).toThrow();
    }
  });

  it("maps exact Content-Types and rejects unknown extensions", () => {
    expect(contentTypeForKey("desktop/v1.2.3-desktop/a.dmg")).toBe(
      "application/x-apple-diskimage",
    );
    expect(contentTypeForKey("desktop/v1.2.3-desktop/a.exe")).toBe(
      "application/vnd.microsoft.portable-executable",
    );
    expect(contentTypeForKey("desktop/v1.2.3-desktop/a.zip")).toBe(
      "application/zip",
    );
    expect(contentTypeForKey("desktop/v1.2.3-desktop/a.exe.blockmap")).toBe(
      "application/octet-stream",
    );
    expect(contentTypeForKey("desktop/v1.2.3-desktop/a.dmg.sha256")).toBe(
      "text/plain; charset=utf-8",
    );
    expect(contentTypeForKey("desktop/latest-mac.yml")).toBe(
      "application/x-yaml; charset=utf-8",
    );
    expect(contentTypeForKey("desktop/desktop-release.json")).toBe(
      "application/json; charset=utf-8",
    );
    expect(() => contentTypeForKey("desktop/v1.2.3-desktop/a.html")).toThrow(
      /Unsupported R2 object content type/,
    );
  });

  it("computes exact AWS SigV4 canonical headers, RFC 3986 URI, and signature", () => {
    const now = new Date("2026-12-28T17:30:45.123Z");
    const payloadHash = createHash("sha256").update("hello-r2").digest("hex");
    const key = "desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg";
    const signed = signR2PutRequest({
      key,
      contentType: "application/x-apple-diskimage",
      cacheControl: IMMUTABLE_CACHE_CONTROL,
      payloadSha256: payloadHash,
      config: TEST_CONFIG,
      now,
    });

    const host = `${TEST_ACCOUNT_ID}.r2.cloudflarestorage.com`;
    const canonicalUri = `/${DEFAULT_R2_BUCKET}/${key}`;
    const expectedCanonicalRequest = [
      "PUT",
      canonicalUri,
      "",
      `cache-control:${IMMUTABLE_CACHE_CONTROL}`,
      "content-type:application/x-apple-diskimage",
      `host:${host}`,
      `x-amz-content-sha256:${payloadHash}`,
      "x-amz-date:20261228T173045Z",
      "",
      "cache-control;content-type;host;x-amz-content-sha256;x-amz-date",
      payloadHash,
    ].join("\n");
    const expectedStringToSign = [
      "AWS4-HMAC-SHA256",
      "20261228T173045Z",
      "20261228/auto/s3/aws4_request",
      createHash("sha256").update(expectedCanonicalRequest).digest("hex"),
    ].join("\n");
    const kDate = createHmac("sha256", `AWS4${TEST_CONFIG.secretAccessKey}`)
      .update("20261228")
      .digest();
    const kRegion = createHmac("sha256", kDate).update("auto").digest();
    const kService = createHmac("sha256", kRegion).update("s3").digest();
    const kSigning = createHmac("sha256", kService)
      .update("aws4_request")
      .digest();
    const expectedSig = createHmac("sha256", kSigning)
      .update(expectedStringToSign)
      .digest("hex");

    expect(signed.url).toBe(`https://${host}${canonicalUri}`);
    expect(signed.canonicalRequest).toBe(expectedCanonicalRequest);
    expect(signed.stringToSign).toBe(expectedStringToSign);
    expect(signed.signedHeaders).toBe(
      "cache-control;content-type;host;x-amz-content-sha256;x-amz-date",
    );
    expect(signed.signature).toBe(expectedSig);
    expect(signed.headers.Authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=${TEST_CONFIG.accessKeyId}/20261228/auto/s3/aws4_request, SignedHeaders=cache-control;content-type;host;x-amz-content-sha256;x-amz-date, Signature=${expectedSig}`,
    );
    expect(signed.headers["x-amz-content-sha256"]).toBe(payloadHash);
    expect(signed.headers["x-amz-date"]).toBe("20261228T173045Z");
  });

  it("uploads all versioned assets with immutable headers BEFORE rewriting and uploading mutable feeds", async () => {
    const signing = { mac: "signed", win: "signed" } as const;
    const dir = makeReleaseFixture(signing);
    const files = await releaseFiles(dir, "1.2.3", signing);
    const uploads: Array<{
      url: string;
      key: string;
      headers: Record<string, string>;
      body: Buffer;
    }> = [];

    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const body = await readBodyBytes(init?.body);
      const md5 = createHash("md5").update(body).digest("hex");
      const headers = Object.fromEntries(
        Object.entries(
          (init?.headers as Record<string, string> | undefined) ?? {},
        ).map(([k, v]) => [k.toLowerCase(), v]),
      );
      const parsed = new URL(url);
      const key = parsed.pathname.slice(`/${DEFAULT_R2_BUCKET}/`.length);
      uploads.push({ url, key, headers, body });
      return new Response(null, {
        status: 200,
        headers: { ETag: `"${md5}"` },
      });
    });

    const result = await mirrorReleaseToR2({
      tag: "v1.2.3-desktop.1",
      version: "1.2.3",
      sha: "a".repeat(40),
      signing,
      publishedAt: "2026-12-28T17:00:00Z",
      files,
      config: TEST_CONFIG,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: new Date("2026-12-28T17:05:00Z"),
    });

    const expectedAssetKeys = [
      "desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-arm64.dmg",
      "desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-arm64.dmg.sha256",
      "desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-x64.dmg",
      "desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-x64.dmg.sha256",
      "desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-win-x64-setup.exe",
      "desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-win-x64-setup.exe.sha256",
      "desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-arm64.zip",
      "desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-x64.zip",
      "desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-win-x64-setup.exe.blockmap",
    ];
    const expectedFeedKeys = [
      "desktop/desktop-release.json",
      "desktop/latest-mac.yml",
      "desktop/latest.yml",
    ];

    expect(uploads.map((u) => u.key)).toEqual([
      ...expectedAssetKeys,
      ...expectedFeedKeys,
    ]);
    expect(result.uploadedAssets.map((a) => a.key)).toEqual(expectedAssetKeys);
    expect(result.uploadedFeeds.map((f) => f.key)).toEqual(expectedFeedKeys);

    // Every versioned asset gets immutable caching, exact Content-Type, and verified SHA-256.
    for (const upload of uploads.slice(0, expectedAssetKeys.length)) {
      expect(upload.headers["cache-control"]).toBe(IMMUTABLE_CACHE_CONTROL);
      expect(upload.headers["content-type"]).toBe(
        contentTypeForKey(upload.key),
      );
      expect(upload.headers["x-amz-content-sha256"]).toBe(
        createHash("sha256").update(upload.body).digest("hex"),
      );
      expect(upload.headers["content-length"]).toBe(String(upload.body.length));
    }

    // Mutable feeds get 60s must-revalidate caching and rewritten R2 URLs.
    const feedUploads = uploads.slice(expectedAssetKeys.length);
    for (const upload of feedUploads) {
      expect(upload.headers["cache-control"]).toBe(MUTABLE_CACHE_CONTROL);
      expect(upload.headers["content-type"]).toBe(
        contentTypeForKey(upload.key),
      );
    }

    const releaseJson = JSON.parse(feedUploads[0].body.toString("utf8"));
    expect(releaseJson).toMatchObject({
      version: "1.2.3",
      tag: "v1.2.3-desktop.1",
      sha: "a".repeat(40),
      publishedAt: "2026-12-28T17:00:00Z",
      signing: { mac: "signed", win: "signed" },
      notes: `${REPO_URL}/releases/tag/v1.2.3-desktop.1`,
      notesUrl: `${REPO_URL}/releases/tag/v1.2.3-desktop.1`,
    });
    expect(releaseJson.installers["mac-arm64"]).toMatchObject({
      filename: "Open-Artifacts-1.2.3-mac-arm64.dmg",
      url: "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-arm64.dmg",
      fallbackUrl: `${REPO_URL}/releases/download/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-arm64.dmg`,
    });
    expect(releaseJson.installers["win-x64"]).toMatchObject({
      filename: "Open-Artifacts-1.2.3-win-x64-setup.exe",
      url: "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-win-x64-setup.exe",
      fallbackUrl: `${REPO_URL}/releases/download/v1.2.3-desktop.1/Open-Artifacts-1.2.3-win-x64-setup.exe`,
    });

    const macFeed = JSON.parse(feedUploads[1].body.toString("utf8"));
    expect(macFeed.version).toBe("1.2.3");
    expect(macFeed.path).toBe(
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-arm64.zip",
    );
    expect(macFeed.files.map((f: { url: string }) => f.url)).toEqual([
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-arm64.zip",
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-x64.zip",
    ]);

    const winFeed = JSON.parse(feedUploads[2].body.toString("utf8"));
    expect(winFeed.version).toBe("1.2.3");
    expect(winFeed.path).toBe(
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-win-x64-setup.exe",
    );
    expect(winFeed.files.map((f: { url: string }) => f.url)).toEqual([
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-win-x64-setup.exe",
    ]);
  });

  it("aborts immediately on any asset upload HTTP error or ETag mismatch BEFORE uploading any mutable feed", async () => {
    const signing = { mac: "signed", win: "signed" } as const;
    const dir = makeReleaseFixture(signing);
    const files = await releaseFiles(dir, "1.2.3", signing);

    // Case 1: HTTP 500 on 3rd asset.
    const seenKeysHttp: string[] = [];
    const failHttp = vi.fn(async (url: string, init?: RequestInit) => {
      const body = await readBodyBytes(init?.body);
      const key = new URL(url).pathname.slice(`/${DEFAULT_R2_BUCKET}/`.length);
      seenKeysHttp.push(key);
      if (seenKeysHttp.length === 3) {
        return new Response("InternalError", { status: 500 });
      }
      const md5 = createHash("md5").update(body).digest("hex");
      return new Response(null, { status: 200, headers: { ETag: `"${md5}"` } });
    });

    await expect(
      mirrorReleaseToR2({
        tag: "v1.2.3-desktop",
        version: "1.2.3",
        sha: "b".repeat(40),
        signing,
        publishedAt: "2026-12-28T17:00:00Z",
        files,
        config: TEST_CONFIG,
        fetchImpl: failHttp as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/HTTP 500/);
    expect(seenKeysHttp).toHaveLength(3);
    expect(
      seenKeysHttp.every((k) => k.startsWith("desktop/v1.2.3-desktop/")),
    ).toBe(true);

    // Case 2: ETag mismatch on an asset.
    const seenKeysEtag: string[] = [];
    const failEtag = vi.fn(async (url: string, init?: RequestInit) => {
      await readBodyBytes(init?.body);
      const key = new URL(url).pathname.slice(`/${DEFAULT_R2_BUCKET}/`.length);
      seenKeysEtag.push(key);
      return new Response(null, {
        status: 200,
        headers: { ETag: `"${"0".repeat(32)}"` },
      });
    });

    await expect(
      mirrorReleaseToR2({
        tag: "v1.2.3-desktop",
        version: "1.2.3",
        sha: "b".repeat(40),
        signing,
        publishedAt: "2026-12-28T17:00:00Z",
        files,
        config: TEST_CONFIG,
        fetchImpl: failEtag as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/ETag verification failed/);
    expect(seenKeysEtag).toHaveLength(1);
    expect(seenKeysEtag[0]).toMatch(/^desktop\/v1\.2\.3-desktop\//);
  });

  it("never uploads latest-mac.yml or latest.yml for unsigned operating systems", async () => {
    for (const [signing, expectedFeeds] of [
      [{ mac: "unsigned", win: "unsigned" }, ["desktop/desktop-release.json"]],
      [
        { mac: "signed", win: "unsigned" },
        ["desktop/desktop-release.json", "desktop/latest-mac.yml"],
      ],
      [
        { mac: "unsigned", win: "signed" },
        ["desktop/desktop-release.json", "desktop/latest.yml"],
      ],
    ] as const) {
      const dir = makeReleaseFixture({ ...signing });
      const files = await releaseFiles(dir, "1.2.3", { ...signing });
      const uploadedKeys: string[] = [];
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        const body = await readBodyBytes(init?.body);
        const md5 = createHash("md5").update(body).digest("hex");
        uploadedKeys.push(
          new URL(url).pathname.slice(`/${DEFAULT_R2_BUCKET}/`.length),
        );
        return new Response(null, {
          status: 200,
          headers: { ETag: `"${md5}"` },
        });
      });

      const res = await mirrorReleaseToR2({
        tag: "v1.2.3-desktop",
        version: "1.2.3",
        sha: "c".repeat(40),
        signing: { ...signing },
        publishedAt: "2026-12-28T17:00:00Z",
        files,
        config: TEST_CONFIG,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });

      expect(
        res.uploadedFeeds.map((f) => f.key),
        JSON.stringify(signing),
      ).toEqual(expectedFeeds);
      if (signing.mac === "unsigned") {
        expect(uploadedKeys).not.toContain("desktop/latest-mac.yml");
      }
      if (signing.win === "unsigned") {
        expect(uploadedKeys).not.toContain("desktop/latest.yml");
      }
    }
  });

  it("streams files from disk through real Node 22 fetch with explicit Content-Length and verifies ETag", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-r2-stream-"));
    dirs.push(dir);
    const filePath = join(dir, "Open-Artifacts-1.2.3-mac-arm64.dmg");
    const content = Buffer.alloc(128 * 1024, 0xab);
    writeFileSync(filePath, content);
    const expectedSha = createHash("sha256").update(content).digest("hex");

    let receivedHeaders: Record<string, string | string[] | undefined> = {};
    let receivedBytes = Buffer.alloc(0);
    const server = createServer((req, res) => {
      receivedHeaders = req.headers;
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        receivedBytes = Buffer.concat(chunks);
        const md5 = createHash("md5").update(receivedBytes).digest("hex");
        res.writeHead(200, { ETag: `"${md5}"` });
        res.end();
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;

    try {
      const localFetch: typeof fetch = (input, init) => {
        const parsed = new URL(String(input));
        const localUrl = `http://127.0.0.1:${port}${parsed.pathname}`;
        return fetch(localUrl, init);
      };
      const result = await putObject({
        key: "desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg",
        filePath,
        expectedSha256: expectedSha,
        cacheControl: IMMUTABLE_CACHE_CONTROL,
        config: TEST_CONFIG,
        fetchImpl: localFetch,
      });

      expect(result.size).toBe(content.length);
      expect(result.sha256).toBe(expectedSha);
      expect(receivedBytes.equals(content)).toBe(true);
      expect(receivedHeaders["content-length"]).toBe(String(content.length));
      expect(receivedHeaders["transfer-encoding"]).toBeUndefined();
      expect(receivedHeaders["x-amz-content-sha256"]).toBe(expectedSha);
      expect(receivedHeaders["cache-control"]).toBe(IMMUTABLE_CACHE_CONTROL);
      expect(receivedHeaders["content-type"]).toBe(
        "application/x-apple-diskimage",
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
