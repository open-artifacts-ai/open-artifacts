import { execFileSync } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = dirname(SCRIPTS_DIR);
const DEFAULT_MANIFEST_PATH = join(SCRIPTS_DIR, "electron-manifest.json");
const DEFAULT_CACHE_ROOT = join(DESKTOP_ROOT, ".cache", "electron");
const VERIFIED_MARKER = ".verified-sha256";
const SHA256_RE = /^[a-f0-9]{64}$/;

export function loadElectronManifest(manifestPath = DEFAULT_MANIFEST_PATH) {
  const raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (
    !raw ||
    typeof raw.version !== "string" ||
    typeof raw.baseUrl !== "string"
  ) {
    throw new Error(`Invalid Electron manifest at ${manifestPath}`);
  }
  if (!raw.targets || typeof raw.targets !== "object") {
    throw new Error(`Electron manifest missing targets at ${manifestPath}`);
  }
  for (const [key, spec] of Object.entries(raw.targets)) {
    if (
      !spec ||
      typeof spec.filename !== "string" ||
      typeof spec.sha256 !== "string" ||
      !SHA256_RE.test(spec.sha256) ||
      typeof spec.binaryRelPath !== "string"
    ) {
      throw new Error(`Invalid target "${key}" in Electron manifest`);
    }
  }
  return raw;
}

export function resolveHostTarget(
  platform = process.platform,
  arch = process.arch,
) {
  return `${platform}-${arch}`;
}

export function resolveTargetSpec(manifest, target = resolveHostTarget()) {
  const spec = manifest.targets[target];
  if (!spec) {
    const supported = Object.keys(manifest.targets).join(", ");
    throw new Error(
      `Unsupported Electron target "${target}". Supported: ${supported}`,
    );
  }
  return {
    target,
    version: manifest.version,
    url: `${manifest.baseUrl.replace(/\/$/, "")}/${spec.filename}`,
    filename: spec.filename,
    sha256: spec.sha256,
    binaryRelPath: spec.binaryRelPath,
  };
}

export function verifyBufferSha256(buf, expectedHex) {
  const actualHex = createHash("sha256").update(buf).digest("hex");
  const expected = Buffer.from(expectedHex.toLowerCase(), "hex");
  const actual = Buffer.from(actualHex, "hex");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new Error(
      `Electron SHA-256 verification failed: expected ${expectedHex}, got ${actualHex}`,
    );
  }
  return actualHex;
}

function extractZip(zipPath, destDir, hostPlatform = process.platform) {
  mkdirSync(destDir, { recursive: true });
  if (hostPlatform === "darwin") {
    execFileSync("/usr/bin/ditto", ["-xk", zipPath, destDir], {
      stdio: "inherit",
    });
    return;
  }
  if (hostPlatform === "win32") {
    execFileSync("tar", ["-xf", zipPath, "-C", destDir], {
      stdio: "inherit",
    });
    return;
  }
  execFileSync("unzip", ["-q", zipPath, "-d", destDir], {
    stdio: "inherit",
  });
}

export async function ensureElectronBinary(opts = {}) {
  const manifest = loadElectronManifest(opts.manifestPath);
  const spec = resolveTargetSpec(manifest, opts.target ?? resolveHostTarget());
  const cacheRoot = opts.cacheRoot ?? DEFAULT_CACHE_ROOT;
  const targetDir = join(cacheRoot, `v${spec.version}`, spec.target);
  const markerPath = join(targetDir, VERIFIED_MARKER);
  const binaryPath = join(targetDir, spec.binaryRelPath);

  if (existsSync(markerPath) && existsSync(binaryPath)) {
    const recorded = readFileSync(markerPath, "utf8").trim();
    if (recorded === spec.sha256) {
      return {
        target: spec.target,
        version: spec.version,
        dir: targetDir,
        binaryPath,
        cached: true,
      };
    }
  }

  const env = opts.env ?? process.env;
  if (env.ELECTRON_SKIP_BINARY_DOWNLOAD === "1") {
    return {
      target: spec.target,
      version: spec.version,
      dir: targetDir,
      binaryPath,
      cached: false,
      skipped: true,
    };
  }

  const fetchImpl = opts.fetchFn ?? fetch;
  const extractImpl = opts.extractFn ?? extractZip;
  const parentDir = dirname(targetDir);
  mkdirSync(parentDir, { recursive: true });

  const tmpSuffix = `${process.pid}-${Date.now()}`;
  const zipPath = join(parentDir, `${spec.filename}.${tmpSuffix}.tmp`);
  const stageDir = join(parentDir, `.stage-${spec.target}-${tmpSuffix}`);

  try {
    const res = await fetchImpl(spec.url, { redirect: "follow" });
    if (!res.ok) {
      throw new Error(
        `Failed to download Electron ${spec.version} (${spec.target}): HTTP ${res.status}`,
      );
    }
    const buf = Buffer.from(await res.arrayBuffer());
    verifyBufferSha256(buf, spec.sha256);
    writeFileSync(zipPath, buf);

    rmSync(stageDir, { recursive: true, force: true });
    extractImpl(zipPath, stageDir, opts.hostPlatform ?? process.platform);
    writeFileSync(join(stageDir, VERIFIED_MARKER), `${spec.sha256}\n`, "utf8");

    rmSync(targetDir, { recursive: true, force: true });
    renameSync(stageDir, targetDir);
  } finally {
    rmSync(zipPath, { force: true });
    rmSync(stageDir, { recursive: true, force: true });
  }

  if (!existsSync(binaryPath)) {
    throw new Error(
      `Extracted Electron archive missing expected binary at ${binaryPath}`,
    );
  }

  return {
    target: spec.target,
    version: spec.version,
    dir: targetDir,
    binaryPath,
    cached: false,
  };
}

function parseCliArgs(argv) {
  let target;
  let printBinary = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target" && argv[i + 1]) {
      target = argv[i + 1];
      i += 1;
    } else if (arg === "--print-binary") {
      printBinary = true;
    }
  }
  return { target, printBinary };
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const { target, printBinary } = parseCliArgs(process.argv.slice(2));
  const result = await ensureElectronBinary({ target });
  if (result.skipped) {
    if (!printBinary) {
      console.log(
        `[ensure-electron] Skipped download (ELECTRON_SKIP_BINARY_DOWNLOAD=1) for v${result.version} (${result.target})`,
      );
    }
  } else if (printBinary) {
    process.stdout.write(`${result.binaryPath}\n`);
  } else {
    console.log(
      `[ensure-electron] Electron v${result.version} (${result.target}) ${result.cached ? "cached" : "downloaded + verified"} at ${result.binaryPath}`,
    );
  }
}
