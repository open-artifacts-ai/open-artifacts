import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { crc32, createBrandIconPng } from "../scripts/brand-icon.mjs";

const PKG_ROOT = join(import.meta.dirname, "..");

function decodePngRgba(buf: Buffer): {
  width: number;
  height: number;
  rgba: Buffer;
} {
  // Verify PNG signature
  expect([...buf.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  let offset = 8;
  let width = 0;
  let height = 0;
  const idatParts: Buffer[] = [];

  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buf.subarray(offset + 8, offset + 8 + len);
    const storedCrc = buf.readUInt32BE(offset + 8 + len);
    const computedCrc = crc32(buf.subarray(offset + 4, offset + 8 + len));
    expect(storedCrc).toBe(computedCrc);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      expect(data[8]).toBe(8); // 8-bit depth
      expect(data[9]).toBe(6); // RGBA
    } else if (type === "IDAT") {
      idatParts.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + len;
  }

  const raw = inflateSync(Buffer.concat(idatParts));
  const stride = width * 4 + 1;
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    expect(raw[y * stride]).toBe(0);
    raw.copy(rgba, y * width * 4, y * stride + 1, (y + 1) * stride);
  }
  return { width, height, rgba };
}

function parseZipEntries(zipBuf: Buffer): Map<string, Buffer> {
  // Locate End of Central Directory (EOCD)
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

describe("official Open Artifacts brand mark PNGs & build artifact", () => {
  it("renders crisp, deterministic brand mark PNGs at 16, 32, 48, and 128px with official OA palette", () => {
    for (const size of [16, 32, 48, 128]) {
      const first = createBrandIconPng(size);
      const second = createBrandIconPng(size);
      // 100% deterministic byte-for-byte
      expect(first.equals(second)).toBe(true);

      const { width, height, rgba } = decodePngRgba(first);
      expect(width).toBe(size);
      expect(height).toBe(size);

      // Corner pixel (0,0) is transparent outside the superellipse tile
      expect(rgba[3]).toBe(0);

      // Center pixel is official OA brand blue (#2350D0 = rgb(35, 80, 208))
      const cx = Math.floor(size / 2);
      const cy = Math.floor(size / 2);
      const centerIdx = (cy * size + cx) * 4;
      expect(rgba[centerIdx]).toBeLessThan(60);
      expect(rgba[centerIdx + 1]).toBeGreaterThan(60);
      expect(rgba[centerIdx + 1]).toBeLessThan(120);
      expect(rgba[centerIdx + 2]).toBeGreaterThan(180);
      expect(rgba[centerIdx + 3]).toBe(255);

      // Contains official dark ink frame pixels (#15181C) and light tile face pixels
      let inkPixels = 0;
      let bluePixels = 0;
      let lightPixels = 0;
      for (let i = 0; i < rgba.length; i += 4) {
        const [r, g, b, a] = [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]];
        if (a < 240) continue;
        if (r < 40 && g < 45 && b < 55) inkPixels += 1;
        else if (r < 65 && g > 55 && g < 115 && b > 175) bluePixels += 1;
        else if (r > 220 && g > 225 && b > 230) lightPixels += 1;
      }
      expect(inkPixels).toBeGreaterThan(0);
      expect(bluePixels).toBeGreaterThan(0);
      expect(lightPixels).toBeGreaterThan(0);
    }
  });

  it("builds unpacked extension and valid ZIP archive with all manifest assets and icons", () => {
    execFileSync(
      process.execPath,
      [join(PKG_ROOT, "scripts/build.mjs"), "--zip"],
      {
        cwd: PKG_ROOT,
        stdio: "pipe",
      },
    );

    const extDir = join(PKG_ROOT, "dist", "extension");
    const zipPath = join(
      PKG_ROOT,
      "dist",
      "open-artifacts-chrome-extension.zip",
    );
    expect(existsSync(join(extDir, "manifest.json"))).toBe(true);
    expect(existsSync(zipPath)).toBe(true);

    const zipEntries = parseZipEntries(readFileSync(zipPath));
    const expectedFiles = [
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
    ];
    for (const file of expectedFiles) {
      expect(zipEntries.has(file), `missing ${file} in zip`).toBe(true);
      expect(zipEntries.get(file)?.length ?? 0).toBeGreaterThan(0);
    }

    const builtManifest = JSON.parse(
      zipEntries.get("manifest.json")?.toString("utf8") ?? "{}",
    ) as { manifest_version: number; commands?: { _execute_action?: unknown } };
    expect(builtManifest.manifest_version).toBe(3);
    expect(builtManifest.commands?._execute_action).toBeDefined();

    // Built background bundle should not contain unresolved workspace imports
    const bgCode = zipEntries.get("background.js")?.toString("utf8") ?? "";
    expect(bgCode).not.toContain("@oa/");
  });
});
