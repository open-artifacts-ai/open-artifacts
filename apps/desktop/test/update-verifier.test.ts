import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canonicalManifestPayload,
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
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { publicKey: wrongPublicKey } = generateKeyPairSync("ed25519");
  const MANIFEST_PUB_PEM = publicKey
    .export({ type: "spki", format: "pem" })
    .toString();
  const WRONG_PUB_PEM = wrongPublicKey
    .export({ type: "spki", format: "pem" })
    .toString();

  function signManifest(manifest: {
    channel: string;
    version: string;
    downloadUrl: string;
    sha512: string;
    releaseNotes?: readonly string[];
  }) {
    const payload = canonicalManifestPayload(manifest);
    const signature = sign(
      null,
      Buffer.from(payload, "utf8"),
      privateKey,
    ).toString("base64");
    return { ...manifest, signature };
  }

  it("validates Ed25519-signed release manifests, pins HTTPS origins, and rejects downgrades/invalid semver/tampering", () => {
    const validSigned = signManifest({
      channel: "desktop-stable",
      version: "1.4.2",
      downloadUrl:
        "https://releases.open-artifacts.com/desktop/OpenArtifacts-1.4.2.zip",
      sha512: VALID_SHA512,
      releaseNotes: ["Faster Yjs offline sync"],
    });
    const ok = verifyUpdateManifest(validSigned, {
      currentVersion: "1.4.1",
      expectedChannel: "desktop-stable",
      allowedReleaseOrigins: ALLOWED_ORIGINS,
      manifestPublicKeyPem: MANIFEST_PUB_PEM,
    });
    expect(ok.version).toBe("1.4.2");

    // Unsigned, tampered, and wrong-key manifests fail closed.
    const { signature: _omitted, ...unsigned } = validSigned;
    expect(() =>
      verifyUpdateManifest(unsigned, {
        currentVersion: "1.4.1",
        expectedChannel: "desktop-stable",
        allowedReleaseOrigins: ALLOWED_ORIGINS,
        manifestPublicKeyPem: MANIFEST_PUB_PEM,
      }),
    ).toThrow(UpdateVerificationError);

    expect(() =>
      verifyUpdateManifest(
        { ...validSigned, version: "1.4.3" },
        {
          currentVersion: "1.4.1",
          expectedChannel: "desktop-stable",
          allowedReleaseOrigins: ALLOWED_ORIGINS,
          manifestPublicKeyPem: MANIFEST_PUB_PEM,
        },
      ),
    ).toThrow(UpdateVerificationError);

    expect(() =>
      verifyUpdateManifest(validSigned, {
        currentVersion: "1.4.1",
        expectedChannel: "desktop-stable",
        allowedReleaseOrigins: ALLOWED_ORIGINS,
        manifestPublicKeyPem: WRONG_PUB_PEM,
      }),
    ).toThrow(UpdateVerificationError);

    // Equal or downgrade rejected.
    expect(() =>
      verifyUpdateManifest(
        signManifest({
          channel: "desktop-stable",
          version: "1.4.1",
          downloadUrl:
            "https://releases.open-artifacts.com/desktop/OpenArtifacts-1.4.1.zip",
          sha512: VALID_SHA512,
        }),
        {
          currentVersion: "1.4.1",
          expectedChannel: "desktop-stable",
          allowedReleaseOrigins: ALLOWED_ORIGINS,
          manifestPublicKeyPem: MANIFEST_PUB_PEM,
        },
      ),
    ).toThrow(UpdateVerificationError);

    expect(() =>
      verifyUpdateManifest(
        signManifest({
          channel: "desktop-stable",
          version: "1.3.9",
          downloadUrl:
            "https://releases.open-artifacts.com/desktop/OpenArtifacts-1.3.9.zip",
          sha512: VALID_SHA512,
        }),
        {
          currentVersion: "1.4.1",
          expectedChannel: "desktop-stable",
          allowedReleaseOrigins: ALLOWED_ORIGINS,
          manifestPublicKeyPem: MANIFEST_PUB_PEM,
        },
      ),
    ).toThrow(UpdateVerificationError);

    // SemVer 2.0.0 §11.4 prerelease ordering: alpha.10 > alpha.2 (reject rollback!).
    expect(
      verifyUpdateManifest(
        signManifest({
          channel: "desktop-canary",
          version: "1.4.0-alpha.10",
          downloadUrl: "https://releases.open-artifacts.com/canary.zip",
          sha512: VALID_SHA512,
        }),
        {
          currentVersion: "1.4.0-alpha.2",
          expectedChannel: "desktop-canary",
          allowedReleaseOrigins: ALLOWED_ORIGINS,
          manifestPublicKeyPem: MANIFEST_PUB_PEM,
        },
      ).version,
    ).toBe("1.4.0-alpha.10");

    expect(() =>
      verifyUpdateManifest(
        signManifest({
          channel: "desktop-canary",
          version: "1.4.0-alpha.2",
          downloadUrl: "https://releases.open-artifacts.com/canary.zip",
          sha512: VALID_SHA512,
        }),
        {
          currentVersion: "1.4.0-alpha.10",
          expectedChannel: "desktop-canary",
          allowedReleaseOrigins: ALLOWED_ORIGINS,
          manifestPublicKeyPem: MANIFEST_PUB_PEM,
        },
      ),
    ).toThrow(UpdateVerificationError);

    // Strict SemVer 2.0.0 rejections: leading zeros, empty prerelease parts, integer overflow.
    for (const badVersion of [
      "01.4.2",
      "1.04.2",
      "1.4.02",
      "1.4.0-alpha.01",
      "1.4.0-alpha..1",
      "99999999999999999999.0.0",
    ]) {
      expect(() =>
        verifyUpdateManifest(
          signManifest({
            channel: "desktop-stable",
            version: badVersion,
            downloadUrl: "https://releases.open-artifacts.com/a.zip",
            sha512: VALID_SHA512,
          }),
          {
            currentVersion: "1.4.1",
            expectedChannel: "desktop-stable",
            allowedReleaseOrigins: ALLOWED_ORIGINS,
            manifestPublicKeyPem: MANIFEST_PUB_PEM,
          },
        ),
      ).toThrow(UpdateVerificationError);
    }

    // Channel mismatch, untrusted host, HTTP, credentials, and bad SHA-512 all fail closed.
    for (const bad of [
      signManifest({
        channel: "desktop-canary",
        version: "1.4.2",
        downloadUrl: "https://releases.open-artifacts.com/a.zip",
        sha512: VALID_SHA512,
      }),
      signManifest({
        channel: "desktop-stable",
        version: "1.4.2",
        downloadUrl: "https://evil.example.com/a.zip",
        sha512: VALID_SHA512,
      }),
      signManifest({
        channel: "desktop-stable",
        version: "1.4.2",
        downloadUrl: "http://releases.open-artifacts.com/a.zip",
        sha512: VALID_SHA512,
      }),
      signManifest({
        channel: "desktop-stable",
        version: "1.4.2",
        downloadUrl: "https://user:pass@releases.open-artifacts.com/a.zip",
        sha512: VALID_SHA512,
      }),
      signManifest({
        channel: "desktop-stable",
        version: "1.4.2",
        downloadUrl: "https://releases.open-artifacts.com/a.zip",
        sha512: "not-a-sha512",
      }),
    ]) {
      expect(() =>
        verifyUpdateManifest(bad, {
          currentVersion: "1.4.1",
          expectedChannel: "desktop-stable",
          allowedReleaseOrigins: ALLOWED_ORIGINS,
          manifestPublicKeyPem: MANIFEST_PUB_PEM,
        }),
      ).toThrow(UpdateVerificationError);
    }
  });

  it("verifies downloaded artifact SHA-512 in a 0o700 stagingDir with code signature hook and refuses symlinks, hardlinks, and mismatches", () => {
    const dir = makeTempDir();
    chmodSync(dir, 0o700);
    const pkgPath = join(dir, "update.zip");
    const payload = Buffer.from("signed-desktop-release-binary-bytes");
    writeFileSync(pkgPath, payload);
    const expectedHex = createHash("sha512").update(payload).digest("hex");

    const baseOpts = {
      stagingDir: dir,
      verifyCodeSignature: () => true,
    };

    expect(
      verifyDownloadedArtifactSha512(pkgPath, expectedHex, baseOpts),
    ).toEqual({
      ok: true,
      sha512: expectedHex,
      sizeBytes: payload.byteLength,
    });

    // Code signature failure or throw fails closed as UpdateVerificationError.
    expect(() =>
      verifyDownloadedArtifactSha512(pkgPath, expectedHex, {
        stagingDir: dir,
        verifyCodeSignature: () => false,
      }),
    ).toThrow(UpdateVerificationError);

    expect(() =>
      verifyDownloadedArtifactSha512(pkgPath, expectedHex, {
        stagingDir: dir,
        verifyCodeSignature: () => {
          throw new Error("codesign exited 1");
        },
      }),
    ).toThrow(UpdateVerificationError);

    // Digest mismatch fails closed.
    expect(() =>
      verifyDownloadedArtifactSha512(pkgPath, "b".repeat(128), baseOpts),
    ).toThrow(UpdateVerificationError);

    // Oversized cap fails closed.
    expect(() =>
      verifyDownloadedArtifactSha512(pkgPath, expectedHex, {
        ...baseOpts,
        maxBytes: 8,
      }),
    ).toThrow(UpdateVerificationError);

    // Symlink fails closed.
    const symPath = join(dir, "sym.zip");
    symlinkSync(pkgPath, symPath);
    expect(() =>
      verifyDownloadedArtifactSha512(symPath, expectedHex, baseOpts),
    ).toThrow(UpdateVerificationError);

    // Hardlink fails closed.
    const hardPath = join(dir, "hard.zip");
    linkSync(pkgPath, hardPath);
    expect(() =>
      verifyDownloadedArtifactSha512(hardPath, expectedHex, baseOpts),
    ).toThrow(UpdateVerificationError);

    // Artifact outside stagingDir fails closed.
    const otherDir = makeTempDir();
    chmodSync(otherDir, 0o700);
    const outsidePkg = join(otherDir, "outside.zip");
    writeFileSync(outsidePkg, payload);
    expect(() =>
      verifyDownloadedArtifactSha512(outsidePkg, expectedHex, baseOpts),
    ).toThrow(UpdateVerificationError);

    // Group/world-accessible stagingDir fails closed on POSIX.
    if (process.platform !== "win32") {
      const worldDir = makeTempDir();
      chmodSync(worldDir, 0o755);
      const worldPkg = join(worldDir, "update.zip");
      writeFileSync(worldPkg, payload);
      expect(() =>
        verifyDownloadedArtifactSha512(worldPkg, expectedHex, {
          stagingDir: worldDir,
          verifyCodeSignature: () => true,
        }),
      ).toThrow(UpdateVerificationError);

      // Mismatched stagingDir owner UID fails closed on POSIX.
      if (typeof process.getuid === "function") {
        const uidSpy = vi.spyOn(process, "getuid").mockReturnValue(999_999);
        try {
          expect(() =>
            verifyDownloadedArtifactSha512(pkgPath, expectedHex, baseOpts),
          ).toThrow(/owned by the current user/);
        } finally {
          uidSpy.mockRestore();
        }
      }
    }
  });
});
