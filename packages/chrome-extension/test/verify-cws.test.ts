import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { deflateRawSync } from "node:zlib";
import { build } from "esbuild";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { crc32, createBrandIconPng } from "../scripts/brand-icon.mjs";
import { verifyCwsPackage } from "../scripts/verify-cws.mjs";

const PKG_ROOT = join(import.meta.dirname, "..");

function collectFiles(
  dir: string,
  baseDir = dir,
): Array<{ relPath: string; data: Buffer }> {
  const entries: Array<{ relPath: string; data: Buffer }> = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      entries.push(...collectFiles(full, baseDir));
    } else {
      entries.push({
        relPath: relative(baseDir, full).replaceAll("\\", "/"),
        data: readFileSync(full),
      });
    }
  }
  return entries;
}

function createZipArchive(sourceDir: string, outFile: string): void {
  const files = collectFiles(sourceDir);
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.relPath, "utf8");
    const uncompressed = file.data;
    const compressed = deflateRawSync(uncompressed);
    const checksum = crc32(uncompressed);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0x21, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x21, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  writeFileSync(outFile, Buffer.concat([...localParts, centralDir, eocd]));
}

/**
 * Builds the real extension source + public assets into an isolated temp directory
 * so parallel Vitest workers never race with `test/build-artifact.test.ts` on `dist/`.
 */
async function buildIsolatedFixture(): Promise<{
  rootDir: string;
  extDir: string;
  zipPath: string;
}> {
  const rootDir = mkdtempSync(join(tmpdir(), "oa-verify-cws-fixture-"));
  const extDir = join(rootDir, "extension");
  const zipPath = join(rootDir, "open-artifacts-chrome-extension.zip");
  mkdirSync(join(extDir, "icons"), { recursive: true });

  await build({
    entryPoints: [
      join(PKG_ROOT, "src/background.ts"),
      join(PKG_ROOT, "src/popup.ts"),
      join(PKG_ROOT, "src/options.ts"),
      join(PKG_ROOT, "src/folder-picker.ts"),
    ],
    outdir: extDir,
    bundle: true,
    platform: "browser",
    target: "chrome120",
    format: "esm",
    legalComments: "none",
    logLevel: "warning",
  });

  await build({
    entryPoints: [join(PKG_ROOT, "src/capture-content.ts")],
    outfile: join(extDir, "capture-content.js"),
    bundle: true,
    platform: "browser",
    target: "chrome120",
    format: "iife",
    legalComments: "none",
    logLevel: "warning",
  });

  for (const asset of [
    "manifest.json",
    "popup.html",
    "popup.css",
    "options.html",
    "options.css",
    "folder-picker.html",
  ]) {
    copyFileSync(join(PKG_ROOT, "public", asset), join(extDir, asset));
  }

  for (const size of [16, 32, 48, 128]) {
    writeFileSync(
      join(extDir, "icons", `icon-${size}.png`),
      createBrandIconPng(size),
    );
  }

  createZipArchive(extDir, zipPath);
  return { rootDir, extDir, zipPath };
}

describe("verify-cws Chrome Web Store pre-flight validator", () => {
  let baseFixture: { rootDir: string; extDir: string; zipPath: string };
  const tempDirs: string[] = [];

  beforeAll(async () => {
    baseFixture = await buildIsolatedFixture();
  });

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    if (baseFixture?.rootDir) {
      rmSync(baseFixture.rootDir, { recursive: true, force: true });
    }
  });

  function copyFixtureExt(): { dir: string; extDir: string } {
    const dir = mkdtempSync(join(tmpdir(), "oa-verify-cws-case-"));
    tempDirs.push(dir);
    const extDir = join(dir, "extension");
    cpSync(baseFixture.extDir, extDir, { recursive: true });
    return { dir, extDir };
  }

  it("passes on the real compiled extension, ZIP archive, and store/LISTING.md", () => {
    const result = verifyCwsPackage({
      extDir: baseFixture.extDir,
      zipPath: baseFixture.zipPath,
      listingPath: join(PKG_ROOT, "store", "LISTING.md"),
    });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.stats.fileCount).toBeGreaterThanOrEqual(15);
    expect(result.stats.zipBytes).toBeGreaterThan(0);
    expect(result.stats.unpackedBytes).toBeGreaterThan(0);
  });

  it("skips ZIP verification cleanly when zipPath is explicitly null", () => {
    const { extDir } = copyFixtureExt();
    // Mutate popup.css slightly so it would never match any real dist zip
    writeFileSync(
      join(extDir, "popup.css"),
      `${readFileSync(join(extDir, "popup.css"), "utf8")}\n/* mutated */\n`,
    );

    const result = verifyCwsPackage({
      extDir,
      zipPath: null,
      listingPath: null,
    });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.stats.zipBytes).toBe(0);
  });

  it("rejects invalid manifest_version, invalid version, and oversized name/description", () => {
    const { extDir } = copyFixtureExt();
    const manifestPath = join(extDir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
      string,
      unknown
    >;
    manifest.manifest_version = 2;
    manifest.version = "1.0.0-beta.1";
    manifest.name = "A".repeat(76);
    manifest.description = "B".repeat(133);
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const result = verifyCwsPackage({
      extDir,
      zipPath: null,
      listingPath: null,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("manifest_version"))).toBe(
      true,
    );
    expect(result.errors.some((e) => e.includes("manifest.version"))).toBe(
      true,
    );
    expect(result.errors.some((e) => e.includes("manifest.name"))).toBe(true);
    expect(result.errors.some((e) => e.includes("manifest.description"))).toBe(
      true,
    );
  });

  it("rejects mismatched icon PNG dimensions, missing icons, and truncated 24-byte PNG headers", () => {
    const { extDir } = copyFixtureExt();
    const valid128 = createBrandIconPng(128);
    // Truncate 128px PNG to just 24 bytes (signature + partial IHDR)
    writeFileSync(
      join(extDir, "icons", "icon-128.png"),
      valid128.subarray(0, 24),
    );
    // Overwrite 48px icon with a 16px PNG
    writeFileSync(join(extDir, "icons", "icon-48.png"), createBrandIconPng(16));
    // Delete 32px icon
    rmSync(join(extDir, "icons", "icon-32.png"));

    const result = verifyCwsPackage({
      extDir,
      zipPath: null,
      listingPath: null,
    });
    expect(result.ok).toBe(false);
    expect(
      result.errors.some(
        (e) => e.includes('["128"]') && e.includes("not a valid PNG"),
      ),
    ).toBe(true);
    expect(
      result.errors.some((e) => e.includes("expected 48x48px, got 16x16px")),
    ).toBe(true);
    expect(result.errors.some((e) => e.includes('["32"] file not found'))).toBe(
      true,
    );
  });

  it("rejects forbidden permissions and broad required host_permissions", () => {
    const { extDir } = copyFixtureExt();
    const manifestPath = join(extDir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
      string,
      unknown
    >;
    manifest.permissions = ["activeTab", "tabs", "webRequest"];
    manifest.host_permissions = ["<all_urls>"];
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const result = verifyCwsPackage({
      extDir,
      zipPath: null,
      listingPath: null,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes('"tabs"'))).toBe(true);
    expect(result.errors.some((e) => e.includes('"webRequest"'))).toBe(true);
    expect(result.errors.some((e) => e.includes("<all_urls>"))).toBe(true);
  });

  it("rejects remote code, indirect eval, dynamic script elements, and inline HTML scripts/styles", () => {
    const { extDir } = copyFixtureExt();
    writeFileSync(
      join(extDir, "popup.html"),
      '<!DOCTYPE html><html><body><div style="color:red" onclick="x()">Hi</div><script src="https://cdn.example.com/x.js"></script><script>alert(1)</script></body></html>',
    );
    writeFileSync(
      join(extDir, "background.js"),
      [
        'const a = eval("1+1");',
        'const b = globalThis.eval("2+2");',
        'const c = (0, eval)("3+3");',
        'const d = new Function("return 2");',
        'setTimeout("x()", 10);',
        'void import("https://cdn.example.com/remote.js");',
        'importScripts("https://cdn.example.com/sw.js");',
        'const s = document.createElement("script"); s.src = "https://cdn.example.com/a.js";',
      ].join("\n"),
    );

    const result = verifyCwsPackage({
      extDir,
      zipPath: null,
      listingPath: null,
    });
    expect(result.ok).toBe(false);
    expect(
      result.errors.some((e) => e.includes("remote or non-local script")),
    ).toBe(true);
    expect(result.errors.some((e) => e.includes("inline <script>"))).toBe(true);
    expect(result.errors.some((e) => e.includes("inline event handler"))).toBe(
      true,
    );
    expect(result.errors.some((e) => e.includes('inline style="..."'))).toBe(
      true,
    );
    expect(result.errors.some((e) => e.includes("forbidden eval()"))).toBe(
      true,
    );
    expect(
      result.errors.some((e) => e.includes("forbidden indirect eval()")),
    ).toBe(true);
    expect(
      result.errors.some((e) => e.includes("forbidden new Function()")),
    ).toBe(true);
    expect(
      result.errors.some((e) => e.includes("string-evaluated setTimeout")),
    ).toBe(true);
    expect(
      result.errors.some((e) => e.includes("remote dynamic import()")),
    ).toBe(true);
    expect(
      result.errors.some((e) => e.includes("remote importScripts()")),
    ).toBe(true);
    expect(
      result.errors.some((e) => e.includes("dynamically creates a <script>")),
    ).toBe(true);
  });

  it("rejects em dashes and vendor names in manifest.json, HTML, and built JS bundles", () => {
    const { extDir } = copyFixtureExt();
    const manifestPath = join(extDir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<
      string,
      unknown
    >;
    manifest.description = "Save pages \u2014 powered by Cloudflare.";
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    const htmlPath = join(extDir, "options.html");
    writeFileSync(
      htmlPath,
      `${readFileSync(htmlPath, "utf8")}\n<!-- Better than Notion -->`,
    );

    const jsPath = join(extDir, "popup.js");
    writeFileSync(
      jsPath,
      'const a = "Saved \\u2014 synced \\u2013 with Pocket";\nconst b = "Braced \\u{2014}";\n',
    );

    const result = verifyCwsPackage({
      extDir,
      zipPath: null,
      listingPath: null,
    });
    expect(result.ok).toBe(false);
    expect(
      result.errors.some((e) =>
        e.includes("manifest.json contains an em dash"),
      ),
    ).toBe(true);
    expect(
      result.errors.some((e) =>
        e.includes('forbidden vendor name "Cloudflare"'),
      ),
    ).toBe(true);
    expect(
      result.errors.some((e) => e.includes('forbidden vendor name "Notion"')),
    ).toBe(true);
    expect(
      result.errors.some((e) =>
        e.includes("popup.js contains an escaped em dash"),
      ),
    ).toBe(true);
    expect(
      result.errors.some((e) =>
        e.includes("popup.js contains an escaped en dash"),
      ),
    ).toBe(true);
    expect(
      result.errors.some((e) => e.includes('forbidden vendor name "Pocket"')),
    ).toBe(true);
  });

  it("detects corrupt or mismatched ZIP archives", () => {
    const { dir, extDir } = copyFixtureExt();
    const badZip = join(dir, "bad.zip");
    writeFileSync(badZip, Buffer.from("not a zip archive"));

    const result = verifyCwsPackage({
      extDir,
      zipPath: badZip,
      listingPath: null,
    });
    expect(result.ok).toBe(false);
    expect(
      result.errors.some((e) => e.includes("ZIP verification failed")),
    ).toBe(true);
  });
});
