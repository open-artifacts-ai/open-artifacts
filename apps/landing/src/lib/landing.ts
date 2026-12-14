import { desktopRelease, type InstallerId } from "./desktop-release";

export const signup =
  import.meta.env.HOSTED_SIGNUP_URL?.trim() ||
  "https://signup.open-artifacts.app/";

export type LandingDownloads = Partial<Record<InstallerId, string>>;

// desktop-stable requires Mac signing and notarization. Windows signing is
// optional, so only promote an EXE whose verified digest is pinned at build.
export function signedDownloads(
  release: Awaited<ReturnType<typeof desktopRelease>>,
  signedWindowsSha256?: string,
): LandingDownloads {
  const links: LandingDownloads = {};
  for (const [id, file] of release?.downloads ?? []) {
    if (id !== "win-x64" || file.sha256 === signedWindowsSha256)
      links[id] = file.url;
  }
  return links;
}

export async function landingDownloads() {
  return signedDownloads(
    await desktopRelease(),
    import.meta.env.SIGNED_WINDOWS_INSTALLER_SHA256,
  );
}
