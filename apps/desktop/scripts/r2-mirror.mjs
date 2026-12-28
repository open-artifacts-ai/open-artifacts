import { createHash, createHmac, randomUUID } from "node:crypto";
import {
  closeSync,
  createReadStream,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
} from "node:fs";
import { Readable } from "node:stream";
import {
  compareDesktopTags,
  DESKTOP_DOWNLOADS_ORIGIN,
  DESKTOP_UPDATE_MANIFESTS,
  desktopGitHubAssetDownloadUrl,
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
export const MIRROR_LOCK_KEY = "desktop/.mirror-lock.json";
export const DEFAULT_LOCK_TTL_MS = 5 * 60 * 1000;

const ACCOUNT_ID_RE = /^[a-f0-9]{32}$/i;
const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const SHA512_BASE64_RE = /^[A-Za-z0-9+/]{86}==$/;
const CONTENT_MD5_BASE64_RE = /^[A-Za-z0-9+/]{22}==$/;
const STABLE_SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const DEFAULT_UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_METADATA_TIMEOUT_MS = 30 * 1000;
const MAX_METADATA_BYTES = 256 * 1024;
const MAX_LOCK_BYTES = 16 * 1024;
export const MAX_MANIFEST_BYTES = 256 * 1024;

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
const EMPTY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function sha256Hex(data) {
  return createHash("sha256").update(data).digest("hex");
}

function normalizeSignedWindowsSha256(pin) {
  if (typeof pin !== "string") return null;
  const trimmed = pin.trim().toLowerCase();
  return SHA256_HEX_RE.test(trimmed) ? trimmed : null;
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

function hasUnsafeYamlScalarChar(value) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /[&*!{[}'"\s]/.test(value) || value.includes("..");
}

function sanitizeRequestId(headers) {
  const raw =
    headers?.get?.("cf-ray") ?? headers?.get?.("x-amz-request-id") ?? "";
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return SAFE_REQUEST_ID_RE.test(trimmed) ? trimmed : null;
}

function validatePinnedPublicBaseUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error(
      `Invalid R2 publicBaseUrl: must be ${DESKTOP_DOWNLOADS_ORIGIN}`,
    );
  }
  const normalized = rawUrl.trim().replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error(
      `Invalid R2 publicBaseUrl: must be ${DESKTOP_DOWNLOADS_ORIGIN}`,
    );
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== "/" ||
    parsed.origin !== normalized ||
    parsed.origin !== DESKTOP_DOWNLOADS_ORIGIN
  ) {
    throw new Error(
      `Invalid R2 publicBaseUrl: must be ${DESKTOP_DOWNLOADS_ORIGIN}`,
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
    throw new Error("Invalid R2 object key");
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
      throw new Error("Invalid R2 object key segment");
    }
  }
  return segments;
}

export function contentTypeForKey(key) {
  if (typeof key !== "string" || !key) {
    throw new Error("Invalid R2 object key");
  }
  const lower = key.toLowerCase();
  for (const [ext, type] of CONTENT_TYPES) {
    if (lower.endsWith(ext)) return type;
  }
  throw new Error("Unsupported R2 object content type");
}

export function validateR2Config(config) {
  if (!config || typeof config !== "object") {
    throw new Error("Missing R2 configuration");
  }
  const rawAccountId =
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
  const publicBaseUrl = validatePinnedPublicBaseUrl(
    config.publicBaseUrl ?? DESKTOP_DOWNLOADS_ORIGIN,
  );

  if (!ACCOUNT_ID_RE.test(rawAccountId)) {
    throw new Error("Invalid CLOUDFLARE_ACCOUNT_ID for R2 mirror");
  }
  if (!BUCKET_RE.test(bucket)) {
    throw new Error("Invalid R2 bucket name");
  }
  if (!accessKeyId || /\s/.test(accessKeyId) || hasControlChar(accessKeyId)) {
    throw new Error("Invalid R2_DOWNLOADS_ACCESS_KEY_ID");
  }
  if (!secretAccessKey || hasControlChar(secretAccessKey)) {
    throw new Error("Invalid R2_DOWNLOADS_SECRET_ACCESS_KEY");
  }

  return {
    accountId: rawAccountId.toLowerCase(),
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

function resolveNow(now) {
  return typeof now === "function" ? now() : (now ?? new Date());
}

function signR2Request({
  method,
  key,
  payloadSha256,
  extraSignedHeaders = {},
  config,
  now = new Date(),
}) {
  const cfg = validateR2Config(config);
  const keySegments = validateObjectKey(key);
  if (!SHA256_HEX_RE.test(payloadSha256)) {
    throw new Error(`Invalid payload SHA-256 digest for ${key}`);
  }
  const host = `${cfg.accountId}.r2.cloudflarestorage.com`.toLowerCase();
  const canonicalUri = `/${encodeRfc3986(cfg.bucket)}/${keySegments.map(encodeRfc3986).join("/")}`;
  const amzDate = formatAmzDate(resolveNow(now));
  const dateStamp = amzDate.slice(0, 8);
  const region = "auto";
  const service = "s3";
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;

  /** @type {Record<string, string>} */
  const signedHeaderMap = {
    host,
    "x-amz-content-sha256": payloadSha256,
    "x-amz-date": amzDate,
  };
  for (const [name, value] of Object.entries(extraSignedHeaders)) {
    signedHeaderMap[name.toLowerCase()] = value.trim();
  }
  const signedHeaderNames = Object.keys(signedHeaderMap).sort();
  const canonicalHeaders = `${signedHeaderNames
    .map((name) => `${name}:${signedHeaderMap[name].replace(/\s+/g, " ")}`)
    .join("\n")}\n`;
  const signedHeaders = signedHeaderNames.join(";");

  const canonicalRequest = [
    method,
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
    host,
    canonicalUri,
    canonicalRequest,
    stringToSign,
    signedHeaders,
    signature,
    amzDate,
    authorization,
    signedHeaderMap,
  };
}

/**
 * @param {{
 *   key: string;
 *   contentType: string;
 *   cacheControl: string;
 *   payloadSha256: string;
 *   contentMd5: string;
 *   ifMatch?: string;
 *   ifNoneMatch?: string;
 *   config: { accountId: string; bucket?: string; accessKeyId: string; secretAccessKey: string; publicBaseUrl?: string };
 *   now?: Date | (() => Date);
 * }} params
 */
export function signR2PutRequest({
  key,
  contentType,
  cacheControl,
  payloadSha256,
  contentMd5,
  ifMatch,
  ifNoneMatch,
  config,
  now = new Date(),
}) {
  if (
    typeof contentMd5 !== "string" ||
    !CONTENT_MD5_BASE64_RE.test(contentMd5.trim())
  ) {
    throw new Error(`Invalid Content-MD5 header for ${key}`);
  }
  if (ifMatch !== undefined && ifNoneMatch !== undefined) {
    throw new Error(
      `Cannot combine If-Match and If-None-Match headers for ${key}`,
    );
  }
  /** @type {Record<string, string>} */
  const extraSignedHeaders = {
    "cache-control": cacheControl,
    "content-md5": contentMd5,
    "content-type": contentType,
  };
  if (ifMatch !== undefined) {
    if (
      typeof ifMatch !== "string" ||
      !ifMatch.trim() ||
      hasControlChar(ifMatch)
    ) {
      throw new Error(`Invalid If-Match header for ${key}`);
    }
    extraSignedHeaders["if-match"] = ifMatch.trim();
  }
  if (ifNoneMatch !== undefined) {
    if (
      typeof ifNoneMatch !== "string" ||
      !ifNoneMatch.trim() ||
      hasControlChar(ifNoneMatch)
    ) {
      throw new Error(`Invalid If-None-Match header for ${key}`);
    }
    extraSignedHeaders["if-none-match"] = ifNoneMatch.trim();
  }

  const signed = signR2Request({
    method: "PUT",
    key,
    payloadSha256,
    extraSignedHeaders,
    config,
    now,
  });

  /** @type {Record<string, string>} */
  const headers = {
    Authorization: signed.authorization,
    "Cache-Control": signed.signedHeaderMap["cache-control"],
    "Content-MD5": signed.signedHeaderMap["content-md5"],
    "Content-Type": signed.signedHeaderMap["content-type"],
    "x-amz-content-sha256": payloadSha256,
    "x-amz-date": signed.amzDate,
  };
  if (ifMatch !== undefined) {
    headers["If-Match"] = signed.signedHeaderMap["if-match"];
  }
  if (ifNoneMatch !== undefined) {
    headers["If-None-Match"] = signed.signedHeaderMap["if-none-match"];
  }

  return {
    url: signed.url,
    host: signed.host,
    canonicalUri: signed.canonicalUri,
    canonicalRequest: signed.canonicalRequest,
    stringToSign: signed.stringToSign,
    signedHeaders: signed.signedHeaders,
    signature: signed.signature,
    headers,
  };
}

/**
 * @param {{
 *   key: string;
 *   config: { accountId: string; bucket?: string; accessKeyId: string; secretAccessKey: string; publicBaseUrl?: string };
 *   now?: Date | (() => Date);
 * }} params
 */
export function signR2GetRequest({ key, config, now = new Date() }) {
  const signed = signR2Request({
    method: "GET",
    key,
    payloadSha256: EMPTY_SHA256,
    config,
    now,
  });
  return {
    url: signed.url,
    host: signed.host,
    canonicalUri: signed.canonicalUri,
    canonicalRequest: signed.canonicalRequest,
    stringToSign: signed.stringToSign,
    signedHeaders: signed.signedHeaders,
    signature: signed.signature,
    headers: {
      Authorization: signed.authorization,
      "x-amz-content-sha256": EMPTY_SHA256,
      "x-amz-date": signed.amzDate,
    },
  };
}

async function digestFileStreaming(
  filePath,
  signal,
  createReadStreamImpl = createReadStream,
) {
  if (signal?.aborted) {
    throw signal.reason ?? new Error("Aborted before hashing file");
  }
  const sha256 = createHash("sha256");
  const sha512 = createHash("sha512");
  const md5 = createHash("md5");
  let size = 0;
  const stream = createReadStreamImpl(filePath);
  const onAbort = () => {
    if (!stream.destroyed) {
      stream.destroy(signal?.reason ?? new Error("File hash aborted"));
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for await (const chunk of stream) {
      sha256.update(chunk);
      sha512.update(chunk);
      md5.update(chunk);
      size += chunk.byteLength;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!stream.destroyed) {
      stream.destroy();
    }
  }
  const md5Raw = md5.digest();
  return {
    size,
    sha256: sha256.digest("hex"),
    sha512: sha512.digest("base64"),
    md5Hex: md5Raw.toString("hex"),
    md5Base64: md5Raw.toString("base64"),
  };
}

/**
 * Strictly parses an S3/R2 single-PUT ETag: either paired double quotes around
 * 32 hex chars (`"<32-hex>"`) or bare 32 hex chars. Rejects unpaired quotes,
 * weak tags, multipart suffixes, or any non-hex characters.
 */
export function parseStrictEtag(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const quoted = /^"([a-f0-9]{32})"$/i.exec(trimmed);
  if (quoted) return quoted[1].toLowerCase();
  const bare = /^([a-f0-9]{32})$/i.exec(trimmed);
  if (bare) return bare[1].toLowerCase();
  return null;
}

/**
 * @param {{
 *   key: string;
 *   body?: Buffer | Uint8Array | string;
 *   filePath?: string;
 *   expectedSha256?: string;
 *   contentType?: string;
 *   cacheControl: string;
 *   ifMatch?: string;
 *   ifNoneMatch?: string;
 *   config: { accountId: string; bucket?: string; accessKeyId: string; secretAccessKey: string; publicBaseUrl?: string };
 *   fetchImpl?: typeof fetch;
 *   now?: Date | (() => Date);
 *   timeoutMs?: number;
 *   signal?: AbortSignal;
 *   createReadStreamImpl?: typeof createReadStream;
 * }} params
 */
export async function putObject({
  key,
  body,
  filePath,
  expectedSha256,
  contentType = contentTypeForKey(key),
  cacheControl,
  ifMatch,
  ifNoneMatch,
  config,
  fetchImpl = fetch,
  now = () => new Date(),
  timeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS,
  signal,
  createReadStreamImpl = createReadStream,
}) {
  // Validate all inputs synchronously BEFORE opening any file stream.
  const cfg = validateR2Config(config);
  validateObjectKey(key);
  if (!cacheControl || typeof cacheControl !== "string") {
    throw new Error(`Missing Cache-Control header for ${key}`);
  }
  if (!contentType || typeof contentType !== "string") {
    throw new Error(`Missing Content-Type header for ${key}`);
  }
  if ((body === undefined && !filePath) || (body !== undefined && filePath)) {
    throw new Error("putObject requires exactly one of body or filePath");
  }
  if (expectedSha256 !== undefined && !SHA256_HEX_RE.test(expectedSha256)) {
    throw new Error(`Invalid expected SHA-256 digest for ${key}`);
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal
    ? AbortSignal.any([timeoutSignal, signal])
    : timeoutSignal;

  let size;
  let payloadSha256;
  let payloadSha512;
  let expectedMd5Hex;
  let contentMd5Base64;
  let requestBody;
  let extraInit = {};
  let uploadStream = null;

  if (filePath) {
    const info = await digestFileStreaming(
      filePath,
      combinedSignal,
      createReadStreamImpl,
    );
    if (info.size <= 0) {
      throw new Error(`Refusing to upload empty file for ${key}`);
    }
    if (expectedSha256 && info.sha256 !== expectedSha256) {
      throw new Error(`SHA-256 mismatch before R2 upload for ${key}`);
    }
    size = info.size;
    payloadSha256 = info.sha256;
    payloadSha512 = info.sha512;
    expectedMd5Hex = info.md5Hex;
    contentMd5Base64 = info.md5Base64;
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
    payloadSha512 = createHash("sha512").update(buf).digest("base64");
    if (expectedSha256 && payloadSha256 !== expectedSha256) {
      throw new Error(`SHA-256 mismatch before R2 upload for ${key}`);
    }
    size = buf.byteLength;
    const md5Raw = createHash("md5").update(buf).digest();
    expectedMd5Hex = md5Raw.toString("hex");
    contentMd5Base64 = md5Raw.toString("base64");
    requestBody = buf;
  }

  // Sign with a fresh timestamp immediately AFTER hashing finishes.
  const signed = signR2PutRequest({
    key,
    contentType,
    cacheControl,
    payloadSha256,
    contentMd5: contentMd5Base64,
    ifMatch,
    ifNoneMatch,
    config: cfg,
    now,
  });

  if (combinedSignal.aborted) {
    throw combinedSignal.reason ?? new Error(`R2 PUT aborted for ${key}`);
  }

  let onAbort;
  if (filePath) {
    uploadStream = createReadStreamImpl(filePath);
    onAbort = () => {
      if (uploadStream && !uploadStream.destroyed) {
        uploadStream.destroy(
          combinedSignal.reason ?? new Error(`R2 PUT aborted for ${key}`),
        );
      }
    };
    combinedSignal.addEventListener("abort", onAbort, { once: true });
    requestBody = Readable.toWeb(uploadStream);
    extraInit = { duplex: "half" };
  }

  let response;
  try {
    response = await fetchImpl(signed.url, {
      method: "PUT",
      headers: {
        ...signed.headers,
        "Content-Length": String(size),
      },
      body: requestBody,
      redirect: "error",
      signal: combinedSignal,
      ...extraInit,
    });
  } finally {
    if (onAbort) {
      combinedSignal.removeEventListener("abort", onAbort);
    }
    if (uploadStream && !uploadStream.destroyed) {
      uploadStream.destroy();
    }
  }

  if (!response?.ok) {
    const reqId = sanitizeRequestId(response?.headers);
    const status = response?.status ?? "unknown";
    await response?.body?.cancel?.().catch(() => {});
    const message =
      status === 412
        ? `R2 PUT precondition failed for ${key}: HTTP 412${reqId ? ` (request-id: ${reqId})` : ""}`
        : `R2 PUT failed for ${key}: HTTP ${status}${reqId ? ` (request-id: ${reqId})` : ""}`;
    const err = new Error(message);
    if (typeof status === "number") {
      Object.assign(err, { status });
    }
    throw err;
  }

  const rawEtag = response.headers?.get?.("etag");
  await response.body?.cancel?.().catch(() => {});
  const actualEtag = parseStrictEtag(rawEtag);
  if (!actualEtag || actualEtag !== expectedMd5Hex) {
    throw new Error(
      rawEtag
        ? `R2 ETag verification failed for ${key}: unexpected ETag`
        : `R2 ETag verification failed for ${key}: missing ETag header`,
    );
  }

  return {
    key,
    url: signed.url,
    size,
    sha256: payloadSha256,
    sha512: payloadSha512,
    etag: actualEtag,
  };
}

async function readBoundedResponseText(response, maxBytes) {
  if (!response.body) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error("R2 response exceeds maximum allowed size");
    }
    return buf.toString("utf8");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("R2 response exceeds maximum allowed size");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

/**
 * Reads `desktop/desktop-release.json` directly from R2 (bypassing CDN cache)
 * to detect the currently live release tag and ETag before updating mutable
 * feeds. Strictly requires HTTP 200 or 404 (rejecting 206 or other statuses).
 */
export async function fetchLiveR2ReleaseMetadata({
  config,
  fetchImpl = fetch,
  now = () => new Date(),
  timeoutMs = DEFAULT_METADATA_TIMEOUT_MS,
}) {
  const cfg = validateR2Config(config);
  const key = "desktop/desktop-release.json";
  const signed = signR2GetRequest({ key, config: cfg, now });
  const response = await fetchImpl(signed.url, {
    method: "GET",
    headers: signed.headers,
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response?.status === 404) {
    await response.body?.cancel?.().catch(() => {});
    return null;
  }
  if (response?.status !== 200) {
    const reqId = sanitizeRequestId(response?.headers);
    await response?.body?.cancel?.().catch(() => {});
    throw new Error(
      `Failed to read live R2 release metadata (${key}): HTTP ${response?.status ?? "unknown"}${reqId ? ` (request-id: ${reqId})` : ""}`,
    );
  }
  const etag = parseStrictEtag(response.headers?.get?.("etag"));
  if (!etag) {
    await response.body?.cancel?.().catch(() => {});
    throw new Error(
      "Live R2 desktop-release.json is missing a valid ETag header",
    );
  }
  const raw = await readBoundedResponseText(response, MAX_METADATA_BYTES);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Live R2 desktop-release.json is not valid JSON");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !isDesktopReleaseTag(parsed.tag)
  ) {
    throw new Error(
      "Live R2 desktop-release.json has a missing or invalid tag",
    );
  }
  return {
    tag: parsed.tag,
    etag: `"${etag}"`,
    metadata: parsed,
  };
}

/**
 * Snapshots the live ETag of a mutable R2 object via SigV4 GET (canceling the
 * response body immediately). Returns `null` on HTTP 404, a quoted ETag on
 * strict HTTP 200, and fails closed on any other status or missing/invalid ETag.
 */
async function fetchLiveObjectEtag({
  key,
  config,
  fetchImpl = fetch,
  now = () => new Date(),
  timeoutMs = DEFAULT_METADATA_TIMEOUT_MS,
}) {
  const cfg = validateR2Config(config);
  const signed = signR2GetRequest({ key, config: cfg, now });
  const response = await fetchImpl(signed.url, {
    method: "GET",
    headers: signed.headers,
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response?.status === 404) {
    await response.body?.cancel?.().catch(() => {});
    return null;
  }
  if (response?.status !== 200) {
    const reqId = sanitizeRequestId(response?.headers);
    await response?.body?.cancel?.().catch(() => {});
    throw new Error(
      `Failed to snapshot live R2 ETag (${key}): HTTP ${response?.status ?? "unknown"}${reqId ? ` (request-id: ${reqId})` : ""}`,
    );
  }
  const etag = parseStrictEtag(response.headers?.get?.("etag"));
  await response.body?.cancel?.().catch(() => {});
  if (!etag) {
    throw new Error(`Live R2 object (${key}) is missing a valid ETag header`);
  }
  return `"${etag}"`;
}

const STRICT_ISO_UTC_PARTS_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

function parseStrictUtcTimestampMs(value) {
  if (typeof value !== "string") return Number.NaN;
  const match = STRICT_ISO_UTC_PARTS_RE.exec(value);
  if (!match) return Number.NaN;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return Number.NaN;
  const d = new Date(ms);
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() + 1 !== month ||
    d.getUTCDate() !== day ||
    d.getUTCHours() !== hour ||
    d.getUTCMinutes() !== minute ||
    d.getUTCSeconds() !== second
  ) {
    return Number.NaN;
  }
  return ms;
}

function parseMirrorLock(rawLock) {
  let parsedLock;
  try {
    parsedLock = JSON.parse(rawLock);
  } catch {
    throw new Error("R2 mirror lock object is not valid JSON");
  }
  if (!parsedLock || typeof parsedLock !== "object") {
    throw new Error("R2 mirror lock object is malformed");
  }
  if (
    typeof parsedLock.holderId !== "string" ||
    !parsedLock.holderId.trim() ||
    parsedLock.holderId.length > 128 ||
    hasControlChar(parsedLock.holderId)
  ) {
    throw new Error("R2 mirror lock object has a missing or invalid holderId");
  }
  if (!isDesktopReleaseTag(parsedLock.tag)) {
    throw new Error("R2 mirror lock object has a missing or invalid tag");
  }
  if (parsedLock.state === "held") {
    const acquiredAtMs = parseStrictUtcTimestampMs(parsedLock.acquiredAt);
    const expiresAtMs = parseStrictUtcTimestampMs(parsedLock.expiresAt);
    if (
      !Number.isFinite(acquiredAtMs) ||
      !Number.isFinite(expiresAtMs) ||
      expiresAtMs <= acquiredAtMs
    ) {
      throw new Error(
        "R2 mirror lock object has invalid acquiredAt/expiresAt timestamps",
      );
    }
    return { state: "held", expiresAtMs };
  }
  if (parsedLock.state === "released") {
    const releasedAtMs = parseStrictUtcTimestampMs(parsedLock.releasedAt);
    if (!Number.isFinite(releasedAtMs)) {
      throw new Error(
        "R2 mirror lock object has an invalid releasedAt timestamp",
      );
    }
    return { state: "released" };
  }
  throw new Error("R2 mirror lock has an unknown state");
}

/**
 * Acquires a conditional CAS lease on `desktop/.mirror-lock.json` so concurrent
 * publish/replay writers cannot interleave live-version reads and mutable feed
 * updates (`desktop-release.json`, `latest-mac.yml`, `latest.yml`).
 */
async function acquireMirrorLock({
  tag,
  config,
  fetchImpl = fetch,
  now = () => new Date(),
  lockTtlMs = DEFAULT_LOCK_TTL_MS,
  timeoutMs = DEFAULT_METADATA_TIMEOUT_MS,
}) {
  const cfg = validateR2Config(config);
  const signedGet = signR2GetRequest({
    key: MIRROR_LOCK_KEY,
    config: cfg,
    now,
  });
  const getResp = await fetchImpl(signedGet.url, {
    method: "GET",
    headers: signedGet.headers,
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });

  /** @type {{ ifMatch?: string; ifNoneMatch?: string }} */
  let casHeader;
  if (getResp?.status === 404) {
    await getResp.body?.cancel?.().catch(() => {});
    casHeader = { ifNoneMatch: "*" };
  } else if (getResp?.status === 200) {
    const observedEtag = parseStrictEtag(getResp.headers?.get?.("etag"));
    if (!observedEtag) {
      await getResp.body?.cancel?.().catch(() => {});
      throw new Error("R2 mirror lock object is missing a valid ETag header");
    }
    const rawLock = await readBoundedResponseText(getResp, MAX_LOCK_BYTES);
    const lock = parseMirrorLock(rawLock);
    if (lock.state === "held" && resolveNow(now).getTime() < lock.expiresAtMs) {
      throw new Error(
        "R2 mirror lock is currently held by another active writer",
      );
    }
    casHeader = { ifMatch: `"${observedEtag}"` };
  } else {
    const reqId = sanitizeRequestId(getResp?.headers);
    await getResp?.body?.cancel?.().catch(() => {});
    throw new Error(
      `Failed to read R2 mirror lock (${MIRROR_LOCK_KEY}): HTTP ${getResp?.status ?? "unknown"}${reqId ? ` (request-id: ${reqId})` : ""}`,
    );
  }

  const holderId = randomUUID();
  const acquiredAtDate = resolveNow(now);
  const expiresAtMs = acquiredAtDate.getTime() + lockTtlMs;
  const leaseBody = `${JSON.stringify(
    {
      state: "held",
      holderId,
      tag,
      acquiredAt: acquiredAtDate.toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
    },
    null,
    2,
  )}\n`;

  const putRes = await putObject({
    key: MIRROR_LOCK_KEY,
    body: leaseBody,
    contentType: "application/json; charset=utf-8",
    cacheControl: "no-store",
    ...casHeader,
    config: cfg,
    fetchImpl,
    now,
    timeoutMs,
  });

  return {
    holderId,
    etag: `"${putRes.etag}"`,
    expiresAtMs,
  };
}

function assertLockStillValid(lease, now) {
  if (resolveNow(now).getTime() >= lease.expiresAtMs) {
    throw new Error(
      "R2 mirror lock expired before mutable feed updates completed",
    );
  }
}

async function releaseMirrorLock({
  lease,
  tag,
  config,
  fetchImpl = fetch,
  now = () => new Date(),
  timeoutMs = DEFAULT_METADATA_TIMEOUT_MS,
}) {
  const releasedBody = `${JSON.stringify(
    {
      state: "released",
      holderId: lease.holderId,
      tag,
      releasedAt: resolveNow(now).toISOString(),
    },
    null,
    2,
  )}\n`;
  try {
    await putObject({
      key: MIRROR_LOCK_KEY,
      body: releasedBody,
      contentType: "application/json; charset=utf-8",
      cacheControl: "no-store",
      ifMatch: lease.etag,
      config,
      fetchImpl,
      now,
      timeoutMs,
    });
  } catch {
    // Best-effort release: never mask the primary error, and if the lease
    // expired and another writer took over (HTTP 412), leave their lease alone.
  }
}

function publicAssetUrl(publicBaseUrl, tag, filename) {
  // Pin origin strictly to DESKTOP_DOWNLOADS_ORIGIN and enforce shared validator.
  validatePinnedPublicBaseUrl(publicBaseUrl);
  return desktopR2AssetDownloadUrl(tag, filename);
}

/**
 * Renders block-style `electron-updater` YAML compatible with both Electron's
 * `electron-updater` and `rune-update`'s strict line-oriented `ElectronYamlFeed`.
 *
 * @param {{
 *   version: string;
 *   files: Array<{ url: string; sha512: string; size: number }>;
 *   releaseDate: string;
 * }} params
 */
export function renderBlockElectronYaml({ version, files, releaseDate }) {
  if (typeof version !== "string" || !STABLE_SEMVER_RE.test(version)) {
    throw new Error("Invalid desktop version for YAML update manifest");
  }
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error("Update manifest must contain at least one file entry");
  }
  if (!Number.isFinite(parseStrictUtcTimestampMs(releaseDate))) {
    throw new Error(
      "Invalid releaseDate for update manifest (expected ISO-8601 UTC timestamp)",
    );
  }
  const lines = [`version: ${version}`, "files:"];
  for (const entry of files) {
    if (
      typeof entry.url !== "string" ||
      !entry.url.startsWith("https://") ||
      hasUnsafeYamlScalarChar(entry.url)
    ) {
      throw new Error("Unsafe file URL in update manifest");
    }
    if (
      typeof entry.sha512 !== "string" ||
      !SHA512_BASE64_RE.test(entry.sha512) ||
      Buffer.from(entry.sha512, "base64").length !== 64
    ) {
      throw new Error("Invalid SHA-512 digest in update manifest");
    }
    if (!Number.isSafeInteger(entry.size) || entry.size <= 0) {
      throw new Error("Invalid file size in update manifest");
    }
    lines.push(`  - url: ${entry.url}`);
    lines.push(`    sha512: ${entry.sha512}`);
    lines.push(`    size: ${entry.size}`);
  }
  const primary = files[0];
  lines.push(`path: ${primary.url}`);
  lines.push(`sha512: ${primary.sha512}`);
  lines.push(`releaseDate: '${releaseDate}'`);
  const yaml = `${lines.join("\n")}\n`;
  if (Buffer.byteLength(yaml, "utf8") > MAX_MANIFEST_BYTES) {
    throw new Error("Rendered update manifest exceeds maximum allowed size");
  }
  return yaml;
}

export function rewriteUpdateManifestForR2(
  rawText,
  {
    os,
    version,
    tag,
    releaseDate,
    publicBaseUrl = DESKTOP_DOWNLOADS_ORIGIN,
    uploadedFiles,
  },
) {
  const allowedSuffixes = ALLOWED_MANIFEST_SUFFIXES[os];
  if (!allowedSuffixes) {
    throw new Error(`Unsupported manifest OS: ${String(os)}`);
  }
  const baseUrl = validatePinnedPublicBaseUrl(publicBaseUrl);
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
    if (
      typeof uploaded.sha512 !== "string" ||
      uploaded.sha512 !== entry.sha512
    ) {
      throw new Error(
        `Update manifest entry ${entry.url} does not match uploaded asset SHA-512`,
      );
    }
    rewrittenFiles.push({
      url: publicAssetUrl(baseUrl, tag, entry.url),
      size: entry.size,
      sha512: entry.sha512,
    });
  }
  for (const requiredName of allowedNames) {
    if (!seen.has(requiredName)) {
      throw new Error(
        `Incomplete ${os} update manifest: missing required target ${requiredName}`,
      );
    }
  }
  const first = parsed.files[0];
  if (parsed.path !== first.url || parsed.sha512 !== first.sha512) {
    throw new Error(`Mismatched top-level path/sha512 in ${os} manifest`);
  }
  return renderBlockElectronYaml({
    version,
    files: rewrittenFiles,
    releaseDate: releaseDate ?? new Date().toISOString(),
  });
}

function readBoundedManifestFile(filePath, manifestName) {
  const fd = openSync(filePath, fsConstants.O_RDONLY);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size <= 0) {
      throw new Error(`Update manifest ${manifestName} is empty or not a file`);
    }
    if (st.size > MAX_MANIFEST_BYTES) {
      throw new Error(
        `Update manifest ${manifestName} exceeds maximum allowed size (${MAX_MANIFEST_BYTES} bytes)`,
      );
    }
    const buf = Buffer.allocUnsafe(MAX_MANIFEST_BYTES + 1);
    let totalRead = 0;
    for (;;) {
      const remaining = buf.length - totalRead;
      if (remaining <= 0) break;
      const n = readSync(fd, buf, totalRead, remaining, null);
      if (n === 0) break;
      totalRead += n;
      if (totalRead > MAX_MANIFEST_BYTES) {
        throw new Error(
          `Update manifest ${manifestName} exceeds maximum allowed size (${MAX_MANIFEST_BYTES} bytes)`,
        );
      }
    }
    if (totalRead === 0) {
      throw new Error(`Update manifest ${manifestName} is empty or not a file`);
    }
    return buf.subarray(0, totalRead).toString("utf8");
  } finally {
    closeSync(fd);
  }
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
  const baseUrl = validatePinnedPublicBaseUrl(publicBaseUrl);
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
      fallbackUrl: desktopGitHubAssetDownloadUrl(tag, filename),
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
 *   signedWindowsSha256?: string;
 *   publishedAt?: string;
 *   files: Array<{ name: string; path: string; digest: string }>;
 *   config: { accountId: string; bucket?: string; accessKeyId: string; secretAccessKey: string; publicBaseUrl?: string };
 *   fetchImpl?: typeof fetch;
 *   now?: Date | (() => Date);
 *   checkLiveDowngrade?: boolean;
 *   lockTtlMs?: number;
 * }} params
 */
export async function mirrorReleaseToR2({
  tag,
  version,
  sha,
  signing,
  signedWindowsSha256,
  publishedAt,
  files,
  config,
  fetchImpl = fetch,
  now = () => new Date(),
  checkLiveDowngrade = true,
  lockTtlMs = DEFAULT_LOCK_TTL_MS,
}) {
  const cfg = validateR2Config(config);
  if (!isDesktopReleaseTag(tag) || desktopTagVersion(tag) !== version) {
    throw new Error(`Invalid desktop release tag/version: ${tag} / ${version}`);
  }
  desktopSigningMarker(signing);
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error("Expected verified release files for R2 mirror");
  }

  const resolvedPublishedAt = publishedAt ?? resolveNow(now).toISOString();
  if (!Number.isFinite(parseStrictUtcTimestampMs(resolvedPublishedAt))) {
    throw new Error("Invalid publishedAt timestamp for R2 mirror");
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

  // Pre-verify signed manifests exist and stay within MAX_MANIFEST_BYTES
  // before starting any upload.
  const manifestRawByOs = new Map();
  for (const os of ["mac", "win"]) {
    const manifestName = DESKTOP_UPDATE_MANIFESTS[os];
    if (signing[os] !== "signed") continue;
    const manifestFile = manifestFiles.get(manifestName);
    if (!manifestFile) {
      throw new Error(
        `Missing signed ${os} update manifest (${manifestName}) for R2 mirror`,
      );
    }
    const raw = readBoundedManifestFile(manifestFile.path, manifestName);
    if (sha256Hex(raw) !== manifestFile.digest) {
      throw new Error(
        `SHA-256 mismatch reading ${manifestName} before R2 rewrite`,
      );
    }
    manifestRawByOs.set(os, raw);
  }

  // Step 1: Upload ALL versioned immutable assets first. Any failure aborts
  // before any lock is acquired or any mutable feed is touched.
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

  // Validate and render ALL mutable feeds against the exact uploaded bytes
  // (size, computed base64 SHA-512, and complete platform target set) BEFORE
  // acquiring the mutable-feed lock or executing any mutable PUT.
  const metadata = buildDesktopReleaseMetadata({
    version,
    tag,
    sha,
    publishedAt: resolvedPublishedAt,
    signing,
    publicBaseUrl: cfg.publicBaseUrl,
    uploadedFiles: uploadedByName,
  });
  const metadataBody = `${JSON.stringify(metadata, null, 2)}\n`;

  /** @type {Array<{ key: string; body: string; contentType: string }>} */
  const yamlFeeds = [];
  const pinnedWinSha256 = normalizeSignedWindowsSha256(signedWindowsSha256);
  for (const os of ["mac", "win"]) {
    if (signing[os] !== "signed") continue;
    if (os === "win") {
      const winFilename = `Open-Artifacts-${version}-win-x64-setup.exe`;
      const winUploaded = uploadedByName.get(winFilename);
      if (
        !pinnedWinSha256 ||
        !winUploaded ||
        winUploaded.sha256 !== pinnedWinSha256
      ) {
        continue;
      }
    }
    const manifestName = DESKTOP_UPDATE_MANIFESTS[os];
    const rewritten = rewriteUpdateManifestForR2(manifestRawByOs.get(os), {
      os,
      version,
      tag,
      releaseDate: resolvedPublishedAt,
      publicBaseUrl: cfg.publicBaseUrl,
      uploadedFiles: uploadedByName,
    });
    yamlFeeds.push({
      key: `desktop/${manifestName}`,
      body: rewritten,
      contentType: contentTypeForKey(`desktop/${manifestName}`),
    });
  }

  // Step 2: Acquire the conditional R2 CAS lease before reading live metadata
  // and hold it across ALL mutable writes (`desktop-release.json`, `latest-mac.yml`,
  // `latest.yml`). Also CAS-guard `desktop/desktop-release.json` directly so even
  // an expired lease can never clobber a newer release.
  const lease = await acquireMirrorLock({
    tag,
    config: cfg,
    fetchImpl,
    now,
    lockTtlMs,
  });
  const uploadedFeeds = [];
  try {
    let live = null;
    if (checkLiveDowngrade) {
      live = await fetchLiveR2ReleaseMetadata({
        config: cfg,
        fetchImpl,
        now,
      });
      if (live && compareDesktopTags(tag, live.tag) < 0) {
        throw new Error(
          `Refusing to overwrite mutable R2 feeds with older release ${tag} (live R2 release is ${live.tag})`,
        );
      }
    }

    // Snapshot each mutable YAML feed's live ETag under the lock BEFORE any
    // mutable PUT so every YAML PUT is also CAS-guarded against a delayed
    // writer whose lease expired in flight.
    /** @type {Map<string, string | null>} */
    const liveFeedEtags = new Map();
    for (const feed of yamlFeeds) {
      liveFeedEtags.set(
        feed.key,
        await fetchLiveObjectEtag({
          key: feed.key,
          config: cfg,
          fetchImpl,
          now,
        }),
      );
    }

    // Write `desktop/desktop-release.json` first with explicit CAS precondition
    // (If-None-Match: * on initial 404, or If-Match: <liveEtag> on 200) so any
    // out-of-band concurrent update aborts before touching latest-*.yml.
    assertLockStillValid(lease, now);
    const metadataCas = checkLiveDowngrade
      ? live
        ? { ifMatch: live.etag }
        : { ifNoneMatch: "*" }
      : {};
    uploadedFeeds.push(
      await putObject({
        key: "desktop/desktop-release.json",
        body: metadataBody,
        contentType: contentTypeForKey("desktop/desktop-release.json"),
        cacheControl: MUTABLE_CACHE_CONTROL,
        ...metadataCas,
        config: cfg,
        fetchImpl,
        now,
      }),
    );

    for (const feed of yamlFeeds) {
      assertLockStillValid(lease, now);
      const prevFeedEtag = liveFeedEtags.get(feed.key) ?? null;
      const feedCas = prevFeedEtag
        ? { ifMatch: prevFeedEtag }
        : { ifNoneMatch: "*" };
      uploadedFeeds.push(
        await putObject({
          key: feed.key,
          body: feed.body,
          contentType: feed.contentType,
          cacheControl: MUTABLE_CACHE_CONTROL,
          ...feedCas,
          config: cfg,
          fetchImpl,
          now,
        }),
      );
    }
  } finally {
    await releaseMirrorLock({
      lease,
      tag,
      config: cfg,
      fetchImpl,
      now,
    });
  }

  return { uploadedAssets, uploadedFeeds, metadata };
}
