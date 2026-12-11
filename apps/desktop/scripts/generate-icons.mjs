import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = dirname(SCRIPTS_DIR);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePngRgba(width, height, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * stride] = 0;
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function signedRoundedRect(x, y, cx, cy, hw, hh, r) {
  const dx = Math.abs(x - cx) - (hw - r);
  const dy = Math.abs(y - cy) - (hh - r);
  const out = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inside = Math.min(Math.max(dx, dy), 0);
  return out + inside - r;
}

function clamp01(v) {
  return Math.max(0, Math.min(1, v));
}

function blendPixel(rgba, idx, r, g, b, a) {
  const sa = clamp01(a);
  if (sa <= 0) return;
  const da = rgba[idx + 3] / 255;
  const outA = sa + da * (1 - sa);
  if (outA <= 0) return;
  rgba[idx] = Math.round((r * sa + rgba[idx] * da * (1 - sa)) / outA);
  rgba[idx + 1] = Math.round((g * sa + rgba[idx + 1] * da * (1 - sa)) / outA);
  rgba[idx + 2] = Math.round((b * sa + rgba[idx + 2] * da * (1 - sa)) / outA);
  rgba[idx + 3] = Math.round(outA * 255);
}

/**
 * Renders the Open Artifacts Desktop icon: dark editorial squircle tile with
 * two crisp layered artifact cards (subtle offset back card + bright front card).
 */
function renderAppIconRgba(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const aa = Math.max(1 / size, 0.004);
  for (let py = 0; py < size; py += 1) {
    const ny = (py + 0.5) / size;
    for (let px = 0; px < size; px += 1) {
      const nx = (px + 0.5) / size;
      const idx = (py * size + px) * 4;

      // Outer squircle tile (#111318 -> subtle top-to-bottom depth #171a22).
      const dTile = signedRoundedRect(nx, ny, 0.5, 0.5, 0.43, 0.43, 0.11);
      const tileA = clamp01(0.5 - dTile / (aa * 1.4));
      if (tileA > 0) {
        const t = clamp01(ny);
        const bgR = Math.round(23 - 6 * t);
        const bgG = Math.round(26 - 7 * t);
        const bgB = Math.round(34 - 10 * t);
        blendPixel(rgba, idx, bgR, bgG, bgB, tileA);
      }

      // Subtle inner border ring.
      const dRim = Math.abs(
        signedRoundedRect(nx, ny, 0.5, 0.5, 0.415, 0.415, 0.098),
      );
      const rimA = clamp01(0.5 - (dRim - 0.005) / aa) * 0.16 * tileA;
      if (rimA > 0) {
        blendPixel(rgba, idx, 255, 255, 255, rimA);
      }

      // Back layered artifact card (shifted top-right, translucent slate-white).
      const dBack = signedRoundedRect(nx, ny, 0.56, 0.44, 0.19, 0.22, 0.036);
      const backA = clamp01(0.5 - dBack / aa) * 0.34;
      if (backA > 0) {
        blendPixel(rgba, idx, 226, 232, 240, backA);
      }

      // Front crisp artifact card (shifted bottom-left, pure warm white).
      const dFront = signedRoundedRect(nx, ny, 0.44, 0.56, 0.19, 0.22, 0.036);
      const frontA = clamp01(0.5 - dFront / aa);
      if (frontA > 0) {
        blendPixel(rgba, idx, 250, 250, 252, frontA);
      }

      // Editorial content accent lines inside front card.
      const dLine1 = signedRoundedRect(nx, ny, 0.415, 0.495, 0.1, 0.017, 0.009);
      const line1A = clamp01(0.5 - dLine1 / aa) * frontA;
      if (line1A > 0) {
        blendPixel(rgba, idx, 17, 19, 24, line1A);
      }

      const dLine2 = signedRoundedRect(
        nx,
        ny,
        0.44,
        0.565,
        0.125,
        0.014,
        0.007,
      );
      const line2A = clamp01(0.5 - dLine2 / aa) * frontA * 0.58;
      if (line2A > 0) {
        blendPixel(rgba, idx, 17, 19, 24, line2A);
      }

      const dLine3 = signedRoundedRect(
        nx,
        ny,
        0.405,
        0.625,
        0.09,
        0.014,
        0.007,
      );
      const line3A = clamp01(0.5 - dLine3 / aa) * frontA * 0.36;
      if (line3A > 0) {
        blendPixel(rgba, idx, 17, 19, 24, line3A);
      }
    }
  }
  return rgba;
}

/**
 * Renders the crisp geometric tray glyph (monochrome black+alpha for macOS Template
 * image, or dark-with-light-fill for Windows system tray).
 */
function renderTrayIconRgba(size, { template }) {
  const rgba = Buffer.alloc(size * size * 4);
  const aa = Math.max(1 / size, 0.018);
  for (let py = 0; py < size; py += 1) {
    const ny = (py + 0.5) / size;
    for (let px = 0; px < size; px += 1) {
      const nx = (px + 0.5) / size;
      const idx = (py * size + px) * 4;

      // Back offset card outline.
      const dBackOuter = signedRoundedRect(
        nx,
        ny,
        0.59,
        0.41,
        0.25,
        0.29,
        0.07,
      );
      const dBackInner = signedRoundedRect(
        nx,
        ny,
        0.59,
        0.41,
        0.17,
        0.21,
        0.03,
      );
      const backRingA =
        clamp01(0.5 - dBackOuter / aa) * (1 - clamp01(0.5 - dBackInner / aa));

      // Front solid card.
      const dFront = signedRoundedRect(nx, ny, 0.41, 0.59, 0.25, 0.29, 0.07);
      const frontA = clamp01(0.5 - dFront / aa);
      const dHole = signedRoundedRect(nx, ny, 0.41, 0.59, 0.12, 0.14, 0.03);
      const holeA = clamp01(0.5 - dHole / aa);

      if (template) {
        // macOS template image: pure black (#000000) with alpha mask only.
        const alpha = Math.max(backRingA * 0.72, frontA * (1 - holeA * 0.85));
        if (alpha > 0) {
          blendPixel(rgba, idx, 0, 0, 0, alpha);
        }
      } else {
        // Windows 11 system tray: crisp dark tile + white geometric mark.
        const dTile = signedRoundedRect(nx, ny, 0.5, 0.5, 0.45, 0.45, 0.12);
        const tileA = clamp01(0.5 - dTile / aa);
        if (tileA > 0) {
          blendPixel(rgba, idx, 17, 19, 24, tileA);
        }
        if (backRingA > 0) {
          blendPixel(rgba, idx, 203, 213, 225, backRingA * 0.78);
        }
        if (frontA > 0) {
          blendPixel(rgba, idx, 250, 250, 252, frontA);
        }
      }
    }
  }
  return rgba;
}

function encodeIco(pngBuffers, sizes) {
  const count = pngBuffers.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = ICO
  header.writeUInt16LE(count, 4);

  const entries = [];
  let offset = 6 + count * 16;
  for (let i = 0; i < count; i += 1) {
    const png = pngBuffers[i];
    const sz = sizes[i];
    const entry = Buffer.alloc(16);
    entry[0] = sz >= 256 ? 0 : sz;
    entry[1] = sz >= 256 ? 0 : sz;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4); // color planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += png.length;
  }

  return Buffer.concat([header, ...entries, ...pngBuffers]);
}

const APP_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" fill="none">
  <title>Open Artifacts</title>
  <defs>
    <linearGradient id="oa-bg" x1="512" y1="72" x2="512" y2="952" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#171A22"/>
      <stop offset="1" stop-color="#111318"/>
    </linearGradient>
  </defs>
  <rect x="72" y="72" width="880" height="880" rx="196" fill="url(#oa-bg)" stroke="#FFFFFF" stroke-opacity="0.14" stroke-width="10"/>
  <rect x="378" y="226" width="390" height="450" rx="52" fill="#E2E8F0" fill-opacity="0.34"/>
  <rect x="256" y="348" width="390" height="450" rx="52" fill="#FAFAFC"/>
  <rect x="322" y="490" width="206" height="34" rx="17" fill="#111318"/>
  <rect x="322" y="564" width="256" height="28" rx="14" fill="#111318" fill-opacity="0.58"/>
  <rect x="322" y="626" width="184" height="28" rx="14" fill="#111318" fill-opacity="0.36"/>
</svg>
`;

export function generateDesktopIcons(rootDir = DESKTOP_ROOT) {
  const trayDir = join(rootDir, "resources", "icons");
  const packDir = join(rootDir, "packaging", "icons");
  mkdirSync(trayDir, { recursive: true });
  mkdirSync(packDir, { recursive: true });

  const tray1x = encodePngRgba(
    18,
    18,
    renderTrayIconRgba(18, { template: true }),
  );
  const tray2x = encodePngRgba(
    36,
    36,
    renderTrayIconRgba(36, { template: true }),
  );
  const trayWin = encodePngRgba(
    32,
    32,
    renderTrayIconRgba(32, { template: false }),
  );

  writeFileSync(join(trayDir, "tray-iconTemplate.png"), tray1x);
  writeFileSync(join(trayDir, "tray-iconTemplate@2x.png"), tray2x);
  writeFileSync(join(trayDir, "tray-icon.png"), trayWin);

  const appPng512 = encodePngRgba(512, 512, renderAppIconRgba(512));
  writeFileSync(join(packDir, "icon.png"), appPng512);
  writeFileSync(join(packDir, "icon.svg"), APP_ICON_SVG, "utf8");

  const icoSizes = [16, 32, 48, 256];
  const icoPngs = icoSizes.map((sz) =>
    encodePngRgba(sz, sz, renderAppIconRgba(sz)),
  );
  writeFileSync(join(packDir, "icon.ico"), encodeIco(icoPngs, icoSizes));

  return {
    trayDir,
    packDir,
  };
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const out = generateDesktopIcons();
  console.log(
    `[generate-icons] Generated icons in ${out.trayDir} and ${out.packDir}`,
  );
}
