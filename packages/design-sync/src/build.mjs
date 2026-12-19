import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import path from "node:path";

const MAX_SOURCE = 512 * 1024;
const MAX_BUNDLE = 12 * 1024 * 1024;
const ID = /^[a-z][a-z0-9-]{0,63}$/;
const FILE =
  /^(?!\.)(?!.*(?:^|\/)\.)(?!.*\.\.)(?:[a-zA-Z0-9_@+.-]+\/)*[a-zA-Z0-9_@+.-]+$/;
const BLOCKED =
  /(?:^|\/)(?:\.env[^/]*|id_[^/]*|[^/]*\.(?:pem|key|p12|pfx|sqlite|db))(?:$|\/)/i;
const HTML_DANGEROUS =
  /<\s*\/?\s*(?:script|iframe|object|embed|base|meta|link|form|style|svg|math)\b|\bon[a-z]+\s*=|\b(?:srcdoc|style|src|action|formaction)\s*=|\bhref\s*=\s*(?!["']?\s*#)/i;
const CSS_DANGEROUS =
  /<\s*\/\s*style\b|expression\s*\(|-moz-binding\s*:|behavior\s*:|@import\s+url\s*\(|url\s*\(\s*["']?\s*(?:https?:|data:|javascript:|\/\/)/i;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const escapeHtml = (s) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");

export async function loadConfig(
  root,
  configPath = ".design-sync/config.json",
) {
  const bytes = await safeRead(root, configPath);
  let config;
  try {
    config = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new Error("Invalid design-sync config JSON");
  }
  if (
    config.schemaVersion !== 1 ||
    typeof config.title !== "string" ||
    !config.title.trim() ||
    config.title.length > 160 ||
    !Array.isArray(config.tokens) ||
    !Array.isArray(config.components)
  )
    throw new Error(
      "Config needs schemaVersion 1, title, tokens and components",
    );
  if (
    !config.sourceRepo ||
    !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(config.sourceRepo)
  )
    throw new Error("sourceRepo must be an owner/repository name");
  if (
    config.tokens.length < 1 ||
    config.tokens.length > 16 ||
    config.components.length > 100
  )
    throw new Error("Config token/component count exceeds limit");
  if (
    config.assetAliases &&
    (typeof config.assetAliases !== "object" ||
      Array.isArray(config.assetAliases))
  )
    throw new Error("assetAliases must be a map");
  if (
    config.boardFontFallbacks &&
    (typeof config.boardFontFallbacks !== "object" ||
      Array.isArray(config.boardFontFallbacks))
  )
    throw new Error("boardFontFallbacks must be a map");
  for (const [name, value] of Object.entries(config.boardFontFallbacks ?? {})) {
    if (
      !/^--[a-z][a-z0-9-]{0,63}$/.test(name) ||
      typeof value !== "string" ||
      value.length > 200 ||
      !/^[a-zA-Z0-9\s,'"-]+$/.test(value)
    )
      throw new Error(`Unsafe board font fallback: ${name}`);
  }
  for (const [alias, target] of Object.entries(config.assetAliases ?? {})) {
    if (
      !alias.endsWith("/") ||
      !FILE.test(alias.slice(0, -1)) ||
      typeof target !== "string" ||
      !validPath(target.slice(0, -1)) ||
      !target.endsWith("/")
    )
      throw new Error(`Unsafe asset alias: ${alias}`);
  }
  const ids = new Set();
  for (const item of config.components) {
    if (
      !item ||
      typeof item !== "object" ||
      !ID.test(item.id) ||
      ids.has(item.id) ||
      typeof item.name !== "string" ||
      !item.name.trim() ||
      item.name.length > 160 ||
      (item.description !== undefined &&
        (typeof item.description !== "string" ||
          item.description.length > 1000)) ||
      (item.parameters !== undefined &&
        (!Array.isArray(item.parameters) ||
          item.parameters.length > 32 ||
          item.parameters.some((p) => typeof p !== "string" || !ID.test(p)))) ||
      !validPath(item.html) ||
      (item.css && !validPath(item.css)) ||
      (item.sourcePaths &&
        (!Array.isArray(item.sourcePaths) ||
          item.sourcePaths.length > 16 ||
          item.sourcePaths.some((p) => !validPath(p))))
    )
      throw new Error(`Invalid component: ${item.id ?? "unknown"}`);
    ids.add(item.id);
  }
  for (const token of config.tokens)
    if (!validPath(token)) throw new Error(`Unsafe token path: ${token}`);
  return { config, configHash: hash(bytes) };
}

function validPath(value) {
  return (
    typeof value === "string" &&
    (FILE.test(value) ||
      (value.startsWith(".design-sync/") && FILE.test(value.slice(13)))) &&
    !path.isAbsolute(value) &&
    !BLOCKED.test(value)
  );
}

async function safeRead(root, relative) {
  if (!validPath(relative)) throw new Error(`Unsafe source path: ${relative}`);
  const realRoot = await realpath(root);
  const resolved = await realpath(path.join(realRoot, relative));
  if (!resolved.startsWith(`${realRoot}${path.sep}`))
    throw new Error(`Source escapes repository: ${relative}`);
  const bytes = await readFile(resolved);
  if (bytes.length > MAX_SOURCE)
    throw new Error(`Source is too large: ${relative}`);
  return bytes;
}

function sourceRevision(root) {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  } catch {
    return null;
  }
}

export async function buildDesignSystem(root, configPath) {
  const { config, configHash } = await loadConfig(root, configPath);
  const files = {};
  const sources = {};
  const assets = new Map();
  const aliases = Object.entries(config.assetAliases ?? {}).sort(
    (a, b) => b[0].length - a[0].length,
  );
  const record = async (relative) => {
    const bytes = await safeRead(root, relative);
    sources[relative] = hash(bytes);
    return bytes;
  };
  const css = async (relative, stack = []) => {
    if (stack.includes(relative))
      throw new Error(`CSS import cycle: ${relative}`);
    let value = (await record(relative)).toString("utf8");
    if (
      CSS_DANGEROUS.test(value) ||
      /\\|https?:|data:|javascript:/i.test(value)
    )
      throw new Error(`Unsafe CSS: ${relative}`);
    const urls = [...value.matchAll(/url\(\s*["']?([^)'"\s]+)["']?\s*\)/g)];
    for (const match of urls) {
      const raw = match[1];
      const alias = aliases.find(([prefix]) => raw.startsWith(prefix));
      const assetPath = alias
        ? `${alias[1]}${raw.slice(alias[0].length)}`
        : path.posix.normalize(
            path.posix.join(path.posix.dirname(relative), raw),
          );
      if (!validPath(assetPath)) throw new Error(`Unsafe CSS asset: ${raw}`);
      const bytes = await record(assetPath);
      const ext = path.posix.extname(assetPath).toLowerCase();
      if (![".woff2", ".png", ".jpg", ".webp", ".svg"].includes(ext))
        throw new Error(`Unsupported CSS asset: ${raw}`);
      const name = `assets/${hash(bytes)}${ext}`;
      assets.set(name, bytes);
      value = value.replace(match[0], `url("${name}")`);
    }
    const imports = [...value.matchAll(/@import\s+["']([^"']+)["']\s*;/g)];
    for (const match of imports) {
      if (!match[1].startsWith("./"))
        throw new Error(`Only relative CSS imports are allowed: ${relative}`);
      const child = path.posix.normalize(
        path.posix.join(path.posix.dirname(relative), match[1]),
      );
      value = value.replace(match[0], await css(child, [...stack, relative]));
    }
    if (/@import\b/i.test(value))
      throw new Error(`Unresolved CSS import: ${relative}`);
    return value;
  };
  const tokenCss = (
    await Promise.all(config.tokens.map((file) => css(file)))
  ).join("\n");
  files["tokens.css"] = tokenCss;
  // HTML Artboards are stored as self-contained content-addressed HTML files
  // (design/artboards/<sha256>.html, up to 128 KiB per board / 256 KiB total)
  // without per-board font asset bundling. Keep the full self-hosted font
  // catalog above, while board-tokens.css provides the same colors/spacing with
  // explicit system font fallbacks and no asset URLs.
  const boardCss = tokenCss.replace(/@font-face\s*\{[^{}]*\}/gi, "").trim();
  if (/@font-face\b|@import\b|url\s*\(/i.test(boardCss))
    throw new Error("Board tokens still require assets or CSS imports");
  const fontFallbacks = Object.entries(config.boardFontFallbacks ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, value]) => `  ${name}: ${value};`)
    .join("\n");
  files["board-tokens.css"] =
    `${boardCss}${fontFallbacks ? `\n\n/* System font fallbacks for self-contained HTML Artboards without bundled font assets. */\n:root {\n${fontFallbacks}\n}` : ""}\n`;
  const components = [];
  for (const item of config.components) {
    for (const source of item.sourcePaths ?? []) await record(source);
    const markup = (await record(item.html)).toString("utf8");
    if (HTML_DANGEROUS.test(markup))
      throw new Error(`Unsafe component HTML: ${item.id}`);
    const style = item.css ? await css(item.css) : "";
    files[`components/${item.id}.html`] = markup;
    if (style) files[`components/${item.id}.css`] = style;
    components.push({
      id: item.id,
      name: item.name,
      html: `components/${item.id}.html`,
      css: style ? `components/${item.id}.css` : null,
      sourcePaths: item.sourcePaths ?? [],
      parameters: item.parameters ?? [],
      description: item.description ?? "",
    });
  }
  for (const [name, bytes] of [...assets].sort(([a], [b]) =>
    a.localeCompare(b),
  ))
    files[name] = bytes;
  const contentHashes = Object.fromEntries(
    Object.entries(files)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, value]) => [name, hash(value)]),
  );
  const bundleHash = hash(
    JSON.stringify({
      configHash,
      contentHashes,
      sources: Object.fromEntries(
        Object.entries(sources).sort(([a], [b]) => a.localeCompare(b)),
      ),
    }),
  );
  const manifest = {
    schemaVersion: 1,
    kind: "design-system",
    title: config.title,
    source: {
      repository: config.sourceRepo,
      commitSha: sourceRevision(root),
      configHash,
      files: Object.fromEntries(
        Object.entries(sources).sort(([a], [b]) => a.localeCompare(b)),
      ),
    },
    bundleHash,
    tokens: "tokens.css",
    boardTokens: "board-tokens.css",
    components,
    assets: [...assets.keys()].sort(),
    insertion:
      "For HTML Artboards (design_create html/files or design_apply html.<slug>, stored at design/artboards/<sha256>.html), inline the pinned version's board-tokens.css and approved component HTML/CSS into the board's self-contained HTML. The board-safe stylesheet omits @font-face and asset URLs using system font fallbacks, while the catalog keeps full self-hosted fonts for review. Keep original class names and semantic text elements so inline text editing works. Never reference a private signed URL from a persisted board.",
  };
  files["design-system.json"] = `${JSON.stringify(manifest, null, 2)}\n`;
  const cards = components
    .map(
      (item) =>
        `<article><h2>${escapeHtml(item.name)}</h2><div class="preview">${files[item.html]}</div><p>${escapeHtml(item.description)}</p><code>${escapeHtml(item.id)}</code></article>`,
    )
    .join("\n");
  const componentCss = components
    .map((item) => (item.css ? files[item.css] : ""))
    .join("\n");
  files["index.html"] =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(config.title)}</title><link rel="stylesheet" href="tokens.css"><style>body{font-family:var(--oa-font-sans,system-ui);background:var(--oa-bg);color:var(--oa-text);margin:0;padding:32px}main{max-width:960px;margin:auto}article{background:var(--oa-surface);border:1px solid var(--oa-border);border-radius:var(--oa-radius-lg,8px);padding:24px;margin:18px 0}.preview{padding:20px;background:var(--oa-surface-2);border-radius:6px}code{color:var(--oa-text-muted)}</style><style>${componentCss}</style></head><body><main><h1>${escapeHtml(config.title)}</h1><p>Versioned component recipes for HTML Artboards · ${bundleHash.slice(0, 12)}</p>${cards}</main></body></html>`;
  const total = Object.values(files).reduce(
    (sum, value) => sum + Buffer.byteLength(value),
    0,
  );
  if (total > MAX_BUNDLE) throw new Error("Design System bundle exceeds 12 MB");
  return { files, manifest, bundleHash };
}
