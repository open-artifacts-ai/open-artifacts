import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { crc32 } from "../scripts/brand-icon.mjs";
import {
  buildFirefoxExtension,
  buildFirefoxSourceBundle,
} from "../scripts/build-firefox.mjs";
import {
  createFirefoxManifest,
  FIREFOX_ANDROID_STRICT_MIN_VERSION,
  FIREFOX_DATA_COLLECTION_PERMISSIONS,
  FIREFOX_GECKO_ID,
  FIREFOX_STRICT_MIN_VERSION,
  validateFirefoxManifest,
} from "../scripts/firefox-manifest.mjs";

const PKG_ROOT = join(import.meta.dirname, "..");

function parseZipEntries(zipBuf: Buffer): Map<string, Buffer> {
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= 0; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  expect(eocdOffset).toBeGreaterThanOrEqual(0);
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  const files = new Map<string, Buffer>();
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    expect(zipBuf.readUInt32LE(pos)).toBe(0x02014b50);
    const expectedCrc = zipBuf.readUInt32LE(pos + 16);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const uncompSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const localOffset = zipBuf.readUInt32LE(pos + 42);
    const name = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");

    expect(zipBuf.readUInt32LE(localOffset)).toBe(0x04034b50);
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = zipBuf.subarray(dataStart, dataStart + compSize);
    const uncompressed = inflateRawSync(compressed);
    expect(uncompressed.length).toBe(uncompSize);
    expect(crc32(uncompressed)).toBe(expectedCrc);

    files.set(name, uncompressed);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

describe("Firefox MV3 manifest transformation & AMO validation", () => {
  const chromeManifest = JSON.parse(
    readFileSync(join(PKG_ROOT, "public", "manifest.json"), "utf8"),
  ) as Record<string, unknown>;

  it("transforms Chrome MV3 manifest to Firefox MV3 with gecko settings and no Chrome-only keys", () => {
    const firefox = createFirefoxManifest(chromeManifest);

    expect(firefox.manifest_version).toBe(3);
    expect(firefox.background).toEqual({
      scripts: ["background.js"],
      type: "module",
    });
    expect(
      (firefox.background as Record<string, unknown>).service_worker,
    ).toBeUndefined();
    expect(firefox.minimum_chrome_version).toBeUndefined();
    expect(firefox.browser_specific_settings).toEqual({
      gecko: {
        id: FIREFOX_GECKO_ID,
        strict_min_version: FIREFOX_STRICT_MIN_VERSION,
        data_collection_permissions: FIREFOX_DATA_COLLECTION_PERMISSIONS,
      },
      gecko_android: {
        strict_min_version: FIREFOX_ANDROID_STRICT_MIN_VERSION,
      },
    });
    expect(FIREFOX_STRICT_MIN_VERSION).toBe("140.0");
    expect(FIREFOX_ANDROID_STRICT_MIN_VERSION).toBe("142.0");
    expect(firefox.permissions).toEqual(chromeManifest.permissions);
    expect(firefox.optional_host_permissions).toEqual(
      chromeManifest.optional_host_permissions,
    );
    expect(firefox.host_permissions).toBeUndefined();

    // Base Chrome manifest object was not mutated
    expect(chromeManifest.minimum_chrome_version).toBe("120");
    expect(
      (chromeManifest.background as Record<string, unknown>).service_worker,
    ).toBe("background.js");

    // Passes AMO / web-ext lint validator with 0 errors and 0 warnings
    expect(validateFirefoxManifest(firefox)).toEqual({
      errors: [],
      warnings: [],
    });
  });

  it("supports explicit version override and flags invalid Firefox manifests", () => {
    const versioned = createFirefoxManifest(chromeManifest, {
      version: "1.2.3",
    });
    expect(versioned.version).toBe("1.2.3");
    expect(validateFirefoxManifest(versioned)).toEqual({
      errors: [],
      warnings: [],
    });

    expect(() =>
      createFirefoxManifest(chromeManifest, { version: "1.2.3-beta.1" }),
    ).toThrow(/Invalid Firefox manifest version/i);

    const bad = validateFirefoxManifest({
      ...chromeManifest,
      background: {
        service_worker: "background.js",
        scripts: ["background.js"],
        type: "module",
      },
    });
    expect(bad.warnings.length).toBeGreaterThan(0);
    expect(bad.errors.length).toBeGreaterThan(0);
  });
});

describe("Firefox MV3 build & AMO unminified source bundle", () => {
  it("builds Firefox unpacked output, ZIP + SHA-256, and AMO source bundle in an isolated temp dir without touching Chrome output", async () => {
    const tempOut = mkdtempSync(join(tmpdir(), "oa-firefox-build-"));
    try {
      // Seed a synthetic Chrome output folder to prove buildFirefoxExtension never touches it
      const chromeDir = join(tempOut, "extension");
      mkdirSync(chromeDir, { recursive: true });
      const chromeSentinel = join(chromeDir, "sentinel.txt");
      writeFileSync(chromeSentinel, "chrome-untouched", "utf8");

      const result = await buildFirefoxExtension({
        outDir: tempOut,
        zip: true,
        source: true,
      });

      // Chrome output untouched
      expect(readFileSync(chromeSentinel, "utf8")).toBe("chrome-untouched");

      // Unpacked Firefox directory exists with clean manifest
      expect(existsSync(join(result.firefoxDir, "manifest.json"))).toBe(true);
      expect(result.zipPath).toBe(
        join(tempOut, "open-artifacts-firefox-extension.zip"),
      );
      expect(result.zipShaPath).toBe(
        join(tempOut, "open-artifacts-firefox-extension.zip.sha256"),
      );
      expect(result.sourceZipPath).toBe(
        join(tempOut, "open-artifacts-firefox-source.zip"),
      );
      expect(result.sourceShaPath).toBe(
        join(tempOut, "open-artifacts-firefox-source.zip.sha256"),
      );

      // Verify extension ZIP contents & SHA-256
      const extZipBuf = readFileSync(result.zipPath as string);
      const extHash = createHash("sha256").update(extZipBuf).digest("hex");
      expect(readFileSync(result.zipShaPath as string, "utf8")).toBe(
        `${extHash}  open-artifacts-firefox-extension.zip\n`,
      );

      const extEntries = parseZipEntries(extZipBuf);
      for (const expected of [
        "manifest.json",
        "background.js",
        "capture-content.js",
        "popup.html",
        "popup.css",
        "popup.js",
        "options.html",
        "options.css",
        "options.js",
        "folder-picker.html",
        "folder-picker.js",
        "icons/icon-16.png",
        "icons/icon-32.png",
        "icons/icon-48.png",
        "icons/icon-128.png",
      ]) {
        expect(extEntries.has(expected), `missing ${expected}`).toBe(true);
        expect(extEntries.get(expected)?.length ?? 0).toBeGreaterThan(0);
      }

      const builtManifest = JSON.parse(
        extEntries.get("manifest.json")?.toString("utf8") ?? "{}",
      ) as Record<string, unknown>;
      expect(validateFirefoxManifest(builtManifest)).toEqual({
        errors: [],
        warnings: [],
      });
      expect(builtManifest.minimum_chrome_version).toBeUndefined();
      expect(builtManifest.background).toEqual({
        scripts: ["background.js"],
        type: "module",
      });
      expect(builtManifest.browser_specific_settings).toEqual({
        gecko: {
          id: "extension@open-artifacts.com",
          strict_min_version: "140.0",
          data_collection_permissions: {
            required: ["authenticationInfo", "websiteContent"],
          },
        },
        gecko_android: {
          strict_min_version: "142.0",
        },
      });

      const bgCode = extEntries.get("background.js")?.toString("utf8") ?? "";
      expect(bgCode).not.toContain("@oa/");

      // Verify AMO unminified source bundle contents & SHA-256
      const srcZipBuf = readFileSync(result.sourceZipPath as string);
      const srcHash = createHash("sha256").update(srcZipBuf).digest("hex");
      expect(readFileSync(result.sourceShaPath as string, "utf8")).toBe(
        `${srcHash}  open-artifacts-firefox-source.zip\n`,
      );

      const srcEntries = parseZipEntries(srcZipBuf);
      for (const expected of [
        "AMO-BUILD.md",
        "package.json",
        "tsconfig.json",
        "public/manifest.json",
        "public/folder-picker.html",
        "scripts/build-firefox.mjs",
        "scripts/firefox-manifest.mjs",
        "scripts/brand-icon.mjs",
        "src/background.ts",
        "src/folder-picker.ts",
        "src/lib/oauth.ts",
        "src/lib/folder-upload.ts",
      ]) {
        expect(
          srcEntries.has(expected),
          `missing ${expected} in AMO source zip`,
        ).toBe(true);
      }

      // AMO source bundle must NEVER contain node_modules, dist, .git, secrets, or hidden files
      for (const entryPath of srcEntries.keys()) {
        expect(entryPath).not.toMatch(/(^|\/)node_modules(\/|$)/);
        expect(entryPath).not.toMatch(/(^|\/)dist(\/|$)/);
        expect(entryPath).not.toMatch(/(^|\/)\.git(\/|$)/);
        expect(entryPath).not.toMatch(/(^|\/)\.env/);
        expect(entryPath).not.toMatch(/(^|\/)\./);
      }

      const amoDoc = srcEntries.get("AMO-BUILD.md")?.toString("utf8") ?? "";
      expect(amoDoc).toContain("node scripts/build-firefox.mjs --zip");
      expect(amoDoc).toContain("dist/open-artifacts-firefox-extension.zip");

      // Self-contained tsconfig.json in AMO source ZIP (no broken ../../tsconfig.base.json extends)
      const bundledTsconfig = JSON.parse(
        srcEntries.get("tsconfig.json")?.toString("utf8") ?? "{}",
      ) as Record<string, unknown>;
      expect(bundledTsconfig.extends).toBeUndefined();
      expect(
        (bundledTsconfig.compilerOptions as Record<string, unknown>)?.strict,
      ).toBe(true);

      // Rebuilding directly from the extracted AMO source bundle reproduces the
      // exact shipped Firefox extension ZIP byte-for-byte (identical SHA-256).
      const extractedDir = mkdtempSync(join(tmpdir(), "oa-amo-repro-"));
      try {
        for (const [relPath, data] of srcEntries.entries()) {
          const dest = join(extractedDir, relPath);
          mkdirSync(dirname(dest), { recursive: true });
          writeFileSync(dest, data);
        }
        const rebuilt = await buildFirefoxExtension({
          pkgRoot: extractedDir,
          outDir: join(extractedDir, "dist"),
          zip: true,
        });
        expect(rebuilt.zipSha256).toBe(result.zipSha256);
      } finally {
        rmSync(extractedDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(tempOut, { recursive: true, force: true });
    }
  });

  it("buildFirefoxSourceBundle works standalone without running esbuild", () => {
    const tempOut = mkdtempSync(join(tmpdir(), "oa-firefox-src-"));
    try {
      const res = buildFirefoxSourceBundle({ outDir: tempOut });
      expect(existsSync(res.sourceZipPath)).toBe(true);
      expect(existsSync(res.sourceShaPath)).toBe(true);
      expect(res.fileCount).toBeGreaterThan(10);
      expect(existsSync(join(tempOut, "firefox"))).toBe(false);
    } finally {
      rmSync(tempOut, { recursive: true, force: true });
    }
  });
});
