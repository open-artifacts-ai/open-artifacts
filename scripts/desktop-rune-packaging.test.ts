import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  classifyArtifact,
  computeArtifactHashes,
  generateUpdateFeeds,
  isSafeFilename,
  isStableSemver,
  parseElectronYaml,
  parseVersionFromTag,
  renderElectronYaml,
  validateBaseUrl,
} from "../apps/desktop-rune/scripts/generate-update-feed.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const runeScriptsDir = join(root, "apps/desktop-rune/scripts");

const makeTmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

const sha512Base64 = (buf: Buffer | string) =>
  createHash("sha512").update(buf).digest("base64");
const sha256Hex = (buf: Buffer | string) =>
  createHash("sha256").update(buf).digest("hex");

describe("apps/desktop-rune/scripts/generate-update-feed.mjs", () => {
  it("validates stable semver and rejects prereleases and malformed versions", () => {
    expect(isStableSemver("0.672.0")).toBe(true);
    expect(isStableSemver("0.0.0")).toBe(true);
    expect(isStableSemver("12.34.56")).toBe(true);

    expect(isStableSemver("0.672.0-rc.1")).toBe(false);
    expect(isStableSemver("0.672.0-rune")).toBe(false);
    expect(isStableSemver("0.672.0+build.1")).toBe(false);
    expect(isStableSemver("01.2.3")).toBe(false);
    expect(isStableSemver("1.02.3")).toBe(false);
    expect(isStableSemver("1.2")).toBe(false);
    expect(isStableSemver("v0.672.0")).toBe(false);
    expect(isStableSemver("")).toBe(false);
  });

  it("extracts stable semver from Rune and desktop release tags and rejects prereleases", () => {
    expect(parseVersionFromTag("0.672.0")).toBe("0.672.0");
    expect(parseVersionFromTag("v0.672.0")).toBe("0.672.0");
    expect(parseVersionFromTag("v0.672.0-rune")).toBe("0.672.0");
    expect(parseVersionFromTag("v0.672.0-desktop")).toBe("0.672.0");
    expect(parseVersionFromTag("v0.672.0-desktop.2")).toBe("0.672.0");

    expect(() => parseVersionFromTag("v0.672.0-beta.1")).toThrow();
    expect(() => parseVersionFromTag("v0.672.0-rc.1-rune")).toThrow();
    expect(() => parseVersionFromTag("v0.672.0-desktop.0")).toThrow();
    expect(() => parseVersionFromTag("v01.2.3-rune")).toThrow();
    expect(() => parseVersionFromTag("")).toThrow();
  });

  it("rejects path traversal and unsafe filenames", () => {
    expect(isSafeFilename("Open-Artifacts-0.672.0-mac-arm64.zip")).toBe(true);
    expect(isSafeFilename("Open-Artifacts-0.672.0-linux-x86_64.AppImage")).toBe(
      true,
    );

    for (const bad of [
      "../evil.zip",
      "dir/file.zip",
      "dir\\file.zip",
      "..\\evil.zip",
      ".hidden.zip",
      "Open-Artifacts-%2e%2e-mac.zip",
      "bad\0name.zip",
      "space name.zip",
      "",
    ]) {
      expect(isSafeFilename(bad), bad).toBe(false);
    }
  });

  it("validates optional HTTPS base URLs and rejects insecure or traversing URLs", () => {
    expect(validateBaseUrl("")).toBe("");
    expect(
      validateBaseUrl(
        "https://github.com/open-artifacts-ai/open-artifacts/releases/download/v0.672.0-rune/",
      ),
    ).toBe(
      "https://github.com/open-artifacts-ai/open-artifacts/releases/download/v0.672.0-rune",
    );

    expect(() => validateBaseUrl("http://example.com/releases")).toThrow();
    expect(() =>
      validateBaseUrl("https://user:pass@example.com/releases"),
    ).toThrow();
    expect(() =>
      validateBaseUrl("https://example.com/releases/../other"),
    ).toThrow();
    expect(() =>
      validateBaseUrl("https://example.com/releases?foo=bar"),
    ).toThrow();
  });

  it("emits exact block-style latest-mac.yml, latest.yml, latest-linux.yml and SHA256SUMS.txt", () => {
    const dir = makeTmp("oa-rune-feed-");
    const version = "0.672.0";
    const releaseDate = "2026-12-26T06:00:00.000Z";

    const fixtures: Record<string, Buffer> = {
      [`Open-Artifacts-${version}-mac-arm64.zip`]: Buffer.from(
        "mac-arm64-zip-payload-v0.672.0",
      ),
      [`Open-Artifacts-${version}-mac-x64.zip`]: Buffer.from(
        "mac-x64-zip-payload-v0.672.0",
      ),
      [`Open-Artifacts-${version}-mac-arm64.dmg`]: Buffer.from(
        "mac-arm64-dmg-payload-v0.672.0",
      ),
      [`Open-Artifacts-${version}-win-x64-setup.exe`]: Buffer.from(
        "win-x64-setup-payload-v0.672.0",
      ),
      [`Open-Artifacts-${version}-win-x64.zip`]: Buffer.from(
        "win-x64-zip-payload-v0.672.0",
      ),
      [`Open-Artifacts-${version}-linux-x86_64.AppImage`]: Buffer.from(
        "linux-x86_64-appimage-payload-v0.672.0",
      ),
      [`Open-Artifacts-${version}-linux-x86_64.tar.gz`]: Buffer.from(
        "linux-x86_64-targz-payload-v0.672.0",
      ),
    };

    for (const [name, bytes] of Object.entries(fixtures)) {
      writeFileSync(join(dir, name), bytes);
      writeFileSync(
        join(dir, `${name}.sha256`),
        `${sha256Hex(bytes)}  ${name}\n`,
      );
    }

    const result = generateUpdateFeeds({
      tag: `v${version}-rune`,
      artifactsDir: dir,
      outDir: dir,
      releaseDate,
      requirePlatforms: ["mac", "win", "linux"],
    });

    expect(result.version).toBe(version);
    expect(Object.keys(result.feeds).sort()).toEqual([
      "latest-linux.yml",
      "latest-mac.yml",
      "latest.yml",
    ]);

    const macArm64Key = `Open-Artifacts-${version}-mac-arm64.zip`;
    const macX64Key = `Open-Artifacts-${version}-mac-x64.zip`;
    const macArm64Bytes = fixtures[macArm64Key];
    const macX64Bytes = fixtures[macX64Key];
    if (!macArm64Bytes || !macX64Bytes) {
      throw new Error("Missing mac test fixtures");
    }

    // Verify latest-mac.yml: includes .zip update archives (not .dmg), exact base64 SHA-512 & byte size.
    const macRaw = readFileSync(join(dir, "latest-mac.yml"), "utf8");
    expect(macRaw.startsWith("version: 0.672.0\n")).toBe(true);
    expect(macRaw).not.toContain("{");
    expect(macRaw).not.toContain("[");
    const macParsed = parseElectronYaml(macRaw);
    expect(macParsed.version).toBe(version);
    expect(macParsed.releaseDate).toBe(releaseDate);
    expect(macParsed.files).toEqual([
      {
        url: macArm64Key,
        sha512: sha512Base64(macArm64Bytes),
        size: macArm64Bytes.length,
      },
      {
        url: macX64Key,
        sha512: sha512Base64(macX64Bytes),
        size: macX64Bytes.length,
      },
    ]);
    expect(macParsed.path).toBe(macArm64Key);
    expect(macParsed.sha512).toBe(sha512Base64(macArm64Bytes));

    // Verify latest.yml prefers setup.exe first, then portable zip.
    const winRaw = readFileSync(join(dir, "latest.yml"), "utf8");
    const winParsed = parseElectronYaml(winRaw);
    expect(winParsed.path).toBe(`Open-Artifacts-${version}-win-x64-setup.exe`);
    expect(winParsed.files.map((f) => f.url)).toEqual([
      `Open-Artifacts-${version}-win-x64-setup.exe`,
      `Open-Artifacts-${version}-win-x64.zip`,
    ]);

    // Verify latest-linux.yml prefers AppImage first, then tar.gz fallback.
    const linuxRaw = readFileSync(join(dir, "latest-linux.yml"), "utf8");
    const linuxParsed = parseElectronYaml(linuxRaw);
    expect(linuxParsed.path).toBe(
      `Open-Artifacts-${version}-linux-x86_64.AppImage`,
    );
    expect(linuxParsed.files.map((f) => f.url)).toEqual([
      `Open-Artifacts-${version}-linux-x86_64.AppImage`,
      `Open-Artifacts-${version}-linux-x86_64.tar.gz`,
    ]);

    // Verify SHA256SUMS.txt includes all 7 release artifacts (including .dmg) + all 3 feeds = 10 entries.
    const sumsRaw = readFileSync(join(dir, "SHA256SUMS.txt"), "utf8");
    const lines = sumsRaw.trim().split("\n");
    expect(lines).toHaveLength(10);
    for (const line of lines) {
      const [digest, filename] = line.split("  ");
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
      expect(filename).toBeTruthy();
      expect(sha256Hex(readFileSync(join(dir, filename ?? "")))).toBe(digest);
    }

    // Reproducibility: running a second time into a clean output dir produces byte-identical outputs.
    const out2 = makeTmp("oa-rune-feed-repro-");
    generateUpdateFeeds({
      tag: `v${version}-rune`,
      artifactsDir: dir,
      outDir: out2,
      releaseDate,
      requirePlatforms: ["mac", "win", "linux"],
    });
    for (const name of [
      "latest-mac.yml",
      "latest.yml",
      "latest-linux.yml",
      "SHA256SUMS.txt",
    ]) {
      expect(readFileSync(join(out2, name), "utf8")).toBe(
        readFileSync(join(dir, name), "utf8"),
      );
    }
  });

  it("rejects empty artifacts, corrupted sha256 sidecars, escaping symlinks, and missing required platforms", () => {
    const dir = makeTmp("oa-rune-feed-err-");
    const emptyFile = join(dir, "Open-Artifacts-0.672.0-mac-arm64.zip");
    writeFileSync(emptyFile, Buffer.alloc(0));
    expect(() => computeArtifactHashes(emptyFile)).toThrow(/empty/i);
    expect(() =>
      generateUpdateFeeds({
        version: "0.672.0",
        artifactsDir: dir,
        outDir: dir,
        releaseDate: "2026-12-26T06:00:00.000Z",
      }),
    ).toThrow(/empty/i);

    // Corrupted .sha256 sidecar must fail closed.
    writeFileSync(emptyFile, Buffer.from("real-bytes"));
    writeFileSync(
      `${emptyFile}.sha256`,
      `${"0".repeat(64)}  Open-Artifacts-0.672.0-mac-arm64.zip\n`,
    );
    expect(() =>
      generateUpdateFeeds({
        version: "0.672.0",
        artifactsDir: dir,
        outDir: dir,
        releaseDate: "2026-12-26T06:00:00.000Z",
      }),
    ).toThrow(/mismatch/i);

    // Fix sidecar and require missing linux platform.
    writeFileSync(
      `${emptyFile}.sha256`,
      `${sha256Hex("real-bytes")}  Open-Artifacts-0.672.0-mac-arm64.zip\n`,
    );
    expect(() =>
      generateUpdateFeeds({
        version: "0.672.0",
        artifactsDir: dir,
        outDir: dir,
        releaseDate: "2026-12-26T06:00:00.000Z",
        requirePlatforms: ["mac", "linux"],
      }),
    ).toThrow(/linux/i);

    // Symlink escaping artifactsDir must be rejected.
    const outsideDir = makeTmp("oa-rune-outside-");
    const outsideFile = join(outsideDir, "secret.zip");
    writeFileSync(outsideFile, "outside");
    symlinkSync(
      outsideFile,
      join(dir, "Open-Artifacts-0.672.0-linux-x86_64.AppImage"),
    );
    expect(() =>
      generateUpdateFeeds({
        version: "0.672.0",
        artifactsDir: dir,
        outDir: dir,
        releaseDate: "2026-12-26T06:00:00.000Z",
      }),
    ).toThrow(/symlink/i);
  });

  it("rejects YAML bombs, flow collections, anchors, aliases, merge keys, and bad digests", () => {
    expect(() => parseElectronYaml('{"version":"0.672.0"}')).toThrow();
    expect(() =>
      parseElectronYaml("version: &a 0.672.0\nfiles:\n  - url: a.zip\n"),
    ).toThrow(/anchors/i);
    expect(() => parseElectronYaml("version: 0.672.0\n<<: *alias\n")).toThrow(
      /merge/i,
    );
    expect(() =>
      renderElectronYaml({
        version: "0.672.0-rc.1",
        files: [
          {
            url: "Open-Artifacts-0.672.0-mac-arm64.zip",
            sha512: sha512Base64("ok"),
            size: 2,
          },
        ],
        releaseDate: "2026-12-26T06:00:00.000Z",
      }),
    ).toThrow(/non-stable/i);
    expect(() =>
      renderElectronYaml({
        version: "0.672.0",
        files: [
          {
            url: "../escape.zip",
            sha512: sha512Base64("ok"),
            size: 2,
          },
        ],
        releaseDate: "2026-12-26T06:00:00.000Z",
      }),
    ).toThrow(/Unsafe/i);
    expect(() =>
      classifyArtifact("../Open-Artifacts-0.672.0-mac-arm64.zip", "0.672.0"),
    ).toThrow(/Unsafe/i);
  });
});

describe("apps/desktop-rune/scripts cross-platform packagers", () => {
  it("package-macos.sh dry-run generates valid Info.plist, executable, manifest, and reproducible hashes", () => {
    const out1 = makeTmp("oa-rune-mac-1-");
    const out2 = makeTmp("oa-rune-mac-2-");
    const r1 = spawnSync(
      "bash",
      [
        join(runeScriptsDir, "package-macos.sh"),
        "--arch",
        "arm64",
        "--tag",
        "v0.672.0-rune",
        "--out-dir",
        out1,
        "--dry-run",
      ],
      { encoding: "utf8" },
    );
    expect(r1.status, r1.stderr).toBe(0);

    const r2 = spawnSync(
      "bash",
      [
        join(runeScriptsDir, "package-mac.sh"),
        "--arch",
        "arm64",
        "--version",
        "0.672.0",
        "--out-dir",
        out2,
        "--dry-run",
      ],
      { encoding: "utf8" },
    );
    expect(r2.status, r2.stderr).toBe(0);

    const plist = readFileSync(
      join(out1, "Open Artifacts.app/Contents/Info.plist"),
      "utf8",
    );
    expect(plist).toContain(
      "<key>CFBundleExecutable</key>\n  <string>open-artifacts-desktop</string>",
    );
    expect(plist).toContain(
      "<key>CFBundleIdentifier</key>\n  <string>app.open-artifacts.desktop</string>",
    );
    expect(plist).toContain("<string>open-artifacts</string>");
    expect(plist).toContain(
      "<key>LSMinimumSystemVersion</key>\n  <string>13.0</string>",
    );
    expect(plist).toContain(
      "<key>CFBundleShortVersionString</key>\n  <string>0.672.0</string>",
    );
    expect(
      existsSync(
        join(out1, "Open Artifacts.app/Contents/MacOS/open-artifacts-desktop"),
      ),
    ).toBe(true);

    // Dry-run receipts must match identically across runs.
    expect(
      readFileSync(
        join(out1, "Open-Artifacts-0.672.0-mac-arm64.dryrun.sha256"),
        "utf8",
      ),
    ).toBe(
      readFileSync(
        join(out2, "Open-Artifacts-0.672.0-mac-arm64.dryrun.sha256"),
        "utf8",
      ),
    );

    // Rejects prerelease version strings.
    const bad = spawnSync(
      "bash",
      [
        join(runeScriptsDir, "package-macos.sh"),
        "--version",
        "0.672.0-rc.1",
        "--out-dir",
        out1,
        "--dry-run",
      ],
      { encoding: "utf8" },
    );
    expect(bad.status).not.toBe(0);
  });

  it("package-linux.sh dry-run generates AppDir, x-scheme-handler .desktop entry, and reproducible .tar.gz", () => {
    const out1 = makeTmp("oa-rune-linux-1-");
    const out2 = makeTmp("oa-rune-linux-2-");
    for (const out of [out1, out2]) {
      const r = spawnSync(
        "bash",
        [
          join(runeScriptsDir, "package-linux.sh"),
          "--arch",
          "x86_64",
          "--tag",
          "v0.672.0-rune",
          "--out-dir",
          out,
          "--dry-run",
        ],
        { encoding: "utf8" },
      );
      expect(r.status, r.stderr).toBe(0);
    }

    const appDir = join(out1, "Open-Artifacts-0.672.0-linux-x86_64.AppDir");
    const desktop = readFileSync(
      join(appDir, "open-artifacts.desktop"),
      "utf8",
    );
    expect(desktop).toContain("MimeType=x-scheme-handler/open-artifacts;");
    expect(desktop).toContain("Exec=open-artifacts-desktop %u");
    expect(desktop).toContain("X-AppImage-Version=0.672.0");
    expect(existsSync(join(appDir, "AppRun"))).toBe(true);
    expect(existsSync(join(appDir, "usr/bin/open-artifacts-desktop"))).toBe(
      true,
    );

    const sha1 = readFileSync(
      join(out1, "Open-Artifacts-0.672.0-linux-x86_64.tar.gz.sha256"),
      "utf8",
    );
    const sha2 = readFileSync(
      join(out2, "Open-Artifacts-0.672.0-linux-x86_64.tar.gz.sha256"),
      "utf8",
    );
    expect(sha1).toBe(sha2);
  });

  it("verify-packaging.sh passes end-to-end", () => {
    const r = spawnSync("bash", [join(runeScriptsDir, "verify-packaging.sh")], {
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("desktop-rune packaging verification passed");
  });
});

describe(".github/workflows/desktop-rune-release.yml", () => {
  const wfPath = join(root, ".github/workflows/desktop-rune-release.yml");
  const raw = readFileSync(wfPath, "utf8");
  // biome-ignore lint/suspicious/noExplicitAny: workflow YAML is untyped
  const wf: any = parseYaml(raw);

  it("triggers on workflow_dispatch (tag, prerelease=true, dry_run=false) and v*-rune tag push", () => {
    expect(wf.on.push.tags).toEqual(["v*-rune"]);
    expect(wf.on.workflow_dispatch.inputs.tag.required).toBe(true);
    expect(wf.on.workflow_dispatch.inputs.prerelease.default).toBe(true);
    expect(wf.on.workflow_dispatch.inputs.dry_run.default).toBe(false);
  });

  it("uses least-privilege permissions (contents: read top-level, contents: write only on publish)", () => {
    expect(wf.permissions).toEqual({ contents: "read" });
    expect(wf.jobs.prepare.permissions).toBeUndefined();
    expect(wf.jobs.build.permissions).toBeUndefined();
    expect(wf.jobs.publish.permissions).toEqual({ contents: "write" });
  });

  it("builds release native-webview binaries across macOS arm64/x64, Windows x64, and Linux x64", () => {
    const matrix: Array<{ platform: string; arch: string; runner: string }> =
      wf.jobs.build.strategy.matrix.include;
    expect(
      matrix.map(({ platform, arch, runner }) => ({ platform, arch, runner })),
    ).toEqual([
      { platform: "macos", arch: "arm64", runner: "macos-15" },
      { platform: "macos", arch: "x64", runner: "macos-15-intel" },
      { platform: "windows", arch: "x64", runner: "windows-latest" },
      { platform: "linux", arch: "x86_64", runner: "ubuntu-latest" },
    ]);

    // biome-ignore lint/suspicious/noExplicitAny: workflow step is untyped
    const buildStep = wf.jobs.build.steps.find((s: any) =>
      String(s.run ?? "").includes("cargo build"),
    );
    expect(buildStep.run).toContain("--release");
    expect(buildStep.run).toContain("--features native-webview");
  });

  it("never interpolates untrusted inputs or event fields directly inside run: blocks", () => {
    for (const [, job] of Object.entries<{
      steps?: Array<{ run?: string }>;
    }>(wf.jobs)) {
      for (const step of job.steps ?? []) {
        if (!step.run) continue;
        expect(step.run).not.toMatch(/\$\{\{/);
      }
    }
  });

  it("generates latest*.yml + SHA256SUMS.txt and publishes with --prerelease and --clobber", () => {
    // biome-ignore lint/suspicious/noExplicitAny: workflow step is untyped
    const steps: any[] = wf.jobs.publish.steps;
    const feedStep = steps.find((s) =>
      String(s.run ?? "").includes("generate-update-feed.mjs"),
    );
    expect(feedStep).toBeDefined();
    expect(feedStep.run).toContain("sha256sum -c SHA256SUMS.txt");

    const pubStep = steps.find((s) =>
      String(s.run ?? "").includes("gh release"),
    );
    expect(pubStep).toBeDefined();
    expect(pubStep.if).toBe("needs.prepare.outputs.dry_run != 'true'");
    expect(pubStep.run).toContain("--clobber");
    expect(pubStep.run).toContain("--prerelease");
  });

  it("passes shellcheck on every bash run step when shellcheck is available", () => {
    const hasShellcheck = spawnSync("which", ["shellcheck"]).status === 0;
    if (!hasShellcheck) return;
    const tmp = makeTmp("oa-rune-wf-sc-");
    mkdirSync(tmp, { recursive: true });
    let checked = 0;
    for (const [jobName, job] of Object.entries<{
      steps?: Array<{ name?: string; shell?: string; run?: string }>;
    }>(wf.jobs)) {
      for (const [idx, step] of (job.steps ?? []).entries()) {
        if (!step.run || step.shell === "pwsh") continue;
        const scriptPath = join(tmp, `${jobName}-${idx}.sh`);
        writeFileSync(scriptPath, `#!/usr/bin/env bash\n${step.run}\n`);
        const sc = spawnSync("shellcheck", [scriptPath], { encoding: "utf8" });
        expect(
          sc.status,
          `${jobName} / ${step.name}:\n${sc.stdout}${sc.stderr}`,
        ).toBe(0);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(3);
  });
});
