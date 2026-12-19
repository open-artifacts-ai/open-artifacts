import { REPO_URL } from "./meta.js";

// The site is static. P60 promotes signed builds to this channel before
// rebuilding the site. The repository's latest release is usually the server.
const tag = "desktop-stable";
const releases = `${REPO_URL}/releases`;
const api = `https://api.github.com/repos${new URL(REPO_URL).pathname}/releases/tags/${tag}`;

export const installers = [
  {
    id: "mac-arm64",
    label: "macOS (Apple Silicon)",
    description: "M1, M2, M3, and M4 Macs · macOS 13+",
    action: "Download .dmg (arm64)",
    suffix: "mac-arm64.dmg",
  },
  {
    id: "mac-x64",
    label: "macOS (Intel)",
    description: "Intel-based Macs · macOS 13+",
    action: "Download .dmg (x64)",
    suffix: "mac-x64.dmg",
  },
  {
    id: "win-x64",
    label: "Windows 11",
    description: "Per-user installer (no admin prompt) · Windows 10/11 x64",
    action: "Download Setup .exe",
    suffix: "win-x64-setup.exe",
  },
] as const;

export type InstallerId = (typeof installers)[number]["id"];

export function parseDesktopRelease(data: unknown) {
  if (
    !data ||
    typeof data !== "object" ||
    !("tag_name" in data && data.tag_name === tag) ||
    !("draft" in data && data.draft === false) ||
    !("prerelease" in data && data.prerelease === false) ||
    !("assets" in data && Array.isArray(data.assets))
  )
    return null;

  // Match the verified mac packager filenames and the per-user NSIS installer.
  // Ignore zip archives and checksums, reject ambiguous or pre-release
  // installers, and keep partial-platform promotions (e.g. macOS-only).
  const downloads = new Map<InstallerId, { url: string; sha256: string }>();
  let version: string | undefined;
  for (const asset of data.assets) {
    if (typeof asset?.name !== "string") continue;
    const target = installers.find(({ suffix }) =>
      asset.name.endsWith(`-${suffix}`),
    );
    if (!target) continue;
    const match =
      /^Open-Artifacts-((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))-(.+)$/.exec(
        asset.name,
      );
    if (
      !match ||
      match[2] !== target.suffix ||
      downloads.has(target.id) ||
      (version && version !== match[1]) ||
      asset.state !== "uploaded" ||
      !Number.isSafeInteger(asset.size) ||
      asset.size <= 0 ||
      typeof asset.digest !== "string" ||
      !/^sha256:[a-f0-9]{64}$/.test(asset.digest) ||
      asset.browser_download_url !== `${releases}/download/${tag}/${asset.name}`
    )
      return null;
    version = match[1];
    downloads.set(target.id, {
      url: asset.browser_download_url,
      sha256: asset.digest.slice(7),
    });
  }
  return version && downloads.size > 0
    ? { version, downloads, notes: `${releases}/tag/${tag}` }
    : null;
}

type DesktopReleaseResult = ReturnType<typeof parseDesktopRelease>;

function githubToken(): string | undefined {
  const env = (
    globalThis as { process?: { env?: Record<string, string | undefined> } }
  ).process?.env;
  const token = env?.GITHUB_TOKEN?.trim() || env?.GH_TOKEN?.trim();
  return token || undefined;
}

async function fetchDesktopRelease(
  request: typeof fetch,
): Promise<DesktopReleaseResult> {
  try {
    const token = githubToken();
    const response = await request(api, {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
    });
    if (response.ok) return parseDesktopRelease(await response.json());
  } catch {
    // An offline build must still produce a usable page without dead links.
  }
  return null;
}

let cached:
  | { request: typeof fetch; promise: Promise<DesktopReleaseResult> }
  | undefined;

export function resetDesktopReleaseCache() {
  cached = undefined;
}

export function desktopRelease(
  request: typeof fetch = fetch,
): Promise<DesktopReleaseResult> {
  if (cached && cached.request === request) return cached.promise;
  const promise = fetchDesktopRelease(request);
  cached = { request, promise };
  return promise;
}
