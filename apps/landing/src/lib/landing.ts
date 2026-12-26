import {
  type desktopRelease,
  desktopReleaseResult,
  type InstallerId,
  installers,
} from "./desktop-release";

export const signup =
  import.meta.env.HOSTED_SIGNUP_URL?.trim() ||
  "https://signup.open-artifacts.app/";

type DesktopRelease = Awaited<ReturnType<typeof desktopRelease>>;

/** One verified installer the landing site may offer. */
export type LandingInstaller = {
  url: string;
  sha256: string;
  /** False when the release declares this platform an unsigned preview. */
  signed: boolean;
};

/**
 * Where a landing button goes for each installer. Signed installers download
 * directly. Unsigned previews go to /download/ first, which carries the
 * checksum and first-open instructions.
 */
export type LandingDownloads = Partial<Record<InstallerId, string>>;

export const downloadPath = "/download/";

/**
 * Chooses what the landing site offers from the verified release. Signing is
 * decided per operating system from the release's own declaration:
 * - macOS: signed unless the release declares an unsigned preview. Releases
 *   from before the declaration existed required notarization.
 * - Windows: an unsigned preview is offered when declared. Otherwise the EXE
 *   is only promoted when its verified digest equals the pinned signed build.
 * Every installer here has already passed the SHA-256 and asset checks in
 * parseDesktopRelease.
 */
export function landingDesktopRelease(
  release: DesktopRelease,
  signedWindowsSha256?: string,
) {
  if (!release) return null;
  const downloads = new Map<InstallerId, LandingInstaller>();
  for (const { id, os } of installers) {
    const file = release.downloads.get(id);
    if (!file) continue;
    const declared = release.signing[os];
    if (declared === "unsigned") {
      downloads.set(id, { ...file, signed: false });
    } else if (os === "mac" || file.sha256 === signedWindowsSha256) {
      downloads.set(id, { ...file, signed: true });
    }
  }
  return downloads.size > 0
    ? { version: release.version, notes: release.notes, downloads }
    : null;
}

type LandingRelease = ReturnType<typeof landingDesktopRelease>;

export function downloadLinks(release: LandingRelease): LandingDownloads {
  const links: LandingDownloads = {};
  for (const [id, file] of release?.downloads ?? [])
    links[id] = file.signed ? file.url : `${downloadPath}?installer=${id}`;
  return links;
}

/** Direct release download URLs for every verified installer (signed or unsigned preview). */
export function directDownloadLinks(release: LandingRelease): LandingDownloads {
  const links: LandingDownloads = {};
  for (const [id, file] of release?.downloads ?? []) links[id] = file.url;
  return links;
}

/** Installers that need the unsigned first-open guidance before download. */
export function previewInstallers(release: LandingRelease): InstallerId[] {
  return [...(release?.downloads ?? [])]
    .filter(([, file]) => !file.signed)
    .map(([id]) => id);
}

function buildGithubToken(): string | undefined {
  if (typeof process === "undefined") return undefined;
  const token =
    process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  return token || undefined;
}

const SHARED_RELEASE_SLOT = Symbol.for("oa.landing.desktopRelease");

let cachedRelease:
  | { request: typeof fetch; promise: Promise<DesktopRelease> }
  | undefined;

export function resetLandingReleaseCache() {
  cachedRelease = undefined;
  delete (globalThis as Record<symbol, unknown>)[SHARED_RELEASE_SLOT];
}

export function fetchLandingDesktopRelease(
  request: typeof fetch = fetch,
): Promise<DesktopRelease> {
  if (cachedRelease && cachedRelease.request === request)
    return cachedRelease.promise;
  const promise = desktopReleaseResult(request, {
    token: buildGithubToken(),
  }).then((result) => {
    if (!result.ok && cachedRelease?.promise === promise) {
      cachedRelease = undefined;
      if (request === fetch) {
        delete (globalThis as Record<symbol, unknown>)[SHARED_RELEASE_SLOT];
      }
      return null;
    }
    return result.ok ? result.release : null;
  });
  cachedRelease = { request, promise };
  if (request === fetch) {
    (globalThis as Record<symbol, unknown>)[SHARED_RELEASE_SLOT] = promise;
  }
  return promise;
}

export async function landingRelease(
  request: typeof fetch = fetch,
  signedWindowsSha256 = import.meta.env.SIGNED_WINDOWS_INSTALLER_SHA256,
) {
  return landingDesktopRelease(
    await fetchLandingDesktopRelease(request),
    signedWindowsSha256,
  );
}

export async function landingDownloads(): Promise<LandingDownloads> {
  return downloadLinks(await landingRelease());
}

export async function landingDirectDownloads(): Promise<LandingDownloads> {
  return directDownloadLinks(await landingRelease());
}

export async function landingPreviewInstallers(): Promise<InstallerId[]> {
  return previewInstallers(await landingRelease());
}
