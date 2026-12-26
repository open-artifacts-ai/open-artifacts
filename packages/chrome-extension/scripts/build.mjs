import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, relative } from "node:path";
import { parseArgs } from "node:util";
import { deflateRawSync } from "node:zlib";
import { build } from "esbuild";
import { crc32, createBrandIconPng } from "./brand-icon.mjs";
import { parseExtensionVersion } from "./version.mjs";

const root = join(import.meta.dirname, "..");
const at = (...parts) => join(root, ...parts);
const distDir = at("dist");
const extDir = join(distDir, "extension");
const zipPath = join(distDir, "open-artifacts-chrome-extension.zip");

// --zip also writes the archive's .sha256; --version (or OA_EXTENSION_VERSION)
// stamps the built manifest only, never public/manifest.json.
const { values: args } = parseArgs({
  options: { zip: { type: "boolean" }, version: { type: "string" } },
});
const requested =
  args.version ?? (process.env.OA_EXTENSION_VERSION || undefined);
// Parsed before dist/ is touched, so a bad version changes nothing.
const version =
  requested === undefined ? undefined : parseExtensionVersion(requested);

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
  writeFileSync(
    join(extDir, "icons", `icon-${size}.png`),
    createBrandIconPng(size),
  );
}

if (version !== undefined) {
  const manifestOut = join(extDir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestOut, "utf8"));
  writeFileSync(
    manifestOut,
    `${JSON.stringify({ ...manifest, version }, null, 2)}\n`,
  );
}

buildZip(extDir, zipPath);
if (args.zip) {
  const digest = createHash("sha256")
    .update(readFileSync(zipPath))
    .digest("hex");
  writeFileSync(`${zipPath}.sha256`, `${digest}  ${basename(zipPath)}\n`);
}
console.log(
  `Built Open Artifacts Chrome Extension:\n  Unpacked: ${extDir}\n  Archive:  ${zipPath}`,
);
