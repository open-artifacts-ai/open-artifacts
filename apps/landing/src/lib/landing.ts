import { desktopRelease, type InstallerId } from "./desktop-release";

export const signup =
  import.meta.env.HOSTED_SIGNUP_URL?.trim() ||
  "https://signup.open-artifacts.app/";

export type LandingDownloads = Partial<Record<InstallerId, string>>;
type DesktopRelease = Awaited<ReturnType<typeof desktopRelease>>;

// desktop-stable requires Mac signing and notarization. Windows signing is
// optional, so only promote an EXE whose verified digest is pinned at build.
export function signedDesktopRelease(
  release: DesktopRelease,
  signedWindowsSha256?: string,
) {
  if (!release) return null;
  const downloads = new Map(release.downloads);
  if (downloads.get("win-x64")?.sha256 !== signedWindowsSha256)
    downloads.delete("win-x64");
  return downloads.size > 0 ? { ...release, downloads } : null;
}

function buildGithubToken(): string | undefined {
  if (typeof process === "undefined") return undefined;
  const token =
    process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  return token || undefined;
}

let cachedRelease:
  | { request: typeof fetch; promise: Promise<DesktopRelease> }
  | undefined;

export function resetLandingReleaseCache() {
  cachedRelease = undefined;
}

export function fetchLandingDesktopRelease(
  request: typeof fetch = fetch,
): Promise<DesktopRelease> {
  if (cachedRelease && cachedRelease.request === request)
    return cachedRelease.promise;
  const promise = desktopRelease(request, { token: buildGithubToken() }).then(
    (release) => {
      if (!release && cachedRelease?.promise === promise)
        cachedRelease = undefined;
      return release;
    },
  );
  cachedRelease = { request, promise };
  return promise;
}

export async function landingRelease(
  request: typeof fetch = fetch,
  signedWindowsSha256 = import.meta.env.SIGNED_WINDOWS_INSTALLER_SHA256,
) {
  return signedDesktopRelease(
    await fetchLandingDesktopRelease(request),
    signedWindowsSha256,
  );
}

export async function landingDownloads(): Promise<LandingDownloads> {
  const links: LandingDownloads = {};
  const release = await landingRelease();
  for (const [id, file] of release?.downloads ?? []) links[id] = file.url;
  return links;
}
