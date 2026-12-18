import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkInstaller,
  publishRelease,
  verifyRelease,
} from "../scripts/desktop-release.mjs";
import {
  codeSignArgs,
  macSigning,
  notarizeMacRelease,
  notaryArgs,
} from "../scripts/package-mac.mjs";
import { windowsSigner } from "../scripts/package-win.mjs";

describe("desktop signing", () => {
  const identity = "Developer ID Application: Example";
  const profile = "oa-notary";
  const keychain = "/temporary path/signing.keychain-db";

  it("uses the hardened runtime, secure timestamps and a scoped notary profile", () => {
    const signing = macSigning({
      APPLE_SIGNING_IDENTITY: identity,
      APPLE_NOTARY_KEYCHAIN_PROFILE: profile,
      APPLE_NOTARY_KEYCHAIN_PATH: keychain,
    });
    if (!signing) throw new Error("Missing signing configuration");
    expect(codeSignArgs("Desktop.app", signing.identity, "app.plist")).toEqual([
      "--force",
      "--options",
      "runtime",
      "--timestamp",
      "--entitlements",
      "app.plist",
      "--sign",
      identity,
      "Desktop.app",
    ]);
    expect(notaryArgs("Desktop.dmg", signing)).toEqual([
      "notarytool",
      "submit",
      "Desktop.dmg",
      "--keychain-profile",
      profile,
      "--keychain",
      keychain,
      "--wait",
      "--output-format",
      "json",
    ]);
    expect(
      notaryArgs("Desktop.dmg", { profile, keychain: undefined }),
    ).not.toContain("--keychain");
  });

  it("staples both the accepted DMG and the app assessed by Gatekeeper", () => {
    const run = vi
      .fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: JSON.stringify({ status: "Accepted", id: "ticket" }),
      })
      .mockReturnValue({ status: 0 });
    notarizeMacRelease(
      "Desktop.dmg",
      "Desktop.app",
      { profile, keychain },
      run,
    );
    expect(run.mock.calls.slice(1).map((call) => call[1])).toEqual([
      ["stapler", "staple", "Desktop.dmg"],
      ["stapler", "staple", "Desktop.app"],
    ]);
  });

  it.each([0, 1])(
    "prints the rejection log without stapling on Invalid (exit %i)",
    (exit) => {
      const run = vi.fn().mockReturnValueOnce({
        status: exit,
        stdout: JSON.stringify({ status: "Invalid", id: "submission" }),
      });
      expect(() =>
        notarizeMacRelease(
          "Desktop.dmg",
          "Desktop.app",
          { profile, keychain },
          run,
        ),
      ).toThrow(/Invalid/);
      expect(run).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenLastCalledWith(
        "/usr/bin/xcrun",
        [
          "notarytool",
          "log",
          "submission",
          "--keychain-profile",
          profile,
          "--keychain",
          keychain,
        ],
        { stdio: "inherit" },
      );
    },
  );

  it("stops if app stapling fails", () => {
    const run = vi
      .fn()
      .mockReturnValueOnce({
        status: 0,
        stdout: '{"status":"Accepted","id":"ticket"}',
      })
      .mockReturnValueOnce({ status: 0 })
      .mockReturnValueOnce({ status: 1 });
    expect(() =>
      notarizeMacRelease(
        "Desktop.dmg",
        "Desktop.app",
        { profile, keychain },
        run,
      ),
    ).toThrow(/staple Desktop.app/);
  });

  it("keeps ad hoc builds separate and rejects incomplete signing environments", () => {
    expect(macSigning({})).toBeNull();
    expect(codeSignArgs("Desktop.app", "", null)).toEqual([
      "--force",
      "--sign",
      "-",
      "Desktop.app",
    ]);
    for (const env of [
      { APPLE_SIGNING_IDENTITY: identity },
      { APPLE_NOTARY_KEYCHAIN_PROFILE: profile },
      { APPLE_NOTARY_KEYCHAIN_PATH: keychain },
      { APPLE_SIGNING_IDENTITY: "-", APPLE_NOTARY_KEYCHAIN_PROFILE: profile },
    ])
      expect(() => macSigning(env)).toThrow(/Developer ID/);
    expect(windowsSigner({})).toBeNull();
    expect(() => windowsSigner({ WIN_SIGNTOOL_PATH: "tool" })).toThrow(
      /thumbprint/,
    );
    expect(() => windowsSigner({ WIN_SIGN_THUMBPRINT: "cert" })).toThrow(
      /signtool/,
    );
  });

  it("signs and verifies the app and installer with SHA-256 RFC 3161 timestamps", () => {
    const run = vi.fn();
    const sign = windowsSigner(
      { WIN_SIGNTOOL_PATH: "signtool.exe", WIN_SIGN_THUMBPRINT: "cert" },
      run,
    );
    if (!sign) throw new Error("Missing Windows signer");
    for (const file of ["Open Artifacts.exe", "Desktop-setup.exe"]) {
      sign(file);
      expect(run).toHaveBeenCalledWith(
        "signtool.exe",
        [
          "sign",
          "/fd",
          "SHA256",
          "/sha1",
          "cert",
          "/tr",
          "http://timestamp.digicert.com",
          "/td",
          "SHA256",
          file,
        ],
        expect.anything(),
      );
      expect(run).toHaveBeenLastCalledWith(
        "signtool.exe",
        ["verify", "/pa", "/v", file],
        expect.anything(),
      );
    }
  });
});

describe("desktop-stable promotion", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  function fixture() {
    const dir = mkdtempSync(join(tmpdir(), "oa-release-"));
    dirs.push(dir);
    const files = ["mac-arm64", "mac-x64", "win-x64"].flatMap((id) => {
      const root = join(dir, id);
      mkdirSync(root);
      const name = `Open-Artifacts-1.2.3-${id}${id === "win-x64" ? "-setup.exe" : ".dmg"}`;
      const digest = createHash("sha256").update(id).digest("hex");
      writeFileSync(join(root, name), id);
      writeFileSync(join(root, `${name}.sha256`), `${digest}  ${name}\n`);
      return checkInstaller(root, id, "1.2.3");
    });
    const release = {
      tag_name: "desktop-stable",
      draft: false,
      prerelease: false,
      assets: files.map(({ name, digest }) => ({
        name,
        digest: `sha256:${digest}`,
        size: 10,
        state: "uploaded",
        browser_download_url: `https://github.com/open-artifacts-ai/open-artifacts/releases/download/desktop-stable/${name}`,
      })),
    };
    return { dir, files, release };
  }

  it("checks all six files before creating the release and preserves the server latest tag", () => {
    const { dir, files, release } = fixture();
    const run = vi.fn((...args: string[]) => {
      if (args[1] === "view")
        throw Object.assign(new Error(), { stderr: "release not found" });
      return JSON.stringify(release);
    });
    publishRelease(dir, "1.2.3", "sha", run);
    expect(run).toHaveBeenCalledWith(
      "release",
      "create",
      "desktop-stable",
      ...files.map((f) => f.path),
      "--target",
      "sha",
      "--title",
      expect.any(String),
      "--notes",
      expect.any(String),
      "--latest=false",
    );
    run.mockClear();
    writeFileSync(files[4].path, "tampered");
    expect(() => publishRelease(dir, "1.2.3", "sha", run)).toThrow(/checksum/);
    expect(run).not.toHaveBeenCalled();
  });

  it("checks new uploads before pruning only superseded installers and checksums", () => {
    const { dir, release } = fixture();
    const old = "Open-Artifacts-1.2.2-mac-x64.dmg";
    for (const name of [old, `${old}.sha256`, "notes.md"]) {
      release.assets.push({ ...release.assets[0], name });
    }
    const run = vi.fn((...args: string[]) => {
      if (args[1] === "delete-asset")
        release.assets = release.assets.filter((a) => a.name !== args[3]);
      return JSON.stringify(release);
    });
    publishRelease(dir, "1.2.3", "sha", run);
    expect(run.mock.calls.map((args) => args[1]).slice(0, 3)).toEqual([
      "view",
      "upload",
      "edit",
    ]);
    expect(
      run.mock.calls
        .filter((args) => args[1] === "delete-asset")
        .map((args) => args[3]),
    ).toEqual([old, `${old}.sha256`]);
  });

  it("refuses a ZIP-only release, altered digests and incorrect download URLs", () => {
    for (const change of [
      { name: "Open-Artifacts-1.2.3-win-x64.zip" },
      { digest: "sha256:bad" },
      { browser_download_url: "https://example.com" },
    ]) {
      const { files, release } = fixture();
      Object.assign(release.assets[4], change);
      expect(() => verifyRelease(release, files, "1.2.3")).toThrow(
        /verified installers/,
      );
    }
  });
});
