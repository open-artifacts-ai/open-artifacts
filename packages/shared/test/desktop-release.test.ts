import { describe, expect, it, vi } from "vitest";
import { desktopRelease, parseDesktopRelease } from "../src/desktop-release.js";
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
        .mockResolvedValue(Response.json(baseRelease));
      await desktopRelease(unauthReq);
      expect(unauthReq.mock.calls[0]?.[1]?.headers).toBeUndefined();

      // Explicit token is sent as Bearer authorization.
      const authReq = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json(baseRelease));
      await desktopRelease(authReq, { token: "ghs_explicit_token" });
      expect(authReq).toHaveBeenCalledWith(
        expect.stringContaining("/releases/tags/desktop-stable"),
        expect.objectContaining({
          headers: { Authorization: "Bearer ghs_explicit_token" },
        }),
      );

      // Blank/whitespace token is ignored.
      const blankReq = vi
        .fn<typeof fetch>()
        .mockResolvedValue(Response.json(baseRelease));
      await desktopRelease(blankReq, { token: "   " });
      expect(blankReq.mock.calls[0]?.[1]?.headers).toBeUndefined();
    } finally {
      if (savedGithub === undefined) delete env.GITHUB_TOKEN;
      else env.GITHUB_TOKEN = savedGithub;
      if (savedGh === undefined) delete env.GH_TOKEN;
      else env.GH_TOKEN = savedGh;
    }
  });

  it("falls back to an unauthenticated retry when an authenticated request returns 401", async () => {
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("Bad credentials", { status: 401 }))
      .mockResolvedValueOnce(Response.json(baseRelease));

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
      .mockResolvedValueOnce(Response.json(baseRelease))
      .mockResolvedValueOnce(
        Response.json({
          ...baseRelease,
          assets: [asset("mac-arm64.dmg", "2.0.0")],
        }),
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
