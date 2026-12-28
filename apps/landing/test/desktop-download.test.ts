import { createHash } from "node:crypto";
import { desktopR2AssetDownloadUrl, REPO_URL } from "@oa/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { desktopPlatform } from "../src/lib/desktop-platform";
import {
  desktopRelease,
  parseDesktopRelease,
} from "../src/lib/desktop-release";
import { buildDesktopUpdateFeeds } from "../src/lib/desktop-update-feed.mjs";
import {
  directDownloadLinks,
  downloadLinks,
  landingDesktopRelease,
  landingRelease,
  previewInstallers,
  resetLandingReleaseCache,
} from "../src/lib/landing";

const releases = `${REPO_URL}/releases`;
const DEFAULT_TAG = "v1.2.3-desktop";
const asset = (suffix: string, version = "1.2.3", tag = DEFAULT_TAG) => {
  const name = `Open-Artifacts-${version}-${suffix}`;
  return {
    name,
    state: "uploaded",
    size: 12345,
    digest: `sha256:${"f".repeat(64)}`,
    browser_download_url: `${releases}/download/${tag}/${name}`,
  };
};
const arm = asset("mac-arm64.dmg");
const intel = asset("mac-x64.dmg");
const windows = asset("win-x64-setup.exe");
const release = {
  draft: false,
  prerelease: false,
  tag_name: DEFAULT_TAG,
  published_at: "2026-12-25T00:00:00Z",
  assets: [arm, intel, windows],
};

describe("Desktop immutable v*-desktop channel", () => {
  it("uses the newest immutable release, packager names and GitHub asset digests", async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json([
        {
          draft: false,
          prerelease: false,
          tag_name: "v0.648.0",
          published_at: "2026-12-25T01:00:00Z",
          assets: [],
        },
        {
          ...release,
          assets: [
            windows,
            asset("win-x64.zip"),
            intel,
            arm,
            asset("mac-arm64.dmg.sha256"),
          ],
        },
      ]),
    );
    const result = await desktopRelease(request);
    expect(request).toHaveBeenCalledWith(
      "https://api.github.com/repos/open-artifacts-ai/open-artifacts/releases?per_page=100&page=1",
      expect.objectContaining({
        redirect: "error",
        signal: expect.any(AbortSignal),
      }),
    );
    expect(result?.version).toBe("1.2.3");
    expect(result?.tag).toBe(DEFAULT_TAG);
    expect(result?.notes).toBe(`${releases}/tag/${DEFAULT_TAG}`);
    for (const [id, file] of [
      ["mac-arm64", arm],
      ["mac-x64", intel],
      ["win-x64", windows],
    ] as const)
      expect(result?.downloads.get(id)).toEqual({
        url: desktopR2AssetDownloadUrl(DEFAULT_TAG, file.name),
        sha256: file.digest.slice(7),
      });
  });

  it.each([
    { draft: true },
    { prerelease: true },
    { tag_name: "desktop-stable" },
    { tag_name: "desktop-canary" },
    { tag_name: "v1.2.3" },
    { assets: null },
    { assets: [] },
    { assets: [asset("win-x64.zip")] },
    { assets: [arm, windows, intel, intel] },
    { assets: [arm, intel, asset("win-x64-setup.exe", "1.2.4")] },
    { assets: [arm, intel, asset("win-x64-setup.exe", "1.2.3-rc.1")] },
  ])("rejects unpublished, ambiguous or empty releases %#", (change) => {
    expect(parseDesktopRelease({ ...release, ...change })).toBeNull();
  });

  it("returns available verified installers when a platform is absent", () => {
    const macOnly = parseDesktopRelease({
      ...release,
      assets: [arm, intel, asset("win-x64.zip")],
    });
    expect(macOnly?.version).toBe("1.2.3");
    expect([...(macOnly?.downloads.keys() ?? [])]).toEqual([
      "mac-arm64",
      "mac-x64",
    ]);
  });

  it.each([
    { state: "starter" },
    { size: 0 },
    { digest: null },
    { digest: "sha256:abc" },
    { browser_download_url: "https://other.example/file.exe" },
    { browser_download_url: arm.browser_download_url },
    {
      browser_download_url: windows.browser_download_url.replace(
        DEFAULT_TAG,
        "desktop-canary",
      ),
    },
  ])("never advertises a mismatched or unfinished asset %#", (change) => {
    expect(
      parseDesktopRelease({
        ...release,
        assets: [arm, intel, { ...windows, ...change }],
      }),
    ).toBeNull();
  });

  it("keeps the static build usable before launch and on network or JSON failure", async () => {
    for (const status of [404, 403, 503, 200])
      expect(
        await desktopRelease(
          async () => new Response("unavailable", { status }),
        ),
      ).toBeNull();
    expect(
      await desktopRelease(async () => {
        throw new Error("offline");
      }),
    ).toBeNull();
  });
});

describe("Desktop installer detection", () => {
  const mac = {
    platform: "MacIntel",
    userAgent: "Macintosh; Intel Mac OS X 10_15_7",
    maxTouchPoints: 0,
  };
  const windows = {
    platform: "Win32",
    userAgent: "Windows NT 10.0; Win64; x64",
    maxTouchPoints: 0,
  };
  it.each([
    [mac, "macOS", "arm", "64", "mac-arm64"],
    [mac, "macOS", "x86", "64", "mac-x64"],
    [windows, "Windows", "x86", "64", "win-x64"],
    [windows, "Windows", "x86", "32", null],
    [windows, "Windows", "arm", "64", null],
    [mac, "Linux", "x86", "64", null],
    [
      {
        platform: "iPhone",
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15",
        maxTouchPoints: 5,
      },
      "iOS",
      "arm",
      "64",
      null,
    ],
    [
      {
        platform: "Linux armv8l",
        userAgent:
          "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36",
        maxTouchPoints: 5,
      },
      "Android",
      "arm",
      "64",
      null,
    ],
  ] as const)(
    "uses the reported platform and chip %#",
    async (browser, platform, architecture, bitness, expected) => {
      expect(
        await desktopPlatform({
          ...browser,
          userAgentData: {
            platform,
            getHighEntropyValues: async () => ({ architecture, bitness }),
          },
        }),
      ).toBe(expected);
    },
  );
  it("avoids guessing from MacIntel or selecting a Mac installer on iPad", async () => {
    expect(await desktopPlatform(mac)).toBeNull();
    expect(
      await desktopPlatform({
        ...mac,
        userAgentData: {
          platform: "macOS",
          getHighEntropyValues: async () => {
            throw new Error("denied");
          },
        },
      }),
    ).toBeNull();
    expect(
      await desktopPlatform({
        ...mac,
        maxTouchPoints: 5,
        userAgent: "Macintosh arm64",
      }),
    ).toBeNull();
    expect(
      await desktopPlatform({ ...mac, userAgent: "Macintosh arm64" }),
    ).toBe("mac-arm64");
    expect(
      await desktopPlatform({ ...mac, userAgent: "Macintosh x86_64" }),
    ).toBe("mac-x64");
    expect(await desktopPlatform(windows)).toBe("win-x64");
  });
});

const marker = (declaration: string) =>
  `Desktop build.\n\n<!-- oa-desktop-signing: ${declaration} -->`;
const files = (id: "mac-arm64" | "mac-x64" | "win-x64", signed: boolean) => {
  const file = { arm, intel, windows }[
    { "mac-arm64": "arm", "mac-x64": "intel", "win-x64": "windows" }[id] as
      | "arm"
      | "intel"
      | "windows"
  ];
  return [
    id,
    {
      url: desktopR2AssetDownloadUrl(DEFAULT_TAG, file.name),
      sha256: file.digest.slice(7),
      signed,
    },
  ] as const;
};

describe("Landing release selection", () => {
  const winPin = windows.digest.slice(7);

  it("only promotes a Windows installer matching the signed build digest", () => {
    // Releases from before the signing declaration: macOS was always
    // notarized, Windows is promoted only when its digest is pinned.
    const stable = parseDesktopRelease(release);
    const winOnly = parseDesktopRelease({ ...release, assets: [windows] });
    expect(landingDesktopRelease(null)).toBeNull();
    const macs = [files("mac-arm64", true), files("mac-x64", true)];
    expect([...(landingDesktopRelease(stable)?.downloads ?? [])]).toEqual(macs);
    expect([...(landingDesktopRelease(stable, "")?.downloads ?? [])]).toEqual(
      macs,
    );
    expect([
      ...(landingDesktopRelease(stable, "0".repeat(64))?.downloads ?? []),
    ]).toEqual(macs);
    expect(
      landingDesktopRelease(stable, winPin)?.downloads.get("win-x64"),
    ).toEqual(files("win-x64", true)[1]);
    // An empty map is never returned for an unpromoted Windows-only release.
    expect(landingDesktopRelease(winOnly)).toBeNull();
    expect(landingDesktopRelease(winOnly, "0".repeat(64))).toBeNull();
    expect(
      landingDesktopRelease(winOnly, winPin)?.downloads.get("win-x64"),
    ).toEqual(files("win-x64", true)[1]);
  });

  it.each([
    ["mac=signed win=signed", "signed", "signed"],
    ["mac=unsigned win=unsigned", "unsigned", "unsigned"],
    ["mac=unsigned win=signed", "unsigned", "signed"],
    ["mac=signed win=unsigned", "signed", "unsigned"],
  ] as const)(
    "reads signing per platform from the release declaration: %s",
    (declaration, mac, win) => {
      const parsed = parseDesktopRelease({
        ...release,
        body: marker(declaration),
      });
      const landing = landingDesktopRelease(parsed, winPin);
      expect(landing?.version).toBe("1.2.3");
      for (const id of ["mac-arm64", "mac-x64"] as const)
        expect(landing?.downloads.get(id)?.signed).toBe(mac === "signed");
      expect(landing?.downloads.get("win-x64")?.signed).toBe(win === "signed");
      // The same digests are still verified before anything is offered.
      expect(landing?.downloads.get("win-x64")?.sha256).toBe(winPin);
    },
  );

  it("offers an unsigned Windows preview without a pinned digest but never a signed one", () => {
    const unsigned = parseDesktopRelease({
      ...release,
      body: marker("mac=signed win=unsigned"),
    });
    expect(
      landingDesktopRelease(unsigned)?.downloads.get("win-x64")?.signed,
    ).toBe(false);
    const signed = parseDesktopRelease({
      ...release,
      body: marker("mac=signed win=signed"),
    });
    // Declared signed, but the digest is not the pinned signed build.
    expect(landingDesktopRelease(signed)?.downloads.has("win-x64")).toBe(false);
    expect(
      landingDesktopRelease(signed, "0".repeat(64))?.downloads.has("win-x64"),
    ).toBe(false);
    expect(
      landingDesktopRelease(signed, winPin)?.downloads.has("win-x64"),
    ).toBe(true);
  });

  it("keeps the signed state automatic: no landing change when signing arrives", () => {
    const preview = landingDesktopRelease(
      parseDesktopRelease({
        ...release,
        body: marker("mac=unsigned win=unsigned"),
      }),
    );
    const shipped = landingDesktopRelease(
      parseDesktopRelease({
        ...release,
        body: marker("mac=signed win=signed"),
      }),
      winPin,
    );
    expect(previewInstallers(preview)).toEqual([
      "mac-arm64",
      "mac-x64",
      "win-x64",
    ]);
    expect(previewInstallers(shipped)).toEqual([]);
    expect(previewInstallers(null)).toEqual([]);
  });

  it("sends unsigned previews to /download/ first and signed installers straight to the file", () => {
    const mixed = landingDesktopRelease(
      parseDesktopRelease({
        ...release,
        body: marker("mac=unsigned win=signed"),
      }),
      winPin,
    );
    expect(downloadLinks(mixed)).toEqual({
      "mac-arm64": "/download/?installer=mac-arm64",
      "mac-x64": "/download/?installer=mac-x64",
      "win-x64": desktopR2AssetDownloadUrl(DEFAULT_TAG, windows.name),
    });
    expect(directDownloadLinks(mixed)).toEqual({
      "mac-arm64": desktopR2AssetDownloadUrl(DEFAULT_TAG, arm.name),
      "mac-x64": desktopR2AssetDownloadUrl(DEFAULT_TAG, intel.name),
      "win-x64": desktopR2AssetDownloadUrl(DEFAULT_TAG, windows.name),
    });
    expect(previewInstallers(mixed)).toEqual(["mac-arm64", "mac-x64"]);
    expect(downloadLinks(null)).toEqual({});
    expect(directDownloadLinks(null)).toEqual({});
  });

  it("does not advertise a release with a malformed signing declaration", () => {
    for (const body of [
      "<!-- oa-desktop-signing: mac=maybe win=signed -->",
      "<!-- oa-desktop-signing: mac=signed mac=unsigned -->",
      "<!-- oa-desktop-signing: -->",
    ])
      expect(parseDesktopRelease({ ...release, body })).toBeNull();
  });
});

describe("Landing build-time release memoization and token", () => {
  let savedGithubToken: string | undefined;
  let savedGhToken: string | undefined;

  beforeEach(() => {
    savedGithubToken = process.env.GITHUB_TOKEN;
    savedGhToken = process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    resetLandingReleaseCache();
  });

  afterEach(() => {
    if (savedGithubToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = savedGithubToken;
    if (savedGhToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = savedGhToken;
    resetLandingReleaseCache();
  });

  it("memoizes non-null fetches across pages and sends GITHUB_TOKEN/GH_TOKEN from landing build env", async () => {
    process.env.GITHUB_TOKEN = "ghs_landing_build";
    const request = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json([release]));

    const [a, b, c] = await Promise.all([
      landingRelease(request),
      landingRelease(request),
      landingRelease(request),
    ]);
    const d = await landingRelease(request);

    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]?.[1]?.headers).toEqual({
      Authorization: "Bearer ghs_landing_build",
    });
    expect(a?.version).toBe("1.2.3");
    expect(b?.version).toBe("1.2.3");
    expect(c?.version).toBe("1.2.3");
    expect(d?.version).toBe("1.2.3");

    // Falls back to GH_TOKEN when GITHUB_TOKEN is unset.
    delete process.env.GITHUB_TOKEN;
    process.env.GH_TOKEN = "ghs_gh_fallback";
    resetLandingReleaseCache();
    await landingRelease(request);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[1]?.headers).toEqual({
      Authorization: "Bearer ghs_gh_fallback",
    });
  });

  it("caches clean empty 200 responses while evicting transient failures so retries work", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("transient 503", { status: 503 }))
      .mockResolvedValueOnce(Response.json([release]));

    expect(await landingRelease(request)).toBeNull();
    const recovered = await landingRelease(request);
    expect(recovered?.version).toBe("1.2.3");
    expect(request).toHaveBeenCalledTimes(2);

    // Subsequent call after recovery stays memoized.
    expect((await landingRelease(request))?.version).toBe("1.2.3");
    expect(request).toHaveBeenCalledTimes(2);

    // Clean 200 with no v*-desktop release stays cached across pages.
    resetLandingReleaseCache();
    const emptyReq = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => Response.json([]));
    expect(await landingRelease(emptyReq)).toBeNull();
    expect(await landingRelease(emptyReq)).toBeNull();
    expect(emptyReq).toHaveBeenCalledTimes(1);
  });
});

describe("Static desktop auto-updater feed generation", () => {
  const sha512 = Buffer.alloc(64, 7).toString("base64");
  const makeManifest = (name: string, size = 12345) =>
    JSON.stringify({
      version: "1.2.3",
      files: [{ url: name, size, sha512 }],
      path: name,
      sha512,
    });
  const manifestAsset = (name: string, body: string) => ({
    name,
    url: `https://api.github.com/repos/open-artifacts-ai/open-artifacts/releases/assets/1`,
    state: "uploaded",
    size: Buffer.byteLength(body),
    digest: `sha256:${createHash("sha256").update(body).digest("hex")}`,
    browser_download_url: `${releases}/download/${DEFAULT_TAG}/${name}`,
  });

  it("rewrites verified signed manifests to immutable R2 download URLs", async () => {
    const macBody = makeManifest("Open-Artifacts-1.2.3-mac-arm64.zip");
    const winBody = makeManifest("Open-Artifacts-1.2.3-win-x64-setup.exe");
    const parsed = parseDesktopRelease({
      ...release,
      body: marker("mac=signed win=signed"),
      assets: [
        arm,
        intel,
        windows,
        asset("mac-arm64.zip"),
        asset("mac-x64.zip"),
        manifestAsset("latest-mac.yml", macBody),
        manifestAsset("latest.yml", winBody),
      ],
    });
    const request = vi.fn<typeof fetch>(async (url) => {
      if (String(url).endsWith("/latest-mac.yml")) return new Response(macBody);
      if (String(url).endsWith("/latest.yml")) return new Response(winBody);
      return new Response("not found", { status: 404 });
    });

    const feeds = await buildDesktopUpdateFeeds(parsed, {
      request,
      signedWindowsSha256: windows.digest.slice(7),
    });
    expect(Object.keys(feeds).sort()).toEqual(["latest-mac.yml", "latest.yml"]);
    const macOut = JSON.parse(feeds["latest-mac.yml"] ?? "");
    expect(macOut.path).toBe(
      desktopR2AssetDownloadUrl(
        DEFAULT_TAG,
        "Open-Artifacts-1.2.3-mac-arm64.zip",
      ),
    );
    expect(macOut.files[0].url).toBe(macOut.path);
    const winOut = JSON.parse(feeds["latest.yml"] ?? "");
    expect(winOut.path).toBe(
      desktopR2AssetDownloadUrl(
        DEFAULT_TAG,
        "Open-Artifacts-1.2.3-win-x64-setup.exe",
      ),
    );
  });

  it("omits unsigned platforms, unpinned Windows builds, and tampered manifests", async () => {
    const macBody = makeManifest("Open-Artifacts-1.2.3-mac-arm64.zip");
    const winBody = makeManifest("Open-Artifacts-1.2.3-win-x64-setup.exe");
    const unsigned = parseDesktopRelease({
      ...release,
      body: marker("mac=unsigned win=unsigned"),
      assets: [
        arm,
        intel,
        windows,
        manifestAsset("latest-mac.yml", macBody),
        manifestAsset("latest.yml", winBody),
      ],
    });
    const request = vi.fn<typeof fetch>();
    expect(
      await buildDesktopUpdateFeeds(unsigned, {
        request,
        signedWindowsSha256: windows.digest.slice(7),
      }),
    ).toEqual({});
    expect(request).not.toHaveBeenCalled();

    const signed = parseDesktopRelease({
      ...release,
      body: marker("mac=signed win=signed"),
      assets: [
        arm,
        intel,
        windows,
        asset("mac-arm64.zip"),
        manifestAsset("latest-mac.yml", macBody),
        manifestAsset("latest.yml", winBody),
      ],
    });
    const tampered = vi.fn<typeof fetch>(async () => new Response("tampered"));
    expect(
      await buildDesktopUpdateFeeds(signed, {
        request: tampered,
        signedWindowsSha256: windows.digest.slice(7),
      }),
    ).toEqual({});

    const validMacOnly = vi.fn<typeof fetch>(async (url) =>
      String(url).endsWith("/latest-mac.yml")
        ? new Response(macBody)
        : new Response(winBody),
    );
    expect(
      Object.keys(
        await buildDesktopUpdateFeeds(signed, {
          request: validMacOnly,
          signedWindowsSha256: "0".repeat(64),
        }),
      ),
    ).toEqual(["latest-mac.yml"]);
  });

  it("fails closed on omitted/legacy signing, duplicate file entries, and oversized streams", async () => {
    const macBody = makeManifest("Open-Artifacts-1.2.3-mac-arm64.zip");
    const winBody = makeManifest("Open-Artifacts-1.2.3-win-x64-setup.exe");
    const baseAssets = [
      arm,
      intel,
      windows,
      asset("mac-arm64.zip"),
      asset("mac-x64.zip"),
      manifestAsset("latest-mac.yml", macBody),
      manifestAsset("latest.yml", winBody),
    ];
    const serveBoth = vi.fn<typeof fetch>(async (url) =>
      String(url).endsWith("/latest-mac.yml")
        ? new Response(macBody)
        : new Response(winBody),
    );

    // Legacy release with no signing marker omits both manifests.
    const legacy = parseDesktopRelease({ ...release, assets: baseAssets });
    expect(
      await buildDesktopUpdateFeeds(legacy, {
        request: serveBoth,
        signedWindowsSha256: windows.digest.slice(7),
      }),
    ).toEqual({});

    // Partial marker: only mac=signed -> emits only latest-mac.yml.
    const partialMac = parseDesktopRelease({
      ...release,
      body: marker("mac=signed"),
      assets: baseAssets,
    });
    expect(
      Object.keys(
        await buildDesktopUpdateFeeds(partialMac, {
          request: serveBoth,
          signedWindowsSha256: windows.digest.slice(7),
        }),
      ),
    ).toEqual(["latest-mac.yml"]);

    // Partial marker: only win=signed -> emits only latest.yml.
    const partialWin = parseDesktopRelease({
      ...release,
      body: marker("win=signed"),
      assets: baseAssets,
    });
    expect(
      Object.keys(
        await buildDesktopUpdateFeeds(partialWin, {
          request: serveBoth,
          signedWindowsSha256: windows.digest.slice(7),
        }),
      ),
    ).toEqual(["latest.yml"]);

    // Duplicate entry.url in files is rejected.
    const dupBody = JSON.stringify({
      version: "1.2.3",
      files: [
        { url: "Open-Artifacts-1.2.3-mac-arm64.zip", size: 12345, sha512 },
        { url: "Open-Artifacts-1.2.3-mac-arm64.zip", size: 12345, sha512 },
      ],
      path: "Open-Artifacts-1.2.3-mac-arm64.zip",
      sha512,
    });
    const withDup = parseDesktopRelease({
      ...release,
      body: marker("mac=signed win=unsigned"),
      assets: [
        arm,
        intel,
        windows,
        asset("mac-arm64.zip"),
        manifestAsset("latest-mac.yml", dupBody),
      ],
    });
    expect(
      await buildDesktopUpdateFeeds(withDup, {
        request: async () => new Response(dupBody),
      }),
    ).toEqual({});

    // Stream exceeding 64 KiB is cancelled and rejected without buffering.
    const signed = parseDesktopRelease({
      ...release,
      body: marker("mac=signed win=unsigned"),
      assets: [
        arm,
        intel,
        windows,
        asset("mac-arm64.zip"),
        manifestAsset("latest-mac.yml", macBody),
      ],
    });
    let cancelled = false;
    const hugeStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(70 * 1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    expect(
      await buildDesktopUpdateFeeds(signed, {
        request: async () => new Response(hugeStream),
      }),
    ).toEqual({});
    expect(cancelled).toBe(true);
  });
});
