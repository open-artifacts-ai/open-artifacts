import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { crc32, readPngDimensions } from "./brand-icons.mjs";

export const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const DEFAULT_PLUGIN_DIR = join(PACKAGE_ROOT, "plugin");
export const DEFAULT_CLAUDE_PLUGIN_DIR = join(PACKAGE_ROOT, "claude-plugin");
export const DEFAULT_DIST_DIR = join(PACKAGE_ROOT, "dist");
export const DEFAULT_ZIP_PATH = join(
  DEFAULT_DIST_DIR,
  "open-artifacts-agent-plugin.zip",
);

export const PLUGIN_SCHEMA_URL =
  "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
export const MCP_SCHEMA_URL =
  "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json";

export const EXPECTED_MCP_URL = "https://mcp.open-artifacts.app/mcp";
export const EXPECTED_OAUTH_URLS = {
  authorizationUrl: "https://mcp.open-artifacts.app/oauth/authorize",
  tokenUrl: "https://mcp.open-artifacts.app/oauth/token",
  registrationUrl: "https://mcp.open-artifacts.app/oauth/register",
};

const MAX_ICON_BYTES = 5 * 1024 * 1024;
const MIN_ICON_PX = 48;
const MAX_ICON_PX = 4096;

/** Fixed DOS timestamp (1980-01-01 00:00:00) for byte-identical ZIPs. */
const DOS_TIME = 0;
const DOS_DATE = 0x0021;

const SECRET_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\boat_[A-Za-z0-9_-]{12,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /"(?:clientSecret|client_secret|apiKey|api_key|accessToken|access_token|refreshToken|refresh_token|password)"\s*:/i,
];

const DIRECTORY_REJECT_PATTERNS = [
  /—/,
  /\bCloudflare\b/i,
  /\bDurable Objects?\b/i,
  /\bWorkers\b/,
  /\b(?:D1|R2)\b/,
  /\bcurl\b/i,
  /your harness/i,
  /AskUserQuestion|ask_question/,
  /\buse only these tools\b/i,
  /(^|\.\s+)Always\b/,
];

/**
 * @typedef {{ relPath: string; data: Buffer }} ZipFileEntry
 */

/**
 * Collects files recursively under `dir`, sorted lexicographically by POSIX
 * relative path for deterministic packaging.
 *
 * @param {string} dir
 * @param {string} [baseDir]
 * @returns {ZipFileEntry[]}
 */
export function collectPackageFiles(dir, baseDir = dir) {
  /** @type {ZipFileEntry[]} */
  const entries = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      entries.push(...collectPackageFiles(full, baseDir));
    } else if (st.isFile()) {
      entries.push({
        relPath: relative(baseDir, full).replaceAll("\\", "/"),
        data: readFileSync(full),
      });
    }
  }
  return entries.sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
  );
}

/**
 * Builds a deterministic ZIP archive buffer from sorted `{ relPath, data }` entries.
 * Uses pure `node:zlib` deflate + CRC32 with fixed timestamps and zero external tools.
 *
 * @param {readonly ZipFileEntry[]} files
 * @returns {Buffer}
 */
export function createDeterministicZipBuffer(files) {
  const sorted = [...files].sort((a, b) =>
    a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
  );
  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const centralParts = [];
  let offset = 0;

  for (const file of sorted) {
    if (
      !file.relPath ||
      file.relPath.startsWith("/") ||
      file.relPath.includes("..")
    ) {
      throw new Error(`Unsafe ZIP entry path: ${file.relPath}`);
    }
    const nameBuf = Buffer.from(file.relPath, "utf8");
    const uncompressed = file.data;
    const compressed = deflateRawSync(uncompressed, { level: 9 });
    const checksum = crc32(uncompressed);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(DOS_TIME, 10);
    localHeader.writeUInt16LE(DOS_DATE, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    centralHeader.writeUInt16LE(8, 10); // deflate
    centralHeader.writeUInt16LE(DOS_TIME, 12);
    centralHeader.writeUInt16LE(DOS_DATE, 14);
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

  return Buffer.concat([...localParts, centralDir, eocd]);
}

/**
 * Reads back and inflates every entry in a ZIP buffer, verifying CRCs and sizes.
 *
 * @param {Buffer} zipBuf
 * @returns {Map<string, Buffer>}
 */
export function readZipEntries(zipBuf) {
  const entries = new Map();
  let pos = 0;
  while (pos + 4 <= zipBuf.length) {
    const sig = zipBuf.readUInt32LE(pos);
    if (sig === 0x02014b50 || sig === 0x06054b50) break;
    if (sig !== 0x04034b50) {
      throw new Error(
        `Unexpected ZIP signature 0x${sig.toString(16)} at ${pos}`,
      );
    }
    const method = zipBuf.readUInt16LE(pos + 8);
    const expectedCrc = zipBuf.readUInt32LE(pos + 14);
    const compressedSize = zipBuf.readUInt32LE(pos + 18);
    const uncompressedSize = zipBuf.readUInt32LE(pos + 22);
    const nameLen = zipBuf.readUInt16LE(pos + 26);
    const extraLen = zipBuf.readUInt16LE(pos + 28);
    const nameStart = pos + 30;
    const name = zipBuf
      .subarray(nameStart, nameStart + nameLen)
      .toString("utf8");
    const dataStart = nameStart + nameLen + extraLen;
    const compressed = zipBuf.subarray(dataStart, dataStart + compressedSize);
    const data =
      method === 0
        ? Buffer.from(compressed)
        : method === 8
          ? inflateRawSync(compressed)
          : (() => {
              throw new Error(`Unsupported ZIP method ${method} for ${name}`);
            })();
    if (data.length !== uncompressedSize) {
      throw new Error(
        `Size mismatch for ${name}: expected ${uncompressedSize}, got ${data.length}`,
      );
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`CRC mismatch for ${name}`);
    }
    entries.set(name, data);
    pos = dataStart + compressedSize;
  }
  return entries;
}

/**
 * Computes WCAG 2.1 contrast ratio between two `#RRGGBB` colors.
 *
 * @param {string} hexA
 * @param {string} hexB
 */
export function contrastRatio(hexA, hexB) {
  /** @param {string} hex */
  const lum = (hex) => {
    const n = Number.parseInt(hex.slice(1), 16);
    const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
      const s = c / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  };
  const l1 = lum(hexA);
  const l2 = lum(hexB);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * @param {string} urlStr
 * @param {string} field
 * @param {string[]} errors
 */
function assertHttpsUrl(urlStr, field, errors) {
  if (typeof urlStr !== "string" || !urlStr) {
    errors.push(`${field}: must be a non-empty HTTPS URL`);
    return;
  }
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== "https:") {
      errors.push(`${field}: must use https:// (got ${urlStr})`);
    }
    if (parsed.username || parsed.password) {
      errors.push(`${field}: must not embed credentials`);
    }
  } catch {
    errors.push(`${field}: invalid URL "${urlStr}"`);
  }
}

/**
 * @param {string} text
 * @param {string} where
 * @param {string[]} errors
 */
function assertDirectorySafeText(text, where, errors) {
  for (const re of DIRECTORY_REJECT_PATTERNS) {
    if (re.test(text)) {
      errors.push(`${where}: contains directory-rejected pattern ${re}`);
    }
  }
}

/**
 * @param {string} relPath
 * @param {string} pluginDir
 */
function resolveInsidePlugin(pluginDir, relPath) {
  if (typeof relPath !== "string" || !relPath.startsWith("./")) {
    return null;
  }
  const resolved = resolve(pluginDir, relPath);
  const rel = relative(pluginDir, resolved);
  if (rel.startsWith("..") || rel.includes("..")) return null;
  return { resolved, rel: rel.replaceAll("\\", "/") };
}

/**
 * Validates the Agent Plugins package directory (manifests, OAuth endpoints,
 * icons, onboarding skill, zero lifecycle hooks, zero secrets, copy hygiene).
 *
 * @param {string} [pluginDir]
 * @returns {{ ok: boolean; errors: string[]; files: ZipFileEntry[] }}
 */
export function validatePluginPackage(pluginDir = DEFAULT_PLUGIN_DIR) {
  /** @type {string[]} */
  const errors = [];
  if (!existsSync(pluginDir)) {
    return {
      ok: false,
      errors: [`Plugin directory does not exist: ${pluginDir}`],
      files: [],
    };
  }

  const files = collectPackageFiles(pluginDir);
  const fileMap = new Map(files.map((f) => [f.relPath, f.data]));

  // 1. Forbidden files / lifecycle hooks / apps / secrets scan across ALL files.
  for (const file of files) {
    if (
      file.relPath === ".app.json" ||
      file.relPath.startsWith("hooks/") ||
      file.relPath.endsWith("/hooks.json") ||
      file.relPath === "hooks.json" ||
      file.relPath.startsWith(".env") ||
      file.relPath.includes("/.env")
    ) {
      errors.push(`Forbidden file in submission package: ${file.relPath}`);
    }
    if (!file.relPath.endsWith(".png")) {
      const text = file.data.toString("utf8");
      for (const re of SECRET_PATTERNS) {
        if (re.test(text)) {
          errors.push(`Potential secret/credential in ${file.relPath} (${re})`);
        }
      }
    }
  }

  // 2. Validate plugin.json
  const pluginRaw = fileMap.get("plugin.json");
  if (!pluginRaw) {
    errors.push("Missing required plugin.json at package root");
    return { ok: false, errors, files };
  }

  /** @type {Record<string, any>} */
  let plugin;
  try {
    plugin = JSON.parse(pluginRaw.toString("utf8"));
  } catch (e) {
    errors.push(`plugin.json is not valid JSON: ${String(e)}`);
    return { ok: false, errors, files };
  }

  const allowedRootKeys = new Set([
    "$schema",
    "name",
    "version",
    "description",
    "author",
    "homepage",
    "repository",
    "license",
    "keywords",
    "extensions",
  ]);
  for (const key of Object.keys(plugin)) {
    if (!allowedRootKeys.has(key)) {
      errors.push(`plugin.json: disallowed root key "${key}"`);
    }
  }

  if (plugin.$schema !== PLUGIN_SCHEMA_URL) {
    errors.push(`plugin.json: $schema must be "${PLUGIN_SCHEMA_URL}"`);
  }
  if (
    typeof plugin.name !== "string" ||
    plugin.name.length < 1 ||
    plugin.name.length > 64 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(plugin.name)
  ) {
    errors.push(`plugin.json: invalid name "${plugin.name}"`);
  }
  if (
    typeof plugin.version !== "string" ||
    !/^\d+\.\d+\.\d+$/.test(plugin.version)
  ) {
    errors.push(
      `plugin.json: version must be semver (got "${plugin.version}")`,
    );
  }
  if (
    typeof plugin.description !== "string" ||
    plugin.description.length === 0 ||
    plugin.description.length > 4000
  ) {
    errors.push("plugin.json: description must be 1..4000 chars");
  } else {
    assertDirectorySafeText(
      plugin.description,
      "plugin.json.description",
      errors,
    );
  }

  if (Array.isArray(plugin.keywords) && plugin.keywords.length > 25) {
    errors.push("plugin.json: at most 25 keywords allowed");
  }

  const openai = plugin.extensions?.["com.openai"];
  if (!openai || typeof openai !== "object") {
    errors.push('plugin.json: missing extensions["com.openai"]');
  } else {
    if ("hooks" in openai) {
      errors.push('plugin.json: extensions["com.openai"].hooks is forbidden');
    }
    if ("apps" in openai) {
      errors.push('plugin.json: extensions["com.openai"].apps is forbidden');
    }

    const iface = openai.interface;
    if (!iface || typeof iface !== "object") {
      errors.push('plugin.json: missing extensions["com.openai"].interface');
    } else {
      if (
        typeof iface.displayName !== "string" ||
        iface.displayName.length === 0 ||
        iface.displayName.length > 30
      ) {
        errors.push("interface.displayName must be 1..30 chars");
      }
      if (
        typeof iface.shortDescription !== "string" ||
        iface.shortDescription.length === 0 ||
        iface.shortDescription.length > 30
      ) {
        errors.push(
          `interface.shortDescription must be 1..30 chars (got ${iface.shortDescription?.length ?? 0})`,
        );
      } else {
        assertDirectorySafeText(
          iface.shortDescription,
          "interface.shortDescription",
          errors,
        );
      }
      if (
        typeof iface.longDescription !== "string" ||
        iface.longDescription.length === 0 ||
        iface.longDescription.length > 4000
      ) {
        errors.push("interface.longDescription must be 1..4000 chars");
      } else {
        assertDirectorySafeText(
          iface.longDescription,
          "interface.longDescription",
          errors,
        );
      }
      if (
        typeof iface.developerName !== "string" ||
        iface.developerName.length === 0 ||
        iface.developerName.length > 80
      ) {
        errors.push("interface.developerName must be 1..80 chars");
      }
      if (typeof iface.category !== "string" || iface.category.length === 0) {
        errors.push("interface.category is required");
      }
      assertHttpsUrl(iface.websiteURL, "interface.websiteURL", errors);
      assertHttpsUrl(iface.supportURL, "interface.supportURL", errors);
      assertHttpsUrl(
        iface.privacyPolicyURL,
        "interface.privacyPolicyURL",
        errors,
      );
      assertHttpsUrl(
        iface.termsOfServiceURL,
        "interface.termsOfServiceURL",
        errors,
      );

      if (Array.isArray(iface.defaultPrompt)) {
        if (iface.defaultPrompt.length > 3) {
          errors.push("interface.defaultPrompt may have at most 3 prompts");
        }
        const seen = new Set();
        for (const [idx, prompt] of iface.defaultPrompt.entries()) {
          if (
            typeof prompt !== "string" ||
            prompt.length === 0 ||
            prompt.length > 128
          ) {
            errors.push(`interface.defaultPrompt[${idx}] must be 1..128 chars`);
          } else {
            if (prompt.includes("@")) {
              errors.push(
                `interface.defaultPrompt[${idx}] must omit @mentions`,
              );
            }
            if (seen.has(prompt)) {
              errors.push(`interface.defaultPrompt[${idx}] is duplicated`);
            }
            seen.add(prompt);
          }
        }
      }

      if (
        typeof iface.brandColor !== "string" ||
        !/^#[0-9A-Fa-f]{6}$/.test(iface.brandColor)
      ) {
        errors.push("interface.brandColor must be #RRGGBB");
      } else if (contrastRatio(iface.brandColor, "#FFFFFF") < 2) {
        errors.push(
          "interface.brandColor must have >= 2:1 contrast on #FFFFFF",
        );
      }
      if (
        typeof iface.brandColorDark !== "string" ||
        !/^#[0-9A-Fa-f]{6}$/.test(iface.brandColorDark)
      ) {
        errors.push("interface.brandColorDark must be #RRGGBB");
      } else if (contrastRatio(iface.brandColorDark, "#212121") < 2) {
        errors.push(
          "interface.brandColorDark must have >= 2:1 contrast on #212121",
        );
      }

      // Check all 4 icons
      for (const field of [
        "composerIcon",
        "composerIconDark",
        "logo",
        "logoDark",
      ]) {
        const ref = iface[field];
        const target = resolveInsidePlugin(pluginDir, ref);
        if (!target) {
          errors.push(`interface.${field} must be a ./-prefixed relative path`);
          continue;
        }
        const buf = fileMap.get(target.rel);
        if (!buf) {
          errors.push(`interface.${field}: missing asset ${target.rel}`);
          continue;
        }
        if (buf.length > MAX_ICON_BYTES) {
          errors.push(`interface.${field}: exceeds 5 MiB limit`);
        }
        const dims = readPngDimensions(buf);
        if (!dims) {
          errors.push(`interface.${field}: ${target.rel} is not a valid PNG`);
        } else {
          if (dims.width !== dims.height) {
            errors.push(
              `interface.${field}: ${target.rel} must be square (${dims.width}x${dims.height})`,
            );
          }
          if (dims.width < MIN_ICON_PX || dims.width > MAX_ICON_PX) {
            errors.push(
              `interface.${field}: ${target.rel} dimensions ${dims.width}x${dims.height} out of [${MIN_ICON_PX}, ${MAX_ICON_PX}]`,
            );
          }
        }
      }
    }

    // Check onboardingSkill
    const skillTarget = resolveInsidePlugin(pluginDir, openai.onboardingSkill);
    if (!skillTarget) {
      errors.push(
        "extensions.com.openai.onboardingSkill must be a ./-prefixed path",
      );
    } else {
      const skillBuf = fileMap.get(skillTarget.rel);
      if (!skillBuf) {
        errors.push(`Missing onboardingSkill file: ${skillTarget.rel}`);
      } else {
        const skillText = skillBuf.toString("utf8");
        const fm = skillText.match(/^---\n([\s\S]*?)\n---/);
        if (!fm) {
          errors.push(`${skillTarget.rel}: missing YAML frontmatter`);
        } else {
          if (!/^name:\s*\S+/m.test(fm[1])) {
            errors.push(`${skillTarget.rel}: YAML frontmatter missing name`);
          }
          if (!/^description:\s*\S+/m.test(fm[1])) {
            errors.push(
              `${skillTarget.rel}: YAML frontmatter missing description`,
            );
          }
        }
        assertDirectorySafeText(skillText, skillTarget.rel, errors);
      }
    }

    // Check review section
    const review = openai.review;
    if (!review || typeof review !== "object") {
      errors.push("extensions.com.openai.review is required");
    } else {
      if ("test_credentials" in review || "reviewer_instructions" in review) {
        errors.push(
          "review must never include test_credentials or reviewer_instructions",
        );
      }
      const pos = review.test_cases?.positive;
      const neg = review.test_cases?.negative;
      if (!Array.isArray(pos) || pos.length !== 5) {
        errors.push(
          `review.test_cases.positive must contain exactly 5 cases (got ${Array.isArray(pos) ? pos.length : 0})`,
        );
      } else {
        for (const [i, c] of pos.entries()) {
          if (
            typeof c?.description !== "string" ||
            !c.description ||
            typeof c?.prompt !== "string" ||
            !c.prompt ||
            typeof c?.tools_triggered !== "string" ||
            !c.tools_triggered ||
            typeof c?.expected_behavior !== "string" ||
            !c.expected_behavior
          ) {
            errors.push(
              `review.test_cases.positive[${i}] missing required fields`,
            );
          }
        }
      }
      if (!Array.isArray(neg) || neg.length !== 3) {
        errors.push(
          `review.test_cases.negative must contain exactly 3 cases (got ${Array.isArray(neg) ? neg.length : 0})`,
        );
      } else {
        for (const [i, c] of neg.entries()) {
          if (
            typeof c?.description !== "string" ||
            !c.description ||
            typeof c?.prompt !== "string" ||
            !c.prompt
          ) {
            errors.push(
              `review.test_cases.negative[${i}] missing required fields`,
            );
          }
        }
      }
      if (review.demo_recording_url !== undefined) {
        assertHttpsUrl(
          review.demo_recording_url,
          "review.demo_recording_url",
          errors,
        );
      }
    }

    const pub = openai.publication;
    if (!pub || typeof pub !== "object") {
      errors.push("extensions.com.openai.publication is required");
    } else if (
      typeof pub.release_notes !== "string" ||
      pub.release_notes.length === 0
    ) {
      errors.push("publication.release_notes is required");
    } else {
      assertDirectorySafeText(
        pub.release_notes,
        "publication.release_notes",
        errors,
      );
    }
  }

  // 3. Validate mcp.json
  const mcpRaw = fileMap.get("mcp.json");
  if (!mcpRaw) {
    errors.push("Missing required mcp.json at package root");
  } else {
    /** @type {Record<string, any>} */
    let mcp;
    try {
      mcp = JSON.parse(mcpRaw.toString("utf8"));
    } catch (e) {
      errors.push(`mcp.json is not valid JSON: ${String(e)}`);
      mcp = {};
    }
    if (mcp.$schema !== MCP_SCHEMA_URL) {
      errors.push(`mcp.json: $schema must be "${MCP_SCHEMA_URL}"`);
    }
    const servers = mcp.mcpServers;
    if (!servers || typeof servers !== "object") {
      errors.push("mcp.json: missing mcpServers");
    } else {
      const serverEntries = Object.entries(servers);
      if (serverEntries.length !== 1) {
        errors.push(
          `mcp.json: expected exactly 1 MCP server (got ${serverEntries.length})`,
        );
      }
      for (const [name, srv] of serverEntries) {
        if (srv?.type !== "streamable-http") {
          errors.push(`mcp.json.${name}: type must be "streamable-http"`);
        }
        if (srv?.url !== EXPECTED_MCP_URL) {
          errors.push(
            `mcp.json.${name}: url must be "${EXPECTED_MCP_URL}" (got "${srv?.url}")`,
          );
        }
        if (srv?.headers && Object.keys(srv.headers).length > 0) {
          errors.push(
            `mcp.json.${name}: public remote MCP submissions must not include headers`,
          );
        }
        const auth = srv?.extensions?.["com.openai"]?.auth;
        if (!auth || typeof auth !== "object") {
          errors.push(
            `mcp.json.${name}: missing extensions["com.openai"].auth`,
          );
        } else {
          if (auth.type !== "oauth") {
            errors.push(`mcp.json.${name}: auth.type must be "oauth"`);
          }
          if (auth.authorizationUrl !== EXPECTED_OAUTH_URLS.authorizationUrl) {
            errors.push(
              `mcp.json.${name}: authorizationUrl must be "${EXPECTED_OAUTH_URLS.authorizationUrl}"`,
            );
          }
          if (auth.tokenUrl !== EXPECTED_OAUTH_URLS.tokenUrl) {
            errors.push(
              `mcp.json.${name}: tokenUrl must be "${EXPECTED_OAUTH_URLS.tokenUrl}"`,
            );
          }
          if (auth.registrationUrl !== EXPECTED_OAUTH_URLS.registrationUrl) {
            errors.push(
              `mcp.json.${name}: registrationUrl must be "${EXPECTED_OAUTH_URLS.registrationUrl}"`,
            );
          }
          if (auth.client?.mode !== "dcr") {
            errors.push(`mcp.json.${name}: auth.client.mode must be "dcr"`);
          }
          if ("clientSecret" in auth.client || "client_secret" in auth) {
            errors.push(`mcp.json.${name}: must never embed a client secret`);
          }
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, files };
}

/**
 * Builds and verifies the reproducible Agent Plugin submission ZIP.
 *
 * @param {{
 *   pluginDir?: string;
 *   outPath?: string;
 *   demoRecordingUrl?: string;
 *   write?: boolean;
 * }} [options]
 */
export function buildAgentPluginZip(options = {}) {
  const pluginDir = options.pluginDir ?? DEFAULT_PLUGIN_DIR;
  const outPath = options.outPath ?? DEFAULT_ZIP_PATH;
  const write = options.write ?? true;

  const check = validatePluginPackage(pluginDir);
  if (!check.ok) {
    throw new Error(
      `Agent plugin validation failed:\n- ${check.errors.join("\n- ")}`,
    );
  }

  /** @type {ZipFileEntry[]} */
  let entries = check.files;
  if (options.demoRecordingUrl) {
    /** @type {string[]} */
    const urlErrors = [];
    assertHttpsUrl(options.demoRecordingUrl, "--demo-recording-url", urlErrors);
    if (urlErrors.length > 0) {
      throw new Error(urlErrors.join("; "));
    }
    entries = entries.map((entry) => {
      if (entry.relPath !== "plugin.json") return entry;
      const parsed = JSON.parse(entry.data.toString("utf8"));
      parsed.extensions["com.openai"].review.demo_recording_url =
        options.demoRecordingUrl;
      return {
        relPath: entry.relPath,
        data: Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`, "utf8"),
      };
    });
  }

  const zipBuf = createDeterministicZipBuffer(entries);
  const verifyBuf = createDeterministicZipBuffer(entries);
  if (!zipBuf.equals(verifyBuf)) {
    throw new Error("ZIP output is not deterministic across repeated builds");
  }

  // Round-trip verify every entry in the generated ZIP.
  const extracted = readZipEntries(zipBuf);
  if (extracted.size !== entries.length) {
    throw new Error(
      `ZIP entry count mismatch: expected ${entries.length}, got ${extracted.size}`,
    );
  }

  const sha256 = createHash("sha256").update(zipBuf).digest("hex");
  if (write) {
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, zipBuf);
  }

  return {
    outPath,
    bytes: zipBuf.length,
    sha256,
    entryNames: entries.map((e) => e.relPath),
    zipBuf,
  };
}

/** @param {string[]} argv */
function parseArgs(argv) {
  let verifyOnly = false;
  /** @type {string | undefined} */
  let demoRecordingUrl;
  /** @type {string | undefined} */
  let outPath;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--verify") {
      verifyOnly = true;
    } else if (arg === "--demo-recording-url") {
      demoRecordingUrl = argv[++i];
    } else if (arg === "--out") {
      outPath = argv[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { verifyOnly, demoRecordingUrl, outPath };
}

const isEntrypoint =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  const args = parseArgs(process.argv.slice(2));
  const res = buildAgentPluginZip({
    outPath: args.outPath,
    demoRecordingUrl: args.demoRecordingUrl,
    write: !args.verifyOnly,
  });
  console.log(
    `[agent-plugin] ${args.verifyOnly ? "verified" : "built"} ${res.entryNames.length} files (${res.bytes} bytes, sha256=${res.sha256})${args.verifyOnly ? "" : ` -> ${res.outPath}`}`,
  );
}
