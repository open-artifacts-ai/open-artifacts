import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createBrandIconPng } from "../scripts/brand-icon.mjs";
import { verifyCwsPackage } from "../scripts/verify-cws.mjs";

const PKG_ROOT = join(import.meta.dirname, "..");
const tempDirs: string[] = [];

function makeTempCopyOfBuiltExt(): { dir: string; extDir: string } {
  execFileSync(process.execPath, [join(PKG_ROOT, "scripts", "build.mjs")], {
    cwd: PKG_ROOT,
    stdio: "pipe",
  });
  const dir = mkdtempSync(join(tmpdir(), "oa-verify-cws-test-"));
  tempDirs.push(dir);
  const extDir = join(dir, "extension");
  cpSync(join(PKG_ROOT, "dist", "extension"), extDir, { recursive: true });
  return { dir, extDir };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("verify-cws Chrome Web Store pre-flight validator", () => {
  it("passes on the real built extension, ZIP archive, and store/LISTING.md", () => {
    execFileSync(process.execPath, [join(PKG_ROOT, "scripts", "build.mjs")], {
      cwd: PKG_ROOT,
      stdio: "pipe",
    });

    const result = verifyCwsPackage();
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.stats.fileCount).toBeGreaterThanOrEqual(15);
    expect(result.stats.zipBytes).toBeGreaterThan(0);
    expect(result.stats.unpackedBytes).toBeGreaterThan(0);
  });

  it("rejects invalid manifest_version, invalid version, and oversized name/description", () => {
    const { extDir } = makeTempCopyOfBuiltExt();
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

  it("rejects mismatched icon PNG dimensions and missing icon files", () => {
    const { extDir } = makeTempCopyOfBuiltExt();
    // Overwrite 128px icon with a 48px PNG and delete 32px icon
    writeFileSync(
      join(extDir, "icons", "icon-128.png"),
      createBrandIconPng(48),
    );
    rmSync(join(extDir, "icons", "icon-32.png"));

    const result = verifyCwsPackage({
      extDir,
      zipPath: null,
      listingPath: null,
    });
    expect(result.ok).toBe(false);
    expect(
      result.errors.some((e) => e.includes("expected 128x128px, got 48x48px")),
    ).toBe(true);
    expect(result.errors.some((e) => e.includes('["32"] file not found'))).toBe(
      true,
    );
  });

  it("rejects forbidden permissions and broad required host_permissions", () => {
    const { extDir } = makeTempCopyOfBuiltExt();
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

  it("rejects remote scripts, inline scripts/styles, and eval/new Function in built bundles", () => {
    const { extDir } = makeTempCopyOfBuiltExt();
    writeFileSync(
      join(extDir, "popup.html"),
      '<!DOCTYPE html><html><body><div style="color:red" onclick="x()">Hi</div><script src="https://cdn.example.com/x.js"></script><script>alert(1)</script></body></html>',
    );
    writeFileSync(
      join(extDir, "background.js"),
      'const a = eval("1+1"); const b = new Function("return 2"); setTimeout("x()", 10);',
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
      result.errors.some((e) => e.includes("forbidden new Function()")),
    ).toBe(true);
    expect(
      result.errors.some((e) => e.includes("string-evaluated setTimeout")),
    ).toBe(true);
  });

  it("rejects em dashes and vendor names in manifest.json and HTML", () => {
    const { extDir } = makeTempCopyOfBuiltExt();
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
      `${readFileSync(htmlPath, "utf8")}\n<!-- Better than Notion \u2014 yes -->`,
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
  });

  it("detects corrupt or mismatched ZIP archives", () => {
    const { dir, extDir } = makeTempCopyOfBuiltExt();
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
