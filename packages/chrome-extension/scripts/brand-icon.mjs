import { deflateSync } from "node:zlib";

// Official Open Artifacts brand palette (matching apps/dashboard/public/favicon.svg
// and apps/desktop/scripts/generate-icons.mjs).
const INK = [21, 24, 28]; // #15181C
const BLUE = [35, 80, 208]; // #2350D0
const CORNER = [
  [282, 0],
  [192, 0, 147, 0, 99, 22],
  [65, 38, 38, 65, 22, 99],
  [0, 147, 0, 192, 0, 282],
];

const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0);
  return Buffer.concat([len, typeBytes, data, crcBuf]);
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
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter: None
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
    let lo = 0;
    let hi = 1;
    for (let n = 0; n < 24; n++) {
      const mid = (lo + hi) / 2;
      if (value(1, mid) < target) lo = mid;
      else hi = mid;
    }
    edge[i] = inset + scale * value(0, (lo + hi) / 2);
  }
  return edge;
}

function shadow(mask, size, sigma, dy) {
  let source = mask.slice();
  let dest = new Float32Array(mask.length);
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

function insideRoundedBox(x, y, half, radius) {
  if (x >= half || y >= half) return false;
  const a = Math.max(0, x - half + radius);
  const b = Math.max(0, y - half + radius);
  return a * a + b * b <= radius * radius;
}

/**
 * Deterministically rasterizes the official Open Artifacts brand mark (superellipse
 * light tile with subtle drop shadow, #15181C geometric frame, and #2350D0 diagonal
 * corners + center square) to an RGBA PNG at `size x size` with zero external binaries.
 */
export function createBrandIconPng(size) {
  const scale = (size * 0.875) / 824;
  // Small sizes (16/32px) follow favicon.svg proportions with pixel-hinted rails.
  const small = size <= 32;
  const span = small
    ? Math.round(size * 0.3125) * 2
    : Math.round(size * 0.28125) * 2;
  const half = span / 2;
  const rail = small ? Math.round((span * 3) / 16) : span / 7;
  const mid = small ? Math.round((span * 3) / 16) : (span * 3) / 14;
  const radius = small ? (span * 2.5) / 16 : (span * 3) / 28;
  const midRadius = small ? span / 16 : span / 14;
  const samples = size >= 128 ? 4 : 8;

  const face = new Float32Array(size * size);
  const mark = new Float32Array(size * size);
  const accent = new Float32Array(size * size);
  const edge = tileInsets(size, scale, samples);
  const weight = 1 / (samples * samples);

  for (let sy = 0; sy < size * samples; sy++) {
    const y = (sy + 0.5) / samples - size / 2;
    const ay = Math.abs(y);
    for (let sx = 0; sx < size * samples; sx++) {
      const x = (sx + 0.5) / samples - size / 2;
      const ax = Math.abs(x);
      const i = Math.floor(sy / samples) * size + Math.floor(sx / samples);
      if (ax <= size / 2 - edge[sy]) face[i] += weight;
      const center = insideRoundedBox(ax, ay, mid, midRadius);
      const frame =
        (ax >= half - rail || ay >= half - rail) &&
        insideRoundedBox(ax, ay, half, radius);
      if (!frame && !center) continue;
      mark[i] += weight;
      if (center || Math.abs(x - y) >= span - 2 * rail) accent[i] += weight;
    }
  }

  const shade = shadow(face, size, 13 * scale, 12 * scale);
  const rgba = Buffer.alloc(size * size * 4);
  const sin = Math.sin(Math.PI / 9);
  const cos = Math.cos(Math.PI / 9);

  for (let i = 0; i < mark.length; i++) {
    const alpha = face[i] + (1 - face[i]) * 0.18 * shade(i);
    if (alpha < 0.5 / 255) continue;
    const x = (i % size) + 0.5 - size / 2;
    const y = Math.floor(i / size) + 0.5 - size / 2;
    const t = Math.max(
      0,
      Math.min(1, 0.5 + (x * sin + y * cos) / (824 * scale * (sin + cos))),
    );
    const bg = ((1 - mark[i]) * face[i]) / alpha;
    for (let c = 0; c < 3; c++) {
      const m = [242, 244, 248][c];
      const e = [231, 236, 245][c];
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
