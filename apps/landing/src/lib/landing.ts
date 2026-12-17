import { desktopRelease, type InstallerId } from "./desktop-release";

export const signup =
  import.meta.env.HOSTED_SIGNUP_URL?.trim() ||
  "https://signup.open-artifacts.app/";

export type LandingDownloads = Partial<Record<InstallerId, string>>;

// desktop-stable requires Mac signing and notarization. Windows signing is
// optional, so only promote an EXE whose verified digest is pinned at build.
export function signedDesktopRelease(
  release: Awaited<ReturnType<typeof desktopRelease>>,
  signedWindowsSha256?: string,
) {
  if (!release) return null;
  const downloads = new Map(release.downloads);
  if (downloads.get("win-x64")?.sha256 !== signedWindowsSha256)
    downloads.delete("win-x64");
  return { ...release, downloads };
}

export async function landingRelease() {
  return signedDesktopRelease(
    await desktopRelease(),
    import.meta.env.SIGNED_WINDOWS_INSTALLER_SHA256,
  );
}

export async function landingDownloads(): Promise<LandingDownloads> {
  const links: LandingDownloads = {};
  const release = await landingRelease();
  for (const [id, file] of release?.downloads ?? []) links[id] = file.url;
  return links;
}
