import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  desktopAssetDownloadUrl,
  desktopRelease,
} from "@oa/shared/desktop-release";

const ALLOWED_MANIFEST_SUFFIXES = {
  mac: ["mac-arm64.zip", "mac-x64.zip"],
  win: ["win-x64-setup.exe"],
};

const SHA512_BASE64_RE = /^[A-Za-z0-9+/]{86}==$/;
const MAX_MANIFEST_BYTES = 64 * 1024;

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function rewriteManifest(rawText, os, release) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.version !== release.version
  )
    return null;
  if (!Array.isArray(parsed.files) || parsed.files.length === 0) return null;

  const allowed = ALLOWED_MANIFEST_SUFFIXES[os].map(
    (suffix) => `Open-Artifacts-${release.version}-${suffix}`,
  );
  const seen = new Set();
  const rewrittenFiles = [];
  for (const entry of parsed.files) {
    if (
      !entry ||
      typeof entry !== "object" ||
      typeof entry.url !== "string" ||
      !allowed.includes(entry.url) ||
      seen.has(entry.url) ||
      typeof entry.sha512 !== "string" ||
      !SHA512_BASE64_RE.test(entry.sha512) ||
      !Number.isSafeInteger(entry.size) ||
      entry.size <= 0
    ) {
      return null;
    }
    seen.add(entry.url);
    const verifiedFile = release.updateFiles?.[entry.url];
    if (!verifiedFile || verifiedFile.size !== entry.size) return null;
    rewrittenFiles.push({
      url: desktopAssetDownloadUrl(release.tag, entry.url),
      size: entry.size,
      sha512: entry.sha512,
    });
  }

  const first = parsed.files[0];
  if (parsed.path !== first.url || parsed.sha512 !== first.sha512) return null;

  return `${JSON.stringify(
    {
      version: release.version,
      files: rewrittenFiles,
      path: rewrittenFiles[0].url,
      sha512: rewrittenFiles[0].sha512,
    },
    null,
    2,
  )}\n`;
}

async function readBoundedBytes(response, maxBytes) {
  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    return bytes.length <= maxBytes ? bytes : null;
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
        await reader.cancel();
        return null;
      }
      chunks.push(Buffer.from(value));
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks, total);
}

async function downloadManifestBytes(asset, request, token) {
  if (
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0 ||
    asset.size > MAX_MANIFEST_BYTES
  )
    return null;
  // Primary: browser_download_url (follows GitHub's CDN redirect; never send Authorization).
  let response = await request(asset.browserDownloadUrl, {
    redirect: "follow",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok && token && asset.url) {
    await response.body?.cancel();
    response = await request(asset.url, {
      redirect: "follow",
      signal: AbortSignal.timeout(5000),
      headers: {
        Accept: "application/octet-stream",
        Authorization: `Bearer ${token}`,
      },
    });
  }
  if (!response.ok) return null;
  const bytes = await readBoundedBytes(response, MAX_MANIFEST_BYTES);
  if (
    !bytes ||
    bytes.length !== asset.size ||
    sha256Hex(bytes) !== asset.sha256
  )
    return null;
  return bytes.toString("utf8");
}

const SHARED_RELEASE_SLOT = Symbol.for("oa.landing.desktopRelease");

/**
 * Fetches, verifies, and rewrites signed auto-update manifests from the latest
 * immutable v*-desktop* release so legacy electron-updater clients reading
 * https://open-artifacts.com/desktop/ download immutable release assets from
 * Cloudflare R2 (https://downloads.open-artifacts.com/desktop/).
 * Unsigned, partial, or unpinned Windows builds fail closed and are omitted.
 *
 * @param {import("@oa/shared/desktop-release").DesktopReleaseInfo | null} release
 * @param {{ request?: typeof fetch, signedWindowsSha256?: string, token?: string }} [options]
 * @returns {Promise<Record<string, string>>}
 */
export async function buildDesktopUpdateFeeds(
  release,
  { request = fetch, signedWindowsSha256, token } = {},
) {
  /** @type {Record<string, string>} */
  const feeds = {};
  if (!release?.updateManifests) return feeds;
  const authToken = token?.trim() || undefined;

  for (const os of ["mac", "win"]) {
    const asset = release.updateManifests[os];
    if (!asset) continue;
    if (release.signing?.[os] !== "signed") continue;
    if (os === "win") {
      const winInstaller = release.downloads?.get("win-x64");
      if (!winInstaller || winInstaller.sha256 !== signedWindowsSha256)
        continue;
    }
    try {
      const raw = await downloadManifestBytes(asset, request, authToken);
      if (!raw) continue;
      const rewritten = rewriteManifest(raw, os, release);
      if (rewritten) feeds[asset.name] = rewritten;
    } catch {
      // Never fail a landing build on transient updater feed fetch errors.
    }
  }
  return feeds;
}

export async function emitDesktopUpdateFeeds(
  outDir,
  {
    request = fetch,
    signedWindowsSha256 = process.env.SIGNED_WINDOWS_INSTALLER_SHA256,
    token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim(),
  } = {},
) {
  const shared =
    request === fetch ? globalThis[SHARED_RELEASE_SLOT] : undefined;
  const release = shared
    ? await shared
    : await desktopRelease(request, { token });
  const feeds = await buildDesktopUpdateFeeds(release, {
    request,
    signedWindowsSha256,
    token,
  });
  const entries = Object.entries(feeds);
  if (entries.length === 0) return [];
  const dir = join(outDir, "desktop");
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of entries) {
    writeFileSync(join(dir, name), content, "utf8");
  }
  return entries.map(([name]) => `desktop/${name}`);
}
