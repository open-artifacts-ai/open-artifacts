import { createHash, createHmac } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { Readable } from "node:stream";
import {
  DESKTOP_DOWNLOADS_ORIGIN,
  DESKTOP_UPDATE_MANIFESTS,
  desktopAssetDownloadUrl,
  desktopR2AssetDownloadUrl,
  desktopSigningMarker,
  desktopTagVersion,
  installers,
  isDesktopReleaseTag,
} from "../../../packages/shared/dist/desktop-release.js";
import { REPO_URL } from "../../../packages/shared/dist/meta.js";

export const DEFAULT_R2_BUCKET = "oa-desktop-downloads";
export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
export const MUTABLE_CACHE_CONTROL = "public, max-age=60, must-revalidate";

const ACCOUNT_ID_RE = /^[a-f0-9]{32}$/i;
const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SHA512_BASE64_RE = /^[A-Za-z0-9+/]{86}==$/;
const DEFAULT_UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;

const ALLOWED_MANIFEST_SUFFIXES = {
  mac: ["mac-arm64.zip", "mac-x64.zip"],
  win: ["win-x64-setup.exe"],
};

const CONTENT_TYPES = [
  [".dmg", "application/x-apple-diskimage"],
  [".exe", "application/vnd.microsoft.portable-executable"],
  [".zip", "application/zip"],
  [".blockmap", "application/octet-stream"],
  [".sha256", "text/plain; charset=utf-8"],
  [".yml", "application/x-yaml; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
];

const VERSIONED_ASSET_EXTENSIONS = [
  ".dmg",
  ".exe",
  ".zip",
  ".blockmap",
  ".sha256",
];

const MANIFEST_NAMES = new Set(Object.values(DESKTOP_UPDATE_MANIFESTS));

function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key, data) {
  return createHmac("sha256", key).update(data).digest();
}

function encodeRfc3986(segment) {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function hasControlChar(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validatePublicBaseUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error("Invalid R2 publicBaseUrl: expected an HTTPS origin");
  }
  const normalized = rawUrl.trim().replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(`Invalid R2 publicBaseUrl: ${rawUrl}`);
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== "/" ||
    parsed.origin !== normalized
  ) {
    throw new Error(
      `Invalid R2 publicBaseUrl (must be a plain HTTPS origin): ${rawUrl}`,
    );
  }
  return parsed.origin;
}

function validateObjectKey(key) {
  if (
    typeof key !== "string" ||
    !key ||
    key.startsWith("/") ||
    key.endsWith("/")
  ) {
    throw new Error(`Invalid R2 object key: ${String(key)}`);
  }
  const segments = key.split("/");
  for (const segment of segments) {
    if (
      !segment ||
      segment === "." ||
      segment === ".." ||
      segment.includes("\\") ||
      segment.includes("?") ||
      segment.includes("#") ||
      hasControlChar(segment)
    ) {
      throw new Error(`Invalid R2 object key segment in: ${key}`);
    }
  }
  return segments;
}

export function contentTypeForKey(key) {
  if (typeof key !== "string" || !key) {
    throw new Error(`Invalid R2 object key: ${String(key)}`);
  }
  const lower = key.toLowerCase();
  for (const [ext, type] of CONTENT_TYPES) {
    if (lower.endsWith(ext)) return type;
  }
  throw new Error(`Unsupported R2 object content type for key: ${key}`);
}

export function validateR2Config(config) {
  if (!config || typeof config !== "object") {
    throw new Error("Missing R2 configuration");
  }
  const accountId =
    typeof config.accountId === "string" ? config.accountId.trim() : "";
  const bucket =
    typeof config.bucket === "string"
      ? config.bucket.trim()
      : DEFAULT_R2_BUCKET;
  const accessKeyId =
    typeof config.accessKeyId === "string" ? config.accessKeyId.trim() : "";
  const secretAccessKey =
    typeof config.secretAccessKey === "string"
      ? config.secretAccessKey.trim()
      : "";
  const publicBaseUrl = validatePublicBaseUrl(
    config.publicBaseUrl ?? DESKTOP_DOWNLOADS_ORIGIN,
  );

  if (!ACCOUNT_ID_RE.test(accountId)) {
    throw new Error("Invalid CLOUDFLARE_ACCOUNT_ID for R2 mirror");
  }
  if (!BUCKET_RE.test(bucket)) {
    throw new Error(`Invalid R2 bucket name: ${bucket}`);
  }
  if (!accessKeyId || /\s/.test(accessKeyId) || hasControlChar(accessKeyId)) {
    throw new Error("Invalid R2_DOWNLOADS_ACCESS_KEY_ID");
  }
  if (!secretAccessKey || hasControlChar(secretAccessKey)) {
    throw new Error("Invalid R2_DOWNLOADS_SECRET_ACCESS_KEY");
  }

  return {
    accountId,
    bucket,
    accessKeyId,
    secretAccessKey,
    publicBaseUrl,
  };
}

/**
 * Reads R2 mirror configuration from environment variables.
 * - Returns `null` ONLY when both R2_DOWNLOADS_ACCESS_KEY_ID and
 *   R2_DOWNLOADS_SECRET_ACCESS_KEY are empty/unset.
 * - Fails closed if credentials are partial or CLOUDFLARE_ACCOUNT_ID / bucket /
 *   publicBaseUrl are missing or malformed.
 */
export function r2ConfigFromEnv(env = process.env) {
  const accessKeyId = (env.R2_DOWNLOADS_ACCESS_KEY_ID ?? "").trim();
  const secretAccessKey = (env.R2_DOWNLOADS_SECRET_ACCESS_KEY ?? "").trim();
  if (!accessKeyId && !secretAccessKey) {
    return null;
  }
  if (!accessKeyId || !secretAccessKey) {
    throw new Error(
      "Incomplete R2 credentials: both R2_DOWNLOADS_ACCESS_KEY_ID and R2_DOWNLOADS_SECRET_ACCESS_KEY must be set",
    );
  }
  const bucket = (env.R2_DOWNLOADS_BUCKET ?? "").trim() || DEFAULT_R2_BUCKET;
  const publicBaseUrl =
    (env.R2_DOWNLOADS_PUBLIC_BASE_URL ?? "").trim() || DESKTOP_DOWNLOADS_ORIGIN;
  return validateR2Config({
    accountId: env.CLOUDFLARE_ACCOUNT_ID ?? "",
    bucket,
    accessKeyId,
    secretAccessKey,
    publicBaseUrl,
  });
}

function formatAmzDate(date) {
  return date.toISOString().replace(/[:-]|\.\d{3}/g, "");
}

export function signR2PutRequest({
  key,
  contentType,
  cacheControl,
  payloadSha256,
  config,
  now = new Date(),
}) {
  const cfg = validateR2Config(config);
  const keySegments = validateObjectKey(key);
  if (!SHA256_HEX_RE.test(payloadSha256)) {
    throw new Error(`Invalid payload SHA-256 digest for ${key}`);
  }
  const host = `${cfg.accountId}.r2.cloudflarestorage.com`;
  const canonicalUri = `/${encodeRfc3986(cfg.bucket)}/${keySegments.map(encodeRfc3986).join("/")}`;
  const amzDate = formatAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);
  const region = "auto";
  const service = "s3";
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;

  const signedHeaderMap = {
    "cache-control": cacheControl.trim(),
    "content-type": contentType.trim(),
    host,
    "x-amz-content-sha256": payloadSha256,
    "x-amz-date": amzDate,
  };
  const signedHeaderNames = Object.keys(signedHeaderMap).sort();
  const canonicalHeaders = `${signedHeaderNames
    .map((name) => `${name}:${signedHeaderMap[name].replace(/\s+/g, " ")}`)
    .join("\n")}\n`;
  const signedHeaders = signedHeaderNames.join(";");

  const canonicalRequest = [
    "PUT",
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadSha256,
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${cfg.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning)
    .update(stringToSign)
    .digest("hex");

  const authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    url: `https://${host}${canonicalUri}`,
    canonicalUri,
    canonicalRequest,
    stringToSign,
    signedHeaders,
    signature,
    headers: {
      Authorization: authorization,
      "Cache-Control": signedHeaderMap["cache-control"],
      "Content-Type": signedHeaderMap["content-type"],
      "x-amz-content-sha256": payloadSha256,
      "x-amz-date": amzDate,
    },
  };
}

async function digestFileStreaming(filePath) {
  const sha256 = createHash("sha256");
  const md5 = createHash("md5");
  let size = 0;
  for await (const chunk of createReadStream(filePath)) {
    sha256.update(chunk);
    md5.update(chunk);
    size += chunk.byteLength;
  }
  return {
    size,
    sha256: sha256.digest("hex"),
    md5: md5.digest("hex"),
  };
}

function normalizeEtag(raw) {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/^"|"$/g, "").toLowerCase();
}

/**
 * @param {{
 *   key: string;
 *   body?: Buffer | Uint8Array | string;
 *   filePath?: string;
 *   expectedSha256?: string;
 *   contentType?: string;
 *   cacheControl: string;
 *   config: { accountId: string; bucket?: string; accessKeyId: string; secretAccessKey: string; publicBaseUrl?: string };
 *   fetchImpl?: typeof fetch;
 *   now?: Date;
 *   timeoutMs?: number;
 * }} params
 */
export async function putObject({
  key,
  body,
  filePath,
  expectedSha256,
  contentType = contentTypeForKey(key),
  cacheControl,
  config,
  fetchImpl = fetch,
  now = new Date(),
  timeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS,
}) {
  if (!cacheControl || typeof cacheControl !== "string") {
    throw new Error(`Missing Cache-Control header for ${key}`);
  }
  if ((body === undefined && !filePath) || (body !== undefined && filePath)) {
    throw new Error("putObject requires exactly one of body or filePath");
  }

  let size;
  let payloadSha256;
  let expectedMd5;
  let requestBody;
  let extraInit = {};

  if (filePath) {
    const info = await digestFileStreaming(filePath);
    if (info.size <= 0) {
      throw new Error(`Refusing to upload empty file for ${key}`);
    }
    if (expectedSha256 && info.sha256 !== expectedSha256) {
      throw new Error(
        `SHA-256 mismatch before R2 upload for ${key}: expected ${expectedSha256}, got ${info.sha256}`,
      );
    }
    size = info.size;
    payloadSha256 = info.sha256;
    expectedMd5 = info.md5;
    requestBody = Readable.toWeb(createReadStream(filePath));
    extraInit = { duplex: "half" };
  } else {
    const buf = Buffer.isBuffer(body)
      ? body
      : typeof body === "string"
        ? Buffer.from(body, "utf8")
        : Buffer.from(body);
    if (buf.byteLength <= 0) {
      throw new Error(`Refusing to upload empty payload for ${key}`);
    }
    payloadSha256 = sha256Hex(buf);
    if (expectedSha256 && payloadSha256 !== expectedSha256) {
      throw new Error(
        `SHA-256 mismatch before R2 upload for ${key}: expected ${expectedSha256}, got ${payloadSha256}`,
      );
    }
    size = buf.byteLength;
    expectedMd5 = createHash("md5").update(buf).digest("hex");
    requestBody = buf;
  }

  const signed = signR2PutRequest({
    key,
    contentType,
    cacheControl,
    payloadSha256,
    config,
    now,
  });

  const response = await fetchImpl(signed.url, {
    method: "PUT",
    headers: {
      ...signed.headers,
      "Content-Length": String(size),
    },
    body: requestBody,
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
    ...extraInit,
  });

  if (!response?.ok) {
    let snippet = "";
    try {
      const text = await response?.text?.();
      if (typeof text === "string" && text.trim()) {
        snippet = `: ${text.trim().slice(0, 512)}`;
      }
    } catch {
      // Ignore error body read failures.
    }
    throw new Error(
      `R2 PUT failed for ${key}: HTTP ${response?.status ?? "unknown"}${snippet}`,
    );
  }

  const actualEtag = normalizeEtag(response.headers?.get?.("etag"));
  await response.body?.cancel?.();
  if (!actualEtag || actualEtag !== expectedMd5) {
    throw new Error(
      `R2 ETag verification failed for ${key}: expected ${expectedMd5}, got ${actualEtag || "(missing)"}`,
    );
  }

  return {
    key,
    url: signed.url,
    size,
    sha256: payloadSha256,
    etag: actualEtag,
  };
}

function publicAssetUrl(publicBaseUrl, tag, filename) {
  // Enforce shared immutable tag + filename validation unconditionally.
  const canonical = desktopR2AssetDownloadUrl(tag, filename);
  return publicBaseUrl === DESKTOP_DOWNLOADS_ORIGIN
    ? canonical
    : `${publicBaseUrl}${canonical.slice(DESKTOP_DOWNLOADS_ORIGIN.length)}`;
}

export function rewriteUpdateManifestForR2(
  rawText,
  { os, version, tag, publicBaseUrl = DESKTOP_DOWNLOADS_ORIGIN, uploadedFiles },
) {
  const allowedSuffixes = ALLOWED_MANIFEST_SUFFIXES[os];
  if (!allowedSuffixes) {
    throw new Error(`Unsupported manifest OS: ${String(os)}`);
  }
  const baseUrl = validatePublicBaseUrl(publicBaseUrl);
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`Invalid JSON/YAML update manifest for ${os}`);
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.version !== version ||
    !Array.isArray(parsed.files) ||
    parsed.files.length === 0
  ) {
    throw new Error(`Malformed update manifest for ${os}`);
  }
  const allowedNames = allowedSuffixes.map(
    (suffix) => `Open-Artifacts-${version}-${suffix}`,
  );
  const seen = new Set();
  const rewrittenFiles = [];
  for (const entry of parsed.files) {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.url !== "string" ||
      !allowedNames.includes(entry.url) ||
      seen.has(entry.url) ||
      typeof entry.sha512 !== "string" ||
      !SHA512_BASE64_RE.test(entry.sha512) ||
      !Number.isSafeInteger(entry.size) ||
      entry.size <= 0
    ) {
      throw new Error(`Invalid file entry in ${os} update manifest`);
    }
    seen.add(entry.url);
    const uploaded = uploadedFiles?.get(entry.url);
    if (!uploaded || uploaded.size !== entry.size) {
      throw new Error(
        `Update manifest entry ${entry.url} does not match uploaded asset size`,
      );
    }
    rewrittenFiles.push({
      url: publicAssetUrl(baseUrl, tag, entry.url),
      size: entry.size,
      sha512: entry.sha512,
    });
  }
  const first = parsed.files[0];
  if (parsed.path !== first.url || parsed.sha512 !== first.sha512) {
    throw new Error(`Mismatched top-level path/sha512 in ${os} manifest`);
  }
  return `${JSON.stringify(
    {
      version,
      files: rewrittenFiles,
      path: rewrittenFiles[0].url,
      sha512: rewrittenFiles[0].sha512,
    },
    null,
    2,
  )}\n`;
}

/**
 * @param {{
 *   version: string;
 *   tag: string;
 *   sha?: string;
 *   publishedAt?: string;
 *   signing: { mac: "signed" | "unsigned"; win: "signed" | "unsigned" };
 *   publicBaseUrl?: string;
 *   uploadedFiles: Map<string, { sha256: string; size: number }>;
 * }} params
 */
export function buildDesktopReleaseMetadata({
  version,
  tag,
  sha,
  publishedAt,
  signing,
  publicBaseUrl = DESKTOP_DOWNLOADS_ORIGIN,
  uploadedFiles,
}) {
  if (!isDesktopReleaseTag(tag) || desktopTagVersion(tag) !== version) {
    throw new Error(`Invalid desktop release tag/version: ${tag} / ${version}`);
  }
  desktopSigningMarker(signing);
  const baseUrl = validatePublicBaseUrl(publicBaseUrl);
  const notesUrl = `${REPO_URL}/releases/tag/${tag}`;
  const installerEntries = {};
  for (const target of installers) {
    const filename = `Open-Artifacts-${version}-${target.suffix}`;
    const info = uploadedFiles.get(filename);
    if (!info) {
      throw new Error(
        `Missing verified installer ${filename} for desktop-release.json`,
      );
    }
    installerEntries[target.id] = {
      filename,
      url: publicAssetUrl(baseUrl, tag, filename),
      fallbackUrl: desktopAssetDownloadUrl(tag, filename),
      sha256: info.sha256,
      size: info.size,
    };
  }
  return {
    version,
    tag,
    ...(typeof sha === "string" && sha ? { sha } : {}),
    publishedAt: publishedAt ?? new Date().toISOString(),
    signing: { mac: signing.mac, win: signing.win },
    notes: notesUrl,
    notesUrl,
    installers: installerEntries,
  };
}

/**
 * @param {{
 *   tag: string;
 *   version: string;
 *   sha?: string;
 *   signing: { mac: "signed" | "unsigned"; win: "signed" | "unsigned" };
 *   publishedAt?: string;
 *   files: Array<{ name: string; path: string; digest: string }>;
 *   config: { accountId: string; bucket?: string; accessKeyId: string; secretAccessKey: string; publicBaseUrl?: string };
 *   fetchImpl?: typeof fetch;
 *   now?: Date;
 * }} params
 */
export async function mirrorReleaseToR2({
  tag,
  version,
  sha,
  signing,
  publishedAt,
  files,
  config,
  fetchImpl = fetch,
  now = new Date(),
}) {
  const cfg = validateR2Config(config);
  if (!isDesktopReleaseTag(tag) || desktopTagVersion(tag) !== version) {
    throw new Error(`Invalid desktop release tag/version: ${tag} / ${version}`);
  }
  desktopSigningMarker(signing);
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error("Expected verified release files for R2 mirror");
  }

  const versionedFiles = [];
  const manifestFiles = new Map();
  const seenNames = new Set();

  for (const file of files) {
    if (
      !file ||
      typeof file.name !== "string" ||
      typeof file.path !== "string" ||
      typeof file.digest !== "string" ||
      !SHA256_HEX_RE.test(file.digest)
    ) {
      throw new Error("Invalid release file descriptor for R2 mirror");
    }
    if (seenNames.has(file.name)) {
      throw new Error(`Duplicate release file for R2 mirror: ${file.name}`);
    }
    seenNames.add(file.name);

    if (MANIFEST_NAMES.has(file.name)) {
      manifestFiles.set(file.name, file);
      continue;
    }

    // Validate filename via shared R2 URL helper and extension allowlist.
    desktopR2AssetDownloadUrl(tag, file.name);
    const lower = file.name.toLowerCase();
    if (!VERSIONED_ASSET_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
      throw new Error(
        `Unexpected release asset extension for R2: ${file.name}`,
      );
    }
    versionedFiles.push(file);
  }

  // Pre-verify manifests exist for signed platforms and never exist for unsigned ones.
  const plannedFeeds = [];
  for (const os of ["mac", "win"]) {
    const manifestName = DESKTOP_UPDATE_MANIFESTS[os];
    if (signing[os] === "signed") {
      if (!manifestFiles.has(manifestName)) {
        throw new Error(
          `Missing signed ${os} update manifest (${manifestName}) for R2 mirror`,
        );
      }
    }
  }

  // Step 1: Upload ALL versioned immutable assets first. Any failure aborts
  // before any mutable feed is touched.
  const uploadedAssets = [];
  const uploadedByName = new Map();
  for (const file of versionedFiles) {
    const key = `desktop/${tag}/${file.name}`;
    const result = await putObject({
      key,
      filePath: file.path,
      expectedSha256: file.digest,
      contentType: contentTypeForKey(file.name),
      cacheControl: IMMUTABLE_CACHE_CONTROL,
      config: cfg,
      fetchImpl,
      now,
    });
    uploadedAssets.push(result);
    uploadedByName.set(file.name, result);
  }

  // Prepare mutable feeds ONLY after all versioned assets are verified uploaded.
  const metadata = buildDesktopReleaseMetadata({
    version,
    tag,
    sha,
    publishedAt,
    signing,
    publicBaseUrl: cfg.publicBaseUrl,
    uploadedFiles: uploadedByName,
  });
  plannedFeeds.push({
    key: "desktop/desktop-release.json",
    body: `${JSON.stringify(metadata, null, 2)}\n`,
    contentType: contentTypeForKey("desktop/desktop-release.json"),
  });

  for (const os of ["mac", "win"]) {
    if (signing[os] !== "signed") continue;
    const manifestName = DESKTOP_UPDATE_MANIFESTS[os];
    const manifestFile = manifestFiles.get(manifestName);
    const raw = readFileSync(manifestFile.path, "utf8");
    if (sha256Hex(raw) !== manifestFile.digest) {
      throw new Error(
        `SHA-256 mismatch reading ${manifestName} before R2 rewrite`,
      );
    }
    const rewritten = rewriteUpdateManifestForR2(raw, {
      os,
      version,
      tag,
      publicBaseUrl: cfg.publicBaseUrl,
      uploadedFiles: uploadedByName,
    });
    plannedFeeds.push({
      key: `desktop/${manifestName}`,
      body: rewritten,
      contentType: contentTypeForKey(`desktop/${manifestName}`),
    });
  }

  // Step 2: Upload mutable feeds (`desktop-release.json` + signed OS feeds).
  const uploadedFeeds = [];
  for (const feed of plannedFeeds) {
    const result = await putObject({
      key: feed.key,
      body: feed.body,
      contentType: feed.contentType,
      cacheControl: MUTABLE_CACHE_CONTROL,
      config: cfg,
      fetchImpl,
      now,
    });
    uploadedFeeds.push(result);
  }

  return { uploadedAssets, uploadedFeeds, metadata };
}
