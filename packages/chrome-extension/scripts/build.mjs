import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { deflateRawSync, deflateSync } from "node:zlib";
import { build } from "esbuild";

const root = join(import.meta.dirname, "..");
const at = (...parts) => join(root, ...parts);
const distDir = at("dist");
const extDir = join(distDir, "extension");
const zipPath = join(distDir, "open-artifacts-chrome-extension.zip");

// --- CRC32 helper (shared by PNG chunk generator and ZIP writer) ---
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC_TABLE[i] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// --- Minimal deterministic PNG generator for extension icons ---
function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBytes, data, crcBuf]);
}

function createIconPng(size) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  // Rounded dark tile with clean white geometric ring ("O" for Open Artifacts)
  const stride = size * 4 + 1;
  const raw = Buffer.alloc(stride * size);
  const center = (size - 1) / 2;
  const outerR = size * 0.34;
  const innerR = size * 0.18;
  const cornerR = size * 0.22;

  for (let y = 0; y < size; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter: None
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      // Rounded square mask
      const dxCorner = Math.max(0, Math.abs(x - center) - (center - cornerR));
      const dyCorner = Math.max(0, Math.abs(y - center) - (center - cornerR));
      const outside = Math.hypot(dxCorner, dyCorner) > cornerR + 0.5;
      if (outside) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      const dist = Math.hypot(x - center, y - center);
      const isRing = dist <= outerR && dist >= innerR;
      if (isRing) {
        // Crisp white ring
        raw[px] = 255;
        raw[px + 1] = 255;
        raw[px + 2] = 255;
        raw[px + 3] = 255;
      } else {
        // OA indigo/blue accent (#2563eb)
        raw[px] = 37;
        raw[px + 1] = 99;
        raw[px + 2] = 235;
        raw[px + 3] = 255;
      }
    }
  }

  const idat = deflateSync(raw);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// --- Pure-Node ZIP archive builder (no external zip binary required) ---
function collectFiles(dir, baseDir = dir) {
  const entries = [];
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

function buildZip(sourceDir, outFile) {
  const files = collectFiles(sourceDir);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.relPath, "utf8");
    const uncompressed = file.data;
    const compressed = deflateRawSync(uncompressed);
    const checksum = crc32(uncompressed);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // local file header sig
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0, 6); // flags
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x21, 12); // mod date
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // central dir sig
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0, 8); // flags
    centralHeader.writeUInt16LE(8, 10); // deflate
    centralHeader.writeUInt16LE(0, 12); // mod time
    centralHeader.writeUInt16LE(0x21, 14); // mod date
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk start
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD sig
  eocd.writeUInt16LE(0, 4); // disk num
  eocd.writeUInt16LE(0, 6); // start disk
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment len

  writeFileSync(outFile, Buffer.concat([...localParts, centralDir, eocd]));
}

// --- Build extension ---
rmSync(distDir, { recursive: true, force: true });
mkdirSync(join(extDir, "icons"), { recursive: true });

await build({
  entryPoints: [
    at("src/background.ts"),
    at("src/popup.ts"),
    at("src/options.ts"),
    at("src/folder-picker.ts"),
  ],
  outdir: extDir,
  bundle: true,
  platform: "browser",
  target: "chrome120",
  format: "esm",
  legalComments: "none",
  logLevel: "warning",
});

// Classic IIFE bundle for chrome.scripting.executeScript({ files: ["capture-content.js"] })
await build({
  entryPoints: [at("src/capture-content.ts")],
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
  copyFileSync(at("public", asset), join(extDir, asset));
}

for (const size of [16, 32, 48, 128]) {
  writeFileSync(join(extDir, "icons", `icon-${size}.png`), createIconPng(size));
}

buildZip(extDir, zipPath);
console.log(
  `Built Open Artifacts Chrome Extension:\n  Unpacked: ${extDir}\n  Archive:  ${zipPath}`,
);
