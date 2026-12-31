/**
 * The logical formats used where the API does not include collaborative Docs.
 * The database represents native Design and Docs with separate flags.
 */
export const STORED_FORMATS = [
  "html",
  "markdown",
  "code",
  "pdf",
  "image",
  "design",
] as const;
export type StoredFormat = (typeof STORED_FORMATS)[number];
/** Every format the API takes and reports; `doc` is a collaborative doc (#1100). */
export const FORMATS = [...STORED_FORMATS, "doc", "slides"] as const;
export type Format = (typeof FORMATS)[number];
/** A doc's one Markdown file (its entry) until the doc room lands (#1100). */
export const DOC_ENTRY = "doc.md";
/**
 * Maximum Markdown source size (UTF-8 bytes) eligible for automatic Markdown ->
 * Doc aliasing and migration under `docs.unify_markdown` (#6162): 1.5 MiB.
 * Live Yjs Docs keep `DOC_MAX_BYTES = 2 MiB` (out-of-band images do not count
 * toward it); Markdown files over 1.5 MiB stay in safe read-only backup mode.
 */
export const DOC_UNIFY_MAX_MD_BYTES = Math.floor(1.5 * 1024 * 1024);

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
function ext(path: string): string {
  const b = basename(path);
  const i = b.lastIndexOf(".");
  return i <= 0 ? "" : b.slice(i + 1).toLowerCase();
}

/**
 * Plain-text extensions shown as `code` (language "text") besides the
 * LANGUAGES keys: notes, tables, logs and config files.
 */
export const PLAIN_TEXT_EXTENSIONS: readonly string[] = [
  "txt",
  "text",
  "csv",
  "tsv",
  "log",
  "env",
  "conf",
  "cfg",
  "properties",
  "rst",
  "adoc",
  "jsonl",
  "ndjson",
  "srt",
  "vtt",
  "lock",
];

/**
 * The format an entry's name implies, or null when the name implies none
 * (LICENSE, .gitignore, a .heic photo). `image` for .png, .jpg, .jpeg, .gif,
 * .webp and .svg. `code` only for known text: a LANGUAGES
 * key, a PLAIN_TEXT_EXTENSIONS entry, or a file named Makefile or Dockerfile.
 * On null, a publish without `format` lets the bytes decide: UTF-8 text
 * publishes as code (language "text"), anything else is unsupported_format.
 */
export function inferFormat(entry: string): Format | null {
  switch (ext(entry)) {
    case "html":
    case "htm":
      return "html";
    case "md":
    case "markdown":
    case "mdx":
      return "markdown";
    case "pdf":
      return "pdf";
    case "png":
    case "jpg":
    case "jpeg":
    case "gif":
    case "webp":
    case "svg":
      return "image";
  }
  return isTextPath(entry) ? "code" : null;
}

/** A known text file by its name (see inferFormat). */
export function isTextPath(path: string): boolean {
  const e = ext(path);
  return (
    Object.hasOwn(LANGUAGES, e) ||
    PLAIN_TEXT_EXTENSIONS.includes(e) ||
    Object.hasOwn(LANGUAGE_BY_NAME, basename(path).toLowerCase())
  );
}

const LANGUAGES: Record<string, string> = {
  ts: "ts",
  mts: "ts",
  cts: "ts",
  tsx: "tsx",
  js: "js",
  mjs: "js",
  cjs: "js",
  jsx: "jsx",
  py: "py",
  go: "go",
  rs: "rs",
  json: "json",
  jsonc: "jsonc",
  yaml: "yaml",
  yml: "yaml",
  sh: "sh",
  bash: "sh",
  zsh: "sh",
  sql: "sql",
  css: "css",
  scss: "scss",
  html: "html",
  htm: "html",
  md: "md",
  markdown: "md",
  mdx: "mdx",
  toml: "toml",
  xml: "xml",
  svg: "xml",
  rb: "rb",
  java: "java",
  kt: "kt",
  swift: "swift",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  hpp: "cpp",
  cs: "cs",
  php: "php",
  lua: "lua",
  r: "r",
  dart: "dart",
  vue: "vue",
  svelte: "svelte",
  graphql: "graphql",
  gql: "graphql",
  ini: "ini",
  diff: "diff",
  patch: "diff",
  tf: "hcl",
  hcl: "hcl",
  ex: "elixir",
  exs: "elixir",
  zig: "zig",
  scala: "scala",
  hs: "haskell",
  pl: "perl",
  ps1: "powershell",
  bat: "bat",
  nix: "nix",
  proto: "proto",
  tex: "latex",
  dockerfile: "dockerfile",
  makefile: "makefile",
  mk: "makefile",
};
const LANGUAGE_BY_NAME: Record<string, string> = {
  makefile: "makefile",
  dockerfile: "dockerfile",
};

export function inferLanguage(path: string): string {
  const name = basename(path).toLowerCase();
  const byName = LANGUAGE_BY_NAME[name];
  if (byName) return byName;
  return LANGUAGES[ext(path)] ?? "text";
}

const CONTENT_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json",
  map: "application/json",
  md: "text/markdown; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  mdx: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  xml: "application/xml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  bmp: "image/bmp",
  pdf: "application/pdf",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
  wasm: "application/wasm",
  zip: "application/zip",
  yaml: "text/yaml; charset=utf-8",
  yml: "text/yaml; charset=utf-8",
  ts: "text/plain; charset=utf-8",
  tsx: "text/plain; charset=utf-8",
  jsx: "text/javascript; charset=utf-8",
};

export function contentTypeFor(path: string): string {
  return CONTENT_TYPES[ext(path)] ?? "application/octet-stream";
}

export function isTextContentType(ct: string): boolean {
  const t = (ct.split(";")[0] ?? "").trim().toLowerCase();
  if (t.startsWith("text/")) return true;
  return (
    t === "application/json" ||
    t === "application/xml" ||
    t === "application/javascript" ||
    t === "image/svg+xml" ||
    t.endsWith("+json") ||
    t.endsWith("+xml")
  );
}
