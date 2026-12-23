import { REPO_URL } from "./meta.js";

// The site is static. The release workflow promotes verified builds to this
// channel (signed, or explicitly declared unsigned previews) before the site is
// rebuilt. The repository's latest release is usually the server.
const tag = "desktop-stable";
const releases = `${REPO_URL}/releases`;
const api = `https://api.github.com/repos${new URL(REPO_URL).pathname}/releases/tags/${tag}`;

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
 * desktop-stable release notes, for example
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

  const signing = parseDesktopSigning("body" in data ? data.body : undefined);
  if (!signing) return null;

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
    ? { version, downloads, signing, notes: `${releases}/tag/${tag}` }
    : null;
}

export type DesktopReleaseOptions = {
  token?: string;
};

export async function desktopRelease(
  request: typeof fetch = fetch,
  options?: DesktopReleaseOptions,
) {
  const token = options?.token?.trim() || undefined;
  const init = (authToken?: string): RequestInit => ({
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    ...(authToken ? { headers: { Authorization: `Bearer ${authToken}` } } : {}),
  });
  try {
    let response = await request(api, init(token));
    if (response.status === 401 && token) {
      await response.body?.cancel();
      response = await request(api, init());
    }
    if (response.ok) return parseDesktopRelease(await response.json());
  } catch {
    // An offline build must still produce a usable page without dead links.
  }
  return null;
}
