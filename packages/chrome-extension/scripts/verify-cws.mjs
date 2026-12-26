import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { inflateRawSync, inflateSync } from "node:zlib";
import { crc32 } from "./brand-icon.mjs";

const PKG_ROOT = join(import.meta.dirname, "..");
const DEFAULT_EXT_DIR = join(PKG_ROOT, "dist", "extension");
const DEFAULT_ZIP_PATH = join(
  PKG_ROOT,
  "dist",
  "open-artifacts-chrome-extension.zip",
);
const DEFAULT_LISTING_PATH = join(PKG_ROOT, "store", "LISTING.md");

const MAX_NAME_CHARS = 75;
const MAX_DESCRIPTION_CHARS = 132;
const REQUIRED_ICON_SIZES = [16, 32, 48, 128];
const MAX_UNPACKED_BYTES = 10 * 1024 * 1024; // 10 MB safety ceiling (CWS limit is 128 MB)
const MAX_ZIP_BYTES = 5 * 1024 * 1024; // 5 MB safety ceiling

const FORBIDDEN_PERMISSIONS = new Set([
  "tabs",
  "webRequest",
  "webRequestBlocking",
  "debugger",
  "cookies",
  "history",
  "bookmarks",
  "downloads",
  "management",
  "nativeMessaging",
  "proxy",
  "privacy",
  "clipboardRead",
  "clipboardWrite",
  "<all_urls>",
  "*://*/*",
  "http://*/*",
  "https://*/*",
]);

const BROAD_HOST_PATTERNS = new Set([
  "<all_urls>",
  "*://*/*",
  "http://*/*",
  "https://*/*",
]);

const FORBIDDEN_VENDOR_RE =
  /\b(cloudflare|anthropic|openai|notion|pocket|raindrop|vercel|supabase|aws|stripe)\b/i;

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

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
        fullPath: full,
        size: st.size,
      });
    }
  }
  return entries;
}

function readAndVerifyPng(buf) {
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { ok: false, reason: "invalid PNG signature or truncated file" };
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let hasIhdr = false;
  let hasIend = false;
  const idatParts = [];

  while (offset < buf.length) {
    if (offset + 12 > buf.length) {
      return { ok: false, reason: "truncated PNG chunk header" };
    }
    const len = buf.readUInt32BE(offset);
    if (offset + 12 + len > buf.length) {
      return { ok: false, reason: "truncated PNG chunk payload" };
    }
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buf.subarray(offset + 8, offset + 8 + len);
    const storedCrc = buf.readUInt32BE(offset + 8 + len);
    const computedCrc = crc32(buf.subarray(offset + 4, offset + 8 + len));
    if (storedCrc !== computedCrc) {
      return { ok: false, reason: `corrupt CRC32 in ${type} chunk` };
    }
    if (type === "IHDR") {
      if (len < 13) {
        return { ok: false, reason: "invalid IHDR length" };
      }
      hasIhdr = true;
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idatParts.push(data);
    } else if (type === "IEND") {
      hasIend = true;
      break;
    }
    offset += 12 + len;
  }

  if (!hasIhdr || !hasIend || idatParts.length === 0) {
    return { ok: false, reason: "missing required IHDR/IDAT/IEND chunks" };
  }
  try {
    const raw = inflateSync(Buffer.concat(idatParts));
    if (bitDepth === 8 && colorType === 6) {
      const expectedBytes = height * (width * 4 + 1);
      if (raw.length !== expectedBytes) {
        return { ok: false, reason: "decoded RGBA scanline size mismatch" };
      }
    } else if (raw.length === 0) {
      return { ok: false, reason: "empty IDAT payload" };
    }
  } catch {
    return { ok: false, reason: "corrupt compressed IDAT stream" };
  }

  return { ok: true, width, height };
}

function parseAndVerifyZip(zipBuf) {
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= 0; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("ZIP archive is missing End of Central Directory record.");
  }

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const files = new Map();
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > zipBuf.length || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`Invalid ZIP central directory header at entry ${i}.`);
    }
    const compressionMethod = zipBuf.readUInt16LE(pos + 10);
    const expectedCrc = zipBuf.readUInt32LE(pos + 16);
    const compSize = zipBuf.readUInt32LE(pos + 20);
    const uncompSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const localOffset = zipBuf.readUInt32LE(pos + 42);
    const name = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");

    if (
      localOffset + 30 > zipBuf.length ||
      zipBuf.readUInt32LE(localOffset) !== 0x04034b50
    ) {
      throw new Error(`Invalid ZIP local file header for "${name}".`);
    }
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const rawData = zipBuf.subarray(dataStart, dataStart + compSize);
    const uncompressed =
      compressionMethod === 0
        ? rawData
        : compressionMethod === 8
          ? inflateRawSync(rawData)
          : (() => {
              throw new Error(
                `Unsupported ZIP compression method ${compressionMethod} for "${name}".`,
              );
            })();

    if (uncompressed.length !== uncompSize) {
      throw new Error(`ZIP size mismatch for "${name}".`);
    }
    if (crc32(uncompressed) !== expectedCrc) {
      throw new Error(`ZIP CRC32 mismatch for "${name}".`);
    }
    files.set(name, uncompressed);
    pos += 46 + nameLen + extraLen + commentLen;
  }

  return files;
}

function isValidChromeVersion(version) {
  if (typeof version !== "string" || !/^\d+(\.\d+){0,3}$/.test(version)) {
    return false;
  }
  const parts = version.split(".").map((n) => Number.parseInt(n, 10));
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 65535)) {
    return false;
  }
  return parts.some((n) => n > 0);
}

function checkCopyHygiene(label, text, errors, options = {}) {
  if (text.includes("\u2014")) {
    errors.push(`${label} contains an em dash (U+2014).`);
  }
  if (text.includes("\u2013")) {
    errors.push(`${label} contains an en dash (U+2013).`);
  }
  if (options.checkJsEscapes) {
    if (/\\u2014|\\u\{0*2014\}/i.test(text)) {
      errors.push(`${label} contains an escaped em dash (\\u2014).`);
    }
    if (/\\u2013|\\u\{0*2013\}/i.test(text)) {
      errors.push(`${label} contains an escaped en dash (\\u2013).`);
    }
  }
  const vendorMatch = FORBIDDEN_VENDOR_RE.exec(text);
  if (vendorMatch) {
    errors.push(`${label} contains forbidden vendor name "${vendorMatch[0]}".`);
  }
}

function validateIconsMap(label, iconMap, extDir, errors) {
  if (!iconMap || typeof iconMap !== "object" || Array.isArray(iconMap)) {
    errors.push(`manifest.json is missing ${label} map.`);
    return;
  }
  for (const size of REQUIRED_ICON_SIZES) {
    const key = String(size);
    const rel = iconMap[key];
    if (typeof rel !== "string" || !rel.trim()) {
      errors.push(`manifest.json ${label} is missing size "${key}".`);
      continue;
    }
    const full = join(extDir, rel);
    if (!existsSync(full)) {
      errors.push(`manifest.json ${label}["${key}"] file not found: ${rel}`);
      continue;
    }
    const png = readAndVerifyPng(readFileSync(full));
    if (!png.ok) {
      errors.push(
        `manifest.json ${label}["${key}"] is not a valid PNG (${png.reason}): ${rel}`,
      );
      continue;
    }
    if (png.width !== size || png.height !== size) {
      errors.push(
        `manifest.json ${label}["${key}"] expected ${size}x${size}px, got ${png.width}x${png.height}px (${rel}).`,
      );
    }
  }
}

function validateHtmlFile(relPath, html, extDir, errors) {
  checkCopyHygiene(relPath, html, errors);

  // Check every <script ...>...</script> tag
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(scriptRe)) {
    const attrs = match[1] ?? "";
    const body = (match[2] ?? "").trim();
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(
      attrs,
    );
    const src = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3] ?? "";

    if (!src) {
      errors.push(
        `${relPath} contains an inline <script> without a local src attribute.`,
      );
      continue;
    }
    if (/^(?:https?:)?\/\//i.test(src) || /^[a-z][a-z0-9+.-]*:/i.test(src)) {
      errors.push(
        `${relPath} references a remote or non-local script: "${src}".`,
      );
      continue;
    }
    if (body.length > 0) {
      errors.push(
        `${relPath} has non-empty inline body inside <script src="${src}">.`,
      );
    }
    if (!existsSync(join(extDir, src))) {
      errors.push(`${relPath} references missing script "${src}".`);
    }
  }

  // Check remote <link href="http...">
  const linkRe = /<link\b([^>]*)>/gi;
  for (const match of html.matchAll(linkRe)) {
    const attrs = match[1] ?? "";
    const hrefMatch = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(
      attrs,
    );
    const href = hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? "";
    if (/^(?:https?:)?\/\//i.test(href)) {
      errors.push(`${relPath} references remote stylesheet/link: "${href}".`);
    } else if (
      href &&
      !/^[a-z][a-z0-9+.-]*:/i.test(href) &&
      !existsSync(join(extDir, href))
    ) {
      errors.push(`${relPath} references missing local asset "${href}".`);
    }
  }

  // Check inline event handlers (onclick=, onload=, etc.)
  const inlineHandlerRe = /<[a-z][^>]*\s(on[a-z]{2,})\s*=/gi;
  for (const match of html.matchAll(inlineHandlerRe)) {
    errors.push(
      `${relPath} contains inline event handler attribute "${match[1]}".`,
    );
  }

  // Check inline style attributes
  const inlineStyleRe = /<[a-z][^>]*\sstyle\s*=/gi;
  if (inlineStyleRe.test(html)) {
    errors.push(`${relPath} contains an inline style="..." attribute.`);
  }
}

function validateJsBundle(relPath, code, errors) {
  checkCopyHygiene(relPath, code, errors, { checkJsEscapes: true });

  if (/(?<![.\w$])eval\s*\(/.test(code)) {
    errors.push(`${relPath} contains forbidden eval() call.`);
  }
  if (
    /\b(?:globalThis|window|self)\s*(?:\.\s*eval\s*\(|\[\s*["'`]eval["'`]\s*\])/.test(
      code,
    ) ||
    /\(\s*0\s*,\s*eval\s*\)\s*\(/.test(code)
  ) {
    errors.push(`${relPath} contains forbidden indirect eval() call.`);
  }
  if (/\bnew\s+Function\s*\(/.test(code)) {
    errors.push(`${relPath} contains forbidden new Function() call.`);
  }
  if (/(?<![.\w$])Function\s*\(/.test(code)) {
    errors.push(`${relPath} contains forbidden Function() call.`);
  }
  if (/\bset(?:Timeout|Interval)\s*\(\s*["'`]/.test(code)) {
    errors.push(
      `${relPath} contains string-evaluated setTimeout/setInterval call.`,
    );
  }
  if (/\bdocument\.write(?:ln)?\s*\(/.test(code)) {
    errors.push(`${relPath} contains forbidden document.write() call.`);
  }
  if (/\bimport\s*\(\s*["'`]\s*(?:https?:)?\/\//i.test(code)) {
    errors.push(`${relPath} contains forbidden remote dynamic import().`);
  }
  if (/\bimportScripts\s*\([^)]*(?:https?:)?\/\//i.test(code)) {
    errors.push(`${relPath} contains forbidden remote importScripts().`);
  }
  if (/\bcreateElement\s*\(\s*["'`]script["'`]\s*\)/i.test(code)) {
    errors.push(`${relPath} dynamically creates a <script> element.`);
  }
  if (/<script\b[^>]*\bsrc\s*=\s*["'`](?:https?:)?\/\//i.test(code)) {
    errors.push(`${relPath} contains a remote <script src="..."> reference.`);
  }
  if (code.includes("@oa/")) {
    errors.push(`${relPath} contains unresolved workspace import "@oa/".`);
  }
}

/**
 * Validates a built Chrome Extension directory, ZIP archive, and optional CWS
 * listing doc against Manifest V3 and Chrome Web Store review policies.
 */
export function verifyCwsPackage(options = {}) {
  const extDir = options.extDir ?? DEFAULT_EXT_DIR;
  const zipPath =
    options.zipPath === undefined ? DEFAULT_ZIP_PATH : options.zipPath;
  const listingPath =
    options.listingPath === undefined
      ? DEFAULT_LISTING_PATH
      : options.listingPath;

  const errors = [];
  const warnings = [];
  const stats = {
    fileCount: 0,
    unpackedBytes: 0,
    zipBytes: 0,
  };

  if (!existsSync(extDir)) {
    errors.push(`Built extension directory not found: ${extDir}`);
    return { ok: false, errors, warnings, stats };
  }

  const manifestPath = join(extDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    errors.push("manifest.json is missing from built extension directory.");
    return { ok: false, errors, warnings, stats };
  }

  const manifestRaw = readFileSync(manifestPath, "utf8");
  checkCopyHygiene("manifest.json", manifestRaw, errors);

  let manifest;
  try {
    manifest = JSON.parse(manifestRaw);
  } catch (err) {
    errors.push(
      `manifest.json is invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { ok: false, errors, warnings, stats };
  }

  // 1. Core MV3 fields & CWS listing limits
  if (manifest.manifest_version !== 3) {
    errors.push(
      `manifest_version must be 3, got ${String(manifest.manifest_version)}.`,
    );
  }
  if (!isValidChromeVersion(manifest.version)) {
    errors.push(
      `manifest.version must be 1 to 4 dot-separated integers (0-65535), got "${String(manifest.version)}".`,
    );
  }
  if (typeof manifest.name !== "string" || !manifest.name.trim()) {
    errors.push("manifest.name must be a non-empty string.");
  } else if (manifest.name.length > MAX_NAME_CHARS) {
    errors.push(
      `manifest.name exceeds ${MAX_NAME_CHARS} chars (${manifest.name.length}).`,
    );
  }
  if (
    typeof manifest.description !== "string" ||
    !manifest.description.trim()
  ) {
    errors.push("manifest.description must be a non-empty string.");
  } else if (manifest.description.length > MAX_DESCRIPTION_CHARS) {
    errors.push(
      `manifest.description exceeds ${MAX_DESCRIPTION_CHARS} chars (${manifest.description.length}).`,
    );
  }

  // 2. Entry points exist
  const sw = manifest.background?.service_worker;
  if (typeof sw !== "string" || !existsSync(join(extDir, sw))) {
    errors.push(`background.service_worker is missing or not found: ${sw}`);
  }
  const popup = manifest.action?.default_popup;
  if (typeof popup !== "string" || !existsSync(join(extDir, popup))) {
    errors.push(`action.default_popup is missing or not found: ${popup}`);
  }
  const optionsPage = manifest.options_ui?.page;
  if (
    typeof optionsPage !== "string" ||
    !existsSync(join(extDir, optionsPage))
  ) {
    errors.push(`options_ui.page is missing or not found: ${optionsPage}`);
  }

  // 3. Icons validation (exact PNG dimensions)
  validateIconsMap("icons", manifest.icons, extDir, errors);
  if (manifest.action?.default_icon) {
    validateIconsMap(
      "action.default_icon",
      manifest.action.default_icon,
      extDir,
      errors,
    );
  }

  // 4. Permissions & least-privilege checks
  const permissions = Array.isArray(manifest.permissions)
    ? manifest.permissions
    : [];
  for (const perm of permissions) {
    if (FORBIDDEN_PERMISSIONS.has(perm)) {
      errors.push(
        `manifest.permissions contains forbidden permission "${perm}".`,
      );
    }
  }

  const hostPermissions = Array.isArray(manifest.host_permissions)
    ? manifest.host_permissions
    : [];
  if (hostPermissions.length > 0) {
    errors.push(
      `manifest.host_permissions must be empty (use optional_host_permissions instead); found: ${hostPermissions.join(", ")}.`,
    );
    for (const pattern of hostPermissions) {
      if (BROAD_HOST_PATTERNS.has(pattern)) {
        errors.push(
          `manifest.host_permissions contains forbidden broad pattern "${pattern}".`,
        );
      }
    }
  }

  const optHosts = Array.isArray(manifest.optional_host_permissions)
    ? manifest.optional_host_permissions
    : [];
  for (const pattern of optHosts) {
    if (
      pattern === "<all_urls>" ||
      pattern === "*://*/*" ||
      pattern === "http://*/*"
    ) {
      errors.push(
        `manifest.optional_host_permissions contains overly broad pattern "${pattern}".`,
      );
    }
  }

  if (
    Array.isArray(manifest.content_scripts) &&
    manifest.content_scripts.length > 0
  ) {
    errors.push(
      "manifest.content_scripts should not be declared (use activeTab + scripting on demand).",
    );
  }

  // 5. CSP check if explicitly declared
  if (manifest.content_security_policy) {
    const cspStr = JSON.stringify(manifest.content_security_policy);
    if (/unsafe-eval|unsafe-inline|https?:\/\//i.test(cspStr)) {
      errors.push(
        "manifest.content_security_policy contains unsafe or remote directives.",
      );
    }
  }

  // 6. Inspect every file in built extension
  const builtFiles = collectFiles(extDir);
  stats.fileCount = builtFiles.length;
  for (const file of builtFiles) {
    stats.unpackedBytes += file.size;
    const base = file.relPath.split("/").pop() ?? "";
    const ext = extname(file.relPath).toLowerCase();

    if (
      base.startsWith(".") ||
      ext === ".map" ||
      ext === ".ts" ||
      ext === ".tsx" ||
      file.relPath.includes(".test.")
    ) {
      errors.push(
        `Unexpected development/stray file in build: ${file.relPath}`,
      );
    }

    if (ext === ".html" || ext === ".htm") {
      validateHtmlFile(
        file.relPath,
        readFileSync(file.fullPath, "utf8"),
        extDir,
        errors,
      );
    } else if (ext === ".js" || ext === ".mjs") {
      validateJsBundle(
        file.relPath,
        readFileSync(file.fullPath, "utf8"),
        errors,
      );
    }
  }

  if (stats.unpackedBytes > MAX_UNPACKED_BYTES) {
    errors.push(
      `Unpacked extension size (${stats.unpackedBytes} bytes) exceeds ${MAX_UNPACKED_BYTES} byte budget.`,
    );
  }

  // 7. Verify ZIP archive matches unpacked directory cleanly
  if (zipPath) {
    if (!existsSync(zipPath)) {
      errors.push(`Extension ZIP archive not found: ${zipPath}`);
    } else {
      const zipBuf = readFileSync(zipPath);
      stats.zipBytes = zipBuf.length;
      if (zipBuf.length > MAX_ZIP_BYTES) {
        errors.push(
          `ZIP archive size (${zipBuf.length} bytes) exceeds ${MAX_ZIP_BYTES} byte budget.`,
        );
      }
      try {
        const zipEntries = parseAndVerifyZip(zipBuf);
        const builtSet = new Set(builtFiles.map((f) => f.relPath));
        for (const rel of builtSet) {
          if (!zipEntries.has(rel)) {
            errors.push(`ZIP archive is missing built file: ${rel}`);
          } else {
            const diskBytes = readFileSync(join(extDir, rel));
            const zipEntryBytes = zipEntries.get(rel);
            if (!diskBytes.equals(zipEntryBytes)) {
              errors.push(
                `ZIP entry "${rel}" does not match dist/extension/${rel}.`,
              );
            }
          }
        }
        for (const zipRel of zipEntries.keys()) {
          if (!builtSet.has(zipRel)) {
            errors.push(
              `ZIP archive contains extra file not in dist/extension: ${zipRel}`,
            );
          }
        }
      } catch (err) {
        errors.push(
          `ZIP verification failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // 8. Verify Chrome Web Store submission listing doc when present
  if (listingPath) {
    if (!existsSync(listingPath)) {
      errors.push(`Chrome Web Store listing doc not found: ${listingPath}`);
    } else {
      const listing = readFileSync(listingPath, "utf8");
      checkCopyHygiene("store/LISTING.md", listing, errors);
      if (
        typeof manifest.description === "string" &&
        !listing.includes(manifest.description)
      ) {
        errors.push(
          "store/LISTING.md short summary does not match manifest.json description.",
        );
      }
      for (const perm of permissions) {
        if (!listing.includes(`\`${perm}\``)) {
          errors.push(
            `store/LISTING.md is missing justification for manifest permission "${perm}".`,
          );
        }
      }
      if (
        optHosts.length > 0 &&
        !listing.includes("`optional_host_permissions`")
      ) {
        errors.push(
          "store/LISTING.md is missing justification for optional_host_permissions.",
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats,
  };
}

function runCli() {
  const args = new Set(process.argv.slice(2));
  if (!args.has("--skip-build")) {
    execFileSync(process.execPath, [join(PKG_ROOT, "scripts", "build.mjs")], {
      cwd: PKG_ROOT,
      stdio: "inherit",
    });
  }

  const result = verifyCwsPackage();
  const unpackedKb = (result.stats.unpackedBytes / 1024).toFixed(1);
  const zipKb = (result.stats.zipBytes / 1024).toFixed(1);

  if (result.warnings.length > 0) {
    for (const warn of result.warnings) {
      console.warn(`[verify:cws] WARN: ${warn}`);
    }
  }

  if (!result.ok) {
    console.error(
      `\n[verify:cws] FAILED (${result.errors.length} error${result.errors.length === 1 ? "" : "s"}):`,
    );
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log(
    `[verify:cws] PASS: ${result.stats.fileCount} files (${unpackedKb} KB unpacked, ${zipKb} KB zip) meet Chrome Web Store MV3 requirements.`,
  );
}

const isMain =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  runCli();
}
