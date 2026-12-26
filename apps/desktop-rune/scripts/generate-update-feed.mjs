#!/usr/bin/env node

// Pure Node (zero external dependencies) release update-feed and checksum
// generator for Open Artifacts Desktop (Rune).
//
// Emits exact block-style `electron-updater` YAML manifests (`latest-mac.yml`,
// `latest.yml`, `latest-linux.yml`) matching `apps/desktop-rune/src/updater.rs`
// and `rune-update`'s strict `ElectronYamlFeed` parser, plus `SHA256SUMS.txt`.

import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * @typedef {"mac" | "win" | "linux"} PlatformKey
 * @typedef {{ url: string, sha512: string, size: number }} FeedFileEntry
 * @typedef {{ name: string, url: string, sha512: string, sha256: string, size: number, priority: number }} StagedFeedEntry
 * @typedef {{ version: string, files: FeedFileEntry[], path: string | undefined, sha512: string | undefined, releaseDate: string | undefined }} ParsedElectronYaml
 * @typedef {{ path: string, sha256: string, entries: number }} GeneratedFeedInfo
 * @typedef {{
 *   version?: string,
 *   tag?: string,
 *   artifactsDir: string,
 *   outDir: string,
 *   releaseDate?: string,
 *   baseUrl?: string,
 *   requirePlatforms?: string[],
 * }} GenerateFeedsOptions
 */

/** Hard manifest ceiling enforced by `rune-update` (256 KiB). */
export const MAX_MANIFEST_BYTES = 256 * 1024;
/** Maximum `files:` entries accepted by `rune-update`. */
export const MAX_FILES_ENTRIES = 128;
/** Hard update payload ceiling enforced by `apps/desktop-rune/src/updater.rs` (512 MiB). */
export const MAX_UPDATE_PAYLOAD_BYTES = 512 * 1024 * 1024;

const STABLE_SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const RELEASE_TAG_RE =
  /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-rune|-desktop(?:\.[1-9]\d*)?)?$/;
const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ISO_UTC_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** @type {Record<PlatformKey, string>} */
const PLATFORM_FEEDS = {
  mac: "latest-mac.yml",
  win: "latest.yml",
  linux: "latest-linux.yml",
};

/**
 * Validates stable `X.Y.Z` semver (no leading zeros, no prerelease or build metadata),
 * matching `is_stable_semver` in `apps/desktop-rune/src/updater.rs`.
 * @param {unknown} version
 * @returns {version is string}
 */
export function isStableSemver(version) {
  return typeof version === "string" && STABLE_SEMVER_RE.test(version);
}

/**
 * Extracts a stable `X.Y.Z` version from a release tag (`vX.Y.Z`, `vX.Y.Z-rune`,
 * `vX.Y.Z-desktop`, `vX.Y.Z-desktop.N`) or plain `X.Y.Z`. Rejects prereleases.
 * @param {string} input
 * @returns {string}
 */
export function parseVersionFromTag(input) {
  if (typeof input !== "string" || input.length === 0) {
    throw new Error("Release tag or version must be a non-empty string");
  }
  if (isStableSemver(input)) {
    return input;
  }
  const match = RELEASE_TAG_RE.exec(input);
  if (!match?.[1]) {
    throw new Error(
      `Invalid release tag or non-stable version '${input}' (expected X.Y.Z, vX.Y.Z, vX.Y.Z-rune, or vX.Y.Z-desktop[.N])`,
    );
  }
  return match[1];
}

/**
 * Rejects path traversal, separators, percent-encoded traversal, control bytes,
 * leading dots, and YAML-unsafe characters.
 * @param {unknown} name
 * @returns {name is string}
 */
export function isSafeFilename(name) {
  if (typeof name !== "string" || name.length === 0 || name.length > 255) {
    return false;
  }
  if (
    name === "." ||
    name === ".." ||
    name.includes("..") ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    /%2e|%2f|%5c/i.test(name)
  ) {
    return false;
  }
  return SAFE_FILENAME_RE.test(name);
}

/**
 * Validates an optional HTTPS base URL prefix for absolute feed asset URLs.
 * @param {string | undefined | null} baseUrl
 * @returns {string}
 */
export function validateBaseUrl(baseUrl) {
  if (baseUrl === undefined || baseUrl === null || baseUrl === "") {
    return "";
  }
  if (typeof baseUrl !== "string") {
    throw new Error("Base URL must be a string");
  }
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (
    // biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control bytes
    /[\x00-\x1f\x7f\s\\]/.test(trimmed) ||
    trimmed.includes("@") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    /(?:^|\/)\.\.(?:\/|$)|%2e/i.test(trimmed)
  ) {
    throw new Error(`Invalid base URL: ${baseUrl}`);
  }
  /** @type {URL} */
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid base URL: ${baseUrl}`);
  }
  if (parsed.protocol !== "https:" || !parsed.hostname) {
    throw new Error(`Base URL must use https://: ${baseUrl}`);
  }
  return trimmed;
}

/**
 * Classifies a packaged Rune desktop artifact by filename and version.
 * @param {string} filename
 * @param {string} version
 * @returns {{ platform: PlatformKey, feedEligible: boolean, priority: number } | null}
 */
export function classifyArtifact(filename, version) {
  if (!isSafeFilename(filename)) {
    throw new Error(`Unsafe artifact filename rejected: ${filename}`);
  }
  if (!isStableSemver(version)) {
    throw new Error(`Invalid stable semver version: ${version}`);
  }
  const prefix = `Open-Artifacts-${version}-`;
  if (!filename.startsWith(prefix)) {
    return null;
  }
  const suffix = filename.slice(prefix.length);
  switch (suffix) {
    // macOS: auto-update consumes .zip (matches updater.rs ALLOWED_ASSET_SUFFIXES);
    // .dmg is included in SHA256SUMS.txt for manual downloads.
    case "mac-arm64.zip":
      return { platform: "mac", feedEligible: true, priority: 10 };
    case "mac-x64.zip":
      return { platform: "mac", feedEligible: true, priority: 20 };
    case "mac-arm64.dmg":
      return { platform: "mac", feedEligible: false, priority: 30 };
    case "mac-x64.dmg":
      return { platform: "mac", feedEligible: false, priority: 40 };

    // Windows: setup.exe preferred over portable .zip in latest.yml.
    case "win-x64-setup.exe":
      return { platform: "win", feedEligible: true, priority: 10 };
    case "win-arm64-setup.exe":
      return { platform: "win", feedEligible: true, priority: 15 };
    case "win-x64.zip":
      return { platform: "win", feedEligible: true, priority: 20 };
    case "win-arm64.zip":
      return { platform: "win", feedEligible: true, priority: 25 };

    // Linux: AppImage preferred over .tar.zst, then .tar.gz fallback.
    case "linux-x86_64.AppImage":
      return { platform: "linux", feedEligible: true, priority: 10 };
    case "linux-x86_64.tar.zst":
      return { platform: "linux", feedEligible: true, priority: 20 };
    case "linux-x86_64.tar.gz":
      return { platform: "linux", feedEligible: true, priority: 30 };
    case "linux-arm64.AppImage":
      return { platform: "linux", feedEligible: true, priority: 40 };
    case "linux-arm64.tar.zst":
      return { platform: "linux", feedEligible: true, priority: 50 };
    case "linux-arm64.tar.gz":
      return { platform: "linux", feedEligible: true, priority: 60 };

    default:
      return null;
  }
}

/**
 * Computes exact byte size, standard base64 SHA-512 (64 bytes -> 88 base64 chars),
 * and lowercase hex SHA-256 for an artifact file.
 * @param {string} filePath
 * @returns {{ size: number, sha512Base64: string, sha256Hex: string }}
 */
export function computeArtifactHashes(filePath) {
  const bytes = readFileSync(filePath);
  if (bytes.length === 0) {
    throw new Error(`Refusing empty (0-byte) artifact: ${basename(filePath)}`);
  }
  if (bytes.length > MAX_UPDATE_PAYLOAD_BYTES) {
    throw new Error(
      `Artifact ${basename(filePath)} (${bytes.length} bytes) exceeds MAX_UPDATE_PAYLOAD_BYTES (${MAX_UPDATE_PAYLOAD_BYTES})`,
    );
  }
  const sha512Base64 = createHash("sha512").update(bytes).digest("base64");
  const sha256Hex = createHash("sha256").update(bytes).digest("hex");
  return {
    size: bytes.length,
    sha512Base64,
    sha256Hex,
  };
}

/**
 * Renders block-style `electron-updater` YAML compatible with `rune-update`'s
 * `ElectronYamlFeed` (`parse_electron_yaml`).
 * @param {{ version: string, files: FeedFileEntry[], releaseDate: string }} params
 * @returns {string}
 */
export function renderElectronYaml({ version, files, releaseDate }) {
  if (!isStableSemver(version)) {
    throw new Error(
      `Refusing non-stable version in update manifest: ${version}`,
    );
  }
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error("Update manifest must contain at least one file entry");
  }
  if (files.length > MAX_FILES_ENTRIES) {
    throw new Error(
      `Update manifest exceeds maximum ${MAX_FILES_ENTRIES} files entries`,
    );
  }
  if (typeof releaseDate !== "string" || !ISO_UTC_DATE_RE.test(releaseDate)) {
    throw new Error(
      `Invalid releaseDate '${releaseDate}' (expected ISO-8601 UTC timestamp)`,
    );
  }

  const lines = [`version: ${version}`, "files:"];
  for (const entry of files) {
    if (
      typeof entry.url !== "string" ||
      entry.url.length === 0 ||
      // biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control bytes
      /[\x00-\x1f\x7f\s&*!{['"]/.test(entry.url) ||
      entry.url.includes("..")
    ) {
      throw new Error(`Unsafe file url in update manifest: ${entry.url}`);
    }
    const decoded = Buffer.from(entry.sha512, "base64");
    if (
      decoded.length !== 64 ||
      decoded.toString("base64") !== entry.sha512.trim()
    ) {
      throw new Error(`Invalid standard base64 SHA-512 for ${entry.url}`);
    }
    if (
      !Number.isSafeInteger(entry.size) ||
      entry.size <= 0 ||
      entry.size > MAX_UPDATE_PAYLOAD_BYTES
    ) {
      throw new Error(`Invalid byte size for ${entry.url}: ${entry.size}`);
    }
    lines.push(`  - url: ${entry.url}`);
    lines.push(`    sha512: ${entry.sha512}`);
    lines.push(`    size: ${entry.size}`);
  }

  const primary = files[0];
  if (!primary) {
    throw new Error("Update manifest must contain at least one file entry");
  }
  lines.push(`path: ${primary.url}`);
  lines.push(`sha512: ${primary.sha512}`);
  lines.push(`releaseDate: '${releaseDate}'`);

  const yaml = `${lines.join("\n")}\n`;
  if (Buffer.byteLength(yaml, "utf8") > MAX_MANIFEST_BYTES) {
    throw new Error(
      `Rendered YAML exceeds ${MAX_MANIFEST_BYTES} byte manifest limit`,
    );
  }
  // Self-verify against the strict rune-update YAML subset rules before returning.
  parseElectronYaml(yaml);
  return yaml;
}

/**
 * Strictly parses block-style `electron-updater` YAML following the exact rules of
 * `rune-update/src/feed/electron_yaml.rs` (`parse_electron_yaml`).
 * @param {string} input
 * @returns {ParsedElectronYaml}
 */
export function parseElectronYaml(input) {
  if (typeof input !== "string") {
    throw new Error("electron YAML input must be a string");
  }
  if (Buffer.byteLength(input, "utf8") > MAX_MANIFEST_BYTES) {
    throw new Error(`electron YAML exceeds ${MAX_MANIFEST_BYTES} byte limit`);
  }

  /** @param {string} token */
  const rejectYamlFeatures = (token) => {
    const t = token.trim();
    if (t.length === 0) return;
    const quoted =
      (t.startsWith("'") && t.endsWith("'") && t.length >= 2) ||
      (t.startsWith('"') && t.endsWith('"') && t.length >= 2);
    if (quoted) return;
    if (t.startsWith("&") || t.includes(" &")) {
      throw new Error("YAML anchors ('&') are forbidden");
    }
    if (t.startsWith("*") || t.includes(" *")) {
      throw new Error("YAML aliases ('*') are forbidden");
    }
    if (t.startsWith("!") || t.includes(" !!")) {
      throw new Error("YAML custom tags ('!') are forbidden");
    }
    if (t.startsWith("{") || t.startsWith("[")) {
      throw new Error("YAML flow collections ('{' / '[') are forbidden");
    }
  };

  /** @param {string} raw */
  const unquote = (raw) => {
    const t = raw.trim();
    rejectYamlFeatures(t);
    if (t.startsWith("'") && t.endsWith("'") && t.length >= 2) {
      return t.slice(1, -1).replaceAll("''", "'");
    }
    if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
      return t.slice(1, -1);
    }
    return t;
  };

  /**
   * @param {string} line
   * @returns {[string, string]}
   */
  const splitKv = (line) => {
    const idx = line.indexOf(":");
    if (idx === -1) {
      throw new Error(`malformed YAML line (missing ':'): ${line}`);
    }
    const key = line.slice(0, idx).trim();
    if (key === "<<") {
      throw new Error("YAML merge keys ('<<:') are forbidden");
    }
    rejectYamlFeatures(key);
    const val = line.slice(idx + 1).trim();
    rejectYamlFeatures(val);
    return [key, val];
  };

  /** @type {{ version: string, files: Array<{ url: string, sha512: string, size: number | undefined }>, path: string | undefined, sha512: string | undefined, releaseDate: string | undefined }} */
  const out = {
    version: "",
    files: [],
    path: undefined,
    sha512: undefined,
    releaseDate: undefined,
  };

  let inFiles = false;
  /** @type {{ url: string, sha512: string, size: number | undefined } | null} */
  let currentFile = null;

  /** @param {{ url: string, sha512: string, size: number | undefined }} entry */
  const pushFile = (entry) => {
    if (out.files.length >= MAX_FILES_ENTRIES) {
      throw new Error(
        `electron YAML exceeds maximum ${MAX_FILES_ENTRIES} files entries`,
      );
    }
    out.files.push(entry);
  };

  for (const rawLine of input.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    // biome-ignore lint/suspicious/noControlCharactersInRegex: reject ASCII control bytes
    if (/[\x00-\x08\x0b-\x1f]/.test(line)) {
      throw new Error("electron YAML contains control bytes");
    }
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const indent = line.length - line.trimStart().length;

    if (inFiles && indent === 0 && !trimmed.startsWith("-")) {
      if (currentFile) {
        pushFile(currentFile);
        currentFile = null;
      }
      inFiles = false;
    }

    if (inFiles) {
      if (trimmed.startsWith("-")) {
        if (currentFile) {
          pushFile(currentFile);
        }
        currentFile = { url: "", sha512: "", size: undefined };
        const rest = trimmed.slice(1).trim();
        if (rest.length > 0) {
          const [k, v] = splitKv(rest);
          if (k === "url") currentFile.url = unquote(v);
          else if (k === "sha512") currentFile.sha512 = unquote(v);
          else if (k === "size") currentFile.size = Number.parseInt(v, 10);
        }
      } else {
        if (!currentFile) {
          throw new Error("unexpected key inside files list");
        }
        const [k, v] = splitKv(trimmed);
        if (k === "url") currentFile.url = unquote(v);
        else if (k === "sha512") currentFile.sha512 = unquote(v);
        else if (k === "size") currentFile.size = Number.parseInt(v, 10);
      }
      continue;
    }

    if (indent !== 0) {
      throw new Error("unexpected indentation in electron YAML");
    }
    const [key, val] = splitKv(trimmed);
    switch (key) {
      case "version":
        out.version = unquote(val);
        break;
      case "path":
        out.path = unquote(val);
        break;
      case "sha512":
        out.sha512 = unquote(val);
        break;
      case "releaseDate":
        out.releaseDate = unquote(val);
        break;
      case "files":
        if (val.length > 0) {
          throw new Error("inline files value is not supported");
        }
        inFiles = true;
        break;
      default:
        break;
    }
  }

  if (currentFile) {
    pushFile(currentFile);
  }
  if (!out.version) {
    throw new Error("electron YAML missing version");
  }
  /** @type {FeedFileEntry[]} */
  const validatedFiles = [];
  for (const entry of out.files) {
    if (!entry.url) throw new Error("electron YAML file entry missing url");
    const decoded = Buffer.from(entry.sha512, "base64");
    if (
      decoded.length !== 64 ||
      decoded.toString("base64") !== entry.sha512.trim()
    ) {
      throw new Error(`electron YAML invalid sha512 for ${entry.url}`);
    }
    if (
      typeof entry.size !== "number" ||
      !Number.isSafeInteger(entry.size) ||
      entry.size <= 0
    ) {
      throw new Error(`electron YAML invalid size for ${entry.url}`);
    }
    validatedFiles.push({
      url: entry.url,
      sha512: entry.sha512,
      size: entry.size,
    });
  }
  return {
    version: out.version,
    files: validatedFiles,
    path: out.path,
    sha512: out.sha512,
    releaseDate: out.releaseDate,
  };
}

/**
 * Verifies an optional `<artifact>.sha256` sidecar file if it exists alongside the artifact.
 * @param {string} filePath
 * @param {string} filename
 * @param {string} actualSha256
 */
function verifyOptionalSha256Sidecar(filePath, filename, actualSha256) {
  const sidecarPath = `${filePath}.sha256`;
  let sidecar;
  try {
    sidecar = readFileSync(sidecarPath, "utf8");
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      err.code === "ENOENT"
    ) {
      return;
    }
    throw err;
  }
  const line = sidecar.trim();
  const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
  if (!match?.[1] || !SHA256_HEX_RE.test(match[1])) {
    throw new Error(`Malformed SHA-256 sidecar for ${filename}`);
  }
  if (match[2] !== filename) {
    throw new Error(
      `SHA-256 sidecar filename mismatch for ${filename}: got '${match[2]}'`,
    );
  }
  if (match[1] !== actualSha256) {
    throw new Error(
      `SHA-256 sidecar digest mismatch for ${filename}: expected ${match[1]}, actual ${actualSha256}`,
    );
  }
}

/**
 * Scans `artifactsDir`, hashes and verifies every matching Rune desktop artifact,
 * writes platform `latest*.yml` manifests and `SHA256SUMS.txt` into `outDir`.
 * @param {GenerateFeedsOptions} options
 */
export function generateUpdateFeeds({
  version,
  tag,
  artifactsDir,
  outDir,
  releaseDate = new Date().toISOString(),
  baseUrl = "",
  requirePlatforms = [],
}) {
  let resolvedVersion = version ?? "";
  if (tag) {
    const tagVersion = parseVersionFromTag(tag);
    if (resolvedVersion && resolvedVersion !== tagVersion) {
      throw new Error(
        `Version '${resolvedVersion}' conflicts with tag '${tag}' (resolved '${tagVersion}')`,
      );
    }
    resolvedVersion = tagVersion;
  }
  if (!isStableSemver(resolvedVersion)) {
    throw new Error(
      `Invalid stable semver version '${resolvedVersion}' (expected X.Y.Z with no prerelease suffix)`,
    );
  }
  if (typeof releaseDate !== "string" || !ISO_UTC_DATE_RE.test(releaseDate)) {
    throw new Error(
      `Invalid releaseDate '${releaseDate}' (expected ISO-8601 UTC timestamp)`,
    );
  }
  const normalizedBaseUrl = validateBaseUrl(baseUrl);
  const absArtifactsDir = realpathSync(resolve(artifactsDir));
  const absOutDir = resolve(outDir);
  mkdirSync(absOutDir, { recursive: true });

  const entries = readdirSync(absArtifactsDir).sort();
  /** @type {Record<PlatformKey, StagedFeedEntry[]>} */
  const platformBuckets = {
    mac: [],
    win: [],
    linux: [],
  };
  /** @type {Map<string, string>} */
  const checksumMap = new Map();

  for (const name of entries) {
    // Skip sidecars, generated manifests, and directories (such as .app or .AppDir staging trees).
    if (
      name.endsWith(".sha256") ||
      name.endsWith(".blockmap") ||
      name === "SHA256SUMS.txt" ||
      name === "latest-mac.yml" ||
      name === "latest.yml" ||
      name === "latest-linux.yml"
    ) {
      continue;
    }

    const fullPath = join(absArtifactsDir, name);
    const stat = lstatSync(fullPath);
    if (stat.isDirectory()) {
      continue;
    }
    if (stat.isSymbolicLink()) {
      const targetReal = realpathSync(fullPath);
      if (
        targetReal !== absArtifactsDir &&
        !targetReal.startsWith(`${absArtifactsDir}/`)
      ) {
        throw new Error(
          `Refusing symlink artifact escaping artifacts directory: ${name}`,
        );
      }
    }
    if (!isSafeFilename(name)) {
      throw new Error(`Unsafe filename in artifacts directory: ${name}`);
    }

    const classified = classifyArtifact(name, resolvedVersion);
    if (!classified) {
      continue;
    }

    const hashes = computeArtifactHashes(fullPath);
    verifyOptionalSha256Sidecar(fullPath, name, hashes.sha256Hex);
    checksumMap.set(name, hashes.sha256Hex);

    if (classified.feedEligible) {
      platformBuckets[classified.platform].push({
        name,
        url: normalizedBaseUrl ? `${normalizedBaseUrl}/${name}` : name,
        sha512: hashes.sha512Base64,
        sha256: hashes.sha256Hex,
        size: hashes.size,
        priority: classified.priority,
      });
    }
  }

  for (const reqPlatform of requirePlatforms) {
    if (
      reqPlatform !== "mac" &&
      reqPlatform !== "win" &&
      reqPlatform !== "linux"
    ) {
      throw new Error(
        `Unknown required platform '${reqPlatform}' (expected mac, win, or linux)`,
      );
    }
    if (platformBuckets[reqPlatform].length === 0) {
      throw new Error(
        `No feed-eligible artifacts found for required platform '${reqPlatform}' (version ${resolvedVersion})`,
      );
    }
  }

  /** @type {Record<string, GeneratedFeedInfo>} */
  const generatedFeeds = {};
  /** @type {PlatformKey[]} */
  const platforms = ["mac", "win", "linux"];
  for (const platform of platforms) {
    const feedFile = PLATFORM_FEEDS[platform];
    const items = platformBuckets[platform];
    if (items.length === 0) {
      continue;
    }
    items.sort(
      (a, b) => a.priority - b.priority || a.name.localeCompare(b.name),
    );
    const yaml = renderElectronYaml({
      version: resolvedVersion,
      files: items.map(({ url, sha512, size }) => ({ url, sha512, size })),
      releaseDate,
    });
    const dest = join(absOutDir, feedFile);
    writeFileSync(dest, yaml, "utf8");
    const feedSha256 = createHash("sha256").update(yaml, "utf8").digest("hex");
    checksumMap.set(feedFile, feedSha256);
    generatedFeeds[feedFile] = {
      path: dest,
      sha256: feedSha256,
      entries: items.length,
    };
  }

  if (Object.keys(generatedFeeds).length === 0) {
    throw new Error(
      `No matching Open-Artifacts-${resolvedVersion}-* release artifacts found in ${absArtifactsDir}`,
    );
  }

  const checksumLines = [...checksumMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, digest]) => `${digest}  ${name}`);
  const checksumsBody = `${checksumLines.join("\n")}\n`;
  const checksumsPath = join(absOutDir, "SHA256SUMS.txt");
  writeFileSync(checksumsPath, checksumsBody, "utf8");

  return {
    version: resolvedVersion,
    releaseDate,
    feeds: generatedFeeds,
    checksumsPath,
    checksumCount: checksumLines.length,
  };
}

/**
 * @param {string[]} argv
 * @returns {GenerateFeedsOptions}
 */
function parseCliArgs(argv) {
  /** @type {GenerateFeedsOptions} */
  const opts = {
    version: "",
    tag: "",
    artifactsDir: "",
    outDir: "",
    releaseDate: undefined,
    baseUrl: "",
    requirePlatforms: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Option ${arg} requires a value`);
      }
      i += 1;
      return argv[i] ?? "";
    };
    switch (arg) {
      case "--version":
        opts.version = next();
        break;
      case "--tag":
        opts.tag = next();
        break;
      case "--artifacts-dir":
        opts.artifactsDir = next();
        break;
      case "--out-dir":
        opts.outDir = next();
        break;
      case "--release-date":
        opts.releaseDate = next();
        break;
      case "--base-url":
        opts.baseUrl = next();
        break;
      case "--require-platforms":
        opts.requirePlatforms = next()
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      case "-h":
      case "--help":
        console.log(
          [
            "Usage: generate-update-feed.mjs [options]",
            "  --version <X.Y.Z>                Stable semver version",
            "  --tag <vX.Y.Z[-rune]>            Release tag to derive version from",
            "  --artifacts-dir <dir>            Directory containing packaged release artifacts",
            "  --out-dir <dir>                  Directory to write latest*.yml & SHA256SUMS.txt",
            "  --release-date <ISO-8601 UTC>    Override releaseDate timestamp (for reproducibility)",
            "  --base-url <https://...>         Optional HTTPS URL prefix for feed asset URLs",
            "  --require-platforms <mac,win,linux> Fail if any listed platform has no artifacts",
          ].join("\n"),
        );
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }
  if (!opts.artifactsDir) {
    throw new Error("--artifacts-dir is required");
  }
  if (!opts.outDir) {
    opts.outDir = opts.artifactsDir;
  }
  return opts;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const result = generateUpdateFeeds(opts);
    const feedNames = Object.keys(result.feeds).sort().join(", ");
    console.log(
      `Generated update feeds (${feedNames}) and SHA256SUMS.txt (${result.checksumCount} files) for version ${result.version}`,
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`error: ${message}`);
    process.exit(1);
  }
}
