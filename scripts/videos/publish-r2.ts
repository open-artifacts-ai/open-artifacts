import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type FilmId, filmIds } from "./storyboards.ts";

export type VideoTheme = "light" | "dark";

export type R2UploadItem = {
  key: string;
  filePath: string;
  contentType: string;
  cacheControl: string;
  size: number;
};

export type R2UploadPlan = {
  prefix: string;
  baseUrl: string;
  films: FilmId[];
  uploads: R2UploadItem[];
  totalBytes: number;
};

export type PublishOptions = {
  bucket: string;
  prefix: string;
  distDir: string;
  dryRun: boolean;
  remote: boolean;
  json: boolean;
};

export type CommandRunner = (command: string, args: string[]) => void;

export const MAX_PREFIX_LENGTH = 180;
const PREFIX_RE = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*)*$/;
const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";
const MANIFEST_CACHE = "public, max-age=300";

const CUT_FILES = [
  {
    name: "video.mp4",
    contentType: "video/mp4",
    cacheControl: IMMUTABLE_CACHE,
  },
  {
    name: "poster.png",
    contentType: "image/png",
    cacheControl: IMMUTABLE_CACHE,
  },
  {
    name: "captions.en.vtt",
    contentType: "text/vtt; charset=utf-8",
    cacheControl: IMMUTABLE_CACHE,
  },
] as const;

const VALID_THEMES: ReadonlySet<string> = new Set(["light", "dark"]);
const VALID_FILM_IDS: ReadonlySet<string> = new Set(filmIds);

export function validatePrefix(raw: string): string {
  const prefix = raw.trim().replace(/^\/+|\/+$/g, "");
  if (
    !prefix ||
    prefix.length > MAX_PREFIX_LENGTH ||
    prefix.includes("..") ||
    !PREFIX_RE.test(prefix)
  ) {
    throw new Error(
      `Invalid R2 key prefix "${raw}". Use lowercase path segments (at most ${MAX_PREFIX_LENGTH} chars) like "v1" or "v1/launch".`,
    );
  }
  return prefix;
}

export function validateBucket(raw: string): string {
  const bucket = raw.trim();
  if (!BUCKET_RE.test(bucket)) {
    throw new Error(
      `Invalid R2 bucket name "${raw}". Provide a valid lowercase bucket name via --bucket or OA_VIDEOS_R2_BUCKET.`,
    );
  }
  return bucket;
}

function requireFileSize(filePath: string): number {
  const info = statSync(filePath, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size <= 0) {
    throw new Error(`Missing or empty video asset: ${filePath}`);
  }
  return info.size;
}

function parseManifest(
  manifestPath: string,
): Record<string, { themes: VideoTheme[] }> {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Could not read landing video manifest at ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(
      `Landing video manifest at ${manifestPath} must be a JSON object.`,
    );
  }
  const entries: Record<string, { themes: VideoTheme[] }> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!VALID_FILM_IDS.has(id)) {
      throw new Error(`Unknown film id "${id}" in ${manifestPath}.`);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error(`Malformed entry for "${id}" in ${manifestPath}.`);
    }
    const record = value as Record<string, unknown>;
    if (typeof record.title !== "string" || !record.title.trim()) {
      throw new Error(`Missing title for "${id}" in ${manifestPath}.`);
    }
    if (
      !Array.isArray(record.themes) ||
      record.themes.length === 0 ||
      record.themes.some(
        (theme) => typeof theme !== "string" || !VALID_THEMES.has(theme),
      )
    ) {
      throw new Error(`Invalid themes for "${id}" in ${manifestPath}.`);
    }
    if (!Array.isArray(record.cues) || record.cues.length === 0) {
      throw new Error(`Missing cues for "${id}" in ${manifestPath}.`);
    }
    const themes = (["light", "dark"] as const).filter((theme) =>
      (record.themes as string[]).includes(theme),
    );
    entries[id] = { themes };
  }
  if (Object.keys(entries).length === 0) {
    throw new Error(
      `No verified video cuts found in ${manifestPath}. Run capture and review first.`,
    );
  }
  return entries;
}

export function planR2Uploads({
  distDir,
  prefix: rawPrefix,
}: {
  distDir: string;
  prefix: string;
}): R2UploadPlan {
  const prefix = validatePrefix(rawPrefix);
  const root = resolve(distDir);
  const manifestPath = join(root, "landing.json");
  const manifestSize = requireFileSize(manifestPath);
  const manifest = parseManifest(manifestPath);

  const uploads: R2UploadItem[] = [];
  const films: FilmId[] = [];

  for (const id of filmIds) {
    const entry = manifest[id];
    if (!entry) continue;
    films.push(id);
    for (const theme of entry.themes) {
      for (const file of CUT_FILES) {
        const filePath = join(root, theme, id, file.name);
        const size = requireFileSize(filePath);
        uploads.push({
          key: `${prefix}/${theme}/${id}/${file.name}`,
          filePath,
          contentType: file.contentType,
          cacheControl: file.cacheControl,
          size,
        });
      }
    }
  }

  uploads.push({
    key: `${prefix}/landing.json`,
    filePath: manifestPath,
    contentType: "application/json",
    cacheControl: MANIFEST_CACHE,
    size: manifestSize,
  });

  const totalBytes = uploads.reduce((sum, item) => sum + item.size, 0);
  return {
    prefix,
    baseUrl: `/videos/${prefix}`,
    films,
    uploads,
    totalBytes,
  };
}

export function wranglerPutArgs(
  bucket: string,
  item: R2UploadItem,
  remote: boolean,
): string[] {
  const args = [
    "r2",
    "object",
    "put",
    `${bucket}/${item.key}`,
    "--file",
    item.filePath,
    "--content-type",
    item.contentType,
    "--cache-control",
    item.cacheControl,
  ];
  if (remote) args.push("--remote");
  return args;
}

export function wranglerPutCommand(
  bucket: string,
  item: R2UploadItem,
  remote: boolean,
): { command: string; args: string[] } {
  return {
    command: "pnpm",
    args: [
      "--filter",
      "@oa/landing",
      "exec",
      "wrangler",
      ...wranglerPutArgs(bucket, item, remote),
    ],
  };
}

export function publishToR2(
  options: Pick<
    PublishOptions,
    "bucket" | "prefix" | "distDir" | "dryRun" | "remote"
  >,
  runner: CommandRunner = (command, args) => {
    execFileSync(command, args, { stdio: "inherit" });
  },
): R2UploadPlan & { bucket: string; dryRun: boolean; uploaded: number } {
  const bucket = validateBucket(options.bucket);
  const plan = planR2Uploads({
    distDir: options.distDir,
    prefix: options.prefix,
  });
  let uploaded = 0;
  if (!options.dryRun) {
    for (const item of plan.uploads) {
      const { command, args } = wranglerPutCommand(
        bucket,
        item,
        options.remote,
      );
      runner(command, args);
      uploaded++;
    }
  }
  return { ...plan, bucket, dryRun: options.dryRun, uploaded };
}

export function parsePublishArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): PublishOptions {
  let bucket = env.OA_VIDEOS_R2_BUCKET ?? "";
  let prefix = env.OA_VIDEOS_R2_PREFIX ?? "v1";
  let distDir = "dist";
  let dryRun = false;
  let remote = true;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--local") {
      remote = false;
    } else if (arg === "--remote") {
      remote = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--bucket") {
      const value = argv[++i];
      if (!value) throw new Error("--bucket requires a value.");
      bucket = value;
    } else if (arg === "--prefix") {
      const value = argv[++i];
      if (!value) throw new Error("--prefix requires a value.");
      prefix = value;
    } else if (arg === "--dist") {
      const value = argv[++i];
      if (!value) throw new Error("--dist requires a value.");
      distDir = value;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { bucket, prefix, distDir, dryRun, remote, json };
}

function main() {
  const options = parsePublishArgs(process.argv.slice(2));
  const result = publishToR2(options);
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  const mode = result.dryRun ? "Dry run" : "Uploaded";
  const mb = (result.totalBytes / (1024 * 1024)).toFixed(2);
  process.stdout.write(
    `${mode}: ${result.uploads.length} objects (${mb} MiB) for ${result.films.length} films -> r2://${result.bucket}/${result.prefix} (LANDING_VIDEO_BASE_URL=${result.baseUrl})\n`,
  );
  for (const item of result.uploads) {
    process.stdout.write(
      `  ${item.key} (${item.contentType}; ${item.cacheControl}; ${item.size} bytes)\n`,
    );
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
