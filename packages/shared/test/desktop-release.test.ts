import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  desktopRelease,
  parseDesktopRelease,
  resetDesktopReleaseCache,
} from "../src/desktop-release.js";
import { REPO_URL } from "../src/meta.js";

const releases = `${REPO_URL}/releases`;
const asset = (suffix: string, version = "1.2.3") => {
  const name = `Open-Artifacts-${version}-${suffix}`;
  return {
    name,
    state: "uploaded",
    size: 12345,
    digest: `sha256:${"a".repeat(64)}`,
    browser_download_url: `${releases}/download/desktop-stable/${name}`,
  };
};

const arm = asset("mac-arm64.dmg");
const intel = asset("mac-x64.dmg");
const windows = asset("win-x64-setup.exe");

const baseRelease = {
  draft: false,
  prerelease: false,
  tag_name: "desktop-stable",
  assets: [arm, intel, windows],
};

function getEnv(): Record<string, string | undefined> {
  return (
    (globalThis as { process?: { env?: Record<string, string | undefined> } })
      .process?.env ?? {}
  );
}

describe("desktopRelease", () => {
  let savedGithubToken: string | undefined;
  let savedGhToken: string | undefined;

  beforeEach(() => {
    const env = getEnv();
    savedGithubToken = env.GITHUB_TOKEN;
    savedGhToken = env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    delete env.GH_TOKEN;
    resetDesktopReleaseCache();
  });

  afterEach(() => {
    const env = getEnv();
    if (savedGithubToken === undefined) delete env.GITHUB_TOKEN;
    else env.GITHUB_TOKEN = savedGithubToken;
    if (savedGhToken === undefined) delete env.GH_TOKEN;
    else env.GH_TOKEN = savedGhToken;
    resetDesktopReleaseCache();
  });

  it("sends Authorization Bearer header when GITHUB_TOKEN or GH_TOKEN is set", async () => {
    const env = getEnv();
    env.GITHUB_TOKEN = "ghp_github_token";
    const req1 = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json(baseRelease));
    await desktopRelease(req1);
    expect(req1).toHaveBeenCalledWith(
      expect.stringContaining("/releases/tags/desktop-stable"),
      expect.objectContaining({
        headers: { Authorization: "Bearer ghp_github_token" },
      }),
    );

    delete env.GITHUB_TOKEN;
    env.GH_TOKEN = "ghp_gh_token";
    const req2 = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json(baseRelease));
    await desktopRelease(req2);
    expect(req2).toHaveBeenCalledWith(
      expect.stringContaining("/releases/tags/desktop-stable"),
      expect.objectContaining({
        headers: { Authorization: "Bearer ghp_gh_token" },
      }),
    );

    delete env.GH_TOKEN;
    const req3 = vi
      .fn<typeof fetch>()
      .mockResolvedValue(Response.json(baseRelease));
    await desktopRelease(req3);
    const init = req3.mock.calls[0]?.[1];
    expect(init?.headers).toBeUndefined();
  });

  it("memoizes the fetch promise across multiple calls and resets cleanly", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json(baseRelease));

    const [a, b, c] = await Promise.all([
      desktopRelease(request),
      desktopRelease(request),
      desktopRelease(request),
    ]);
    const d = await desktopRelease(request);

    expect(request).toHaveBeenCalledTimes(1);
    expect(a?.version).toBe("1.2.3");
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(d).toBe(a);

    resetDesktopReleaseCache();
    await desktopRelease(request);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("returns available verified platforms even when Windows is absent", () => {
    const macOnly = parseDesktopRelease({
      ...baseRelease,
      assets: [arm, intel],
    });
    expect(macOnly).not.toBeNull();
    expect(macOnly?.version).toBe("1.2.3");
    expect(macOnly?.downloads.get("mac-arm64")).toEqual({
      url: arm.browser_download_url,
      sha256: arm.digest.slice(7),
    });
    expect(macOnly?.downloads.get("mac-x64")).toEqual({
      url: intel.browser_download_url,
      sha256: intel.digest.slice(7),
    });
    expect(macOnly?.downloads.has("win-x64")).toBe(false);

    const armOnly = parseDesktopRelease({
      ...baseRelease,
      assets: [arm],
    });
    expect(armOnly?.downloads.size).toBe(1);
    expect(armOnly?.downloads.has("mac-arm64")).toBe(true);
  });

  it("still rejects releases with no verified installers or pre-release installer names", () => {
    expect(
      parseDesktopRelease({
        ...baseRelease,
        assets: [asset("win-x64.zip")],
      }),
    ).toBeNull();
    expect(
      parseDesktopRelease({
        ...baseRelease,
        assets: [arm, intel, asset("win-x64-setup.exe", "1.2.3-rc.1")],
      }),
    ).toBeNull();
  });
});
