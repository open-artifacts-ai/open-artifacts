import { createHash } from "node:crypto";
import {
  linkSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  UpdateVerificationError,
  verifyDownloadedArtifactSha512,
  verifyUpdateManifest,
} from "../src/main/update-verifier.ts";

describe("auto-update manifest & SHA-512 artifact verifier", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "oa-desktop-upd-"));
    tempDirs.push(dir);
    return dir;
  }

  const VALID_SHA512 = "a".repeat(128);
  const ALLOWED_ORIGINS = ["https://releases.open-artifacts.com"];

  it("validates strict release manifests, pins HTTPS origins, and rejects downgrades/equal versions", () => {
    const ok = verifyUpdateManifest(
      {
        channel: "desktop-stable",
        version: "1.4.2",
        downloadUrl:
          "https://releases.open-artifacts.com/desktop/OpenArtifacts-1.4.2.zip",
        sha512: VALID_SHA512,
        releaseNotes: ["Faster Yjs offline sync"],
      },
      {
        currentVersion: "1.4.1",
        expectedChannel: "desktop-stable",
        allowedReleaseOrigins: ALLOWED_ORIGINS,
      },
    );
    expect(ok.version).toBe("1.4.2");

    // Equal or downgrade rejected.
    expect(() =>
      verifyUpdateManifest(
        {
          channel: "desktop-stable",
          version: "1.4.1",
          downloadUrl:
            "https://releases.open-artifacts.com/desktop/OpenArtifacts-1.4.1.zip",
          sha512: VALID_SHA512,
        },
        {
          currentVersion: "1.4.1",
          expectedChannel: "desktop-stable",
          allowedReleaseOrigins: ALLOWED_ORIGINS,
        },
      ),
    ).toThrow(UpdateVerificationError);

    expect(() =>
      verifyUpdateManifest(
        {
          channel: "desktop-stable",
          version: "1.3.9",
          downloadUrl:
            "https://releases.open-artifacts.com/desktop/OpenArtifacts-1.3.9.zip",
          sha512: VALID_SHA512,
        },
        {
          currentVersion: "1.4.1",
          expectedChannel: "desktop-stable",
          allowedReleaseOrigins: ALLOWED_ORIGINS,
        },
      ),
    ).toThrow(UpdateVerificationError);

    // SemVer 2.0.0 §11.4 prerelease ordering: alpha.10 > alpha.2 (reject rollback!).
    expect(
      verifyUpdateManifest(
        {
          channel: "desktop-canary",
          version: "1.4.0-alpha.10",
          downloadUrl: "https://releases.open-artifacts.com/canary.zip",
          sha512: VALID_SHA512,
        },
        {
          currentVersion: "1.4.0-alpha.2",
          expectedChannel: "desktop-canary",
          allowedReleaseOrigins: ALLOWED_ORIGINS,
        },
      ).version,
    ).toBe("1.4.0-alpha.10");

    expect(() =>
      verifyUpdateManifest(
        {
          channel: "desktop-canary",
          version: "1.4.0-alpha.2",
          downloadUrl: "https://releases.open-artifacts.com/canary.zip",
          sha512: VALID_SHA512,
        },
        {
          currentVersion: "1.4.0-alpha.10",
          expectedChannel: "desktop-canary",
          allowedReleaseOrigins: ALLOWED_ORIGINS,
        },
      ),
    ).toThrow(UpdateVerificationError);

    // Channel mismatch, untrusted host, HTTP, credentials, and bad SHA-512 all fail closed.
    for (const bad of [
      {
        channel: "desktop-canary",
        version: "1.4.2",
        downloadUrl: "https://releases.open-artifacts.com/a.zip",
        sha512: VALID_SHA512,
      },
      {
        channel: "desktop-stable",
        version: "1.4.2",
        downloadUrl: "https://evil.example.com/a.zip",
        sha512: VALID_SHA512,
      },
      {
        channel: "desktop-stable",
        version: "1.4.2",
        downloadUrl: "http://releases.open-artifacts.com/a.zip",
        sha512: VALID_SHA512,
      },
      {
        channel: "desktop-stable",
        version: "1.4.2",
        downloadUrl: "https://user:pass@releases.open-artifacts.com/a.zip",
        sha512: VALID_SHA512,
      },
      {
        channel: "desktop-stable",
        version: "1.4.2",
        downloadUrl: "https://releases.open-artifacts.com/a.zip",
        sha512: "not-a-sha512",
      },
    ]) {
      expect(() =>
        verifyUpdateManifest(bad, {
          currentVersion: "1.4.1",
          expectedChannel: "desktop-stable",
          allowedReleaseOrigins: ALLOWED_ORIGINS,
        }),
      ).toThrow(UpdateVerificationError);
    }
  });

  it("verifies downloaded artifact SHA-512 in constant time and refuses symlinks, hardlinks, and mismatches", () => {
    const dir = makeTempDir();
    const pkgPath = join(dir, "update.zip");
    const payload = Buffer.from("signed-desktop-release-binary-bytes");
    writeFileSync(pkgPath, payload);
    const expectedHex = createHash("sha512").update(payload).digest("hex");

    expect(verifyDownloadedArtifactSha512(pkgPath, expectedHex)).toEqual({
      ok: true,
      sha512: expectedHex,
      sizeBytes: payload.byteLength,
    });

    // Digest mismatch fails closed.
    expect(() =>
      verifyDownloadedArtifactSha512(pkgPath, "b".repeat(128)),
    ).toThrow(UpdateVerificationError);

    // Oversized cap fails closed.
    expect(() =>
      verifyDownloadedArtifactSha512(pkgPath, expectedHex, { maxBytes: 8 }),
    ).toThrow(UpdateVerificationError);

    // Symlink fails closed.
    const symPath = join(dir, "sym.zip");
    symlinkSync(pkgPath, symPath);
    expect(() => verifyDownloadedArtifactSha512(symPath, expectedHex)).toThrow(
      UpdateVerificationError,
    );

    // Hardlink fails closed.
    const hardPath = join(dir, "hard.zip");
    linkSync(pkgPath, hardPath);
    expect(() => verifyDownloadedArtifactSha512(hardPath, expectedHex)).toThrow(
      UpdateVerificationError,
    );
  });
});
