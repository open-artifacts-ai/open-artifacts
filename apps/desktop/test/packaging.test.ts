import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureElectronBinary,
  loadElectronManifest,
  resolveTargetSpec,
  verifyBufferSha256,
} from "../scripts/ensure-electron.mjs";
import {
  buildPackagedAppPackageJson,
  MAC_BUNDLE_ID,
  MAC_PROTOCOL_SCHEME,
} from "../scripts/package-mac.mjs";
import { stageBusRuntime } from "../scripts/stage-bus.mjs";

const DESKTOP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

describe("Desktop Electron packaging, manifest integrity, bus staging & entitlements", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it("pins Electron v45.6.1 with valid SHA-256 checksums for darwin-arm64, darwin-x64, win32-x64, and linux-x64", () => {
    const manifest = loadElectronManifest();
    expect(manifest.version).toBe("45.6.1");
    for (const target of [
      "darwin-arm64",
      "darwin-x64",
      "win32-x64",
      "linux-x64",
    ]) {
      const spec = resolveTargetSpec(manifest, target);
      expect(spec.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(spec.url).toContain(`v${manifest.version}/${spec.filename}`);
      expect(spec.binaryRelPath.length).toBeGreaterThan(0);
    }
    expect(() => resolveTargetSpec(manifest, "freebsd-x64")).toThrow(
      /Unsupported Electron target/,
    );
  });

  it("verifies SHA-256 checksums, caches verified binaries, respects ELECTRON_SKIP_BINARY_DOWNLOAD, and rejects tampered payloads", async () => {
    const tmp = makeTempDir("oa-elec-fetch-");
    const goodPayload = Buffer.from("fake-electron-zip-bytes", "utf8");
    const goodSha = createHash("sha256").update(goodPayload).digest("hex");
    const manifestPath = join(tmp, "manifest.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        version: "45.6.1",
        baseUrl: "https://example.invalid/electron/v45.6.1",
        targets: {
          "darwin-arm64": {
            filename: "electron-test.zip",
            sha256: goodSha,
            binaryRelPath: "Electron.app/Contents/MacOS/Electron",
          },
        },
      }),
    );

    expect(verifyBufferSha256(goodPayload, goodSha)).toBe(goodSha);
    expect(() =>
      verifyBufferSha256(Buffer.from("tampered", "utf8"), goodSha),
    ).toThrow(/SHA-256 verification failed/);

    // Skip download when ELECTRON_SKIP_BINARY_DOWNLOAD=1 and cache is empty.
    const cacheRoot = join(tmp, "cache");
    const skipped = await ensureElectronBinary({
      manifestPath,
      target: "darwin-arm64",
      cacheRoot,
      env: { ELECTRON_SKIP_BINARY_DOWNLOAD: "1" },
    });
    expect(skipped.skipped).toBe(true);
    expect(skipped.cached).toBe(false);

    // Tampered download fails closed before extraction.
    let extractCalls = 0;
    await expect(
      ensureElectronBinary({
        manifestPath,
        target: "darwin-arm64",
        cacheRoot,
        env: {},
        fetchFn: async () => new Response(Buffer.from("corrupted-zip")),
        extractFn: () => {
          extractCalls += 1;
        },
      }),
    ).rejects.toThrow(/SHA-256 verification failed/);
    expect(extractCalls).toBe(0);

    // Valid download extracts once, writes marker, and hits cache on second call.
    let fetchCalls = 0;
    const first = await ensureElectronBinary({
      manifestPath,
      target: "darwin-arm64",
      cacheRoot,
      env: {},
      fetchFn: async () => {
        fetchCalls += 1;
        return new Response(goodPayload);
      },
      extractFn: (_zipPath: string, stageDir: string) => {
        extractCalls += 1;
        const binDir = join(stageDir, "Electron.app", "Contents", "MacOS");
        mkdirSync(binDir, { recursive: true });
        writeFileSync(join(binDir, "Electron"), "#!/bin/sh\n");
      },
    });
    expect(first.cached).toBe(false);
    expect(fetchCalls).toBe(1);
    expect(extractCalls).toBe(1);
    expect(existsSync(first.binaryPath)).toBe(true);

    const second = await ensureElectronBinary({
      manifestPath,
      target: "darwin-arm64",
      cacheRoot,
      env: {},
      fetchFn: async () => {
        fetchCalls += 1;
        return new Response(goodPayload);
      },
      extractFn: () => {
        extractCalls += 1;
      },
    });
    expect(second.cached).toBe(true);
    expect(second.binaryPath).toBe(first.binaryPath);
    expect(fetchCalls).toBe(1);
    expect(extractCalls).toBe(1);
  });

  it("stages @open-artifacts/bus dist/index.js and assets into resources/runtime/oa-bus.mjs", () => {
    const tmp = makeTempDir("oa-stage-bus-");
    const fakeBusDir = join(tmp, "bus-pkg");
    const outResources = join(tmp, "resources");
    mkdirSync(join(fakeBusDir, "dist"), { recursive: true });
    mkdirSync(join(fakeBusDir, "assets"), { recursive: true });
    writeFileSync(
      join(fakeBusDir, "dist", "index.js"),
      "#!/usr/bin/env node\nconsole.log('oa-bus');\n",
    );
    writeFileSync(
      join(fakeBusDir, "assets", "skill.md"),
      "# Bus Skill\n",
      "utf8",
    );

    const res = stageBusRuntime({
      busPkgDir: fakeBusDir,
      resourcesDir: outResources,
      skipBuild: true,
    });
    expect(res.entryPath).toBe(join(outResources, "runtime", "oa-bus.mjs"));
    expect(existsSync(res.entryPath)).toBe(true);
    expect(existsSync(join(outResources, "assets", "skill.md"))).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(res.entryPath).mode & 0o111).toBeGreaterThan(0);
    }
  });

  it("ships minimal macOS entitlements, Windows 11 NSIS packaging config, and valid static icons", () => {
    const entitlements = readFileSync(
      join(DESKTOP_ROOT, "packaging", "entitlements.mac.plist"),
      "utf8",
    );
    expect(entitlements).toContain("com.apple.security.cs.allow-jit");
    expect(entitlements).toContain(
      "com.apple.security.cs.allow-unsigned-executable-memory",
    );
    expect(entitlements).toContain("com.apple.security.network.client");
    expect(entitlements).toContain("com.apple.security.network.server");
    expect(entitlements).toContain(
      "com.apple.security.files.user-selected.read-write",
    );
    // Explicitly no invasive OS privacy entitlements.
    expect(entitlements).not.toContain("device.camera");
    expect(entitlements).not.toContain("device.audio-input");
    expect(entitlements).not.toContain("personal-information");
    expect(entitlements).not.toContain("files.all");

    const winYml = readFileSync(
      join(DESKTOP_ROOT, "packaging", "electron-builder.win.yml"),
      "utf8",
    );
    expect(winYml).toContain(`appId: ${MAC_BUNDLE_ID}`);
    expect(winYml).toContain(`- ${MAC_PROTOCOL_SCHEME}`);
    expect(winYml).toContain("target: nsis");
    expect(winYml).toContain("resources/runtime/oa-bus.mjs");

    // Packaged app package.json uses ESM and points at self-contained electron-main.mjs.
    const appPkg = buildPackagedAppPackageJson("0.424.0");
    expect(appPkg.type).toBe("module");
    expect(appPkg.main).toBe("./dist/main/electron-main.mjs");

    // Static brand icons exist with valid PNG / ICO headers.
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    for (const rel of [
      "resources/icons/tray-iconTemplate.png",
      "resources/icons/tray-iconTemplate@2x.png",
      "resources/icons/tray-icon.png",
      "packaging/icons/icon.png",
    ]) {
      const buf = readFileSync(join(DESKTOP_ROOT, rel));
      expect(buf.subarray(0, 4).equals(pngSig)).toBe(true);
    }
    const icoBuf = readFileSync(
      join(DESKTOP_ROOT, "packaging", "icons", "icon.ico"),
    );
    expect(icoBuf.subarray(0, 4).equals(Buffer.from([0, 0, 1, 0]))).toBe(true);
    expect(
      existsSync(join(DESKTOP_ROOT, "packaging", "icons", "icon.svg")),
    ).toBe(true);
  });

  it("produces a self-contained dist/main/electron-main.mjs with zero non-node bare imports when built", () => {
    const builtMain = join(DESKTOP_ROOT, "dist", "main", "electron-main.mjs");
    if (!existsSync(builtMain)) return;
    const head = readFileSync(builtMain, "utf8").slice(0, 4096);
    const importMatches = [
      ...head.matchAll(/^import\s+[^;]+from\s+"([^"]+)"/gm),
    ];
    expect(importMatches.length).toBeGreaterThan(0);
    for (const m of importMatches) {
      expect(m[1]).toMatch(/^node:/);
    }
  });
});
