import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  DMG_BG_HEIGHT,
  DMG_BG_WIDTH,
  generateDmgAssets,
  renderDmgBackgroundPng,
} from "../scripts/generate-dmg-assets.mjs";
import {
  assertMacDmgLayout,
  buildBrandedDmgDsStore,
  buildRetinaBackgroundTiff,
  DMG_LAYOUT,
  decodeBinaryPlist,
  decodeIlocBlob,
  decodeMacAlias,
  decodePngToRgb,
  encodeBinaryPlist,
  encodeDsStore,
  encodeIlocBlob,
  encodeMacAlias,
  parseDsStore,
  parseTiffPages,
  resolveDmgBackgroundSources,
  stageBrandedDmgContents,
} from "../scripts/macos-dmg.mjs";

const DESKTOP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

describe("Branded macOS .dmg artwork, .DS_Store, Retina TIFF & layout verification (#6099)", () => {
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

  function readPngHeader(buf: Buffer) {
    expect(buf.toString("hex", 0, 8)).toBe("89504e470d0a1a0a");
    expect(buf.toString("ascii", 12, 16)).toBe("IHDR");
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    let physPpmX = 0;
    let physPpmY = 0;
    let pos = 8;
    while (pos + 12 <= buf.length) {
      const len = buf.readUInt32BE(pos);
      const type = buf.toString("ascii", pos + 4, pos + 8);
      if (type === "pHYs") {
        physPpmX = buf.readUInt32BE(pos + 8);
        physPpmY = buf.readUInt32BE(pos + 12);
      }
      pos += 12 + len;
    }
    return {
      width,
      height,
      dpiX: physPpmX * 0.0254,
      dpiY: physPpmY * 0.0254,
    };
  }

  function makeValidIcns(tag = "ic10"): Buffer {
    const body = Buffer.from(`${tag}\x00\x00\x00\x08`, "binary");
    const out = Buffer.alloc(8 + body.length);
    out.write("icns", 0, 4, "ascii");
    out.writeUInt32BE(out.length, 4);
    body.copy(out, 8);
    return out;
  }

  it("ships committed deterministic @1x (600x400) and @2x (1200x800) gradient_horizon artwork", () => {
    const { svgPath, png1xPath, png2xPath } =
      resolveDmgBackgroundSources(DESKTOP_ROOT);
    expect(existsSync(svgPath)).toBe(true);
    expect(existsSync(png1xPath)).toBe(true);
    expect(existsSync(png2xPath)).toBe(true);

    const committedSvg = readFileSync(svgPath, "utf8");
    const committed1x = readFileSync(png1xPath);
    const committed2x = readFileSync(png2xPath);

    expect(committedSvg).toContain('viewBox="0 0 600 400"');
    expect(committedSvg).toContain("Drag Open Artifacts to Applications");

    const h1 = readPngHeader(committed1x);
    expect(h1.width).toBe(DMG_BG_WIDTH);
    expect(h1.height).toBe(DMG_BG_HEIGHT);
    expect(Math.abs(h1.dpiX - 72)).toBeLessThan(0.1);

    const h2 = readPngHeader(committed2x);
    expect(h2.width).toBe(DMG_BG_WIDTH * 2);
    expect(h2.height).toBe(DMG_BG_HEIGHT * 2);
    expect(Math.abs(h2.dpiX - 144)).toBeLessThan(0.1);

    // Regenerating into a fresh directory matches committed assets byte-for-byte.
    const tmp = makeTempDir("oa-dmg-art-");
    const generated = generateDmgAssets(tmp);
    expect(readFileSync(generated.svgPath, "utf8")).toBe(committedSvg);
    expect(readFileSync(generated.png1xPath).equals(committed1x)).toBe(true);
    expect(readFileSync(generated.png2xPath).equals(committed2x)).toBe(true);
    expect(renderDmgBackgroundPng(1).equals(committed1x)).toBe(true);
  }, 30_000);

  it("preserves bright contrast under Finder labels, OA cobalt arrow, and warm coral horizon glow", () => {
    const { png2xPath } = resolveDmgBackgroundSources(DESKTOP_ROOT);
    const { width, height, rgb } = decodePngToRgb(readFileSync(png2xPath));
    expect(width).toBe(1200);
    expect(height).toBe(800);

    const pixelAtPt = (xPt: number, yPt: number) => {
      const px = Math.round(xPt * 2);
      const py = Math.round(yPt * 2);
      const off = (py * width + px) * 3;
      return [rgb[off], rgb[off + 1], rgb[off + 2]];
    };

    // Label zones under Open Artifacts.app (168, 265) and Applications (432, 265) stay bright.
    for (const [lx, ly] of [
      [168, 265],
      [432, 265],
    ]) {
      const [r, g, b] = pixelAtPt(lx, ly);
      expect(r).toBeGreaterThan(220);
      expect(g).toBeGreaterThan(225);
      expect(b).toBeGreaterThan(240);
    }

    // Drag arrow shaft at (300, 190) is OA Cobalt (#2350d0 -> ~(35, 80, 208)).
    const [ar, ag, ab] = pixelAtPt(300, 190);
    expect(ar).toBeLessThan(65);
    expect(ag).toBeGreaterThan(60);
    expect(ag).toBeLessThan(110);
    expect(ab).toBeGreaterThan(185);

    // Lower-left ribbon is deep cobalt; lower-right ribbon carries warm coral bloom.
    const [lr, , lb] = pixelAtPt(180, 370);
    expect(lb).toBeGreaterThan(180);
    expect(lr).toBeLessThan(50);

    const [cr, , cb] = pixelAtPt(560, 385);
    expect(cr).toBeGreaterThan(120);
    expect(cb).toBeGreaterThan(110);
  });

  it("round-trips Apple bplist00 structures including floats, ints, booleans, strings, and long buffers", () => {
    const blob = Buffer.alloc(320, 0xab);
    const input = {
      arrangeBy: "none",
      backgroundImageAlias: blob,
      backgroundType: 2,
      iconSize: { __bplistReal: 128.0 },
      labelOnBottom: true,
      showItemInfo: false,
      WindowBounds: "{{200, 240}, {600, 428}}",
      unicodeText: "Open Artifacts \u2192 Applications",
    };
    const encoded = encodeBinaryPlist(input);
    expect(encoded.toString("ascii", 0, 8)).toBe("bplist00");
    const decoded = decodeBinaryPlist(encoded);
    expect(decoded).toEqual({
      arrangeBy: "none",
      backgroundImageAlias: blob,
      backgroundType: 2,
      iconSize: 128,
      labelOnBottom: true,
      showItemInfo: false,
      WindowBounds: "{{200, 240}, {600, 428}}",
      unicodeText: "Open Artifacts \u2192 Applications",
    });
  });

  it("encodes and decodes macOS Alias v2 records with CNIDs, Carbon path, and POSIX mount tags", () => {
    const aliasBuf = encodeMacAlias({
      volumeName: "Open Artifacts",
      folderName: ".background",
      fileName: "background.tiff",
      folderCnid: 101,
      targetCnid: 202,
      volumeCreationMs: Date.UTC(2026, 11, 30, 12, 0, 0),
      targetCreationMs: Date.UTC(2026, 11, 30, 12, 0, 5),
    });
    const decoded = decodeMacAlias(aliasBuf);
    expect(decoded.version).toBe(2);
    expect(decoded.kind).toBe(0);
    expect(decoded.fsType).toBe("H+");
    expect(decoded.volumeName).toBe("Open Artifacts");
    expect(decoded.fileName).toBe("background.tiff");
    expect(decoded.folderCnid).toBe(101);
    expect(decoded.targetCnid).toBe(202);
    expect(decoded.tags).toEqual({
      carbonFolderName: ".background",
      cnidPath: [101],
      carbonPath: "Open Artifacts:.background:background.tiff",
      unicodeFileName: "background.tiff",
      unicodeVolumeName: "Open Artifacts",
      posixPath: "/.background/background.tiff",
      volumeMountPoint: "/Volumes/Open Artifacts",
    });
  });

  it("generates deterministic Finder .DS_Store with valid Buddy Allocator, B-tree, bwsp, icvp, vSrn, BKGD, and Iloc records", () => {
    const opts = {
      folderCnid: 42,
      targetCnid: 43,
      volumeCreationMs: Date.UTC(2026, 11, 30, 0, 0, 0),
      targetCreationMs: Date.UTC(2026, 11, 30, 0, 0, 0),
    };
    const ds1 = buildBrandedDmgDsStore(opts);
    const ds2 = buildBrandedDmgDsStore(opts);
    expect(ds1.equals(ds2)).toBe(true);
    expect(ds1.length).toBe(8196);
    expect(ds1.readUInt32BE(0)).toBe(1);
    expect(ds1.toString("ascii", 4, 8)).toBe("Bud1");

    const parsed = parseDsStore(ds1);
    expect(parsed.dsdb).toEqual({
      rootNodeNum: 2,
      height: 0,
      recordCount: 8,
      nodeCount: 1,
      pageSize: 4096,
    });
    expect(parsed.records.map((r) => `${r.filename}:${r.structureId}`)).toEqual(
      [
        ".:BKGD",
        ".:bwsp",
        ".:icvp",
        ".:pict",
        ".:vSrn",
        ".:vstl",
        "Applications:Iloc",
        "Open Artifacts.app:Iloc",
      ],
    );

    const bwsp = decodeBinaryPlist(parsed.get(".", "bwsp").value);
    expect(bwsp).toEqual({
      ContainerShowSidebar: false,
      ShowPathbar: false,
      ShowSidebar: false,
      ShowStatusBar: false,
      ShowTabView: false,
      ShowToolbar: false,
      SidebarWidth: 0,
      WindowBounds: "{{200, 240}, {600, 428}}",
    });

    const icvp = decodeBinaryPlist(parsed.get(".", "icvp").value);
    expect(icvp.iconSize).toBe(128);
    expect(icvp.textSize).toBe(13);
    expect(icvp.gridSpacing).toBe(100);
    expect(icvp.arrangeBy).toBe("none");
    expect(icvp.backgroundType).toBe(2);
    expect(icvp.labelOnBottom).toBe(true);
    expect(icvp.showIconPreview).toBe(true);
    expect(icvp.showItemInfo).toBe(false);
    expect(decodeMacAlias(icvp.backgroundImageAlias)).toMatchObject({
      volumeName: "Open Artifacts",
      fileName: "background.tiff",
      folderCnid: 42,
      targetCnid: 43,
    });

    expect(parsed.get(".", "vSrn").value).toBe(1);
    expect(parsed.get(".", "vstl").value).toBe("icnv");
    expect(
      decodeIlocBlob(parsed.get("Open Artifacts.app", "Iloc").value),
    ).toEqual({ x: 168, y: 190 });
    expect(decodeIlocBlob(parsed.get("Applications", "Iloc").value)).toEqual({
      x: 432,
      y: 190,
    });
  });

  it("parses both Little-Endian and Big-Endian multi-resolution Retina TIFFs", () => {
    const tmp = makeTempDir("oa-dmg-tiff-");
    const { png1xPath, png2xPath } = resolveDmgBackgroundSources(DESKTOP_ROOT);
    const outPath = join(tmp, "background.tiff");
    buildRetinaBackgroundTiff(png1xPath, png2xPath, outPath, {
      useTiffutil: false,
    });
    const pages = parseTiffPages(readFileSync(outPath));
    expect(pages).toEqual([
      {
        width: 600,
        height: 400,
        xResolution: 72,
        yResolution: 72,
        resolutionUnit: 2,
      },
      {
        width: 1200,
        height: 800,
        xResolution: 144,
        yResolution: 144,
        resolutionUnit: 2,
      },
    ]);

    // Synthetic Big-Endian ("MM") TIFF page with SHORT dimensions & cm units.
    const be = Buffer.alloc(8 + 2 + 5 * 12 + 4 + 16);
    be.write("MM", 0, 2, "ascii");
    be.writeUInt16BE(42, 2);
    be.writeUInt32BE(8, 4);
    be.writeUInt16BE(5, 8);
    const writeBe = (idx: number, tag: number, type: number, val: number) => {
      const o = 10 + idx * 12;
      be.writeUInt16BE(tag, o);
      be.writeUInt16BE(type, o + 2);
      be.writeUInt32BE(1, o + 4);
      if (type === 3) be.writeUInt16BE(val, o + 8);
      else be.writeUInt32BE(val, o + 8);
    };
    const ratOff = 8 + 2 + 5 * 12 + 4;
    writeBe(0, 256, 3, 600);
    writeBe(1, 257, 3, 400);
    writeBe(2, 282, 5, ratOff);
    writeBe(3, 283, 5, ratOff + 8);
    writeBe(4, 296, 3, 3); // cm
    be.writeUInt32BE(0, ratOff - 4);
    be.writeUInt32BE(28346, ratOff);
    be.writeUInt32BE(1000, ratOff + 4);
    be.writeUInt32BE(28346, ratOff + 8);
    be.writeUInt32BE(1000, ratOff + 12);

    const bePages = parseTiffPages(be);
    expect(bePages).toHaveLength(1);
    expect(bePages[0].width).toBe(600);
    expect(bePages[0].height).toBe(400);
    expect(bePages[0].resolutionUnit).toBe(3);
    expect(bePages[0].xResolution * 2.54).toBeCloseTo(72, 1);
  });

  it.skipIf(process.platform !== "darwin")(
    "combines @1x and @2x PNGs into a real Retina TIFF via macOS tiffutil -cathidpicheck",
    () => {
      const tmp = makeTempDir("oa-dmg-tiffutil-");
      const { png1xPath, png2xPath } =
        resolveDmgBackgroundSources(DESKTOP_ROOT);
      const outPath = join(tmp, "background.tiff");
      buildRetinaBackgroundTiff(png1xPath, png2xPath, outPath, {
        useTiffutil: true,
      });
      const pages = parseTiffPages(readFileSync(outPath));
      expect(pages).toHaveLength(2);
      expect(pages.some((p) => p.width === 600 && p.height === 400)).toBe(true);
      expect(pages.some((p) => p.width === 1200 && p.height === 800)).toBe(
        true,
      );
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "stages the branded DMG directory and fails closed when any layout asset or coordinate regresses",
    () => {
      const tmp = makeTempDir("oa-dmg-stage-");
      const fakeApp = join(tmp, "Open Artifacts.app");
      mkdirSync(join(fakeApp, "Contents", "MacOS"), { recursive: true });
      writeFileSync(
        join(fakeApp, "Contents", "MacOS", "Open Artifacts"),
        "bin",
      );

      const icnsPath = join(tmp, "OpenArtifacts.icns");
      writeFileSync(icnsPath, makeValidIcns());

      const stageDir = join(tmp, "stage");
      stageBrandedDmgContents({
        stageDir,
        appBundlePath: fakeApp,
        volumeIconIcnsPath: icnsPath,
        desktopRoot: DESKTOP_ROOT,
        useTiffutil: false,
        copyApp: (_src: string, dest: string) => {
          mkdirSync(dest, { recursive: true });
        },
      });

      const verified = assertMacDmgLayout(stageDir, {
        expectedVolumeIconPath: icnsPath,
        checkFinderInfo: false,
      });
      expect(verified.appIloc).toEqual(DMG_LAYOUT.appPosition);
      expect(verified.appsIloc).toEqual(DMG_LAYOUT.applicationsPosition);
      expect(verified.tiffPages).toHaveLength(2);

      // Mismatched .VolumeIcon.icns fails closed.
      const otherIcns = join(tmp, "other.icns");
      writeFileSync(otherIcns, makeValidIcns("ic09"));
      expect(() =>
        assertMacDmgLayout(stageDir, {
          expectedVolumeIconPath: otherIcns,
          checkFinderInfo: false,
        }),
      ).toThrow(/VolumeIcon\.icns differs/);

      // Wrong icon coordinates in .DS_Store fail closed.
      const badDsStore = encodeDsStore([
        ...parseDsStore(
          readFileSync(join(stageDir, ".DS_Store")),
        ).records.filter(
          (r) =>
            !(r.filename === "Open Artifacts.app" && r.structureId === "Iloc"),
        ),
        {
          filename: "Open Artifacts.app",
          structureId: "Iloc",
          dataType: "blob",
          value: encodeIlocBlob(100, 100),
        },
      ]);
      writeFileSync(join(stageDir, ".DS_Store"), badDsStore);
      expect(() =>
        assertMacDmgLayout(stageDir, {
          expectedVolumeIconPath: icnsPath,
          checkFinderInfo: false,
        }),
      ).toThrow(
        /Expected Open Artifacts\.app at \(168, 190\), got \(100, 100\)/,
      );

      // Missing .DS_Store fails closed.
      unlinkSync(join(stageDir, ".DS_Store"));
      expect(() =>
        assertMacDmgLayout(stageDir, {
          expectedVolumeIconPath: icnsPath,
          checkFinderInfo: false,
        }),
      ).toThrow(/missing \.DS_Store/);
    },
  );

  it("never uses flaky Finder AppleScript UI scripting in macOS packaging scripts", () => {
    for (const rel of [
      "scripts/package-mac.mjs",
      "scripts/macos-dmg.mjs",
      "scripts/verify-packaged-mac.mjs",
    ]) {
      const src = readFileSync(join(DESKTOP_ROOT, rel), "utf8");
      expect(src).not.toMatch(/\bosascript\b/i);
      expect(src).not.toMatch(/tell application "Finder"/i);
    }
  });
});
