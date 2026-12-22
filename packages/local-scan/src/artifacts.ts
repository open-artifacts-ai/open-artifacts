// Track A: the files in a folder that could be published as artifacts.
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  sep,
} from "node:path";
import { entries, readBytes, readText, statOf } from "./files.ts";
import { findRepo } from "./git.ts";
import { type IgnoreRule, isIgnored, parseIgnore } from "./gitignore.ts";

export type ArtifactFormat = "markdown" | "html" | "pdf" | "slides";

export type ArtifactCandidate = {
  path: string;
  relativePath: string;
  title: string;
  format: ArtifactFormat;
  bytes: number;
  mtimeMs: number;
  proposedFolder: string;
  importKey: string;
};

export type ArtifactScan = {
  workspaceRoot: string;
  candidates: ArtifactCandidate[];
  skipped: { count: number; reasons: Record<string, number> };
};

export type ArtifactScanOptions = {
  root: string;
  maxFiles?: number;
  maxFileBytes?: number;
  /** Folder entries looked at before the walk stops. */
  maxEntries?: number;
};

const FORMATS: Record<string, ArtifactFormat> = {
  ".md": "markdown",
  ".markdown": "markdown",
  ".html": "html",
  ".htm": "html",
  ".pdf": "pdf",
};
const BUILD_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
  "vendor",
  "__pycache__",
]);
const AGENT_RULES = new Set([
  "claude.md",
  "agents.md",
  "gemini.md",
  "memory.md",
]);
const SECRET_FILE =
  /^(?:\.env(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore)|id_(?:rsa|dsa|ecdsa|ed25519).*|\.?(?:credentials|secrets?)(?:\..*)?|\.netrc|\.npmrc)$/i;

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function titleOf(path: string, format: ArtifactFormat): string {
  const fallback = basename(path, extname(path));
  if (format === "pdf") return fallback;
  const head = readText(path, 16_384) ?? "";
  const found =
    format === "markdown"
      ? /^#\s+(.+)$/m.exec(head)?.[1]
      : (/<title[^>]*>([^<]+)<\/title>/i.exec(head)?.[1] ??
        /<h1[^>]*>([^<]+)<\/h1>/i.exec(head)?.[1]);
  return (found?.trim() || fallback).slice(0, 200);
}

/** A PDF starts with its header; text has no NUL byte. */
function looksRight(path: string, format: ArtifactFormat): boolean {
  const head = readBytes(path, 8192);
  if (!head) return false;
  return format === "pdf"
    ? head.subarray(0, 5).toString("latin1") === "%PDF-"
    : !head.includes(0);
}

type Deck = { title: string; bytes: number };

/** A slides.json bundle's title and size; undefined when it is not one. */
function deckOf(dir: string): Deck | undefined {
  const manifest = join(dir, "slides.json");
  const stat = statOf(manifest);
  if (!stat?.isFile() || stat.size > 65_536) return undefined;
  try {
    const json = JSON.parse(readText(manifest, 65_536) ?? "");
    if (json.schemaVersion !== 1 || !Array.isArray(json.slides))
      return undefined;
    let bytes = stat.size;
    for (const asset of Array.isArray(json.assets) ? json.assets : []) {
      if (typeof asset !== "string" || isAbsolute(asset)) continue;
      // Either separator climbs out on Windows.
      if (asset.split(/[/\\]/).includes("..")) continue;
      const found = statOf(join(dir, asset));
      if (found?.isFile()) bytes += found.size;
    }
    const first = json.slides[0]?.title;
    return {
      title: (typeof first === "string" && first) || basename(dir),
      bytes,
    };
  } catch {
    return undefined;
  }
}

export function scanArtifacts(options: ArtifactScanOptions): ArtifactScan {
  const {
    maxFiles = 200,
    maxFileBytes = 5 * 1024 * 1024,
    maxEntries = 50_000,
  } = options;
  const root = realpathSync(options.root);
  if (!statSync(root).isDirectory())
    throw new Error(`${options.root} is not a folder`);
  const repo = findRepo(root);
  const top = repo?.root ?? root;
  const posix = (path: string) =>
    relative(top, path).split(sep).join("/").normalize("NFC");

  // `local:<project key>/<path in the project>`, the key the served onboarding
  // skill gives, so either route updates the same page. A folder with no remote
  // is told apart by a hash of where it is.
  const project = repo?.project ?? `${basename(top)}-${sha(top).slice(0, 8)}`;
  const importKey = (path: string) => {
    const key = `local:${project}/${posix(path) || "."}`;
    // 200 is the most publish_artifact takes.
    return key.length <= 200
      ? key
      : `${key.slice(0, 183)}~${sha(key).slice(0, 16)}`;
  };

  const candidates: ArtifactCandidate[] = [];
  const reasons: Record<string, number> = {};
  const skip = (reason: string) => {
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  };
  const ignoreFile = (dir: string, file: string) =>
    parseIgnore(readText(file, 262_144) ?? "", posix(dir));

  const add = (
    path: string,
    format: ArtifactFormat,
    title: string,
    bytes: number,
    mtimeMs: number,
  ) => {
    if (candidates.length >= maxFiles) return skip("over_file_cap");
    const local = relative(root, path).split(sep).join("/");
    const folder = dirname(local || ".");
    candidates.push({
      path,
      relativePath: local || ".",
      title,
      format,
      bytes,
      mtimeMs,
      proposedFolder: [
        basename(root),
        ...(folder === "." ? [] : folder.split("/").slice(0, 2)),
      ].join("/"),
      importKey: importKey(path),
    });
  };

  let seen = 0;
  const walk = (dir: string, inherited: IgnoreRule[], depth: number) => {
    const rules = [...inherited, ...ignoreFile(dir, join(dir, ".gitignore"))];
    const deck = deckOf(dir);
    if (deck) {
      const at = statOf(join(dir, "slides.json"))?.mtimeMs ?? 0;
      return add(dir, "slides", deck.title, deck.bytes, at);
    }
    for (const entry of entries(dir)) {
      if (++seen > maxEntries) return skip("walk_limit");
      const path = join(dir, entry.name);
      const isDir = entry.isDirectory();
      if (entry.isSymbolicLink()) skip("symlink");
      else if (isDir && BUILD_DIRS.has(entry.name)) skip("build_output");
      else if (SECRET_FILE.test(entry.name)) skip("secret_file");
      else if (entry.name.startsWith(".")) skip("hidden");
      else if (isIgnored(rules, posix(path), isDir)) skip("gitignored");
      else if (isDir) {
        if (depth < 12) walk(path, rules, depth + 1);
        else skip("too_deep");
      } else {
        const format = FORMATS[extname(entry.name).toLowerCase()];
        const stat = statOf(path);
        if (AGENT_RULES.has(entry.name.toLowerCase())) skip("agent_rules");
        else if (!format) skip("unsupported");
        else if (!entry.isFile() || !stat) skip("unreadable");
        else if (stat.size === 0) skip("empty");
        else if (stat.size > maxFileBytes) skip("too_large");
        else if (!looksRight(path, format)) skip("binary");
        else add(path, format, titleOf(path, format), stat.size, stat.mtimeMs);
      }
    }
  };

  // The repo's rules above the scanned folder apply to it too.
  const above: IgnoreRule[] = [];
  if (repo) {
    above.push(...ignoreFile(top, join(repo.gitDir, "info", "exclude")));
    const between: string[] = [];
    for (let dir = root; dir !== top; dir = dirname(dir))
      between.unshift(dirname(dir));
    for (const dir of between)
      above.push(...ignoreFile(dir, join(dir, ".gitignore")));
  }
  walk(root, above, 0);

  const count = Object.values(reasons).reduce((a, b) => a + b, 0);
  return { workspaceRoot: root, candidates, skipped: { count, reasons } };
}
