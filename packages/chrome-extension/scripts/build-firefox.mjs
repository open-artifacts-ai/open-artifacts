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
import { basename, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateRawSync } from "node:zlib";
import { build } from "esbuild";
import { crc32, createBrandIconPng } from "./brand-icon.mjs";
import {
  createFirefoxManifest,
  validateFirefoxManifest,
} from "./firefox-manifest.mjs";

const PKG_ROOT = join(import.meta.dirname, "..");

const PUBLIC_ASSETS = [
  "popup.html",
  "popup.css",
  "options.html",
  "options.css",
  "folder-picker.html",
];

const SOURCE_BUNDLE_DIRS = ["src", "public", "scripts"];
const SOURCE_BUNDLE_ROOT_FILES = ["package.json"];
const EXCLUDED_NAMES = new Set([
  "node_modules",
  "dist",
  ".git",
  ".DS_Store",
  "Thumbs.db",
]);

/**
 * Collects files recursively from `dir` with deterministic sorted POSIX paths.
 */
function collectFiles(dir, baseDir = dir, options = {}) {
  const { skipHidden = false } = options;
  const entries = [];
  for (const name of readdirSync(dir).sort()) {
    if (EXCLUDED_NAMES.has(name)) continue;
    if (skipHidden && name.startsWith(".")) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      entries.push(...collectFiles(full, baseDir, options));
    } else if (st.isFile()) {
      entries.push({
        relPath: relative(baseDir, full).replaceAll("\\", "/"),
        data: readFileSync(full),
      });
    }
  }
  return entries;
}

/**
 * Pure-Node deterministic ZIP builder (fixed timestamps, sorted entries).
 */
export function buildZipFromEntries(entries, outFile) {
  const sorted = [...entries].sort((a, b) =>
    a.relPath.localeCompare(b.relPath),
  );
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of sorted) {
    const nameBuf = Buffer.from(file.relPath, "utf8");
    const uncompressed = Buffer.isBuffer(file.data)
      ? file.data
      : Buffer.from(file.data);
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
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  writeFileSync(outFile, Buffer.concat([...localParts, centralDir, eocd]));
}

export function writeSha256File(filePath) {
  const hash = createHash("sha256")
    .update(readFileSync(filePath))
    .digest("hex");
  const shaPath = `${filePath}.sha256`;
  writeFileSync(shaPath, `${hash}  ${basename(filePath)}\n`, "utf8");
  return { shaPath, sha256: hash };
}

function buildAmoReadme(pkg, version) {
  const esbuildVersion = pkg.devDependencies?.esbuild ?? "0.28.2";
  return `# Open Artifacts Firefox Add-on - AMO Source Build Instructions

This archive contains the exact unminified TypeScript source code, static HTML/CSS
assets, base MV3 manifest, and build scripts needed to reproduce the submitted
Open Artifacts Firefox MV3 extension package (version \`${version}\`).

## Environment Requirements

- **Node.js:** >= 22 (tested on Node 22 LTS)
- **Package manager:** \`npm\` or \`pnpm\` (the build script only requires \`esbuild@${esbuildVersion}\` from \`package.json\`)
- **Operating System:** Linux, macOS, or Windows (pure Node.js build and ZIP packaging, no external zip binary required)

## Exact Reproducible Build Commands

From the extracted root of this source archive:

\`\`\`bash
# 1. Install the exact esbuild devDependency (or run pnpm install in the monorepo)
npm install --ignore-scripts

# 2. Build the unpacked Firefox MV3 extension and ZIP archive
node scripts/build-firefox.mjs --zip --version ${version}
\`\`\`

## Output Locations

- Unpacked Firefox MV3 extension: \`dist/firefox/\`
- Signed/uploadable extension archive: \`dist/open-artifacts-firefox-extension.zip\`
- SHA-256 checksum: \`dist/open-artifacts-firefox-extension.zip.sha256\`

## Notes for AMO Reviewers

- All JavaScript files (\`background.js\`, \`popup.js\`, \`options.js\`, \`folder-picker.js\`,
  and \`capture-content.js\`) are bundled directly from TypeScript sources under \`src/\`
  using \`esbuild\` with zero minification and zero remote code loading.
- Brand icon PNGs (\`icons/icon-{16,32,48,128}.png\`) are generated deterministically
  at build time by \`scripts/brand-icon.mjs\`.
- The Firefox MV3 \`manifest.json\` is generated from \`public/manifest.json\` by
  \`scripts/firefox-manifest.mjs\`.
`;
}

/**
 * Produces a self-contained `tsconfig.json` for the AMO source bundle by
 * resolving any parent `"extends"` (such as `../../tsconfig.base.json`) so
 * standalone rebuilds produce the exact same esbuild output with zero warnings.
 */
function buildStandaloneTsconfig(pkgRoot) {
  const pkgTsconfigPath = join(pkgRoot, "tsconfig.json");
  const pkgTsconfig = JSON.parse(readFileSync(pkgTsconfigPath, "utf8"));

  let baseCompilerOptions = {};
  if (typeof pkgTsconfig.extends === "string") {
    const basePath = resolve(pkgRoot, pkgTsconfig.extends);
    const baseTsconfig = JSON.parse(readFileSync(basePath, "utf8"));
    if (
      baseTsconfig.compilerOptions &&
      typeof baseTsconfig.compilerOptions === "object"
    ) {
      baseCompilerOptions = baseTsconfig.compilerOptions;
    }
  }

  const standalone = {
    compilerOptions: {
      ...baseCompilerOptions,
      ...(pkgTsconfig.compilerOptions ?? {}),
    },
    include: ["src", "scripts"],
  };
  return `${JSON.stringify(standalone, null, 2)}\n`;
}

/**
 * Builds the AMO unminified source bundle ZIP (`open-artifacts-firefox-source.zip`)
 * plus its `.sha256` checksum file, strictly excluding `node_modules/`, `dist/`,
 * `.git/`, secrets, and temporary/hidden files.
 */
export function buildFirefoxSourceBundle(options = {}) {
  const pkgRoot = options.pkgRoot ?? PKG_ROOT;
  const outDir = resolve(options.outDir ?? join(pkgRoot, "dist"));
  mkdirSync(outDir, { recursive: true });

  const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
  const baseManifest = JSON.parse(
    readFileSync(join(pkgRoot, "public", "manifest.json"), "utf8"),
  );
  const version = options.version ?? baseManifest.version;

  const entries = [];
  for (const relFile of SOURCE_BUNDLE_ROOT_FILES) {
    entries.push({
      relPath: relFile,
      data: readFileSync(join(pkgRoot, relFile)),
    });
  }
  entries.push({
    relPath: "tsconfig.json",
    data: Buffer.from(buildStandaloneTsconfig(pkgRoot), "utf8"),
  });
  entries.push({
    relPath: "AMO-BUILD.md",
    data: Buffer.from(buildAmoReadme(pkg, version), "utf8"),
  });

  for (const dirName of SOURCE_BUNDLE_DIRS) {
    const dirEntries = collectFiles(join(pkgRoot, dirName), pkgRoot, {
      skipHidden: true,
    });
    entries.push(...dirEntries);
  }

  const sourceZipPath = join(outDir, "open-artifacts-firefox-source.zip");
  buildZipFromEntries(entries, sourceZipPath);
  const { shaPath, sha256 } = writeSha256File(sourceZipPath);

  return {
    sourceZipPath,
    sourceShaPath: shaPath,
    sourceSha256: sha256,
    fileCount: entries.length,
  };
}

/**
 * Builds the Firefox MV3 extension into `<outDir>/firefox/` without modifying
 * Chrome MV3 output (`<outDir>/extension/`).
 */
export async function buildFirefoxExtension(options = {}) {
  const pkgRoot = options.pkgRoot ?? PKG_ROOT;
  const outDir = resolve(options.outDir ?? join(pkgRoot, "dist"));
  const firefoxDir = join(outDir, "firefox");
  const at = (...parts) => join(pkgRoot, ...parts);

  // Clean ONLY the Firefox output directory so Chrome MV3 output stays untouched.
  rmSync(firefoxDir, { recursive: true, force: true });
  mkdirSync(join(firefoxDir, "icons"), { recursive: true });

  await build({
    absWorkingDir: pkgRoot,
    entryPoints: [
      "src/background.ts",
      "src/popup.ts",
      "src/options.ts",
      "src/folder-picker.ts",
    ],
    outdir: firefoxDir,
    bundle: true,
    platform: "browser",
    target: "firefox140",
    format: "esm",
    tsconfig: "tsconfig.json",
    legalComments: "none",
    logLevel: "warning",
  });

  await build({
    absWorkingDir: pkgRoot,
    entryPoints: ["src/capture-content.ts"],
    outfile: join(firefoxDir, "capture-content.js"),
    bundle: true,
    platform: "browser",
    target: "firefox140",
    format: "iife",
    tsconfig: "tsconfig.json",
    legalComments: "none",
    logLevel: "warning",
  });

  for (const asset of PUBLIC_ASSETS) {
    copyFileSync(at("public", asset), join(firefoxDir, asset));
  }

  const baseManifest = JSON.parse(
    readFileSync(at("public", "manifest.json"), "utf8"),
  );
  const firefoxManifest = createFirefoxManifest(baseManifest, {
    version: options.version,
  });
  const validation = validateFirefoxManifest(firefoxManifest);
  if (validation.errors.length > 0 || validation.warnings.length > 0) {
    throw new Error(
      `Firefox manifest validation failed: ${[...validation.errors, ...validation.warnings].join(" ")}`,
    );
  }
  writeFileSync(
    join(firefoxDir, "manifest.json"),
    `${JSON.stringify(firefoxManifest, null, 2)}\n`,
    "utf8",
  );

  for (const size of [16, 32, 48, 128]) {
    writeFileSync(
      join(firefoxDir, "icons", `icon-${size}.png`),
      createBrandIconPng(size),
    );
  }

  const result = {
    firefoxDir,
    manifest: firefoxManifest,
  };

  if (options.zip) {
    const zipPath = join(outDir, "open-artifacts-firefox-extension.zip");
    buildZipFromEntries(collectFiles(firefoxDir), zipPath);
    const { shaPath, sha256 } = writeSha256File(zipPath);
    result.zipPath = zipPath;
    result.zipShaPath = shaPath;
    result.zipSha256 = sha256;
  }

  if (options.source) {
    Object.assign(
      result,
      buildFirefoxSourceBundle({
        pkgRoot,
        outDir,
        version: options.version,
      }),
    );
  }

  return result;
}

function parseCliArgs(argv) {
  const args = {
    zip: false,
    source: false,
    outDir: undefined,
    version: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--zip") {
      args.zip = true;
    } else if (token === "--source") {
      args.source = true;
    } else if (token === "--out-dir") {
      args.outDir = argv[i + 1];
      i += 1;
    } else if (token.startsWith("--out-dir=")) {
      args.outDir = token.slice("--out-dir=".length);
    } else if (token === "--version") {
      args.version = argv[i + 1];
      i += 1;
    } else if (token.startsWith("--version=")) {
      args.version = token.slice("--version=".length);
    }
  }
  return args;
}

const isCliEntry =
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isCliEntry) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.source && !args.zip) {
    const res = buildFirefoxSourceBundle({
      outDir: args.outDir,
      version: args.version,
    });
    console.log(
      `Built Open Artifacts Firefox AMO Source Bundle:\n  Archive: ${res.sourceZipPath}\n  SHA-256: ${res.sourceShaPath} (${res.sourceSha256})`,
    );
  } else {
    const res = await buildFirefoxExtension({
      outDir: args.outDir,
      zip: args.zip,
      source: args.source,
      version: args.version,
    });
    const lines = [
      "Built Open Artifacts Firefox MV3 Extension:",
      `  Unpacked: ${res.firefoxDir}`,
    ];
    if (res.zipPath) {
      lines.push(`  Archive:  ${res.zipPath}`);
      lines.push(`  SHA-256:  ${res.zipShaPath} (${res.zipSha256})`);
    }
    if (res.sourceZipPath) {
      lines.push(`  Source:   ${res.sourceZipPath}`);
      lines.push(`  SHA-256:  ${res.sourceShaPath} (${res.sourceSha256})`);
    }
    console.log(lines.join("\n"));
  }
}
