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

// OA Desktop. The 32-unit OaMark is drawn in a 496px box with 31px
// clear space on each side. The visible frame measures 434px.
const INK = [21, 24, 28];
const BLUE = [35, 80, 208];
const CORNER = [
  [282, 0],
  [192, 0, 147, 0, 99, 22],
  [65, 38, 38, 65, 22, 99],
  [0, 147, 0, 192, 0, 282],
];

// Use the same corner curve for both the SVG path and the scanline mask.
function tilePath() {
  let d = "";
  for (let turn = 0; turn < 4; turn++) {
    for (let i = 0; i < CORNER.length; i++) {
      d += i ? "C" : turn ? "L" : "M";
      for (let j = 0; j < CORNER[i].length; j += 2) {
        let x = CORNER[i][j] + 100,
          y = CORNER[i][j + 1] + 100;
        for (let k = 0; k < turn; k++) [x, y] = [y, 1024 - x];
        d += `${x} ${y} `;
      }
    }
  }
  return `${d}Z`;
}

const APP_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024" role="img" aria-label="Open Artifacts">
  <title>Open Artifacts</title>
  <defs>
    <linearGradient id="face" gradientUnits="userSpaceOnUse" x1="331.38" y1="15.76" x2="692.62" y2="1008.24">
      <stop stop-color="#fff"/><stop offset=".58" stop-color="#F2F4F8"/><stop offset="1" stop-color="#E7ECF5"/>
    </linearGradient>
    <filter id="dock" x="-14%" y="-14%" width="128%" height="128%" color-interpolation-filters="sRGB">
      <feDropShadow dx="0" dy="12" stdDeviation="13" flood-color="#000" flood-opacity=".18"/>
    </filter>
    <filter id="lift" x="-40%" y="-40%" width="180%" height="180%" color-interpolation-filters="sRGB">
      <feDropShadow dx="0" dy="14" stdDeviation="25" flood-color="#000" flood-opacity=".1"/>
    </filter>
  </defs>
  <path fill="url(#face)" filter="url(#dock)" d="${tilePath()}"/>
  <g filter="url(#lift)">
    <g transform="translate(264 264) scale(15.5)">
      <path fill="#15181C" d="M22 2H5a3 3 0 0 0-3 3v17l4 4V6h20zM10 30h17a3 3 0 0 0 3-3V10l-4-4v20H6z"/>
      <path fill="#2350D0" d="M22 2h5a3 3 0 0 1 3 3v5zM2 22v5a3 3 0 0 0 3 3h5zM12 10h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z"/>
    </g>
  </g>
</svg>
`;

function tileInsets(size, scale, samples) {
  const edge = new Float64Array(size * samples);
  const inset = (size - 824 * scale) / 2;
  for (let i = 0; i < edge.length; i++) {
    const y = (Math.min(i, edge.length - 1 - i) + 0.5) / samples;
    const target = (y - inset) / scale;
    if (target < 0) {
      edge[i] = size;
      continue;
    }
    if (target >= 282) {
      edge[i] = inset;
      continue;
    }
    let j = 1;
    while (target > CORNER[j][5]) j++;
    const seg = CORNER[j];
    const value = (axis, t) => {
      const u = 1 - t;
      return (
        u * u * u * CORNER[j - 1].at(axis - 2) +
        3 * u * u * t * seg[axis] +
        3 * u * t * t * seg[axis + 2] +
        t * t * t * seg[axis + 4]
      );
    };
    let lo = 0,
      hi = 1;
    for (let n = 0; n < 24; n++) {
      const mid = (lo + hi) / 2;
      if (value(1, mid) < target) lo = mid;
      else hi = mid;
    }
    edge[i] = inset + scale * value(0, (lo + hi) / 2);
  }
  return edge;
}

// Three separable box passes approximate the two soft shadows in icon.svg.
function shadow(mask, size, sigma, dy) {
  let source = mask.slice(),
    dest = new Float32Array(mask.length);
  for (const radius of [sigma - 1, sigma - 1, sigma]) {
    const r = Math.max(0, Math.round(radius));
    for (let axis = 0; axis < 2; axis++) {
      for (let y = 0; y < size; y++) {
        let sum = 0;
        for (let x = -r; x < size; x++) {
          if (x + r < size) sum += source[y * size + x + r];
          if (x > r) sum -= source[y * size + x - r - 1];
          if (x >= 0) dest[x * size + y] = sum / (2 * r + 1);
        }
      }
      [source, dest] = [dest, source];
    }
  }
  return (i) => source[i - Math.round(dy) * size] || 0;
}

function inside(x, y, half, radius) {
  if (x >= half || y >= half) return false;
  const a = Math.max(0, x - half + radius),
    b = Math.max(0, y - half + radius);
  return a * a + b * b <= radius * radius;
}

function render(size, kind) {
  const template = kind === "template",
    mac = kind === "dock";
  const scale = mac ? 1 : (size * 0.875) / 824;
  // Small marks follow favicon.svg. Hint rails and counters at 16-32px.
  const small = !mac && size <= 32;
  const span = mac
    ? 434
    : template
      ? (size * 8) / 9
      : small
        ? Math.round(size * 0.3125) * 2
        : Math.round(size * 0.25) * 2;
  const half = span / 2;
  const rail = small ? Math.round((span * 3) / 16) : span / 7;
  const mid = small ? Math.round((span * 3) / 16) : (span * 3) / 14;
  const radius = small ? (span * 2.5) / 16 : (span * 3) / 28;
  const midRadius = small ? span / 16 : span / 14;
  const samples = size >= 128 ? 4 : 8;
  const face = new Float32Array(size * size),
    mark = face.slice(),
    accent = face.slice();
  const edge = template ? null : tileInsets(size, scale, samples);
  const weight = 1 / (samples * samples);
  for (let sy = 0; sy < size * samples; sy++) {
    const y = (sy + 0.5) / samples - size / 2;
    const ay = Math.abs(y);
    for (let sx = 0; sx < size * samples; sx++) {
      const x = (sx + 0.5) / samples - size / 2;
      const ax = Math.abs(x);
      const i = Math.floor(sy / samples) * size + Math.floor(sx / samples);
      if (edge && ax <= size / 2 - edge[sy]) face[i] += weight;
      const center = inside(ax, ay, mid, midRadius);
      const frame =
        (ax >= half - rail || ay >= half - rail) &&
        inside(ax, ay, half, radius);
      if (!frame && !center) continue;
      mark[i] += weight;
      if (center || Math.abs(x - y) >= span - 2 * rail) accent[i] += weight;
    }
  }
  const shade = template ? null : shadow(face, size, 13 * scale, 12 * scale);
  const lift = mac ? shadow(mark, size, 25, 14) : () => 0;
  const rgba = Buffer.alloc(size * size * 4);
  const sin = Math.sin(Math.PI / 9),
    cos = Math.cos(Math.PI / 9);
  for (let i = 0; i < mark.length; i++) {
    if (template) {
      rgba[4 * i + 3] = Math.round(255 * mark[i]);
      continue;
    }
    const alpha = face[i] + (1 - face[i]) * 0.18 * shade(i);
    if (alpha < 0.5 / 255) continue;
    const x = (i % size) + 0.5 - size / 2,
      y = Math.floor(i / size) + 0.5 - size / 2;
    const t = Math.max(
      0,
      Math.min(1, 0.5 + (x * sin + y * cos) / (824 * scale * (sin + cos))),
    );
    const bg = ((1 - mark[i]) * face[i] * (1 - 0.1 * lift(i))) / alpha;
    for (let c = 0; c < 3; c++) {
      const m = [242, 244, 248][c],
        e = [231, 236, 245][c];
      const v =
        t < 0.58
          ? 255 + ((m - 255) * t) / 0.58
          : m + ((e - m) * (t - 0.58)) / 0.42;
      rgba[4 * i + c] = Math.round(
        bg * v + (mark[i] - accent[i]) * INK[c] + accent[i] * BLUE[c],
      );
    }
    rgba[4 * i + 3] = Math.round(255 * alpha);
  }
  return encodePngRgba(size, size, rgba);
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

export function generateDesktopIcons(rootDir = DESKTOP_ROOT) {
  const trayDir = join(rootDir, "resources", "icons");
  const packDir = join(rootDir, "packaging", "icons");
  mkdirSync(trayDir, { recursive: true });
  mkdirSync(packDir, { recursive: true });

  writeFileSync(join(trayDir, "tray-iconTemplate.png"), render(18, "template"));
  writeFileSync(
    join(trayDir, "tray-iconTemplate@2x.png"),
    render(36, "template"),
  );
  writeFileSync(join(trayDir, "tray-icon.png"), render(32, "windows"));
  writeFileSync(join(packDir, "icon.png"), render(1024, "dock"));
  writeFileSync(join(packDir, "icon.svg"), APP_ICON_SVG, "utf8");
  const sizes = [16, 20, 24, 32, 40, 48, 64, 96, 128, 256];
  writeFileSync(
    join(packDir, "icon.ico"),
    encodeIco(
      sizes.map((sz) => render(sz, "windows")),
      sizes,
    ),
  );
  return { trayDir, packDir };
}
const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const out = generateDesktopIcons();
  console.log(
    `[generate-icons] Generated icons in ${out.trayDir} and ${out.packDir}`,
  );
}
