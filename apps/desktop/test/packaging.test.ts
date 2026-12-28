import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Data, NtExecutable, NtExecutableResource, Resource } from "resedit";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  hasPreloads,
  preloadNames,
  stagePreloads,
} from "../scripts/desktop-preloads.mjs";
import {
  ensureElectronBinary,
  loadElectronManifest,
  resolveTargetSpec,
  verifyBufferSha256,
} from "../scripts/ensure-electron.mjs";
import {
  assertMacAppArch,
  assertMacAppIcon,
  buildPackagedAppPackageJson,
  configureInfoPlist,
  MAC_APPLE_EVENTS_USAGE,
  MAC_BUNDLE_ID,
  MAC_LIPO_ARCH,
  MAC_PROTOCOL_SCHEME,
  macIconFile,
  parseMacArchArg,
  readMacBinaryArchs,
  resolveDesktopVersion,
  resolveMacArch,
  signMacAppBundle,
  stageMacIcon,
} from "../scripts/package-mac.mjs";
import {
  packageWinApp,
  parseWindowsArgs,
  stampWindowsExecutable,
} from "../scripts/package-win.mjs";
import {
  assertBundledBusVersion,
  stageBusRuntime,
} from "../scripts/stage-bus.mjs";
import { assertWindowsResources } from "../scripts/verify-win-resources.mjs";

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

  it("ships Find alongside the chrome and tray preloads in both packages", () => {
    const root = makeTempDir("oa-preloads-");
    const app = join(root, "app");
    const dir = join("dist", "preload");
    mkdirSync(join(root, dir), { recursive: true });
    mkdirSync(join(app, dir), { recursive: true });
    for (const name of ["entry", "tray", "stale"])
      writeFileSync(join(root, dir, `${name}.cjs`), name);
    expect(hasPreloads(root)).toBe(false);
    writeFileSync(join(root, dir, "find.cjs"), "find");
    expect(hasPreloads(root)).toBe(true);
    stagePreloads(root, app);
    expect(readFileSync(join(app, dir, "find.cjs"), "utf8")).toBe("find");
    expect(hasPreloads(app)).toBe(true);
    expect(existsSync(join(app, dir, "stale.cjs"))).toBe(false);
  });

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
    const stagedNode = join(
      outResources,
      "runtime",
      process.platform === "win32" ? "node.exe" : "node",
    );
    expect(
      execFileSync(stagedNode, [res.entryPath], {
        env: {
          HOME: tmp,
          USERPROFILE: tmp,
          PATH: "",
          SystemRoot: process.env.SystemRoot,
        },
        encoding: "utf8",
        windowsHide: true,
      }).trim(),
    ).toBe("oa-bus");
    expect(existsSync(join(outResources, "assets", "skill.md"))).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(res.entryPath).mode & 0o111).toBeGreaterThan(0);
    }
  });

  /**
   * A stand-in for @open-artifacts/bus: its bundle script stamps
   * OA_BUS_CLI_VERSION the way the real scripts/bundle.mjs does, and counts
   * its runs. `built` leaves a dist already built with that version.
   */
  function makeFakeBusPackage(opts: {
    built?: string;
    ignoresVersion?: boolean;
  }): { dir: string; builds: () => number } {
    const dir = join(makeTempDir("oa-stage-bus-version-"), "bus-pkg");
    mkdirSync(join(dir, "scripts"), { recursive: true });
    const stamped = opts.ignoresVersion
      ? '"0.0.0"'
      : 'process.env.OA_BUS_CLI_VERSION || "0.0.0"';
    writeFileSync(
      join(dir, "scripts", "bundle.mjs"),
      [
        'import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const root = join(import.meta.dirname, "..");',
        `const version = ${stamped};`,
        'mkdirSync(join(root, "dist"), { recursive: true });',
        'appendFileSync(join(root, "builds.log"), "build\\n");',
        'writeFileSync(join(root, "dist", "index.js"),',
        // biome-ignore lint/suspicious/noTemplateCurlyInString: the fake bundle script's own template.
        "  `console.log(${JSON.stringify(`oa-bus ${version}`)});\\n`);",
        "",
      ].join("\n"),
    );
    if (opts.built !== undefined) {
      mkdirSync(join(dir, "dist"), { recursive: true });
      writeFileSync(
        join(dir, "dist", "index.js"),
        `console.log(${JSON.stringify(`oa-bus ${opts.built}`)});\n`,
      );
    }
    return {
      dir,
      builds: () =>
        existsSync(join(dir, "builds.log"))
          ? readFileSync(join(dir, "builds.log"), "utf8").trim().split("\n")
              .length
          : 0,
    };
  }

  function runStaged(entryPath: string): string {
    return execFileSync(process.execPath, [entryPath, "--version"], {
      encoding: "utf8",
    }).trim();
  }

  it("stamps the staged oa-bus with the packager's version, rebuilding a dist that reports 0.0.0", () => {
    const bus = makeFakeBusPackage({ built: "0.0.0" });
    const res = stageBusRuntime({
      busPkgDir: bus.dir,
      resourcesDir: join(dirname(bus.dir), "resources"),
      version: "1.2.3",
    });
    expect(bus.builds()).toBe(1);
    expect(res.version).toBe("1.2.3");
    expect(runStaged(res.entryPath)).toBe("oa-bus 1.2.3");
  });

  it("stamps the version the packager resolves when none is passed", () => {
    const bus = makeFakeBusPackage({});
    const res = stageBusRuntime({
      busPkgDir: bus.dir,
      resourcesDir: join(dirname(bus.dir), "resources"),
    });
    expect(resolveDesktopVersion()).not.toBe("0.0.0");
    expect(res.version).toBe(resolveDesktopVersion());
    expect(runStaged(res.entryPath)).toBe(`oa-bus ${resolveDesktopVersion()}`);
  });

  it("does not rebuild a dist that already carries the version", () => {
    const bus = makeFakeBusPackage({ built: "1.2.3" });
    const res = stageBusRuntime({
      busPkgDir: bus.dir,
      resourcesDir: join(dirname(bus.dir), "resources"),
      version: "1.2.3",
    });
    expect(bus.builds()).toBe(0);
    expect(runStaged(res.entryPath)).toBe("oa-bus 1.2.3");
  });

  it("refuses to stage a helper that still reports 0.0.0 after the build", () => {
    const bus = makeFakeBusPackage({ ignoresVersion: true });
    expect(() =>
      stageBusRuntime({
        busPkgDir: bus.dir,
        resourcesDir: join(dirname(bus.dir), "resources"),
        version: "1.2.3",
      }),
    ).toThrow(/0\.0\.0/);
    expect(bus.builds()).toBe(1);
  });

  it("the packaged check fails on 0.0.0, on another version and on unreadable output", () => {
    expect(assertBundledBusVersion("oa-bus 1.2.3\n", "1.2.3")).toBe("1.2.3");
    expect(() => assertBundledBusVersion("oa-bus 0.0.0", "1.2.3")).toThrow(
      /0\.0\.0/,
    );
    // Even a packager that somehow resolved 0.0.0 does not make it a release.
    expect(() => assertBundledBusVersion("oa-bus 0.0.0", "0.0.0")).toThrow(
      /0\.0\.0/,
    );
    expect(() => assertBundledBusVersion("oa-bus 1.2.2", "1.2.3")).toThrow(
      /1\.2\.2.*1\.2\.3/,
    );
    expect(() => assertBundledBusVersion("", "1.2.3")).toThrow(/--version/);
    expect(() => assertBundledBusVersion("1.2.3", "1.2.3")).toThrow(
      /--version/,
    );
  });

  it("ships minimal macOS entitlements and Windows 11 NSIS packaging config", () => {
    const entitlements = readFileSync(
      join(DESKTOP_ROOT, "packaging", "entitlements.mac.plist"),
      "utf8",
    );
    expect(entitlements).toContain("com.apple.security.cs.allow-jit");
    // Leo's pick of 2026-12-12 (#4270): the app may ask to control another app,
    // so the onboarding Restart button can quit and reopen Claude Desktop.
    expect(entitlements).toContain(
      "com.apple.security.automation.apple-events",
    );
    // Explicitly no unsigned-executable-memory or invasive OS privacy entitlements.
    expect(entitlements).not.toContain("allow-unsigned-executable-memory");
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
    for (const name of preloadNames)
      expect(winYml).toContain(`- dist/preload/${name}.cjs`);
    expect(winYml).toContain("icon: packaging/icons/icon.ico");
    expect(winYml).toContain("resources/runtime/oa-bus.mjs");
    expect(winYml).toContain("- node.exe");

    // Packaged app package.json uses ESM and points at self-contained electron-main.mjs.
    const appPkg = buildPackagedAppPackageJson("0.424.0");
    expect(appPkg.type).toBe("module");
    expect(appPkg.main).toBe("./dist/main/electron-main.mjs");
  });

  function expectSquarePng(png: Buffer, size: number) {
    expect(png.toString("hex", 0, 8)).toBe("89504e470d0a1a0a");
    expect(png.toString("ascii", 12, 16)).toBe("IHDR");
    expect(png.readUInt32BE(16)).toBe(size);
    expect(png.readUInt32BE(20)).toBe(size);
  }

  it("ships a 1024px Dock master and 1x and 2x menu bar templates", () => {
    const packaging = join(DESKTOP_ROOT, "packaging", "icons");
    const tray = join(DESKTOP_ROOT, "resources", "icons");
    expect(existsSync(join(packaging, "icon.svg"))).toBe(true);
    expectSquarePng(readFileSync(join(packaging, "icon.png")), 1024);
    expectSquarePng(readFileSync(join(tray, "tray-iconTemplate.png")), 18);
    expectSquarePng(readFileSync(join(tray, "tray-iconTemplate@2x.png")), 36);
  });

  it("ships all ten Windows ICO sizes and uses the 32px frame for the tray", () => {
    const ico = readFileSync(join(DESKTOP_ROOT, "packaging/icons/icon.ico"));
    const tray = readFileSync(
      join(DESKTOP_ROOT, "resources/icons/tray-icon.png"),
    );
    const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
    expect(ico.readUInt16LE(0)).toBe(0); // Reserved
    expect(ico.readUInt16LE(2)).toBe(1); // Icon
    expect(ico.readUInt16LE(4)).toBe(sizes.length);
    for (const [index, size] of sizes.entries()) {
      const entry = 6 + index * 16;
      // ICO encodes a 256px dimension as zero.
      expect(ico[entry] || 256).toBe(size);
      expect(ico[entry + 1] || 256).toBe(size);
      const length = ico.readUInt32LE(entry + 8);
      const offset = ico.readUInt32LE(entry + 12);
      const frame = ico.subarray(offset, offset + length);
      expect(frame.length).toBe(length);
      expectSquarePng(frame, size);
      if (size === 32) expect(frame).toEqual(tray);
    }
  });

  it("separates staging, signed packaging and hashing from one-step Windows builds", () => {
    expect(parseWindowsArgs([])).toEqual({});
    expect(parseWindowsArgs(["--installer"])).toEqual({ installer: true });
    expect(parseWindowsArgs(["--stage"])).toEqual({ stage: true });
    expect(parseWindowsArgs(["--", "--installer", "--azure"])).toEqual({
      installer: true,
      azure: true,
    });
    expect(parseWindowsArgs(["--checksum"])).toEqual({ checksum: true });
    for (const args of [
      ["--stage", "--installer"],
      ["--checksum", "--stage"],
      ["--checksum", "--installer"],
      ["--azure"],
      ["--installer", "--azuer"],
    ])
      expect(() => parseWindowsArgs(args)).toThrow();
  });

  it("never rebuilds a missing Azure-signed app or runtime from unsigned sources", async () => {
    const desktopRoot = makeTempDir("oa-azure-");
    const options = { desktopRoot, installer: true, azure: true };
    const staged = join(desktopRoot, "release", "win-x64", "Open Artifacts");
    await expect(packageWinApp(options)).rejects.toThrow(/staged app/);
    mkdirSync(staged, { recursive: true });
    const exe = join(staged, "Open Artifacts.exe");
    writeFileSync(exe, "signed app");
    await expect(packageWinApp(options)).rejects.toThrow(/runtime/);
    expect(readFileSync(exe, "utf8")).toBe("signed app");
  });

  it("uses the same signed files for NSIS and ZIP and defers the setup hash", async () => {
    const desktopRoot = makeTempDir("oa-azure-ready-");
    const release = join(desktopRoot, "release", "win-x64");
    const staged = join(release, "Open Artifacts");
    const setup = join(release, "Open-Artifacts-1.2.3-win-x64-setup.exe");
    const files = ["Open Artifacts.exe", "resources/runtime/node.exe"];
    mkdirSync(join(staged, "resources", "runtime"), { recursive: true });
    for (const file of files)
      writeFileSync(join(staged, file), `signed ${file}`);
    const build = vi.fn(({ prepackaged }: { prepackaged: string }) => {
      expect(prepackaged).toBe(staged);
      for (const file of files)
        expect(readFileSync(join(prepackaged, file), "utf8")).toBe(
          `signed ${file}`,
        );
      writeFileSync(setup, "unsigned setup");
    });
    vi.doMock("electron-builder", () => ({
      build,
      Platform: { WINDOWS: { createTarget: vi.fn() } },
      Arch: { x64: 1 },
    }));
    try {
      const { zipPath } = await packageWinApp({
        desktopRoot,
        version: "1.2.3",
        installer: true,
        runPublisherCheck: () => "CN=Fixture",
        azure: true,
      });
      const updateConfig = JSON.parse(
        readFileSync(join(staged, "resources/app-update.yml"), "utf8"),
      );
      expect(updateConfig.publisherName).toBe("CN=Fixture");
      expect(updateConfig.url).toBe(
        "https://downloads.open-artifacts.com/desktop/",
      );
      expect(build).toHaveBeenCalledOnce();
      expect(existsSync(`${setup}.sha256`)).toBe(false);
      for (const file of files) {
        const path = `Open Artifacts/${file}`;
        const bytes =
          process.platform === "win32"
            ? execFileSync("tar", ["-xOf", zipPath, path])
            : execFileSync("unzip", ["-p", zipPath, path]);
        expect(bytes.toString()).toBe(`signed ${file}`);
      }
    } finally {
      vi.doUnmock("electron-builder");
    }
  });

  it("stamps the PE version and replaces Electron's icon before packaging", () => {
    const file = join(makeTempDir("oa-pe-"), "Open Artifacts.exe");
    const icon = join(DESKTOP_ROOT, "packaging/icons/icon.ico");
    const language = { lang: 1033, codepage: 1200 };
    const exe = NtExecutable.createEmpty(false, false);
    const res = NtExecutableResource.from(exe);
    const version = Resource.VersionInfo.createEmpty();
    version.lang = language.lang;
    version.setStringValues(language, { ProductName: "Electron" });
    version.outputToResourceEntries(res.entries);
    Resource.IconGroupEntry.replaceIconsForResource(
      res.entries,
      1,
      language.lang,
      [Data.IconFile.from(readFileSync(icon)).icons[0].data],
    );
    function writeFixture(level: string) {
      res.replaceResourceEntryFromString(
        24,
        1,
        language.lang,
        `<requestedExecutionLevel level="${level}" uiAccess="false"/>`,
      );
      res.outputResource(exe);
      writeFileSync(file, Buffer.from(exe.generate()));
    }
    writeFixture("requireAdministrator");
    expect(() => assertWindowsResources(file)).toThrow(/asInvoker/);
    writeFixture("asInvoker");
    expect(() => assertWindowsResources(file)).toThrow(/icon count/);

    stampWindowsExecutable(file, "1.512.3", icon);
    assertWindowsResources(file);
    const { entries } = NtExecutableResource.from(
      NtExecutable.from(readFileSync(file)),
    );
    const [info] = Resource.VersionInfo.fromEntries(entries);
    expect(info.getStringValues(language)).toMatchObject({
      ProductName: "Open Artifacts",
      FileDescription: "Open Artifacts",
      OriginalFilename: "Open Artifacts.exe",
      FileVersion: "1.512.3",
      ProductVersion: "1.512.3",
    });
    expect(info.fixedInfo).toMatchObject({
      productVersionMS: (1 << 16) | 512,
      productVersionLS: 3 << 16,
      fileVersionMS: (1 << 16) | 512,
      fileVersionLS: 3 << 16,
    });
  });

  it("builds one-click NSIS for the current user and pairs protocol registration with guarded removal", () => {
    const packaging = join(DESKTOP_ROOT, "packaging");
    const config = readFileSync(
      join(packaging, "electron-builder.win.yml"),
      "utf8",
    );
    expect(config).toContain("oneClick: true");
    expect(config).toContain("perMachine: false");
    expect(config).toContain("packElevateHelper: false");
    expect(config).toContain("createStartMenuShortcut: true");
    expect(config).toContain("include: packaging/installer.nsh");
    expect(config).not.toContain("fileAssociations:");
    const nsis = readFileSync(join(packaging, "installer.nsh"), "utf8");
    const [install, uninstall] = nsis.split("!macro customUnInstall");
    expect(install).toContain(`Software\\Classes\\${MAC_PROTOCOL_SCHEME}`);
    expect(install).toContain("!macro customInstall");
    expect(install).toContain('"URL Protocol" ""');
    expect(install).toContain('"$appExe" "%1"');
    expect(uninstall).toMatch(/ReadRegStr.*shell\\open\\command/);
    expect(uninstall).toMatch(
      /\$\{If\}.*\$INSTDIR.*"%1"[^\n]*\n\s*DeleteRegKey HKCU/,
    );
    expect(nsis).not.toContain("HKLM");
  });

  it("lets only the outer macOS app ask to control other apps, and tells macOS why", () => {
    // Electron's helpers and frameworks keep JIT only.
    const nested = readFileSync(
      join(DESKTOP_ROOT, "packaging", "entitlements.mac.inherit.plist"),
      "utf8",
    );
    const nestedKeys = [...nested.matchAll(/<key>([^<]+)<\/key>/g)].map(
      (m) => m[1],
    );
    expect(nestedKeys).toEqual(["com.apple.security.cs.allow-jit"]);
    const outer = readFileSync(
      join(DESKTOP_ROOT, "packaging", "entitlements.mac.plist"),
      "utf8",
    );
    expect(
      [...outer.matchAll(/<key>([^<]+)<\/key>/g)].map((m) => m[1]),
    ).toEqual([
      "com.apple.security.cs.allow-jit",
      "com.apple.security.automation.apple-events",
    ]);

    // Signing: every nested target gets the nested file, the bundle itself the outer one.
    const tmp = makeTempDir("oa-sign-");
    const bundle = join(tmp, "Open Artifacts.app");
    const frameworks = join(bundle, "Contents", "Frameworks");
    const fw = join(frameworks, "Electron Framework.framework");
    mkdirSync(join(fw, "Versions", "A", "Helpers"), { recursive: true });
    mkdirSync(join(fw, "Versions", "A", "Libraries"), { recursive: true });
    writeFileSync(
      join(fw, "Versions", "A", "Helpers", "chrome_crashpad_handler"),
      "",
    );
    writeFileSync(
      join(fw, "Versions", "A", "Libraries", "libffmpeg.dylib"),
      "",
    );
    mkdirSync(join(frameworks, "Open Artifacts Helper (Renderer).app"));
    const signed: Array<{ target: string; entitlements: string | null }> = [];
    signMacAppBundle(
      bundle,
      "Developer ID Application: Test",
      "OUTER",
      "NESTED",
      (target: string, _identity: string, entitlements: string | null) => {
        signed.push({ target: target.slice(tmp.length + 1), entitlements });
      },
    );
    expect(signed.at(-1)).toEqual({
      target: "Open Artifacts.app",
      entitlements: "OUTER",
    });
    const nestedSigned = signed.slice(0, -1);
    expect(nestedSigned.map((s) => s.entitlements).sort()).toEqual([
      "NESTED",
      "NESTED",
      "NESTED",
      null,
    ]);
    expect(nestedSigned.some((s) => s.entitlements === "OUTER")).toBe(false);

    // The sentence macOS shows with its question. Plain words, no em dash.
    expect(MAC_APPLE_EVENTS_USAGE).toBe(
      "Open Artifacts only uses this to quit and reopen the app when you click Restart.",
    );
  });

  it("replaces template icons, preserves unrelated resources and rejects stale packaged artwork", () => {
    const tmp = makeTempDir("oa-mac-icon-");
    const app = join(tmp, "Open Artifacts.app");
    const resources = join(app, "Contents", "Resources");
    mkdirSync(join(resources, "icons"), { recursive: true });
    const tray = join(resources, "icons", "tray-iconTemplate.png");
    writeFileSync(tray, "tray");
    for (const name of ["electron.icns", "icon.icns", "Assets.car"])
      writeFileSync(join(resources, name), "template");

    const official = readFileSync(
      join(DESKTOP_ROOT, "packaging", "icons", "icon.png"),
    );
    const digest = createHash("sha256").update(official).digest("hex");
    const file = `OpenArtifacts-${digest.slice(0, 12)}.icns`;
    const icon = join(resources, file);
    const dock = join(resources, "icons", "icon.png");
    stageMacIcon(resources, tmp, DESKTOP_ROOT, (png: string, out: string) => {
      expect(readFileSync(png).equals(official)).toBe(true);
      writeFileSync(
        out,
        Buffer.from("69636e73000000106963313000000008", "hex"),
      );
    });
    const check = (extra = {}) =>
      assertMacAppIcon(app, DESKTOP_ROOT, () => ({
        CFBundleIconFile: file,
        ...extra,
      }));
    expect(check()).toBe(icon);
    expect(readFileSync(dock).equals(official)).toBe(true);
    expect(readFileSync(tray, "utf8")).toBe("tray");

    expect(() => check({ CFBundleIconFile: "icon.icns" })).toThrow(
      /CFBundleIconFile/,
    );
    for (const key of [
      "CFBundleIconName",
      "CFBundleIcons",
      "CFBundleIconFiles",
    ])
      expect(() => check({ [key]: "Electron" })).toThrow(/CFBundleIconFile/);
    for (const name of ["electron.icns", "Assets.car"]) {
      writeFileSync(join(resources, name), "stale");
      expect(() => check()).toThrow(/conflicting/);
      rmSync(join(resources, name));
    }
    writeFileSync(dock, "old");
    expect(() => check()).toThrow(/Dock PNG/);
    writeFileSync(dock, official);
    writeFileSync(icon, "icns-truncated");
    expect(() => check()).toThrow(/Invalid macOS icon/);
    rmSync(icon);
    expect(() => check()).toThrow(/Missing/);
    expect(() => stageMacIcon(resources, tmp, tmp)).toThrow(/ENOENT/);
  });

  it("signs ShipIt before Squirrel.framework and skips non-code resources", () => {
    const bundle = join(makeTempDir("oa-shipit-"), "Open Artifacts.app");
    const framework = join(
      bundle,
      "Contents",
      "Frameworks",
      "Squirrel.framework",
    );
    const resources = join(framework, "Versions", "A", "Resources");
    mkdirSync(resources, { recursive: true });
    const shipIt = join(resources, "ShipIt");
    writeFileSync(shipIt, Buffer.from("cffaedfe", "hex"));
    writeFileSync(join(resources, "Info.plist"), "<plist/>");
    const sign = vi.fn();
    signMacAppBundle(bundle, "Developer ID", "outer", "nested", sign);
    expect(sign.mock.calls).toEqual([
      [shipIt, "Developer ID", "nested"],
      [framework, "Developer ID", "nested"],
      [bundle, "Developer ID", "outer"],
    ]);
  });

  it.skipIf(process.platform !== "darwin")(
    "writes the Automation sentence and selects only the generated app icon in Info.plist",
    () => {
      const tmp = makeTempDir("oa-plist-");
      const app = join(tmp, "Open Artifacts.app");
      const resources = join(app, "Contents", "Resources");
      mkdirSync(resources, { recursive: true });
      const plist = join(app, "Contents", "Info.plist");
      writeFileSync(
        plist,
        `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>Electron</string>
<key>CFBundleIconFile</key><string>electron.icns</string>
<key>CFBundleIconName</key><string>AppIcon</string>
<key>CFBundleIcons</key><dict/>
<key>CFBundleIconFiles</key><array><string>Electron</string></array>
</dict></plist>
`,
      );
      configureInfoPlist(plist, "1.2.3");
      const read = (key: string) =>
        execFileSync("/usr/bin/plutil", ["-extract", key, "raw", plist], {
          encoding: "utf8",
        }).trim();
      expect(read("NSUserNotificationAlertStyle")).toBe("alert");
      expect(read("NSAppleEventsUsageDescription")).toBe(
        MAC_APPLE_EVENTS_USAGE,
      );
      expect(read("CFBundleIdentifier")).toBe(MAC_BUNDLE_ID);
      expect(read("CFBundleIconFile")).toBe(macIconFile());
      expect(read("CFBundleShortVersionString")).toBe("1.2.3");
      stageMacIcon(resources, tmp);
      const icns = assertMacAppIcon(app);
      const iconset = join(tmp, "check.iconset");
      execFileSync("/usr/bin/iconutil", ["-c", "iconset", icns, "-o", iconset]);
      expect(
        statSync(join(iconset, "icon_512x512@2x.png")).size,
      ).toBeGreaterThan(0);
    },
    30_000,
  );

  it("packages for Apple Silicon or Intel only, and reads --arch strictly", () => {
    // No --arch: the machine's own chip.
    expect(resolveMacArch(undefined, "arm64")).toBe("arm64");
    expect(resolveMacArch(undefined, "x64")).toBe("x64");
    // An Apple Silicon machine can build the Intel app, and the other way round.
    expect(resolveMacArch("x64", "arm64")).toBe("x64");
    expect(resolveMacArch("arm64", "x64")).toBe("arm64");
    // Anything else stops before a download or a build.
    for (const bad of ["universal", "x86_64", "ia32", ""]) {
      expect(() => resolveMacArch(bad, "arm64")).toThrow(
        /Unsupported macOS arch/,
      );
    }

    expect(parseMacArchArg(["node", "package-mac.mjs"])).toBeUndefined();
    expect(parseMacArchArg(["node", "package-mac.mjs", "--arch", "x64"])).toBe(
      "x64",
    );
    // pnpm may pass its own "--" through in front of the script's flags.
    expect(
      parseMacArchArg(["node", "package-mac.mjs", "--", "--arch", "arm64"]),
    ).toBe("arm64");
    // A bare --arch must not quietly fall back to the machine's own chip:
    // that would upload an Apple Silicon app under an Intel name.
    expect(() =>
      parseMacArchArg(["node", "package-mac.mjs", "--arch"]),
    ).toThrow(/--arch needs a value/);
    expect(() =>
      parseMacArchArg(["node", "package-mac.mjs", "--arch", "--verbose"]),
    ).toThrow(/--arch needs a value/);
    expect(() =>
      parseMacArchArg(["node", "package-mac.mjs", "--arch", "universal"]),
    ).toThrow(/Unsupported macOS arch/);
  });

  it("refuses a macOS bundle whose binaries are built for another chip", () => {
    // What `lipo -archs` prints for each package arch.
    expect(MAC_LIPO_ARCH).toEqual({ arm64: "arm64", x64: "x86_64" });

    const tmp = makeTempDir("oa-arch-");
    const bundle = join(tmp, "Open Artifacts.app");
    const mainBin = join(bundle, "Contents", "MacOS", "Open Artifacts");
    const fwBin = join(
      bundle,
      "Contents",
      "Frameworks",
      "Electron Framework.framework",
      "Versions",
      "A",
      "Electron Framework",
    );
    mkdirSync(dirname(mainBin), { recursive: true });
    mkdirSync(dirname(fwBin), { recursive: true });
    writeFileSync(mainBin, "");
    writeFileSync(fwBin, "");

    const seen: string[] = [];
    const reads = (archs: Record<string, string[]>) => (path: string) => {
      seen.push(path);
      return archs[path] ?? [];
    };

    // Every checked binary is Intel: passes, and both were looked at.
    expect(
      assertMacAppArch(
        bundle,
        "x64",
        reads({ [mainBin]: ["x86_64"], [fwBin]: ["x86_64"] }),
      ),
    ).toBe("x86_64");
    expect(seen.sort()).toEqual([fwBin, mainBin].sort());

    // An Apple Silicon app under an Intel name.
    expect(() =>
      assertMacAppArch(
        bundle,
        "x64",
        reads({ [mainBin]: ["arm64"], [fwBin]: ["arm64"] }),
      ),
    ).toThrow(/built for arm64, not x86_64/);
    // The launcher is right but the framework is not.
    expect(() =>
      assertMacAppArch(
        bundle,
        "x64",
        reads({ [mainBin]: ["x86_64"], [fwBin]: ["arm64"] }),
      ),
    ).toThrow(/Electron Framework.*built for arm64, not x86_64/);
    // A fat binary is not the thin build the file name promises.
    expect(() =>
      assertMacAppArch(
        bundle,
        "arm64",
        reads({ [mainBin]: ["x86_64", "arm64"], [fwBin]: ["arm64"] }),
      ),
    ).toThrow(/built for x86_64 arm64, not arm64/);
    // lipo printed nothing.
    expect(() => assertMacAppArch(bundle, "x64", reads({}))).toThrow(
      /built for nothing, not x86_64/,
    );
    // No launcher at all is not a pass.
    rmSync(mainBin);
    expect(() =>
      assertMacAppArch(bundle, "x64", reads({ [fwBin]: ["x86_64"] })),
    ).toThrow(/missing/);
  });

  it("checks nested Mach-O files by header, including non-executable resources", () => {
    const bundle = join(makeTempDir("oa-arch-nested-"), "Open Artifacts.app");
    const put = (path: string, header: string) => {
      const file = join(bundle, "Contents", path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, Buffer.from(header, "hex"), { mode: 0o644 });
      return file;
    };
    const binaries = [
      put("MacOS/Open Artifacts", "cffaedfe"),
      put(
        "Frameworks/Electron Framework.framework/Versions/A/Electron Framework",
        "cffaedfe",
      ),
      put("Frameworks/Helper.app/Contents/MacOS/Helper", "feedface"),
      put(
        "Frameworks/Squirrel.framework/Versions/A/Resources/ShipIt",
        "cefaedfe",
      ),
      put("Frameworks/Libraries/lib.dylib", "feedfacf"),
      put("Resources/app/native.node", "cffaedfe"),
      put("Resources/runtime/no-extension", "cafebabe"),
      put("Resources/assets/fat64", "cafebabf"),
      put("Resources/assets/swapped", "bebafeca"),
      put("Resources/assets/swapped64", "bfbafeca"),
    ];
    put("Resources/icon.png", "89504e47");
    put("Resources/tiny", "cf");
    if (process.platform !== "win32") {
      symlinkSync(
        "A",
        join(
          bundle,
          "Contents/Frameworks/Electron Framework.framework/Versions/Current",
        ),
      );
    }

    const read = vi.fn((_path: string) => ["arm64"]);
    expect(assertMacAppArch(bundle, "arm64", read)).toBe("arm64");
    expect(read.mock.calls.map(([path]) => path).sort()).toEqual(
      [...binaries].sort(),
    );

    for (const other of [["x86_64"], ["arm64", "x86_64"], []]) {
      expect(() =>
        assertMacAppArch(bundle, "arm64", (file: string) =>
          file.endsWith("native.node") ? other : ["arm64"],
        ),
      ).toThrow(/native\.node is built for/);
    }
    expect(() =>
      assertMacAppArch(bundle, "x64", (file: string) =>
        file.endsWith("ShipIt") ? ["arm64"] : ["x86_64"],
      ),
    ).toThrow(/ShipIt is built for arm64, not x86_64/);

    if (process.platform !== "win32") {
      const outside = join(dirname(bundle), "unbundled");
      writeFileSync(outside, Buffer.from("cffaedfe", "hex"));
      symlinkSync(outside, join(bundle, "Contents/Resources/external"));
      expect(() => assertMacAppArch(bundle, "arm64", read)).toThrow(/outside/);
    }
  });

  it.skipIf(process.platform !== "darwin")(
    "reads a real binary's chip with lipo",
    () => {
      // The Node binary running this test is built for this machine's chip.
      const host = process.arch === "x64" ? "x86_64" : "arm64";
      expect(readMacBinaryArchs(process.execPath)).toContain(host);
    },
    // The first lipo invocation on a cold macOS runner can take over 5s.
    20_000,
  );

  it("imports every Node built-in the packaged macOS smoke test calls", async () => {
    // Only a macOS runner ever runs this script, and lint does not catch a
    // name that is called but not imported: a merge that drops one from an
    // import line would otherwise first show up as a red packaging job.
    const source = readFileSync(
      join(DESKTOP_ROOT, "scripts", "verify-packaged-mac.mjs"),
      "utf8",
    ).replace(/^\s*\/\/.*$/gm, "");
    expect(source).not.toMatch(/^(<{7}|={7}|>{7})/m);

    const imported = new Map<string, Set<string>>();
    for (const [, names, from] of source.matchAll(
      /^import\s*\{([^}]*)\}\s*from\s*"(node:[^"]+)";/gm,
    )) {
      const set = imported.get(from) ?? new Set<string>();
      for (const name of names.split(",")) {
        if (name.trim()) set.add(name.trim());
      }
      imported.set(from, set);
    }
    expect([...imported.keys()]).toContain("node:fs");

    // A bare call (not a method call) of a name one of those modules exports
    // and that is not also a global, like URL.
    const called = new Set(
      [...source.matchAll(/(?<![.\w$])([A-Za-z_$][\w$]*)\(/g)].map((m) => m[1]),
    );
    const missing: string[] = [];
    for (const [from, names] of imported) {
      const exported = Object.keys(await import(from));
      for (const name of called) {
        if (
          exported.includes(name) &&
          !names.has(name) &&
          !(name in globalThis)
        ) {
          missing.push(`${name} from ${from}`);
        }
      }
    }
    expect(missing).toEqual([]);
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
