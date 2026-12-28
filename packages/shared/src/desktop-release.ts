import { REPO_URL } from "./meta.js";

// The site is static. The release workflow publishes each verified desktop
// build under an immutable vX.Y.Z-desktop[.N] tag (with make_latest=false so
// GitHub's /releases/latest stays on server releases).
export const DESKTOP_RELEASE_TAG_RE =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-desktop(?:\.([1-9]\d*))?$/;
export const DESKTOP_DOWNLOADS_ORIGIN = "https://downloads.open-artifacts.com";
export const DESKTOP_DOWNLOADS_PREFIX = `${DESKTOP_DOWNLOADS_ORIGIN}/desktop/`;
export const DESKTOP_R2_UPDATE_FEED_URL = DESKTOP_DOWNLOADS_PREFIX;
export const DESKTOP_UPDATE_FEED_URL = DESKTOP_R2_UPDATE_FEED_URL;
export const DESKTOP_ASSET_DOWNLOAD_PREFIXES = [
  DESKTOP_DOWNLOADS_PREFIX,
  `${REPO_URL}/releases/download/`,
] as const;
export const DESKTOP_UPDATE_MANIFESTS = {
  mac: "latest-mac.yml",
  win: "latest.yml",
} as const;

function hasUnsafeAssetFilenameChar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /[/\\?#%\s]/.test(s);
}

function isValidDesktopAssetFilename(filename: unknown): filename is string {
  return (
    typeof filename === "string" &&
    filename.length > 0 &&
    filename !== "." &&
    !filename.includes("..") &&
    !hasUnsafeAssetFilenameChar(filename)
  );
}

const releases = `${REPO_URL}/releases`;
const releasesApi = `https://api.github.com/repos${new URL(REPO_URL).pathname}/releases`;
const RELEASES_PER_PAGE = 100;
const MAX_RELEASE_PAGES = 10;
const SHA256_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

export function isDesktopReleaseTag(tag: unknown): tag is string {
  return typeof tag === "string" && DESKTOP_RELEASE_TAG_RE.test(tag);
}

export function desktopTagVersion(tag: string): string | null {
  const match = DESKTOP_RELEASE_TAG_RE.exec(tag);
  return match ? `${match[1]}.${match[2]}.${match[3]}` : null;
}

export function desktopTagAttempt(tag: string): number {
  const match = DESKTOP_RELEASE_TAG_RE.exec(tag);
  if (!match) return -1;
  return match[4] ? Number(match[4]) : 0;
}

function compareSemverCore(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Positive if `a` is newer than `b`, negative if older, 0 if equal. */
export function compareDesktopTags(a: string, b: string): number {
  const va = desktopTagVersion(a);
  const vb = desktopTagVersion(b);
  if (!va || !vb) return 0;
  const semverDiff = compareSemverCore(va, vb);
  if (semverDiff !== 0) return semverDiff;
  return desktopTagAttempt(a) - desktopTagAttempt(b);
}

export function desktopGitHubAssetDownloadUrl(
  tag: string,
  filename: string,
): string {
  if (!isDesktopReleaseTag(tag)) {
    throw new Error(`Invalid desktop release tag: ${String(tag)}`);
  }
  if (!isValidDesktopAssetFilename(filename)) {
    throw new Error(`Invalid desktop asset filename: ${String(filename)}`);
  }
  return `${releases}/download/${tag}/${filename}`;
}

export function desktopR2AssetDownloadUrl(
  tag: string,
  filename: string,
): string {
  if (!isDesktopReleaseTag(tag)) {
    throw new Error(`Invalid desktop release tag: ${String(tag)}`);
  }
  if (!isValidDesktopAssetFilename(filename)) {
    throw new Error(`Invalid desktop asset filename: ${String(filename)}`);
  }
  return `${DESKTOP_DOWNLOADS_PREFIX}${tag}/${filename}`;
}

export function desktopAssetDownloadUrl(tag: string, filename: string): string {
  return desktopR2AssetDownloadUrl(tag, filename);
}

export type ParsedDesktopAssetDownloadUrl = {
  prefix: (typeof DESKTOP_ASSET_DOWNLOAD_PREFIXES)[number];
  tag: string;
  filename: string;
};

export function parseDesktopAssetDownloadUrl(
  url: string,
): ParsedDesktopAssetDownloadUrl | null {
  if (typeof url !== "string") return null;
  const prefix = DESKTOP_ASSET_DOWNLOAD_PREFIXES.find((p) => url.startsWith(p));
  if (!prefix) return null;
  const rest = url.slice(prefix.length);
  if (
    rest.includes("?") ||
    rest.includes("#") ||
    rest.includes("\\") ||
    rest.includes("%")
  ) {
    return null;
  }
  const slash = rest.indexOf("/");
  if (slash <= 0 || rest.indexOf("/", slash + 1) !== -1) return null;
  const tag = rest.slice(0, slash);
  const filename = rest.slice(slash + 1);
  if (!isDesktopReleaseTag(tag) || !isValidDesktopAssetFilename(filename)) {
    return null;
  }
  return { prefix, tag, filename };
}

/**
 * Picks the next immutable v*-desktop[.N] tag for a desktop version without
 * ever reusing, updating, or deleting an existing tag.
 */
export function nextDesktopReleaseTag(
  version: string,
  existingTags: readonly string[],
): string {
  if (!/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(version)) {
    throw new Error(`Invalid desktop version: ${version}`);
  }
  const base = `v${version}-desktop`;
  let maxAttempt = -1;
  for (const raw of existingTags) {
    const tag = raw.trim().replace(/^refs\/tags\//, "");
    if (!isDesktopReleaseTag(tag) || desktopTagVersion(tag) !== version)
      continue;
    const attempt = desktopTagAttempt(tag);
    if (attempt > maxAttempt) maxAttempt = attempt;
  }
  return maxAttempt < 0 ? base : `${base}.${maxAttempt + 1}`;
}

export const installers = [
  {
    id: "mac-arm64",
    os: "mac",
    label: "macOS (Apple Silicon)",
    description: "M1, M2, M3, and M4 Macs · macOS 13+",
    action: "Download .dmg (arm64)",
    suffix: "mac-arm64.dmg",
  },
  {
    id: "mac-x64",
    os: "mac",
    label: "macOS (Intel)",
    description: "Intel-based Macs · macOS 13+",
    action: "Download .dmg (x64)",
    suffix: "mac-x64.dmg",
  },
  {
    id: "win-x64",
    os: "win",
    label: "Windows 11",
    description: "Per-user installer (no admin prompt) · Windows 10/11 x64",
    action: "Download Setup .exe",
    suffix: "win-x64-setup.exe",
  },
] as const;

export type InstallerId = (typeof installers)[number]["id"];
export type InstallerOs = (typeof installers)[number]["os"];

/** Whether an operating system's installer carries a verified signature. */
export type SigningStatus = "signed" | "unsigned";

/**
 * Per-operating-system signing status declared by the release workflow.
 * Releases published before the declaration existed carry no marker and parse
 * to an empty object: consumers treat a missing macOS status as signed (the
 * channel required notarization) and verify Windows against a pinned digest.
 */
export type DesktopSigning = Partial<Record<InstallerOs, SigningStatus>>;

const signingMarker = /<!--[ \t]*oa-desktop-signing:([^\n]*?)[ \t]*-->/g;

/**
 * The machine-readable line the release workflow writes into the
 * immutable v*-desktop release notes, for example
 * `<!-- oa-desktop-signing: mac=signed win=unsigned -->`.
 */
export function desktopSigningMarker(signing: Required<DesktopSigning>) {
  for (const os of ["mac", "win"] as const)
    if (signing[os] !== "signed" && signing[os] !== "unsigned")
      throw new Error(`Invalid ${os} signing status`);
  return `<!-- oa-desktop-signing: mac=${signing.mac} win=${signing.win} -->`;
}

/**
 * Reads the signing marker from the release notes. No marker is a legacy
 * release (`{}`). A malformed, duplicated or unknown declaration is `null` so
 * the release is never advertised with a guessed signing status.
 */
export function parseDesktopSigning(body: unknown): DesktopSigning | null {
  if (body === undefined || body === null || body === "") return {};
  if (typeof body !== "string") return null;
  const markers = [...body.matchAll(signingMarker)];
  if (markers.length === 0) return {};
  if (markers.length > 1) return null;
  const signing: DesktopSigning = {};
  for (const token of (markers[0]?.[1] ?? "").trim().split(/\s+/)) {
    const match = /^(mac|win)=(signed|unsigned)$/.exec(token);
    if (!match || (match[1] as InstallerOs) in signing) return null;
    signing[match[1] as InstallerOs] = match[2] as SigningStatus;
  }
  return Object.keys(signing).length > 0 ? signing : null;
}

export type DesktopUpdateManifestName =
  (typeof DESKTOP_UPDATE_MANIFESTS)[InstallerOs];

export type DesktopUpdateManifestAsset = {
  name: DesktopUpdateManifestName;
  url: string | null;
  browserDownloadUrl: string;
  size: number;
  sha256: string;
};

export type DesktopReleaseInfo = {
  version: string;
  tag: string;
  downloads: Map<InstallerId, { url: string; sha256: string }>;
  signing: DesktopSigning;
  notes: string;
  publishedAt: string | null;
  updateManifests: Partial<Record<InstallerOs, DesktopUpdateManifestAsset>>;
  updateFiles: Record<string, { size: number; sha256: string }>;
};

const UPDATE_FILE_SUFFIXES = [
  "mac-arm64.zip",
  "mac-x64.zip",
  "win-x64-setup.exe",
] as const;

const INSTALLER_NAME_RE =
  /^Open-Artifacts-((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))-(.+)$/;

function isVerifiedAsset(
  asset: Record<string, unknown>,
  tag: string,
): asset is Record<string, unknown> & {
  name: string;
  size: number;
  digest: string;
  browser_download_url: string;
} {
  return (
    typeof asset.name === "string" &&
    isValidDesktopAssetFilename(asset.name) &&
    asset.state === "uploaded" &&
    Number.isSafeInteger(asset.size) &&
    (asset.size as number) > 0 &&
    typeof asset.digest === "string" &&
    SHA256_DIGEST_RE.test(asset.digest) &&
    asset.browser_download_url ===
      desktopGitHubAssetDownloadUrl(tag, asset.name)
  );
}

export function parseDesktopRelease(data: unknown): DesktopReleaseInfo | null {
  if (
    !data ||
    typeof data !== "object" ||
    !("tag_name" in data && isDesktopReleaseTag(data.tag_name)) ||
    !("draft" in data && data.draft === false) ||
    !("prerelease" in data && data.prerelease === false) ||
    !("assets" in data && Array.isArray(data.assets))
  )
    return null;

  const tag = data.tag_name;
  const tagVersion = desktopTagVersion(tag);
  if (!tagVersion) return null;

  const signing = parseDesktopSigning("body" in data ? data.body : undefined);
  if (!signing) return null;

  const publishedAt =
    "published_at" in data && typeof data.published_at === "string"
      ? data.published_at
      : null;

  // Match the verified mac packager filenames and the per-user NSIS installer.
  // Ignore checksums, reject ambiguous or pre-release installers, keep
  // partial-platform releases (e.g. macOS-only), and verify optional signed
  // update manifests and update archive metadata.
  const downloads = new Map<InstallerId, { url: string; sha256: string }>();
  const updateManifests: Partial<
    Record<InstallerOs, DesktopUpdateManifestAsset>
  > = {};
  const updateFiles: Record<string, { size: number; sha256: string }> = {};
  let version: string | undefined;

  for (const asset of data.assets) {
    if (!asset || typeof asset !== "object" || typeof asset.name !== "string")
      continue;
    const rawAsset = asset as Record<string, unknown>;

    const manifestEntry = (
      Object.entries(DESKTOP_UPDATE_MANIFESTS) as [
        InstallerOs,
        DesktopUpdateManifestName,
      ][]
    ).find(([, name]) => name === asset.name);
    if (manifestEntry) {
      const [os, name] = manifestEntry;
      if (os in updateManifests || !isVerifiedAsset(rawAsset, tag)) return null;
      updateManifests[os] = {
        name,
        url:
          typeof rawAsset.url === "string" &&
          rawAsset.url.startsWith(`${releasesApi}/assets/`)
            ? rawAsset.url
            : null,
        browserDownloadUrl: rawAsset.browser_download_url,
        size: rawAsset.size,
        sha256: rawAsset.digest.slice(7),
      };
      continue;
    }

    const updateMatch = INSTALLER_NAME_RE.exec(asset.name);
    if (
      updateMatch &&
      UPDATE_FILE_SUFFIXES.includes(
        updateMatch[2] as (typeof UPDATE_FILE_SUFFIXES)[number],
      )
    ) {
      if (
        updateMatch[1] !== tagVersion ||
        asset.name in updateFiles ||
        !isVerifiedAsset(rawAsset, tag)
      )
        return null;
      updateFiles[asset.name] = {
        size: rawAsset.size,
        sha256: rawAsset.digest.slice(7),
      };
    }

    const target = installers.find(({ suffix }) =>
      asset.name.endsWith(`-${suffix}`),
    );
    if (!target) continue;
    const match = INSTALLER_NAME_RE.exec(asset.name);
    if (
      !match ||
      match[2] !== target.suffix ||
      match[1] !== tagVersion ||
      downloads.has(target.id) ||
      (version && version !== match[1]) ||
      !isVerifiedAsset(rawAsset, tag)
    )
      return null;
    version = match[1];
    downloads.set(target.id, {
      url: desktopR2AssetDownloadUrl(tag, rawAsset.name),
      sha256: rawAsset.digest.slice(7),
    });
  }
  return version && downloads.size > 0
    ? {
        version,
        tag,
        downloads,
        signing,
        notes: `${releases}/tag/${tag}`,
        publishedAt,
        updateManifests,
        updateFiles,
      }
    : null;
}

export type DesktopReleaseOptions = {
  token?: string;
};

function compareParsedReleases(
  a: DesktopReleaseInfo,
  b: DesktopReleaseInfo,
): number {
  const tagDiff = compareDesktopTags(b.tag, a.tag);
  if (tagDiff !== 0) return tagDiff;
  const timeA = a.publishedAt ? Date.parse(a.publishedAt) : 0;
  const timeB = b.publishedAt ? Date.parse(b.publishedAt) : 0;
  return (
    (Number.isFinite(timeB) ? timeB : 0) - (Number.isFinite(timeA) ? timeA : 0)
  );
}

export type DesktopReleaseResult =
  | { ok: true; release: DesktopReleaseInfo | null }
  | { ok: false };

export async function desktopReleaseResult(
  request: typeof fetch = fetch,
  options?: DesktopReleaseOptions,
): Promise<DesktopReleaseResult> {
  let token = options?.token?.trim() || undefined;
  const init = (authToken?: string): RequestInit => ({
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    ...(authToken ? { headers: { Authorization: `Bearer ${authToken}` } } : {}),
  });
  try {
    for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
      const url = `${releasesApi}?per_page=${RELEASES_PER_PAGE}&page=${page}`;
      let response = await request(url, init(token));
      if (response.status === 401 && token) {
        await response.body?.cancel();
        token = undefined;
        response = await request(url, init());
      }
      if (!response.ok) return { ok: false };
      const list: unknown = await response.json();
      if (!Array.isArray(list)) return { ok: false };
      const candidates = list
        .map((item) => parseDesktopRelease(item))
        .filter((item): item is DesktopReleaseInfo => item !== null);
      if (candidates.length > 0) {
        candidates.sort(compareParsedReleases);
        return { ok: true, release: candidates[0] ?? null };
      }
      if (list.length < RELEASES_PER_PAGE) return { ok: true, release: null };
    }
    return { ok: true, release: null };
  } catch {
    // An offline build must still produce a usable page without dead links.
    return { ok: false };
  }
}

export async function desktopRelease(
  request: typeof fetch = fetch,
  options?: DesktopReleaseOptions,
): Promise<DesktopReleaseInfo | null> {
  const result = await desktopReleaseResult(request, options);
  return result.ok ? result.release : null;
}
