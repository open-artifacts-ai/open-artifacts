import { createHash, createHmac } from "node:crypto";
import {
  createReadStream,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_URL } from "@oa/shared";
import {
  parseUpdateInfo,
  resolveFiles,
} from "electron-updater/out/providers/Provider.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseElectronYaml } from "../../desktop-rune/scripts/generate-update-feed.mjs";
import { checkInstaller, releaseFiles } from "../scripts/desktop-release.mjs";
import {
  contentTypeForKey,
  DEFAULT_R2_BUCKET,
  IMMUTABLE_CACHE_CONTROL,
  MUTABLE_CACHE_CONTROL,
  mirrorReleaseToR2,
  parseStrictEtag,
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

    // Non-2xx response echoing the access key in its body must NEVER leak the body,
    // while keeping a sanitized cf-ray request ID.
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

    // Unsafe request ID header value is omitted; untrusted ETag value is never echoed.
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

  it("enforces strict paired-quote ETag parsing", () => {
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

  it("computes exact AWS SigV4 canonical headers (including Content-MD5 and lowercase host), RFC 3986 URI, and signature", () => {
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
      "cache-control;content-md5;content-type;host;x-amz-content-sha256;x-amz-date",
    );
    expect(signed.signature).toBe(expected.signature);
    expect(signed.headers.Authorization).toBe(
      `AWS4-HMAC-SHA256 Credential=${TEST_CONFIG.accessKeyId}/${expected.scope}, SignedHeaders=${expected.signedHeaders}, Signature=${expected.signature}`,
    );
    expect(signed.headers["Content-MD5"]).toBe(contentMd5);
    expect(signed.headers["x-amz-content-sha256"]).toBe(payloadHash);
    expect(signed.headers["x-amz-date"]).toBe("20261228T173045Z");
  });

  it("uploads all versioned assets BEFORE rewriting block-YAML feeds (verified by electron-updater and rune YAML parser) and uses fresh timestamps per object", async () => {
    const signing = { mac: "signed", win: "signed" } as const;
    const dir = makeReleaseFixture(signing);
    const files = await releaseFiles(dir, "1.2.3", signing);
    const uploads: Array<{
      url: string;
      key: string;
      headers: Record<string, string>;
      body: Buffer;
    }> = [];
    let tick = 0;
    const clock = () => new Date(Date.UTC(2026, 11, 28, 17, 5, tick++));

    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const parsed = new URL(url);
      const key = parsed.pathname.slice(`/${DEFAULT_R2_BUCKET}/`.length);
      if (method === "GET" && key === "desktop/desktop-release.json") {
        return new Response(null, { status: 404 });
      }
      const body = await readBodyBytes(init?.body);
      const md5 = createHash("md5").update(body).digest("hex");
      const headers = Object.fromEntries(
        Object.entries(
          (init?.headers as Record<string, string> | undefined) ?? {},
        ).map(([k, v]) => [k.toLowerCase(), v]),
      );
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

    expect(uploads.map((u) => u.key)).toEqual([
      ...expectedAssetKeys,
      ...expectedFeedKeys,
    ]);
    expect(result.uploadedAssets.map((a) => a.key)).toEqual(expectedAssetKeys);
    expect(result.uploadedFeeds.map((f) => f.key)).toEqual(expectedFeedKeys);

    // Every PUT got a distinct, monotonically advancing x-amz-date timestamp.
    const dates = uploads.map((u) => u.headers["x-amz-date"]);
    expect(new Set(dates).size).toBe(uploads.length);
    expect([...dates].sort()).toEqual(dates);

    // Every versioned asset gets immutable caching, exact Content-Type, Content-MD5, and verified SHA-256.
    for (const upload of uploads.slice(0, expectedAssetKeys.length)) {
      expect(upload.headers["cache-control"]).toBe(IMMUTABLE_CACHE_CONTROL);
      expect(upload.headers["content-type"]).toBe(
        contentTypeForKey(upload.key),
      );
      expect(upload.headers["x-amz-content-sha256"]).toBe(
        createHash("sha256").update(upload.body).digest("hex"),
      );
      expect(upload.headers["content-md5"]).toBe(
        createHash("md5").update(upload.body).digest("base64"),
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

    // Verify block-style YAML (NEVER JSON) with BOTH electron-updater AND rune-update's YAML parser!
    const macYaml = feedUploads[1].body.toString("utf8");
    const winYaml = feedUploads[2].body.toString("utf8");
    expect(macYaml.trimStart().startsWith("version: 1.2.3\n")).toBe(true);
    expect(macYaml).not.toContain("{");
    expect(winYaml.trimStart().startsWith("version: 1.2.3\n")).toBe(true);
    expect(winYaml).not.toContain("{");

    // 1. Parse with rune-update's exact block-YAML parser mirror.
    const runeMac = parseElectronYaml(macYaml);
    expect(runeMac.version).toBe("1.2.3");
    expect(runeMac.releaseDate).toBe("2026-12-28T17:00:00Z");
    expect(runeMac.files.map((f) => f.url)).toEqual([
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-arm64.zip",
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-mac-x64.zip",
    ]);
    const runeWin = parseElectronYaml(winYaml);
    expect(runeWin.version).toBe("1.2.3");
    expect(runeWin.files.map((f) => f.url)).toEqual([
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.1/Open-Artifacts-1.2.3-win-x64-setup.exe",
    ]);

    // 2. Parse with Electron's real electron-updater parseUpdateInfo + resolveFiles.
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
    expect(euMacResolved.map((r) => r.info.size)).toEqual(
      runeMac.files.map((f) => f.size),
    );
    expect(euMacResolved.map((r) => r.info.sha512)).toEqual(
      runeMac.files.map((f) => f.sha512),
    );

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
    expect(euWinResolved[0].info.size).toBe(runeWin.files[0].size);
    expect(euWinResolved[0].info.sha512).toBe(runeWin.files[0].sha512);
  });

  it("refuses to overwrite mutable R2 feeds when live desktop-release.json has a newer tag, while allowing same-tag replay", async () => {
    const signing = { mac: "signed", win: "signed" } as const;
    const dir = makeReleaseFixture(signing);
    const files = await releaseFiles(dir, "1.2.3", signing);

    // Live R2 has newer v1.3.0-desktop -> refuse mutable feed overwrite.
    const putKeysOlder: string[] = [];
    const fetchNewerLive = vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const key = new URL(url).pathname.slice(`/${DEFAULT_R2_BUCKET}/`.length);
      if (method === "GET" && key === "desktop/desktop-release.json") {
        return Response.json({ version: "1.3.0", tag: "v1.3.0-desktop" });
      }
      putKeysOlder.push(key);
      const body = await readBodyBytes(init?.body);
      const md5 = createHash("md5").update(body).digest("hex");
      return new Response(null, { status: 200, headers: { ETag: `"${md5}"` } });
    });

    await expect(
      mirrorReleaseToR2({
        tag: "v1.2.3-desktop",
        version: "1.2.3",
        sha: "a".repeat(40),
        signing,
        publishedAt: "2026-12-28T17:00:00Z",
        files,
        config: TEST_CONFIG,
        fetchImpl: fetchNewerLive as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/older release v1\.2\.3-desktop.*v1\.3\.0-desktop/);
    expect(
      putKeysOlder.every((k) => k.startsWith("desktop/v1.2.3-desktop/")),
    ).toBe(true);

    // Live R2 has the SAME tag v1.2.3-desktop -> replay succeeds cleanly.
    const putKeysSame: string[] = [];
    const fetchSameLive = vi.fn(async (url: string, init?: RequestInit) => {
      const method = (init?.method ?? "GET").toUpperCase();
      const key = new URL(url).pathname.slice(`/${DEFAULT_R2_BUCKET}/`.length);
      if (method === "GET" && key === "desktop/desktop-release.json") {
        return Response.json({ version: "1.2.3", tag: "v1.2.3-desktop" });
      }
      putKeysSame.push(key);
      const body = await readBodyBytes(init?.body);
      const md5 = createHash("md5").update(body).digest("hex");
      return new Response(null, { status: 200, headers: { ETag: `"${md5}"` } });
    });

    const replay = await mirrorReleaseToR2({
      tag: "v1.2.3-desktop",
      version: "1.2.3",
      sha: "a".repeat(40),
      signing,
      publishedAt: "2026-12-28T17:00:00Z",
      files,
      config: TEST_CONFIG,
      fetchImpl: fetchSameLive as unknown as typeof fetch,
    });
    expect(replay.uploadedFeeds.map((f) => f.key)).toEqual([
      "desktop/desktop-release.json",
      "desktop/latest-mac.yml",
      "desktop/latest.yml",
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
      const uploadedKeys: string[] = [];
      const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
        const method = (init?.method ?? "GET").toUpperCase();
        const key = new URL(url).pathname.slice(
          `/${DEFAULT_R2_BUCKET}/`.length,
        );
        if (method === "GET" && key === "desktop/desktop-release.json") {
          return new Response(null, { status: 404 });
        }
        const body = await readBodyBytes(init?.body);
        const md5 = createHash("md5").update(body).digest("hex");
        uploadedKeys.push(key);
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

  it("streams files from disk through real Node 22 fetch and verifies full SigV4 signature, Content-MD5, Content-Length, and ETag on the wire", async () => {
    const dir = mkdtempSync(join(tmpdir(), "oa-r2-stream-"));
    dirs.push(dir);
    const filePath = join(dir, "Open-Artifacts-1.2.3-mac-arm64.dmg");
    const content = Buffer.alloc(128 * 1024, 0xab);
    writeFileSync(filePath, content);
    const expectedSha = createHash("sha256").update(content).digest("hex");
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

      // Independently verify the received wire Authorization SigV4 signature!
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

    // 1. Validation error must happen before opening any stream.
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

    // 2. Abort mid-upload destroys the upload ReadStream immediately and does not read the entire file.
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
