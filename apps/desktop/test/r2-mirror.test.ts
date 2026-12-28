import { createHash, createHmac } from "node:crypto";
import {
  createReadStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { REPO_URL } from "@oa/shared";
import {
  parseUpdateInfo,
  resolveFiles,
} from "electron-updater/out/providers/Provider.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkInstaller, releaseFiles } from "../scripts/desktop-release.mjs";
import {
  contentTypeForKey,
  DEFAULT_R2_BUCKET,
  fetchLiveR2ReleaseMetadata,
  IMMUTABLE_CACHE_CONTROL,
  MAX_MANIFEST_BYTES,
  MIRROR_LOCK_KEY,
  MUTABLE_CACHE_CONTROL,
  mirrorReleaseToR2,
  parseStrictEtag,
  putObject,
  r2ConfigFromEnv,
  renderBlockElectronYaml,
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

function deriveExpectedSigV4(params: {
  method: string;
  canonicalUri: string;
  headers: Record<string, string>;
  payloadSha256: string;
  secretAccessKey: string;
  amzDate: string;
}) {
  const signedNames = Object.keys(params.headers).sort();
  const canonicalHeaders = `${signedNames
    .map(
      (name) => `${name}:${params.headers[name].trim().replace(/\s+/g, " ")}`,
    )
    .join("\n")}\n`;
  const signedHeaders = signedNames.join(";");
  const canonicalRequest = [
    params.method,
    params.canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    params.payloadSha256,
  ].join("\n");
  const dateStamp = params.amzDate.slice(0, 8);
  const scope = `${dateStamp}/auto/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    params.amzDate,
    scope,
    createHash("sha256").update(canonicalRequest).digest("hex"),
  ].join("\n");
  const kDate = createHmac("sha256", `AWS4${params.secretAccessKey}`)
    .update(dateStamp)
    .digest();
  const kRegion = createHmac("sha256", kDate).update("auto").digest();
  const kService = createHmac("sha256", kRegion).update("s3").digest();
  const kSigning = createHmac("sha256", kService)
    .update("aws4_request")
    .digest();
  const signature = createHmac("sha256", kSigning)
    .update(stringToSign)
    .digest("hex");
  return {
    canonicalRequest,
    stringToSign,
    signedHeaders,
    scope,
    signature,
  };
}

/**
 * Stateful in-memory R2 bucket simulator enforcing S3 conditional PUT semantics
 * (`If-None-Match: *` and `If-Match: "<etag>"`) and returning exact MD5 ETags.
 */
function createMockR2Bucket() {
  const objects = new Map<
    string,
    { body: Buffer; etag: string; headers: Record<string, string> }
  >();
  const ops: Array<{
    method: string;
    key: string;
    headers: Record<string, string>;
    body?: Buffer;
    status: number;
  }> = [];

  function seed(key: string, body: string | Buffer) {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
    const etag = `"${createHash("md5").update(buf).digest("hex")}"`;
    objects.set(key, { body: buf, etag, headers: {} });
    return etag;
  }

  const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const key = new URL(url).pathname.slice(`/${DEFAULT_R2_BUCKET}/`.length);
    const headers = Object.fromEntries(
      Object.entries(
        (init?.headers as Record<string, string> | undefined) ?? {},
      ).map(([k, v]) => [k.toLowerCase(), v]),
    );
    if (method === "GET") {
      const existing = objects.get(key);
      if (!existing) {
        ops.push({ method, key, headers, status: 404 });
        return new Response(null, { status: 404 });
      }
      ops.push({ method, key, headers, status: 200 });
      return new Response(new Uint8Array(existing.body), {
        status: 200,
        headers: { ETag: existing.etag },
      });
    }
    if (method === "PUT") {
      const body = await readBodyBytes(init?.body);
      const existing = objects.get(key);
      if (headers["if-none-match"] === "*" && existing) {
        ops.push({ method, key, headers, body, status: 412 });
        return new Response(null, { status: 412 });
      }
      if (
        headers["if-match"] &&
        (!existing || existing.etag !== headers["if-match"])
      ) {
        ops.push({ method, key, headers, body, status: 412 });
        return new Response(null, { status: 412 });
      }
      const etag = `"${createHash("md5").update(body).digest("hex")}"`;
      objects.set(key, { body, etag, headers });
      ops.push({ method, key, headers, body, status: 200 });
      return new Response(null, { status: 200, headers: { ETag: etag } });
    }
    throw new Error(`Unsupported mock R2 method: ${method}`);
  });

  return {
    objects,
    ops,
    seed,
    fetchImpl: fetchImpl as unknown as typeof fetch,
  };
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

  it("matches the shared golden YAML fixtures byte-for-byte with apps/desktop-rune", () => {
    const payload = Buffer.from(
      "open-artifacts-desktop-rune-binary-payload-v0.660.0",
    );
    const sha512 = createHash("sha512").update(payload).digest("base64");
    const macGolden = readFileSync(
      fileURLToPath(
        new URL("./fixtures/r2-latest-mac.golden.yml", import.meta.url),
      ),
      "utf8",
    ).replace(/\r\n/g, "\n");
    const winGolden = readFileSync(
      fileURLToPath(
        new URL("./fixtures/r2-latest.golden.yml", import.meta.url),
      ),
      "utf8",
    ).replace(/\r\n/g, "\n");

    expect(
      renderBlockElectronYaml({
        version: "0.660.0",
        releaseDate: "2026-12-28T17:00:00Z",
        files: [
          {
            url: "https://downloads.open-artifacts.com/desktop/v0.660.0-desktop.1/Open-Artifacts-0.660.0-mac-arm64.zip",
            sha512,
            size: payload.length,
          },
          {
            url: "https://downloads.open-artifacts.com/desktop/v0.660.0-desktop.1/Open-Artifacts-0.660.0-mac-x64.zip",
            sha512,
            size: payload.length,
          },
        ],
      }),
    ).toBe(macGolden);

    expect(
      renderBlockElectronYaml({
        version: "0.660.0",
        releaseDate: "2026-12-28T17:00:00Z",
        files: [
          {
            url: "https://downloads.open-artifacts.com/desktop/v0.660.0-desktop.1/Open-Artifacts-0.660.0-win-x64-setup.exe",
            sha512,
            size: payload.length,
          },
        ],
      }),
    ).toBe(winGolden);
  });

  it("parses R2 config from env, lowercases accountId, pins publicBaseUrl, and fails closed on partial or malformed env", () => {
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
        CLOUDFLARE_ACCOUNT_ID: TEST_ACCOUNT_ID.toUpperCase(),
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
      {
        R2_DOWNLOADS_ACCESS_KEY_ID: "ak",
        R2_DOWNLOADS_SECRET_ACCESS_KEY: "sk",
        CLOUDFLARE_ACCOUNT_ID: TEST_ACCOUNT_ID,
        R2_DOWNLOADS_PUBLIC_BASE_URL: "https://evil.example.com",
      },
    ]) {
      expect(() => r2ConfigFromEnv(badEnv), JSON.stringify(badEnv)).toThrow();
    }
  });

  it("sanitizes all error messages so secrets, URL userinfo/query, bucket names, error bodies, and untrusted ETags never leak", async () => {
    const fakeAccessKey = "AKIA_SENTINEL_ACCESS_KEY_98765";
    const fakeSecretKey = "SECRET_SENTINEL_KEY_XYZ987";
    const fakeBucket = "BAD_SENTINEL_BUCKET_NAME";
    const fakeUrlToken = "SENTINEL_URL_TOKEN_112233";
    const fakeEtagPayload = "SENTINEL_UNTRUSTED_ETAG_PAYLOAD";

    try {
      r2ConfigFromEnv({
        R2_DOWNLOADS_ACCESS_KEY_ID: fakeAccessKey,
        R2_DOWNLOADS_SECRET_ACCESS_KEY: fakeSecretKey,
        CLOUDFLARE_ACCOUNT_ID: TEST_ACCOUNT_ID,
        R2_DOWNLOADS_BUCKET: fakeBucket,
      });
      throw new Error("expected throw");
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).not.toContain(fakeBucket);
      expect(msg).not.toContain(fakeAccessKey);
      expect(msg).not.toContain(fakeSecretKey);
    }

    try {
      r2ConfigFromEnv({
        R2_DOWNLOADS_ACCESS_KEY_ID: fakeAccessKey,
        R2_DOWNLOADS_SECRET_ACCESS_KEY: fakeSecretKey,
        CLOUDFLARE_ACCOUNT_ID: TEST_ACCOUNT_ID,
        R2_DOWNLOADS_PUBLIC_BASE_URL: `https://user:${fakeUrlToken}@evil.example/?token=${fakeUrlToken}`,
      });
      throw new Error("expected throw");
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).not.toContain(fakeUrlToken);
      expect(msg).not.toContain("evil.example");
    }

    const cfg = {
      ...TEST_CONFIG,
      accessKeyId: fakeAccessKey,
      secretAccessKey: fakeSecretKey,
    };
    await expect(
      putObject({
        key: "desktop/v1.2.3-desktop/a.sha256",
        body: "checksum",
        cacheControl: IMMUTABLE_CACHE_CONTROL,
        config: cfg,
        fetchImpl: vi.fn(
          async () =>
            new Response(
              `<Error><Message>Access key ${fakeAccessKey} denied</Message></Error>`,
              {
                status: 403,
                headers: { "cf-ray": "9abc1234def-SJC" },
              },
            ),
        ) as unknown as typeof fetch,
      }),
    ).rejects.toSatisfy((err: Error) => {
      expect(err.message).toContain("HTTP 403");
      expect(err.message).toContain("request-id: 9abc1234def-SJC");
      expect(err.message).not.toContain(fakeAccessKey);
      expect(err.message).not.toContain("Access key");
      return true;
    });

    await expect(
      putObject({
        key: "desktop/v1.2.3-desktop/a.sha256",
        body: "checksum",
        cacheControl: IMMUTABLE_CACHE_CONTROL,
        config: cfg,
        fetchImpl: vi.fn(
          async () =>
            new Response(null, {
              status: 200,
              headers: { ETag: `"${fakeEtagPayload}"` },
            }),
        ) as unknown as typeof fetch,
      }),
    ).rejects.toSatisfy((err: Error) => {
      expect(err.message).toContain("ETag verification failed");
      expect(err.message).not.toContain(fakeEtagPayload);
      return true;
    });
  });

  it("enforces strict paired-quote ETag parsing and strict HTTP 200 in fetchLiveR2ReleaseMetadata", async () => {
    const valid = "0123456789abcdef0123456789abcdef";
    expect(parseStrictEtag(`"${valid}"`)).toBe(valid);
    expect(parseStrictEtag(`"${valid.toUpperCase()}"`)).toBe(valid);
    expect(parseStrictEtag(valid)).toBe(valid);
    for (const bad of [
      "",
      `"${valid}`,
      `${valid}"`,
      `W/"${valid}"`,
      `"${valid}-2"`,
      `"${valid}0"`,
      `"not-hex-etag-value-0000000000000"`,
      null,
      undefined,
    ]) {
      expect(parseStrictEtag(bad as string), String(bad)).toBeNull();
    }

    // Synthetic 206 Partial Content MUST be rejected (strict HTTP 200 only after 404).
    await expect(
      fetchLiveR2ReleaseMetadata({
        config: TEST_CONFIG,
        fetchImpl: vi.fn(
          async () =>
            new Response(JSON.stringify({ tag: "v1.2.3-desktop" }), {
              status: 206,
              headers: { ETag: `"${valid}"` },
            }),
        ) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/HTTP 206/);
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

  it("computes exact AWS SigV4 canonical headers (including Content-MD5, If-Match/If-None-Match, and lowercase host)", () => {
    const now = new Date("2026-12-28T17:30:45.123Z");
    const payload = Buffer.from("hello-r2");
    const payloadHash = createHash("sha256").update(payload).digest("hex");
    const contentMd5 = createHash("md5").update(payload).digest("base64");
    const key = "desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg";
    const signed = signR2PutRequest({
      key,
      contentType: "application/x-apple-diskimage",
      cacheControl: IMMUTABLE_CACHE_CONTROL,
      payloadSha256: payloadHash,
      contentMd5,
      ifNoneMatch: "*",
      config: { ...TEST_CONFIG, accountId: TEST_ACCOUNT_ID.toUpperCase() },
      now,
    });

    const host = `${TEST_ACCOUNT_ID}.r2.cloudflarestorage.com`;
    const canonicalUri = `/${DEFAULT_R2_BUCKET}/${key}`;
    const expected = deriveExpectedSigV4({
      method: "PUT",
      canonicalUri,
      headers: {
        "cache-control": IMMUTABLE_CACHE_CONTROL,
        "content-md5": contentMd5,
        "content-type": "application/x-apple-diskimage",
        host,
        "if-none-match": "*",
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": "20261228T173045Z",
      },
      payloadSha256: payloadHash,
      secretAccessKey: TEST_CONFIG.secretAccessKey,
      amzDate: "20261228T173045Z",
    });

    expect(signed.url).toBe(`https://${host}${canonicalUri}`);
    expect(signed.host).toBe(host);
    expect(signed.canonicalRequest).toBe(expected.canonicalRequest);
    expect(signed.stringToSign).toBe(expected.stringToSign);
    expect(signed.signedHeaders).toBe(
      "cache-control;content-md5;content-type;host;if-none-match;x-amz-content-sha256;x-amz-date",
    );
    expect(signed.signature).toBe(expected.signature);
    expect(signed.headers.Authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=${TEST_CONFIG.accessKeyId}/${expected.scope}, SignedHeaders=${expected.signedHeaders}, Signature=${expected.signature}`,
    );
    expect(signed.headers["Content-MD5"]).toBe(contentMd5);
    expect(signed.headers["If-None-Match"]).toBe("*");
    expect(signed.headers["x-amz-content-sha256"]).toBe(payloadHash);
    expect(signed.headers["x-amz-date"]).toBe("20261228T173045Z");
  });

  it("uploads all versioned assets BEFORE acquiring CAS lock and writing block-YAML feeds (verified by electron-updater and rune YAML parser)", async () => {
    const signing = { mac: "signed", win: "signed" } as const;
    const dir = makeReleaseFixture(signing);
    const files = await releaseFiles(dir, "1.2.3", signing);
    const bucket = createMockR2Bucket();
    let tick = 0;
    const clock = () => new Date(Date.UTC(2026, 11, 28, 17, 5, tick++));

    const winPin = files.find((f) => f.name.endsWith(".exe"))?.digest;
    const result = await mirrorReleaseToR2({
      tag: "v1.2.3-desktop.1",
      version: "1.2.3",
      sha: "a".repeat(40),
      signing,
      signedWindowsSha256: winPin,
      publishedAt: "2026-12-28T17:00:00Z",
      files,
      config: TEST_CONFIG,
      fetchImpl: bucket.fetchImpl,
      now: clock,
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

    expect(result.uploadedAssets.map((a) => a.key)).toEqual(expectedAssetKeys);
    expect(result.uploadedFeeds.map((f) => f.key)).toEqual(expectedFeedKeys);

    const putOps = bucket.ops.filter((op) => op.method === "PUT");
    // Lock acquired AFTER all versioned assets, held across all mutable writes, then released.
    expect(putOps.map((op) => op.key)).toEqual([
      ...expectedAssetKeys,
      MIRROR_LOCK_KEY,
      ...expectedFeedKeys,
      MIRROR_LOCK_KEY,
    ]);
    const finalLock = JSON.parse(
      bucket.objects.get(MIRROR_LOCK_KEY)?.body.toString("utf8") ?? "{}",
    );
    expect(finalLock.state).toBe("released");

    // Distinct, monotonically advancing x-amz-date timestamps across every PUT.
    const dates = putOps.map((u) => u.headers["x-amz-date"]);
    expect(new Set(dates).size).toBe(putOps.length);
    expect([...dates].sort()).toEqual(dates);

    // Every versioned asset gets immutable caching, exact Content-Type, Content-MD5, and verified SHA-256.
    for (const upload of putOps.slice(0, expectedAssetKeys.length)) {
      const body = upload.body as Buffer;
      expect(upload.headers["cache-control"]).toBe(IMMUTABLE_CACHE_CONTROL);
      expect(upload.headers["content-type"]).toBe(
        contentTypeForKey(upload.key),
      );
      expect(upload.headers["x-amz-content-sha256"]).toBe(
        createHash("sha256").update(body).digest("hex"),
      );
      expect(upload.headers["content-md5"]).toBe(
        createHash("md5").update(body).digest("base64"),
      );
      expect(upload.headers["content-length"]).toBe(String(body.length));
    }

    // Verify desktop-release.json used If-None-Match: * on initial publish, and all mutable feeds use MUTABLE_CACHE_CONTROL.
    const feedPutOps = putOps.slice(
      expectedAssetKeys.length + 1,
      expectedAssetKeys.length + 1 + expectedFeedKeys.length,
    );
    expect(feedPutOps[0].headers["if-none-match"]).toBe("*");
    for (const upload of feedPutOps) {
      expect(upload.headers["cache-control"]).toBe(MUTABLE_CACHE_CONTROL);
      expect(upload.headers["content-type"]).toBe(
        contentTypeForKey(upload.key),
      );
    }

    const releaseJson = JSON.parse(
      bucket.objects
        .get("desktop/desktop-release.json")
        ?.body.toString("utf8") ?? "{}",
    );
    expect(releaseJson).toMatchObject({
      version: "1.2.3",
      tag: "v1.2.3-desktop.1",
      sha: "a".repeat(40),
      publishedAt: "2026-12-28T17:00:00Z",
      signing: { mac: "signed", win: "signed" },
      notes: `${REPO_URL}/releases/tag/v1.2.3-desktop.1`,
      notesUrl: `${REPO_URL}/releases/tag/v1.2.3-desktop.1`,
      installers: {
        "mac-arm64": {
          filename: "Open-Artifacts-1.2.3-mac-arm64.dmg",
          url: "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-arm64.dmg",
          fallbackUrl: `${REPO_URL}/releases/download/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-arm64.dmg`,
        },
        "mac-x64": {
          filename: "Open-Artifacts-1.2.3-mac-x64.dmg",
          url: "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-x64.dmg",
          fallbackUrl: `${REPO_URL}/releases/download/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-x64.dmg`,
        },
        "win-x64": {
          filename: "Open-Artifacts-1.2.3-win-x64-setup.exe",
          url: "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-win-x64-setup.exe",
          fallbackUrl: `${REPO_URL}/releases/download/v1.2.3-desktop.1/Open-Artifacts-1.2.3-win-x64-setup.exe`,
        },
      },
    });

    // Verify block-style YAML with electron-updater's real parseUpdateInfo + resolveFiles!
    const macYaml =
      bucket.objects.get("desktop/latest-mac.yml")?.body.toString("utf8") ?? "";
    const winYaml =
      bucket.objects.get("desktop/latest.yml")?.body.toString("utf8") ?? "";
    expect(macYaml.trimStart().startsWith("version: 1.2.3\n")).toBe(true);
    expect(macYaml).not.toContain("{");
    expect(macYaml).toContain("releaseDate: '2026-12-28T17:00:00Z'");
    expect(winYaml.trimStart().startsWith("version: 1.2.3\n")).toBe(true);
    expect(winYaml).not.toContain("{");
    expect(winYaml).toContain("releaseDate: '2026-12-28T17:00:00Z'");

    const feedBase = new URL("https://downloads.open-artifacts.com/desktop/");
    const euMacInfo = parseUpdateInfo(
      macYaml,
      "latest-mac.yml",
      new URL("latest-mac.yml", feedBase),
    );
    const euMacResolved = resolveFiles(euMacInfo, feedBase);
    expect(euMacInfo.version).toBe("1.2.3");
    expect(euMacResolved.map((r) => r.url.href)).toEqual([
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-arm64.zip",
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-x64.zip",
    ]);
    const armZip = bucket.objects.get(
      "desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-arm64.zip",
    )?.body as Buffer;
    const x64Zip = bucket.objects.get(
      "desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-x64.zip",
    )?.body as Buffer;
    expect(euMacResolved.map((r) => r.info.size)).toEqual([
      armZip.length,
      x64Zip.length,
    ]);
    expect(euMacResolved.map((r) => r.info.sha512)).toEqual([
      createHash("sha512").update(armZip).digest("base64"),
      createHash("sha512").update(x64Zip).digest("base64"),
    ]);

    const euWinInfo = parseUpdateInfo(
      winYaml,
      "latest.yml",
      new URL("latest.yml", feedBase),
    );
    const euWinResolved = resolveFiles(euWinInfo, feedBase);
    expect(euWinInfo.version).toBe("1.2.3");
    expect(euWinResolved.map((r) => r.url.href)).toEqual([
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-win-x64-setup.exe",
    ]);
    const winExe = bucket.objects.get(
      "desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-win-x64-setup.exe",
    )?.body as Buffer;
    expect(euWinResolved[0].info.size).toBe(winExe.length);
    expect(euWinResolved[0].info.sha512).toBe(
      createHash("sha512").update(winExe).digest("base64"),
    );
  });

  it("serializes concurrent writers with the R2 CAS lock and prevents a delayed v1 from overwriting v2's mutable feeds", async () => {
    const signing = { mac: "signed", win: "signed" } as const;
    const dirV1 = makeReleaseFixture(signing, "1.2.3");
    const filesV1 = await releaseFiles(dirV1, "1.2.3", signing);
    const dirV2 = makeReleaseFixture(signing, "1.3.0");
    const filesV2 = await releaseFiles(dirV2, "1.3.0", signing);

    // Scenario A: Active lock contention blocks concurrent writer before any mutable PUT.
    const bucketA = createMockR2Bucket();
    let nowMs = Date.UTC(2026, 11, 28, 17, 0, 0);
    const clockA = () => new Date(nowMs);
    let pauseV1!: () => void;
    let v1HoldingLock!: () => void;
    const v1HoldingPromise = new Promise<void>((r) => {
      v1HoldingLock = r;
    });
    const v1ResumePromise = new Promise<void>((r) => {
      pauseV1 = r;
    });

    const fetchV1 = vi.fn(async (url: string, init?: RequestInit) => {
      const resp = await bucketA.fetchImpl(url, init);
      const method = (init?.method ?? "GET").toUpperCase();
      const key = new URL(url).pathname.slice(`/${DEFAULT_R2_BUCKET}/`.length);
      if (method === "GET" && key === "desktop/desktop-release.json") {
        v1HoldingLock();
        await v1ResumePromise;
      }
      return resp;
    }) as unknown as typeof fetch;

    const winPinV1 = filesV1.find((f) => f.name.endsWith(".exe"))?.digest;
    const winPinV2 = filesV2.find((f) => f.name.endsWith(".exe"))?.digest;

    const v1Task = mirrorReleaseToR2({
      tag: "v1.2.3-desktop",
      version: "1.2.3",
      sha: "a".repeat(40),
      signing,
      signedWindowsSha256: winPinV1,
      publishedAt: "2026-12-28T17:00:00Z",
      files: filesV1,
      config: TEST_CONFIG,
      fetchImpl: fetchV1,
      now: clockA,
      lockTtlMs: 60_000,
    });
    await v1HoldingPromise;

    // While v1 holds the unexpired lock, v2 fails closed on lock contention.
    await expect(
      mirrorReleaseToR2({
        tag: "v1.3.0-desktop",
        version: "1.3.0",
        sha: "b".repeat(40),
        signing,
        signedWindowsSha256: winPinV2,
        publishedAt: "2026-12-28T17:00:10Z",
        files: filesV2,
        config: TEST_CONFIG,
        fetchImpl: bucketA.fetchImpl,
        now: clockA,
        lockTtlMs: 60_000,
      }),
    ).rejects.toThrow(/mirror lock is currently held/);

    // Now advance clock past v1's lock expiry while v1 is still paused!
    // v2 acquires the expired lock via CAS and completes writing v1.3.0-desktop.
    nowMs += 120_000;
    await mirrorReleaseToR2({
      tag: "v1.3.0-desktop",
      version: "1.3.0",
      sha: "b".repeat(40),
      signing,
      signedWindowsSha256: winPinV2,
      publishedAt: "2026-12-28T17:02:00Z",
      files: filesV2,
      config: TEST_CONFIG,
      fetchImpl: bucketA.fetchImpl,
      now: clockA,
      lockTtlMs: 60_000,
    });

    // Resume delayed v1: it MUST abort without overwriting v2's desktop-release.json OR latest-*.yml!
    pauseV1();
    await expect(v1Task).rejects.toThrow(/mirror lock expired/);

    // Verify v2 remains completely intact in R2!
    const liveJson = JSON.parse(
      bucketA.objects
        .get("desktop/desktop-release.json")
        ?.body.toString("utf8") ?? "{}",
    );
    expect(liveJson.tag).toBe("v1.3.0-desktop");
    expect(
      bucketA.objects.get("desktop/latest-mac.yml")?.body.toString("utf8"),
    ).toContain("version: 1.3.0");
    expect(
      bucketA.objects.get("desktop/latest.yml")?.body.toString("utf8"),
    ).toContain("version: 1.3.0");

    // Scenario B: Even under clock skew (v1 thinks lock isn't expired), desktop-release.json
    // conditional If-None-Match: * fails with HTTP 412 BEFORE v1 can touch latest-mac.yml/latest.yml!
    const bucketB = createMockR2Bucket();
    const frozenClockV1 = () => new Date(Date.UTC(2026, 11, 28, 17, 0, 0));
    const laterClockV2 = () => new Date(Date.UTC(2026, 11, 28, 17, 10, 0));
    let pauseSkewedV1!: () => void;
    let skewedV1Ready!: () => void;
    const skewedReadyP = new Promise<void>((r) => {
      skewedV1Ready = r;
    });
    const skewedResumeP = new Promise<void>((r) => {
      pauseSkewedV1 = r;
    });

    const fetchSkewedV1 = vi.fn(async (url: string, init?: RequestInit) => {
      const resp = await bucketB.fetchImpl(url, init);
      const method = (init?.method ?? "GET").toUpperCase();
      const key = new URL(url).pathname.slice(`/${DEFAULT_R2_BUCKET}/`.length);
      if (method === "GET" && key === "desktop/desktop-release.json") {
        skewedV1Ready();
        await skewedResumeP;
      }
      return resp;
    }) as unknown as typeof fetch;

    const skewedV1Task = mirrorReleaseToR2({
      tag: "v1.2.3-desktop",
      version: "1.2.3",
      sha: "a".repeat(40),
      signing,
      signedWindowsSha256: winPinV1,
      publishedAt: "2026-12-28T17:00:00Z",
      files: filesV1,
      config: TEST_CONFIG,
      fetchImpl: fetchSkewedV1,
      now: frozenClockV1,
      lockTtlMs: 60_000,
    });
    await skewedReadyP;

    await mirrorReleaseToR2({
      tag: "v1.3.0-desktop",
      version: "1.3.0",
      sha: "b".repeat(40),
      signing,
      signedWindowsSha256: winPinV2,
      publishedAt: "2026-12-28T17:10:00Z",
      files: filesV2,
      config: TEST_CONFIG,
      fetchImpl: bucketB.fetchImpl,
      now: laterClockV2,
      lockTtlMs: 60_000,
    });

    pauseSkewedV1();
    await expect(skewedV1Task).rejects.toThrow(/HTTP 412/);
    expect(
      JSON.parse(
        bucketB.objects
          .get("desktop/desktop-release.json")
          ?.body.toString("utf8") ?? "{}",
      ).tag,
    ).toBe("v1.3.0-desktop");
    expect(
      bucketB.objects.get("desktop/latest-mac.yml")?.body.toString("utf8"),
    ).toContain("version: 1.3.0");
    expect(
      bucketB.objects.get("desktop/latest.yml")?.body.toString("utf8"),
    ).toContain("version: 1.3.0");

    // Scenario C: Delayed in-flight YAML PUT (both macOS `latest-mac.yml` AND Windows `latest.yml`)
    // pauses AFTER passing `assertLockStillValid` and AFTER `desktop-release.json` succeeded;
    // clock advances >300s, v2 takes over the expired lock and publishes v1.3.0;
    // when v1's in-flight YAML PUT finally reaches R2, its pre-snapshot CAS precondition
    // (`If-None-Match: *` / `If-Match`) fails with HTTP 412 so v2's YAML is NEVER downgraded!
    for (const delayedKey of [
      "desktop/latest-mac.yml",
      "desktop/latest.yml",
    ] as const) {
      const bucketC = createMockR2Bucket();
      let nowC = Date.UTC(2026, 11, 28, 17, 0, 0);
      const clockC = () => new Date(nowC);
      let releaseDelayedPut!: () => void;
      let delayedPutInFlight!: () => void;
      const inFlightP = new Promise<void>((r) => {
        delayedPutInFlight = r;
      });
      const resumePutP = new Promise<void>((r) => {
        releaseDelayedPut = r;
      });

      const fetchDelayedV1 = vi.fn(async (url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const key = new URL(url).pathname.slice(
          `/${DEFAULT_R2_BUCKET}/`.length,
        );
        if (method === "PUT" && key === delayedKey) {
          delayedPutInFlight();
          await resumePutP;
        }
        return bucketC.fetchImpl(url, init);
      }) as unknown as typeof fetch;

      const delayedV1Task = mirrorReleaseToR2({
        tag: "v1.2.3-desktop",
        version: "1.2.3",
        sha: "a".repeat(40),
        signing,
        signedWindowsSha256: winPinV1,
        publishedAt: "2026-12-28T17:00:00Z",
        files: filesV1,
        config: TEST_CONFIG,
        fetchImpl: fetchDelayedV1,
        now: clockC,
        lockTtlMs: 300_000,
      });
      await inFlightP;

      // Advance clock 301s so v1's lock expires while its YAML PUT is suspended in flight.
      nowC += 301_000;
      await mirrorReleaseToR2({
        tag: "v1.3.0-desktop",
        version: "1.3.0",
        sha: "b".repeat(40),
        signing,
        signedWindowsSha256: winPinV2,
        publishedAt: "2026-12-28T17:05:01Z",
        files: filesV2,
        config: TEST_CONFIG,
        fetchImpl: bucketC.fetchImpl,
        now: clockC,
        lockTtlMs: 300_000,
      });

      // Resume v1's in-flight YAML PUT: R2 rejects it with HTTP 412!
      releaseDelayedPut();
      await expect(delayedV1Task, delayedKey).rejects.toThrow(/HTTP 412/);
      expect(
        JSON.parse(
          bucketC.objects
            .get("desktop/desktop-release.json")
            ?.body.toString("utf8") ?? "{}",
        ).tag,
        delayedKey,
      ).toBe("v1.3.0-desktop");
      expect(
        bucketC.objects.get("desktop/latest-mac.yml")?.body.toString("utf8"),
        delayedKey,
      ).toContain("version: 1.3.0");
      expect(
        bucketC.objects.get("desktop/latest.yml")?.body.toString("utf8"),
        delayedKey,
      ).toContain("version: 1.3.0");
    }

    // Scenario D: Malformed lock JSON schemas (permissive timestamps like "0", missing holderId/tag,
    // or state-only objects) fail closed instead of silently acquiring.
    for (const badLock of [
      JSON.stringify({ state: "released" }),
      JSON.stringify({
        state: "held",
        holderId: "h1",
        tag: "v1.2.3-desktop",
        acquiredAt: "2026-12-28T17:00:00Z",
        expiresAt: "0",
      }),
      JSON.stringify({
        state: "held",
        holderId: "",
        tag: "v1.2.3-desktop",
        acquiredAt: "2026-12-28T17:00:00Z",
        expiresAt: "2026-12-28T17:05:00Z",
      }),
      JSON.stringify({
        state: "held",
        holderId: "h1",
        tag: "not-a-desktop-tag",
        acquiredAt: "2026-12-28T17:00:00Z",
        expiresAt: "2026-12-28T17:05:00Z",
      }),
      JSON.stringify({
        state: "released",
        holderId: "h1",
        tag: "v1.2.3-desktop",
        releasedAt: "2026",
      }),
      JSON.stringify({
        state: "held",
        holderId: "h1",
        tag: "v1.2.3-desktop",
        acquiredAt: "2026-02-28T00:00:00Z",
        expiresAt: "2026-02-30T00:00:00Z",
      }),
    ]) {
      const bucketBadLock = createMockR2Bucket();
      bucketBadLock.seed(MIRROR_LOCK_KEY, badLock);
      await expect(
        mirrorReleaseToR2({
          tag: "v1.2.3-desktop",
          version: "1.2.3",
          sha: "a".repeat(40),
          signing,
          publishedAt: "2026-12-28T17:00:00Z",
          files: filesV1,
          config: TEST_CONFIG,
          fetchImpl: bucketBadLock.fetchImpl,
        }),
        badLock,
      ).rejects.toThrow(/mirror lock/);
      expect(bucketBadLock.objects.has("desktop/desktop-release.json")).toBe(
        false,
      );
    }
  });

  it("refuses to overwrite mutable R2 feeds when live desktop-release.json has a newer tag, while allowing same-tag replay", async () => {
    const signing = { mac: "signed", win: "signed" } as const;
    const dir = makeReleaseFixture(signing);
    const files = await releaseFiles(dir, "1.2.3", signing);

    // Live R2 has newer v1.3.0-desktop -> refuse mutable feed overwrite and release lock.
    const bucketOlder = createMockR2Bucket();
    bucketOlder.seed(
      "desktop/desktop-release.json",
      JSON.stringify({ version: "1.3.0", tag: "v1.3.0-desktop" }),
    );
    await expect(
      mirrorReleaseToR2({
        tag: "v1.2.3-desktop",
        version: "1.2.3",
        sha: "a".repeat(40),
        signing,
        publishedAt: "2026-12-28T17:00:00Z",
        files,
        config: TEST_CONFIG,
        fetchImpl: bucketOlder.fetchImpl,
      }),
    ).rejects.toThrow(/older release v1\.2\.3-desktop.*v1\.3\.0-desktop/);
    expect(bucketOlder.objects.has("desktop/latest-mac.yml")).toBe(false);
    expect(bucketOlder.objects.has("desktop/latest.yml")).toBe(false);
    expect(
      JSON.parse(
        bucketOlder.objects.get(MIRROR_LOCK_KEY)?.body.toString("utf8") ?? "{}",
      ).state,
    ).toBe("released");

    // Live R2 has the SAME tag v1.2.3-desktop -> replay succeeds cleanly using If-Match.
    const bucketSame = createMockR2Bucket();
    const prevEtag = bucketSame.seed(
      "desktop/desktop-release.json",
      JSON.stringify({ version: "1.2.3", tag: "v1.2.3-desktop" }),
    );
    const winPin = files.find((f) => f.name.endsWith(".exe"))?.digest;
    const replay = await mirrorReleaseToR2({
      tag: "v1.2.3-desktop",
      version: "1.2.3",
      sha: "a".repeat(40),
      signing,
      signedWindowsSha256: winPin,
      publishedAt: "2026-12-28T17:00:00Z",
      files,
      config: TEST_CONFIG,
      fetchImpl: bucketSame.fetchImpl,
    });
    expect(replay.uploadedFeeds.map((f) => f.key)).toEqual([
      "desktop/desktop-release.json",
      "desktop/latest-mac.yml",
      "desktop/latest.yml",
    ]);
    const metaPut = bucketSame.ops.find(
      (op) => op.method === "PUT" && op.key === "desktop/desktop-release.json",
    );
    expect(metaPut?.headers["if-match"]).toBe(prevEtag);
  });

  it("rejects mismatched/zero SHA-512, incomplete single-arch Mac manifests, and oversized manifests BEFORE any mutable PUT", async () => {
    const signing = { mac: "signed", win: "signed" } as const;

    // Case 1: Mismatched (all-zero) SHA-512 in latest-mac.yml.
    const dirBadSha = makeReleaseFixture(signing);
    const filesBadSha = await releaseFiles(dirBadSha, "1.2.3", signing);
    const macManifestFile = filesBadSha.find(
      (f) => f.name === "latest-mac.yml",
    );
    if (!macManifestFile) throw new Error("missing latest-mac.yml");
    const parsedMac = JSON.parse(readFileSync(macManifestFile.path, "utf8"));
    const zeroSha512 = Buffer.alloc(64).toString("base64");
    parsedMac.files[0].sha512 = zeroSha512;
    parsedMac.sha512 = zeroSha512;
    const badMacBytes = JSON.stringify(parsedMac);
    writeFileSync(macManifestFile.path, badMacBytes);
    macManifestFile.digest = createHash("sha256")
      .update(badMacBytes)
      .digest("hex");

    const bucketBadSha = createMockR2Bucket();
    await expect(
      mirrorReleaseToR2({
        tag: "v1.2.3-desktop",
        version: "1.2.3",
        sha: "a".repeat(40),
        signing,
        publishedAt: "2026-12-28T17:00:00Z",
        files: filesBadSha,
        config: TEST_CONFIG,
        fetchImpl: bucketBadSha.fetchImpl,
      }),
    ).rejects.toThrow(/does not match uploaded asset SHA-512/);
    expect(bucketBadSha.objects.has(MIRROR_LOCK_KEY)).toBe(false);
    expect(bucketBadSha.objects.has("desktop/desktop-release.json")).toBe(
      false,
    );
    expect(bucketBadSha.objects.has("desktop/latest-mac.yml")).toBe(false);

    // Case 2: Incomplete single-arch Mac manifest (missing mac-x64.zip).
    const dirPartialMac = makeReleaseFixture(signing);
    const filesPartialMac = await releaseFiles(dirPartialMac, "1.2.3", signing);
    const partialMacFile = filesPartialMac.find(
      (f) => f.name === "latest-mac.yml",
    );
    if (!partialMacFile) throw new Error("missing latest-mac.yml");
    const partialMac = JSON.parse(readFileSync(partialMacFile.path, "utf8"));
    partialMac.files = [partialMac.files[0]];
    const partialBytes = JSON.stringify(partialMac);
    writeFileSync(partialMacFile.path, partialBytes);
    partialMacFile.digest = createHash("sha256")
      .update(partialBytes)
      .digest("hex");

    const bucketPartialMac = createMockR2Bucket();
    await expect(
      mirrorReleaseToR2({
        tag: "v1.2.3-desktop",
        version: "1.2.3",
        sha: "a".repeat(40),
        signing,
        publishedAt: "2026-12-28T17:00:00Z",
        files: filesPartialMac,
        config: TEST_CONFIG,
        fetchImpl: bucketPartialMac.fetchImpl,
      }),
    ).rejects.toThrow(/Incomplete mac update manifest.*mac-x64\.zip/);
    expect(bucketPartialMac.objects.has(MIRROR_LOCK_KEY)).toBe(false);
    expect(bucketPartialMac.objects.has("desktop/desktop-release.json")).toBe(
      false,
    );
    expect(bucketPartialMac.objects.has("desktop/latest-mac.yml")).toBe(false);

    // Case 3: Oversized manifest (> 256 KiB) rejected via stat BEFORE reading or uploading anything.
    const dirOversize = makeReleaseFixture(signing);
    const filesOversize = await releaseFiles(dirOversize, "1.2.3", signing);
    const oversizeFile = filesOversize.find((f) => f.name === "latest-mac.yml");
    if (!oversizeFile) throw new Error("missing latest-mac.yml");
    const huge = Buffer.alloc(MAX_MANIFEST_BYTES + 1, 0x20);
    writeFileSync(oversizeFile.path, huge);
    oversizeFile.digest = createHash("sha256").update(huge).digest("hex");

    const bucketOversize = createMockR2Bucket();
    await expect(
      mirrorReleaseToR2({
        tag: "v1.2.3-desktop",
        version: "1.2.3",
        sha: "a".repeat(40),
        signing,
        publishedAt: "2026-12-28T17:00:00Z",
        files: filesOversize,
        config: TEST_CONFIG,
        fetchImpl: bucketOversize.fetchImpl,
      }),
    ).rejects.toThrow(/exceeds maximum allowed size/);
    expect(bucketOversize.ops).toHaveLength(0);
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

    // Case 2: ETag mismatch on an asset (and malformed single-quote ETag).
    for (const badEtag of [
      `"${"0".repeat(32)}"`,
      `"${"a".repeat(32)}`,
      `${"a".repeat(32)}"`,
    ]) {
      const seenKeysEtag: string[] = [];
      const failEtag = vi.fn(async (url: string, init?: RequestInit) => {
        await readBodyBytes(init?.body);
        const key = new URL(url).pathname.slice(
          `/${DEFAULT_R2_BUCKET}/`.length,
        );
        seenKeysEtag.push(key);
        return new Response(null, {
          status: 200,
          headers: { ETag: badEtag },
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
    }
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
      const winPin = files.find((f) => f.name.endsWith(".exe"))?.digest;
      const bucket = createMockR2Bucket();

      const res = await mirrorReleaseToR2({
        tag: "v1.2.3-desktop",
        version: "1.2.3",
        sha: "c".repeat(40),
        signing: { ...signing },
        signedWindowsSha256: signing.win === "signed" ? winPin : undefined,
        publishedAt: "2026-12-28T17:00:00Z",
        files,
        config: TEST_CONFIG,
        fetchImpl: bucket.fetchImpl,
      });

      expect(
        res.uploadedFeeds.map((f) => f.key),
        JSON.stringify(signing),
      ).toEqual(expectedFeeds);
      if (signing.mac === "unsigned") {
        expect(bucket.objects.has("desktop/latest-mac.yml")).toBe(false);
      }
      if (signing.win === "unsigned") {
        expect(bucket.objects.has("desktop/latest.yml")).toBe(false);
      }
    }
  });

  it("gates desktop/latest.yml on SIGNED_WINDOWS_INSTALLER_SHA256 pin parity and leaves prior latest.yml untouched when unpinned or mismatched", async () => {
    const signing = { mac: "signed", win: "signed" } as const;
    const dir = makeReleaseFixture(signing);
    const files = await releaseFiles(dir, "1.2.3", signing);
    const winPin = files.find((f) => f.name.endsWith(".exe"))?.digest;
    if (!winPin) throw new Error("missing win exe digest");
    const priorLatestYml =
      "version: 1.1.0\npath: https://downloads.open-artifacts.com/desktop/v1.1.0-desktop/Open-Artifacts-1.1.0-win-x64-setup.exe\n";

    // Missing, blank, malformed, or mismatched pin MUST omit desktop/latest.yml and preserve any prior latest.yml.
    for (const badPin of [undefined, "", "   ", "not-a-sha", "0".repeat(64)]) {
      const bucket = createMockR2Bucket();
      bucket.seed("desktop/latest.yml", priorLatestYml);
      const res = await mirrorReleaseToR2({
        tag: "v1.2.3-desktop",
        version: "1.2.3",
        sha: "d".repeat(40),
        signing,
        signedWindowsSha256: badPin,
        publishedAt: "2026-12-28T17:00:00Z",
        files,
        config: TEST_CONFIG,
        fetchImpl: bucket.fetchImpl,
      });
      expect(
        res.uploadedFeeds.map((f) => f.key),
        String(badPin),
      ).toEqual(["desktop/desktop-release.json", "desktop/latest-mac.yml"]);
      expect(
        bucket.objects.get("desktop/latest.yml")?.body.toString("utf8"),
        String(badPin),
      ).toBe(priorLatestYml);
    }

    // Matching pin (case-insensitive / trimmed) publishes desktop/latest.yml.
    const bucketMatched = createMockR2Bucket();
    bucketMatched.seed("desktop/latest.yml", priorLatestYml);
    const resMatched = await mirrorReleaseToR2({
      tag: "v1.2.3-desktop",
      version: "1.2.3",
      sha: "d".repeat(40),
      signing,
      signedWindowsSha256: `  ${winPin.toUpperCase()}  `,
      publishedAt: "2026-12-28T17:00:00Z",
      files,
      config: TEST_CONFIG,
      fetchImpl: bucketMatched.fetchImpl,
    });
    expect(resMatched.uploadedFeeds.map((f) => f.key)).toEqual([
      "desktop/desktop-release.json",
      "desktop/latest-mac.yml",
      "desktop/latest.yml",
    ]);
    expect(
      bucketMatched.objects.get("desktop/latest.yml")?.body.toString("utf8"),
    ).toContain("version: 1.2.3");
  });

  it("streams files from disk through real Node 22 fetch and verifies full SigV4 signature, Content-MD5, Content-Length, and ETag on the wire", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-r2-stream-"));
    dirs.push(dir);
    const filePath = join(dir, "Open-Artifacts-1.2.3-mac-arm64.dmg");
    const content = Buffer.alloc(128 * 1024, 0xab);
    writeFileSync(filePath, content);
    const expectedSha = createHash("sha256").update(content).digest("hex");
    const expectedSha512 = createHash("sha512")
      .update(content)
      .digest("base64");
    const expectedMd5Hex = createHash("md5").update(content).digest("hex");
    const expectedMd5Base64 = createHash("md5")
      .update(content)
      .digest("base64");

    let receivedMethod = "";
    let receivedPath = "";
    let receivedHeaders: Record<string, string | string[] | undefined> = {};
    let receivedBytes = Buffer.alloc(0);
    const server = createServer((req, res) => {
      receivedMethod = req.method ?? "";
      receivedPath = req.url ?? "";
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
      let signedHost = "";
      const localFetch: typeof fetch = (input, init) => {
        const parsed = new URL(String(input));
        signedHost = parsed.host;
        const localUrl = `http://127.0.0.1:${port}${parsed.pathname}`;
        return fetch(localUrl, init);
      };
      const result = await putObject({
        key: "desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg",
        filePath,
        expectedSha256: expectedSha,
        cacheControl: IMMUTABLE_CACHE_CONTROL,
        config: { ...TEST_CONFIG, accountId: TEST_ACCOUNT_ID.toUpperCase() },
        fetchImpl: localFetch,
      });

      expect(result.size).toBe(content.length);
      expect(result.sha256).toBe(expectedSha);
      expect(result.sha512).toBe(expectedSha512);
      expect(result.etag).toBe(expectedMd5Hex);
      expect(signedHost).toBe(`${TEST_ACCOUNT_ID}.r2.cloudflarestorage.com`);
      expect(receivedMethod).toBe("PUT");
      expect(receivedPath).toBe(
        `/${DEFAULT_R2_BUCKET}/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg`,
      );
      expect(receivedBytes.equals(content)).toBe(true);
      expect(receivedHeaders["content-length"]).toBe(String(content.length));
      expect(receivedHeaders["transfer-encoding"]).toBeUndefined();
      expect(receivedHeaders["x-amz-content-sha256"]).toBe(expectedSha);
      expect(receivedHeaders["content-md5"]).toBe(expectedMd5Base64);
      expect(receivedHeaders["cache-control"]).toBe(IMMUTABLE_CACHE_CONTROL);
      expect(receivedHeaders["content-type"]).toBe(
        "application/x-apple-diskimage",
      );

      const amzDate = String(receivedHeaders["x-amz-date"] ?? "");
      const verified = deriveExpectedSigV4({
        method: receivedMethod,
        canonicalUri: receivedPath,
        headers: {
          "cache-control": String(receivedHeaders["cache-control"] ?? ""),
          "content-md5": String(receivedHeaders["content-md5"] ?? ""),
          "content-type": String(receivedHeaders["content-type"] ?? ""),
          host: signedHost,
          "x-amz-content-sha256": String(
            receivedHeaders["x-amz-content-sha256"] ?? "",
          ),
          "x-amz-date": amzDate,
        },
        payloadSha256: createHash("sha256").update(receivedBytes).digest("hex"),
        secretAccessKey: TEST_CONFIG.secretAccessKey,
        amzDate,
      });
      expect(receivedHeaders.authorization).toBe(
        `AWS4-HMAC-SHA256 Credential=${TEST_CONFIG.accessKeyId}/${verified.scope}, SignedHeaders=${verified.signedHeaders}, Signature=${verified.signature}`,
      );
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("validates synchronously before opening ReadStreams and destroys the ReadStream immediately on abort or socket failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-r2-abort-"));
    dirs.push(dir);
    const filePath = join(dir, "Open-Artifacts-1.2.3-mac-arm64.dmg");
    const totalBytes = 4 * 1024 * 1024;
    writeFileSync(filePath, Buffer.alloc(totalBytes, 0xcd));

    const spyStream = vi.fn(createReadStream);
    await expect(
      putObject({
        key: "desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg",
        filePath,
        cacheControl: "",
        config: TEST_CONFIG,
        createReadStreamImpl: spyStream as unknown as typeof createReadStream,
      }),
    ).rejects.toThrow(/Cache-Control/);
    expect(spyStream).not.toHaveBeenCalled();

    const openedStreams: ReturnType<typeof createReadStream>[] = [];
    let uploadBytesRead = 0;
    let streamCount = 0;
    const trackingCreateReadStream = ((
      p: Parameters<typeof createReadStream>[0],
    ) => {
      streamCount += 1;
      const isUploadPass = streamCount === 2;
      const s = createReadStream(p, { highWaterMark: 16 * 1024 });
      if (isUploadPass) {
        s.on("data", (chunk) => {
          uploadBytesRead += chunk.length;
        });
      }
      openedStreams.push(s);
      return s;
    }) as typeof createReadStream;

    const ac = new AbortController();
    const fetchAbort = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = init?.body as ReadableStream<Uint8Array> | undefined;
      if (!body) throw new Error("Expected streaming request body");
      const reader = body.getReader();
      await reader.read();
      ac.abort(new Error("simulated socket reset"));
      throw new Error("simulated socket reset");
    });

    await expect(
      putObject({
        key: "desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg",
        filePath,
        cacheControl: IMMUTABLE_CACHE_CONTROL,
        config: TEST_CONFIG,
        signal: ac.signal,
        fetchImpl: fetchAbort as unknown as typeof fetch,
        createReadStreamImpl: trackingCreateReadStream,
      }),
    ).rejects.toThrow(/simulated socket reset/);

    expect(openedStreams).toHaveLength(2);
    const uploadStream = openedStreams[1];
    expect(uploadStream.destroyed).toBe(true);
    expect(uploadBytesRead).toBeLessThan(totalBytes);
  });
});
