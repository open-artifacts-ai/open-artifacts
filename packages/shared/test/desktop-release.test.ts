import { describe, expect, it, vi } from "vitest";
import {
  compareDesktopTags,
  DESKTOP_ASSET_DOWNLOAD_PREFIXES,
  DESKTOP_DOWNLOADS_ORIGIN,
  DESKTOP_DOWNLOADS_PREFIX,
  DESKTOP_R2_UPDATE_FEED_URL,
  DESKTOP_UPDATE_FEED_URL,
  desktopAssetDownloadUrl,
  desktopGitHubAssetDownloadUrl,
  desktopR2AssetDownloadUrl,
  desktopRelease,
  desktopReleaseResult,
  desktopSigningMarker,
  desktopTagAttempt,
  desktopTagVersion,
  isDesktopReleaseTag,
  nextDesktopReleaseTag,
  parseDesktopAssetDownloadUrl,
  parseDesktopRelease,
  parseDesktopSigning,
} from "../src/desktop-release.js";
import { REPO_URL } from "../src/meta.js";

const releases = `${REPO_URL}/releases`;
const DEFAULT_TAG = "v1.2.3-desktop";
const asset = (suffix: string, version = "1.2.3", tag = DEFAULT_TAG) => {
  const name = `Open-Artifacts-${version}-${suffix}`;
  return {
    name,
    state: "uploaded",
    size: 12345,
    digest: `sha256:${"a".repeat(64)}`,
    browser_download_url: `${releases}/download/${tag}/${name}`,
  };
};

const arm = asset("mac-arm64.dmg");
const intel = asset("mac-x64.dmg");
const windows = asset("win-x64-setup.exe");

const baseRelease = {
  draft: false,
  prerelease: false,
  tag_name: DEFAULT_TAG,
  published_at: "2026-12-25T00:00:00Z",
  assets: [arm, intel, windows],
};

function getEnv(): Record<string, string | undefined> {
  return (
    (globalThis as { process?: { env?: Record<string, string | undefined> } })
      .process?.env ?? {}
  );
}

describe("immutable v*-desktop tags", () => {
  it("validates, parses, compares, and increments immutable v*-desktop tags", () => {
    expect(isDesktopReleaseTag("v0.648.0-desktop")).toBe(true);
    expect(isDesktopReleaseTag("v0.648.0-desktop.1")).toBe(true);
    expect(isDesktopReleaseTag("v1.2.3-desktop.12")).toBe(true);
    for (const bad of [
      "desktop-stable",
      "desktop-canary",
      "v0.648.0",
      "v0.648.0-rc.1",
      "v0.648.0-desktop.0",
      "v0.648.0-desktop.01",
      "v01.2.3-desktop",
      "0.648.0-desktop",
      "",
      null,
    ]) {
      expect(isDesktopReleaseTag(bad), String(bad)).toBe(false);
    }
    expect(desktopTagVersion("v1.2.3-desktop")).toBe("1.2.3");
    expect(desktopTagVersion("v1.2.3-desktop.4")).toBe("1.2.3");
    expect(desktopTagAttempt("v1.2.3-desktop")).toBe(0);
    expect(desktopTagAttempt("v1.2.3-desktop.4")).toBe(4);
    expect(
      compareDesktopTags("v1.2.3-desktop.2", "v1.2.3-desktop.1"),
    ).toBeGreaterThan(0);
    expect(
      compareDesktopTags("v1.2.3-desktop.1", "v1.2.3-desktop"),
    ).toBeGreaterThan(0);
    expect(
      compareDesktopTags("v1.2.4-desktop", "v1.2.3-desktop.9"),
    ).toBeGreaterThan(0);
    expect(nextDesktopReleaseTag("1.2.3", [])).toBe("v1.2.3-desktop");
    expect(
      nextDesktopReleaseTag("1.2.3", [
        "refs/tags/v1.2.3",
        "refs/tags/v1.2.4-desktop",
      ]),
    ).toBe("v1.2.3-desktop");
    expect(nextDesktopReleaseTag("1.2.3", ["refs/tags/v1.2.3-desktop"])).toBe(
      "v1.2.3-desktop.1",
    );
    expect(
      nextDesktopReleaseTag("1.2.3", [
        "refs/tags/v1.2.3-desktop",
        "refs/tags/v1.2.3-desktop.2",
        "refs/tags/v1.2.3-desktop.1",
      ]),
    ).toBe("v1.2.3-desktop.3");
  });

  it("builds and parses R2 and GitHub Desktop asset URLs strictly with R2 defaults", () => {
    expect(DESKTOP_DOWNLOADS_ORIGIN).toBe(
      "https://downloads.open-artifacts.com",
    );
    expect(DESKTOP_DOWNLOADS_PREFIX).toBe(
      "https://downloads.open-artifacts.com/desktop/",
    );
    expect(DESKTOP_R2_UPDATE_FEED_URL).toBe(
      "https://downloads.open-artifacts.com/desktop/",
    );
    expect(DESKTOP_UPDATE_FEED_URL).toBe(
      "https://downloads.open-artifacts.com/desktop/",
    );
    expect(
      desktopAssetDownloadUrl(
        "v1.2.3-desktop",
        "Open-Artifacts-1.2.3-mac-arm64.dmg",
      ),
    ).toBe(
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg",
    );
    expect(
      desktopGitHubAssetDownloadUrl(
        "v1.2.3-desktop",
        "Open-Artifacts-1.2.3-mac-arm64.dmg",
      ),
    ).toBe(
      `${REPO_URL}/releases/download/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg`,
    );
    expect(DESKTOP_ASSET_DOWNLOAD_PREFIXES).toEqual([
      "https://downloads.open-artifacts.com/desktop/",
      `${REPO_URL}/releases/download/`,
    ]);

    const r2Url = desktopR2AssetDownloadUrl(
      "v1.2.3-desktop.2",
      "Open-Artifacts-1.2.3-mac-arm64.dmg",
    );
    expect(r2Url).toBe(
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop.2/Open-Artifacts-1.2.3-mac-arm64.dmg",
    );
    expect(parseDesktopAssetDownloadUrl(r2Url)).toEqual({
      prefix: DESKTOP_DOWNLOADS_PREFIX,
      tag: "v1.2.3-desktop.2",
      filename: "Open-Artifacts-1.2.3-mac-arm64.dmg",
    });

    const ghUrl = desktopGitHubAssetDownloadUrl(
      "v1.2.3-desktop",
      "Open-Artifacts-1.2.3-win-x64-setup.exe",
    );
    expect(parseDesktopAssetDownloadUrl(ghUrl)).toEqual({
      prefix: `${REPO_URL}/releases/download/`,
      tag: "v1.2.3-desktop",
      filename: "Open-Artifacts-1.2.3-win-x64-setup.exe",
    });

    for (const badTag of ["desktop-stable", "v1.2.3", "v1.2.3-desktop.0", ""]) {
      for (const builder of [
        desktopAssetDownloadUrl,
        desktopR2AssetDownloadUrl,
        desktopGitHubAssetDownloadUrl,
      ]) {
        expect(
          () => builder(badTag, "Open-Artifacts-1.2.3-mac-arm64.dmg"),
          badTag,
        ).toThrow(/tag/i);
      }
    }

    for (const badFile of [
      "",
      ".",
      "..",
      "a..b.dmg",
      "sub/file.dmg",
      "sub\\file.dmg",
      "file.dmg?x=1",
      "file.dmg#top",
      "file%2e%2e.dmg",
      "file name.dmg",
      "file\t.dmg",
      "file\n.dmg",
      "file\x00.dmg",
      "file\x7f.dmg",
    ]) {
      for (const builder of [
        desktopAssetDownloadUrl,
        desktopR2AssetDownloadUrl,
        desktopGitHubAssetDownloadUrl,
      ]) {
        expect(
          () => builder("v1.2.3-desktop", badFile),
          JSON.stringify(badFile),
        ).toThrow(/filename/i);
      }
    }

    for (const badUrl of [
      "http://downloads.open-artifacts.com/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg",
      "https://downloads.open-artifacts.com.evil.example/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg",
      "https://downloads.open-artifacts.com/other/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg",
      "https://downloads.open-artifacts.com/desktop/desktop-stable/Open-Artifacts-1.2.3-mac-arm64.dmg",
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/",
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/nested/Open-Artifacts-1.2.3-mac-arm64.dmg",
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg?x=1",
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg#hash",
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/..%2fsecret",
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/%2e%2e",
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/a..b.dmg",
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/file\\x.dmg",
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/file name.dmg",
      "https://downloads.open-artifacts.com/desktop/v1.2.3-desktop/file\x00.dmg",
      `${REPO_URL}/releases/download/v1.2.3-desktop/Open-Artifacts-1.2.3-mac-arm64.dmg?download=1`,
      `${REPO_URL}/releases/download/v1.2.3-desktop/%2e%2e/Open-Artifacts-1.2.3-mac-arm64.dmg`,
    ]) {
      expect(parseDesktopAssetDownloadUrl(badUrl), badUrl).toBeNull();
    }
  });
});

describe("desktopRelease", () => {
  it("sends Authorization Bearer header only when an explicit token is passed", async () => {
    const env = getEnv();
    const savedGithub = env.GITHUB_TOKEN;
    const savedGh = env.GH_TOKEN;
    env.GITHUB_TOKEN = "ghp_ambient_secret";
    env.GH_TOKEN = "ghp_ambient_gh";
    try {
      // Ambient env tokens must never be sent implicitly from @oa/shared.
      const unauthReq = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json([baseRelease]));
      await desktopRelease(unauthReq);
      expect(unauthReq.mock.calls[0]?.[1]?.headers).toBeUndefined();

      // Explicit token is sent as Bearer authorization.
      const authReq = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json([baseRelease]));
      await desktopRelease(authReq, { token: "ghs_explicit_token" });
      expect(authReq).toHaveBeenCalledWith(
        expect.stringContaining("/releases?per_page=100&page=1"),
        expect.objectContaining({
          headers: { Authorization: "Bearer ghs_explicit_token" },
        }),
      );

      // Blank/whitespace token is ignored.
      const blankReq = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json([baseRelease]));
      await desktopRelease(blankReq, { token: "   " });
      expect(blankReq.mock.calls[0]?.[1]?.headers).toBeUndefined();
    } finally {
      if (savedGithub === undefined) delete env.GITHUB_TOKEN;
      else env.GITHUB_TOKEN = savedGithub;
      if (savedGh === undefined) delete env.GH_TOKEN;
      else env.GH_TOKEN = savedGh;
    }
  });

  it("paginates past server releases and picks the newest valid v*-desktop release", async () => {
    const serverReleases = Array.from({ length: 100 }, (_, i) => ({
      draft: false,
      prerelease: false,
      tag_name: `v0.${700 - i}.0`,
      published_at: "2026-12-25T00:00:00Z",
      assets: [],
    }));
    const oldTag = "v1.2.3-desktop";
    const newTag = "v1.2.3-desktop.1";
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(serverReleases))
      .mockResolvedValueOnce(
        Response.json([
          {
            ...baseRelease,
            tag_name: oldTag,
            assets: [
              asset("mac-arm64.dmg", "1.2.3", oldTag),
              asset("mac-x64.dmg", "1.2.3", oldTag),
            ],
          },
          {
            ...baseRelease,
            tag_name: newTag,
            assets: [
              asset("mac-arm64.dmg", "1.2.3", newTag),
              asset("mac-x64.dmg", "1.2.3", newTag),
              asset("win-x64-setup.exe", "1.2.3", newTag),
            ],
          },
        ]),
      );

    const result = await desktopRelease(request);
    expect(request).toHaveBeenCalledTimes(2);
    expect(result?.tag).toBe(newTag);
    expect(result?.version).toBe("1.2.3");
    expect(result?.notes).toBe(`${releases}/tag/${newTag}`);
  });

  it("falls back to an unauthenticated retry when an authenticated request returns 401", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("Bad credentials", { status: 401 }))
      .mockResolvedValueOnce(Response.json([baseRelease]));

    const result = await desktopRelease(request, { token: "ghs_expired" });

    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0]?.[1]?.headers).toEqual({
      Authorization: "Bearer ghs_expired",
    });
    expect(request.mock.calls[1]?.[1]?.headers).toBeUndefined();
    expect(result?.version).toBe("1.2.3");
  });

  it("does not retry 401 when unauthenticated and does not cache results across calls", async () => {
    const unauth401 = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Unauthorized", { status: 401 }));
    expect(await desktopRelease(unauth401)).toBeNull();
    expect(unauth401).toHaveBeenCalledTimes(1);

    const fresh = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(Response.json([baseRelease]))
      .mockResolvedValueOnce(
        Response.json([
          {
            ...baseRelease,
            tag_name: "v2.0.0-desktop",
            assets: [asset("mac-arm64.dmg", "2.0.0", "v2.0.0-desktop")],
          },
        ]),
      );
    expect(await desktopRelease(fresh)).toBeNull();
    expect((await desktopRelease(fresh))?.version).toBe("1.2.3");
    expect((await desktopRelease(fresh))?.version).toBe("2.0.0");
    expect(fresh).toHaveBeenCalledTimes(3);
  });

  it("returns available verified platforms even when Windows is absent", () => {
    const macOnly = parseDesktopRelease({
      ...baseRelease,
      assets: [arm, intel],
    });
    expect(macOnly).not.toBeNull();
    expect(macOnly?.version).toBe("1.2.3");
    expect(macOnly?.tag).toBe(DEFAULT_TAG);
    expect(macOnly?.downloads.get("mac-arm64")).toEqual({
      url: desktopR2AssetDownloadUrl(DEFAULT_TAG, arm.name),
      sha256: arm.digest.slice(7),
    });
    expect(macOnly?.downloads.get("mac-x64")).toEqual({
      url: desktopR2AssetDownloadUrl(DEFAULT_TAG, intel.name),
      sha256: intel.digest.slice(7),
    });
    expect(macOnly?.notes).toBe(`${releases}/tag/${DEFAULT_TAG}`);
    expect(macOnly?.downloads.has("win-x64")).toBe(false);

    const armOnly = parseDesktopRelease({
      ...baseRelease,
      assets: [arm],
    });
    expect(armOnly?.downloads.size).toBe(1);
    expect(armOnly?.downloads.has("mac-arm64")).toBe(true);
  });

  it("still rejects releases with no verified installers, mismatched versions, or pre-release installer names", () => {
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
    expect(
      parseDesktopRelease({
        ...baseRelease,
        tag_name: "v1.2.4-desktop",
        assets: [asset("mac-arm64.dmg", "1.2.3", "v1.2.4-desktop")],
      }),
    ).toBeNull();
  });

  it("pins manifest API asset URLs to this repository and distinguishes empty 200 from failures", async () => {
    const manifestName = "latest-mac.yml";
    const ownAssetUrl =
      "https://api.github.com/repos/open-artifacts-ai/open-artifacts/releases/assets/123";
    const foreignAssetUrl =
      "https://api.github.com/repos/evil/other/releases/assets/456";
    const makeManifestAsset = (url: string) => ({
      name: manifestName,
      url,
      state: "uploaded",
      size: 120,
      digest: `sha256:${"b".repeat(64)}`,
      browser_download_url: `${releases}/download/${DEFAULT_TAG}/${manifestName}`,
    });
    expect(
      parseDesktopRelease({
        ...baseRelease,
        assets: [arm, intel, windows, makeManifestAsset(ownAssetUrl)],
      })?.updateManifests.mac?.url,
    ).toBe(ownAssetUrl);
    expect(
      parseDesktopRelease({
        ...baseRelease,
        assets: [arm, intel, windows, makeManifestAsset(foreignAssetUrl)],
      })?.updateManifests.mac?.url,
    ).toBeNull();

    const empty = vi.fn<typeof fetch>().mockResolvedValue(Response.json([]));
    expect(await desktopReleaseResult(empty)).toEqual({
      ok: true,
      release: null,
    });
    const failed = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("boom", { status: 503 }));
    expect(await desktopReleaseResult(failed)).toEqual({ ok: false });
  });
});

describe("desktop signing declaration", () => {
  const marker = (inner: string) => `<!-- oa-desktop-signing: ${inner} -->`;
  const withBody = (body: unknown, assets = [arm, intel, windows]) => ({
    ...baseRelease,
    assets,
    body,
  });

  it("builds the exact marker line for every combination", () => {
    expect(desktopSigningMarker({ mac: "signed", win: "unsigned" })).toBe(
      "<!-- oa-desktop-signing: mac=signed win=unsigned -->",
    );
    for (const mac of ["signed", "unsigned"] as const)
      for (const win of ["signed", "unsigned"] as const)
        expect(desktopSigningMarker({ mac, win })).toBe(
          `<!-- oa-desktop-signing: mac=${mac} win=${win} -->`,
        );
    expect(() =>
      desktopSigningMarker({ mac: "maybe", win: "signed" } as never),
    ).toThrow(/mac/);
    expect(() => desktopSigningMarker({ mac: "signed" } as never)).toThrow(
      /win/,
    );
  });

  it("treats a release with no body or no marker as a legacy release", () => {
    expect(parseDesktopSigning(undefined)).toEqual({});
    expect(parseDesktopSigning(null)).toEqual({});
    expect(parseDesktopSigning("")).toEqual({});
    expect(parseDesktopSigning("Desktop build from abc.")).toEqual({});
    expect(parseDesktopRelease(baseRelease)?.signing).toEqual({});
    expect(parseDesktopRelease(withBody(null))?.signing).toEqual({});
    expect(parseDesktopRelease(withBody("Desktop build."))?.signing).toEqual(
      {},
    );
  });

  it.each([
    ["signed", "signed"],
    ["unsigned", "unsigned"],
    ["signed", "unsigned"],
    ["unsigned", "signed"],
  ] as const)("reads mac=%s win=%s and round trips the marker", (mac, win) => {
    const line = desktopSigningMarker({ mac, win });
    expect(parseDesktopSigning(line)).toEqual({ mac, win });
    const body = `Desktop build from abc.\n\nmacOS: x.\n\n${line}\n`;
    const release = parseDesktopRelease(withBody(body));
    expect(release?.signing).toEqual({ mac, win });
    expect(release?.version).toBe("1.2.3");
    expect(release?.downloads.size).toBe(3);
  });

  it("accepts whitespace and ordering variants", () => {
    const expected = { mac: "signed", win: "unsigned" };
    for (const body of [
      "<!--oa-desktop-signing:mac=signed win=unsigned-->",
      "<!--   oa-desktop-signing:   mac=signed    win=unsigned   -->",
      "<!-- oa-desktop-signing:\tmac=signed\twin=unsigned\t-->",
      "<!-- oa-desktop-signing: win=unsigned mac=signed -->",
      `intro\r\n\r\n${marker("mac=signed win=unsigned")}\r\n`,
    ])
      expect(parseDesktopSigning(body), body).toEqual(expected);
  });

  it("allows a single declared platform", () => {
    expect(parseDesktopSigning(marker("mac=signed"))).toEqual({
      mac: "signed",
    });
    expect(parseDesktopSigning(marker("win=unsigned"))).toEqual({
      win: "unsigned",
    });
  });

  it("rejects malformed, duplicated or unknown declarations", () => {
    for (const body of [
      marker("mac=signed win=pending"),
      marker("mac=SIGNED win=signed"),
      marker("linux=signed mac=signed"),
      marker("mac=signed mac=unsigned"),
      marker("mac=signed mac=signed"),
      marker("mac signed"),
      marker("mac=signed,win=signed"),
      marker(""),
      `${marker("mac=signed win=signed")}\n${marker("mac=signed win=signed")}`,
      `${marker("mac=signed")}\n${marker("win=unsigned")}`,
    ]) {
      expect(parseDesktopSigning(body), body).toBeNull();
      expect(parseDesktopRelease(withBody(body)), body).toBeNull();
    }
    for (const body of [42, true, {}, [], ["x"]]) {
      expect(parseDesktopSigning(body)).toBeNull();
      expect(parseDesktopRelease(withBody(body))).toBeNull();
    }
  });

  it("keeps rejecting bad digests and incomplete assets when a marker is present", () => {
    const body = desktopSigningMarker({ mac: "signed", win: "unsigned" });
    expect(parseDesktopRelease(withBody(body))?.signing).toEqual({
      mac: "signed",
      win: "unsigned",
    });
    for (const change of [
      { digest: "sha256:bad" },
      { digest: `sha256:${"A".repeat(64)}` },
      { state: "starter" },
      { size: 0 },
      { browser_download_url: "https://example.com/x.exe" },
      {
        browser_download_url: desktopR2AssetDownloadUrl(
          DEFAULT_TAG,
          windows.name,
        ),
      },
    ])
      expect(
        parseDesktopRelease(
          withBody(body, [arm, intel, { ...windows, ...change }]),
        ),
        JSON.stringify(change),
      ).toBeNull();
    expect(
      parseDesktopRelease(withBody(body, [asset("win-x64.zip")])),
    ).toBeNull();
    expect(
      parseDesktopRelease(withBody(body, [arm, asset("mac-x64.dmg", "9.9.9")])),
    ).toBeNull();
    expect(parseDesktopRelease({ ...withBody(body), draft: true })).toBeNull();
  });
});
