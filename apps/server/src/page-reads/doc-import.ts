// Server-side Markdown-to-Doc import pipeline (#6161):
// - Extracts YAML frontmatter metadata (fallback title/description when caller
//   omits them) while keeping raw frontmatter intact in doc.md for lossless
//   round-trip export (Leo decision f5ALM41rpYPEbt93, strip_preserve_meta).
// - Preserves safe external https:// image URLs without server-side fetching.
// - Ingests relative bundle images (./chart.png, assets/...) and raster
//   data:image/(png|jpeg|gif|webp);base64,... URIs into Doc R2 image assets
//   (doc-images/<artifactId>/<imageId>), enforcing existing 10 MB / MIME / SVG
//   / storage limits and rolling back all written R2 objects on any error.
// - Never ingests unsafe schemes (javascript:, data:image/svg+xml,
//   data:text/html, file:, http:).
import {
  extractFrontmatter,
  extractMarkdownImageSources,
  type FrontmatterMeta,
  isAllowedExternalImageUrl,
  parseFrontmatterMeta,
  RASTER_DATA_IMAGE_URL_RE,
  rewriteMarkdownImageSources,
} from "@oa/doc-schema";
import {
  bytesHead,
  checkEntry,
  DOC_ENTRY,
  DOCS_IMAGES_FLAG,
  findCaseCollision,
  HEIC_MESSAGE,
  INLINE_TOO_LARGE_MESSAGE,
  isHeic,
  LIMITS,
  type Member,
  newId,
  normalizePath,
  type PublishInput,
  textHead,
} from "@oa/shared";
import { callerOf } from "../auth/authz.js";
import { requireFreeStorage } from "../billing/caps.js";
import { putIdempotent } from "../db/retry.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError } from "../http/errors.js";
import { refuseDocSettings } from "../services/doc-format.js";
import { type ManifestEntry, RESERVED_KEYS } from "../services/manifest.js";
import {
  badFile,
  digestOf,
  fileTooLarge,
  type InlineSource,
} from "../services/publish-file.js";
import { decodeBase64 } from "../util/base64.js";
import {
  isWellFormed,
  utf8Decoder,
  utf8Encoder,
  utf8Length,
} from "../util/text.js";
import { DOC_IMAGE_MAX_BYTES, storeDocImageBytes } from "./doc-images.js";

/** Maximum number of ingested R2 images in a single Doc import. */
export const MAX_IMPORT_DOC_IMAGES = 100;
/** Maximum Markdown source size (UTF-8 bytes) accepted on Doc import (matches DOC_MAX_BYTES). */
export const DOC_IMPORT_MAX_MD_BYTES = 2 * 1024 * 1024;

const DOC_IMAGE_SCHEME = "oa-doc-image://";
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const MARKDOWN_EXT_RE = /\.(?:md|markdown)$/i;
const RASTER_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/i;
const SVG_EXT_RE = /\.svg$/i;

interface UploadRow {
  id: string;
  artifact_id: string;
  user_id: string;
  path: string;
  size: number;
  content_type: string;
  r2_key: string;
  digest: string | null;
  received_at: number | null;
  consumed: number;
  created_at: number;
}

type BundleFileSource =
  | { kind: "bytes"; bytes: Uint8Array }
  | { kind: "upload"; row: UploadRow };

export interface DocImportPlan {
  markdown: string;
  entryPath: string;
  frontmatter: string | null;
  frontmatterMeta: FrontmatterMeta;
  /** Distinct raster data:image/*;base64,... URIs to ingest into R2. */
  dataUriSources: string[];
  /** Referenced relative bundle image URLs -> normalized bundle path. */
  bundleImageRefs: Array<{ rawSrc: string; bundlePath: string }>;
  /** All sibling image files in the bundle keyed by normalized path. */
  bundleFiles: Map<string, BundleFileSource>;
  /** Upload IDs (entry + bundle images) to mark consumed in the D1 batch. */
  uploadIds: string[];
  /** Whether `docs.images` is enabled for this caller. */
  imagesOn: boolean;
}

const bad = (path: string, reason: string, message: string) =>
  new ApiError("bad_request", message, { path, reason });

/**
 * Resolve a relative Markdown image target (e.g. `./chart.png`, `../img/a.png`,
 * `assets/my%20pic.png?v=1`) against `entryPath` (e.g. `docs/guide.md`).
 * Returns null for any URL scheme, protocol-relative URL, fragment, or path
 * escaping the bundle root.
 */
export function resolveBundleImagePath(
  entryPath: string,
  rawSrc: string,
): string | null {
  const trimmed = rawSrc.trim();
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("//") ||
    SCHEME_RE.test(trimmed)
  ) {
    return null;
  }
  const withoutFrag = trimmed.split("#", 1)[0] ?? "";
  const withoutQuery = withoutFrag.split("?", 1)[0] ?? "";
  if (!withoutQuery) return null;

  let decoded = withoutQuery;
  try {
    decoded = decodeURIComponent(withoutQuery);
  } catch {
    // Keep raw if percent-encoding is malformed; normalizePath checks safety.
  }

  const normalizedEntry = entryPath.replace(/\\/g, "/");
  const slash = normalizedEntry.lastIndexOf("/");
  const baseSegments =
    decoded.startsWith("/") || slash < 0
      ? []
      : normalizedEntry
          .slice(0, slash)
          .split("/")
          .filter((s) => s.length > 0);

  const relSegments = (decoded.startsWith("/") ? decoded.slice(1) : decoded)
    .replace(/\\/g, "/")
    .split("/");

  const stack = [...baseSegments];
  for (const seg of relSegments) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  if (stack.length === 0) return null;
  const joined = stack.join("/");
  const norm = normalizePath(joined);
  return norm.ok ? norm.path : null;
}

function decodeRasterDataUri(uri: string): Uint8Array {
  const comma = uri.indexOf(",");
  if (comma < 0) {
    throw new ApiError(
      "unsupported_format",
      "Unsupported image format. Upload PNG, JPEG, WebP, or GIF.",
      { reason: "unsupported_format" },
    );
  }
  const b64 = uri.slice(comma + 1);
  // Estimate decoded size before allocating.
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  const estimated = Math.floor((b64.length * 3) / 4) - pad;
  if (estimated > DOC_IMAGE_MAX_BYTES) {
    throw new ApiError("too_large", "Image must be under 10 MB", {
      reason: "too_large",
    });
  }
  const bytes = decodeBase64(b64);
  if (!bytes) {
    throw new ApiError(
      "unsupported_format",
      "Unsupported image format. Upload PNG, JPEG, WebP, or GIF.",
      { reason: "unsupported_format" },
    );
  }
  return bytes;
}

function normBundlePath(p: unknown): string {
  if (typeof p !== "string") throw badFile(String(p), "invalid");
  const r = normalizePath(p);
  if (!r.ok) throw badFile(p, r.error);
  if (r.path === "__view" || RESERVED_KEYS.has(r.path))
    throw badFile(p, "reserved_name");
  return r.path;
}

function checkMarkdownBytes(path: string, text: string): void {
  const { head, truncated } = textHead(text);
  if (isHeic(path, head))
    throw new ApiError("unsupported_format", HEIC_MESSAGE, {
      path,
      reason: "heic",
    });
  const refusal = checkEntry(path, "markdown", head, truncated);
  if (refusal)
    throw new ApiError("binary_entry", refusal.message, {
      path,
      reason: refusal.reason,
    });
}

function checkMarkdownRawBytes(
  path: string,
  bytes: Uint8Array,
  totalSize: number,
  contentType?: string,
): void {
  const { head, truncated } = bytesHead(bytes);
  if (isHeic(path, head))
    throw new ApiError("unsupported_format", HEIC_MESSAGE, {
      path,
      reason: "heic",
    });
  const refusal = checkEntry(
    path,
    "markdown",
    head,
    truncated || totalSize > bytes.byteLength,
    contentType,
  );
  if (refusal)
    throw new ApiError("binary_entry", refusal.message, {
      path,
      reason: refusal.reason,
    });
}

async function loadUploadsByIds(
  env: Env,
  artifactId: string,
  userId: string,
  uploadCutoff: number,
  entries: Array<{ path: string; uploadId: string }>,
): Promise<Map<string, UploadRow>> {
  const out = new Map<string, UploadRow>();
  if (entries.length === 0) return out;
  const ids = [...new Set(entries.map((e) => e.uploadId))];
  const r = await env.DB.prepare(
    "select * from uploads where id in (select value from json_each(?))",
  )
    .bind(JSON.stringify(ids))
    .all<UploadRow>();
  const byId = new Map(r.results.map((row) => [row.id, row]));
  for (const { path, uploadId } of entries) {
    const row = byId.get(uploadId);
    if (
      !row ||
      row.artifact_id !== artifactId ||
      row.user_id !== userId ||
      row.consumed !== 0 ||
      row.created_at < uploadCutoff ||
      row.path !== path
    ) {
      throw badFile(path, "invalid_upload");
    }
    if (row.received_at === null || row.received_at <= 0) {
      throw badFile(path, "upload_incomplete");
    }
    out.set(uploadId, row);
  }
  return out;
}

function normalizeRawFiles(input: PublishInput): Record<string, unknown> {
  if (input.fileEntries !== undefined) {
    if (!Array.isArray(input.fileEntries) || input.fileEntries.length === 0) {
      throw badFile("fileEntries", "empty");
    }
    if (input.fileEntries.length > LIMITS.filesPerVersion) {
      throw badFile(
        "fileEntries",
        "too_many_files",
        `fileEntries exceeds ${LIMITS.filesPerVersion} entries.`,
      );
    }
    const converted = Object.create(null) as Record<string, unknown>;
    const seen = new Set<string>();
    for (const item of input.fileEntries) {
      if (RESERVED_KEYS.has(item.path))
        throw badFile(item.path, "reserved_name");
      if (seen.has(item.path)) throw badFile(item.path, "duplicate");
      seen.add(item.path);
      if (item.content !== undefined) converted[item.path] = item.content;
      else if (item.base64 !== undefined)
        converted[item.path] = { base64: item.base64 };
      else if (item.uploadId !== undefined)
        converted[item.path] = { uploadId: item.uploadId };
    }
    return converted;
  }
  const files = input.files;
  if (!files || typeof files !== "object") {
    throw badFile("files", "invalid");
  }
  const keys = Object.keys(files);
  if (keys.length === 0) throw badFile("files", "empty");
  if (keys.length > LIMITS.filesPerVersion) {
    throw badFile(
      "files",
      "too_many_files",
      `files exceeds ${LIMITS.filesPerVersion} entries.`,
    );
  }
  return files;
}

/**
 * Phase 1 (read-only, zero R2 writes): validates a new Doc publish input
 * (inline `content`, single `.md` `uploadId`, or `.md` + sibling images bundle
 * via `files`/`fileEntries`), extracts YAML frontmatter metadata (`title`,
 * `description`), and plans R2 image ingestion.
 */
export async function planDocImport(
  env: Env,
  user: Member,
  artifactId: string,
  input: PublishInput,
  opts: {
    now: number;
    uploadCutoff: number;
    ctx?: Pick<ExecutionContext, "waitUntil">;
  },
): Promise<DocImportPlan> {
  refuseDocSettings(input);
  if (input.language !== undefined) {
    throw bad(
      "language",
      "doc_language",
      "A doc has no language: it is one Markdown file. Leave language out and pass the Markdown as content.",
    );
  }

  const hasBundle =
    input.files !== undefined || input.fileEntries !== undefined;
  const hasUploadId = input.uploadId !== undefined;

  if (!hasBundle && !hasUploadId) {
    if (input.entry !== undefined) {
      throw bad(
        "entry",
        "doc_entry",
        "A doc has no entry: it is one Markdown file. Leave entry out and pass the Markdown as content.",
      );
    }
    const md = input.content ?? "";
    const byteLen = utf8Length(md);
    if (byteLen > LIMITS.inlineBytes) {
      throw new ApiError("too_large", INLINE_TOO_LARGE_MESSAGE, {
        path: DOC_ENTRY,
        reason: "too_large",
      });
    }
    checkMarkdownBytes(DOC_ENTRY, md);
    return await buildImportPlan(env, user, md, DOC_ENTRY, new Map(), [], opts);
  }

  if (hasUploadId) {
    if (input.content !== undefined || hasBundle) {
      throw badFile(
        "uploadId",
        "conflict",
        "Pass only one of content, files, fileEntries, uploadId, or edits.",
      );
    }
    const row = await env.DB.prepare("select * from uploads where id = ?")
      .bind(input.uploadId)
      .first<UploadRow>();
    if (
      !row ||
      row.artifact_id !== artifactId ||
      row.user_id !== user.id ||
      row.consumed !== 0 ||
      row.created_at < opts.uploadCutoff
    ) {
      throw badFile(input.entry ?? "uploadId", "invalid_upload");
    }
    if (row.received_at === null || row.received_at <= 0) {
      throw badFile(row.path, "upload_incomplete");
    }
    if (input.entry !== undefined) {
      const normEntry = normBundlePath(input.entry);
      if (normEntry !== row.path) {
        throw badFile("entry", "invalid_upload");
      }
    }
    if (!MARKDOWN_EXT_RE.test(row.path)) {
      throw bad(
        "uploadId",
        "doc_one_file",
        'A doc upload must be a Markdown (.md) file. Pass a .md file or content with format "doc".',
      );
    }
    if (row.size > DOC_IMPORT_MAX_MD_BYTES) {
      throw fileTooLarge(row.path, DOC_IMPORT_MAX_MD_BYTES);
    }
    const obj = await env.FILES.get(row.r2_key);
    if (!obj) throw badFile(row.path, "upload_incomplete");
    const rawBytes = new Uint8Array(await obj.arrayBuffer());
    checkMarkdownRawBytes(row.path, rawBytes, row.size, row.content_type);
    const md = utf8Decoder.decode(rawBytes);
    return await buildImportPlan(
      env,
      user,
      md,
      row.path,
      new Map(),
      [row.id],
      opts,
    );
  }

  // Bundle import: `files` or `fileEntries` containing one Markdown entry plus
  // optional raster image assets referenced by relative paths.
  const rawFiles = normalizeRawFiles(input);
  const normalizedMap = new Map<string, unknown>();
  for (const [rawPath, val] of Object.entries(rawFiles)) {
    if (RESERVED_KEYS.has(rawPath)) throw badFile(rawPath, "reserved_name");
    const p = normBundlePath(rawPath);
    if (normalizedMap.has(p)) throw badFile(rawPath, "duplicate");
    normalizedMap.set(p, val);
  }
  const collision = findCaseCollision([...normalizedMap.keys()]);
  if (collision) {
    throw badFile(
      collision[1],
      "case_collision",
      `Case-colliding paths: "${collision[0]}" and "${collision[1]}".`,
    );
  }

  // Determine the single Markdown entry file.
  let entryPath: string;
  if (input.entry !== undefined) {
    entryPath = normBundlePath(input.entry);
    if (!normalizedMap.has(entryPath)) {
      throw badFile(entryPath, "missing_entry");
    }
    if (!MARKDOWN_EXT_RE.test(entryPath)) {
      throw bad(
        "entry",
        "doc_one_file",
        'A doc entry must be a Markdown (.md) file. Pass a .md entry or content with format "doc".',
      );
    }
  } else {
    const mdPaths = [...normalizedMap.keys()].filter((p) =>
      MARKDOWN_EXT_RE.test(p),
    );
    if (mdPaths.length === 1 && mdPaths[0]) {
      entryPath = mdPaths[0];
    } else if (mdPaths.includes(DOC_ENTRY)) {
      entryPath = DOC_ENTRY;
    } else if (mdPaths.includes("README.md")) {
      entryPath = "README.md";
    } else {
      throw bad(
        "files",
        "doc_one_file",
        'A doc is one Markdown file (plus optional PNG, JPEG, GIF, or WebP images). Include one .md entry file or pass content with format "doc".',
      );
    }
  }

  // Validate all sibling files: only raster image assets are permitted.
  const uploadEntries: Array<{ path: string; uploadId: string }> = [];
  const inlineFiles = new Map<string, Uint8Array | string>();
  let inlineBytes = 0;

  for (const [path, val] of normalizedMap.entries()) {
    if (path !== entryPath) {
      if (SVG_EXT_RE.test(path)) {
        throw new ApiError(
          "bad_request",
          "SVG files are blocked for security. Upload PNG, JPEG, WebP, or GIF (max 10 MB).",
          { path, reason: "svg_blocked" },
        );
      }
      if (!RASTER_IMAGE_EXT_RE.test(path)) {
        throw bad(
          "files",
          "doc_one_file",
          `A doc is one Markdown file (plus optional PNG, JPEG, GIF, or WebP images). Remove "${path}" or publish as markdown instead.`,
        );
      }
    }

    if (typeof val === "string") {
      const size = utf8Length(val);
      inlineBytes += size;
      if (inlineBytes > LIMITS.inlineBytes) {
        throw new ApiError("too_large", INLINE_TOO_LARGE_MESSAGE, {
          path,
          reason: "too_large",
        });
      }
      inlineFiles.set(path, val);
    } else if (val && typeof val === "object" && !Array.isArray(val)) {
      const rec = val as Record<string, unknown>;
      if (typeof rec.uploadId === "string" && rec.uploadId.length > 0) {
        uploadEntries.push({ path, uploadId: rec.uploadId });
      } else if (typeof rec.base64 === "string") {
        const bytes = decodeBase64(rec.base64);
        if (!bytes) throw badFile(path, "invalid_base64");
        inlineBytes += bytes.byteLength;
        if (inlineBytes > LIMITS.inlineBytes) {
          throw new ApiError("too_large", INLINE_TOO_LARGE_MESSAGE, {
            path,
            reason: "too_large",
          });
        }
        inlineFiles.set(path, bytes);
      } else {
        throw badFile(path, "invalid");
      }
    } else {
      throw badFile(path, "invalid");
    }
  }

  const uploads = await loadUploadsByIds(
    env,
    artifactId,
    user.id,
    opts.uploadCutoff,
    uploadEntries,
  );
  let totalUploadBytes = 0;
  for (const row of uploads.values()) totalUploadBytes += row.size;
  if (inlineBytes + totalUploadBytes > LIMITS.publishBytes) {
    throw fileTooLarge("files", LIMITS.publishBytes);
  }

  // Read the Markdown entry text.
  let markdown: string;
  const entryUpload = uploadEntries.find((e) => e.path === entryPath);
  if (entryUpload) {
    const row = uploads.get(entryUpload.uploadId) as UploadRow;
    if (row.size > DOC_IMPORT_MAX_MD_BYTES) {
      throw fileTooLarge(entryPath, DOC_IMPORT_MAX_MD_BYTES);
    }
    const obj = await env.FILES.get(row.r2_key);
    if (!obj) throw badFile(entryPath, "upload_incomplete");
    const bytes = new Uint8Array(await obj.arrayBuffer());
    checkMarkdownRawBytes(entryPath, bytes, row.size, row.content_type);
    markdown = utf8Decoder.decode(bytes);
  } else {
    const entryVal = inlineFiles.get(entryPath);
    if (typeof entryVal === "string") {
      checkMarkdownBytes(entryPath, entryVal);
      markdown = entryVal;
    } else if (entryVal instanceof Uint8Array) {
      checkMarkdownRawBytes(entryPath, entryVal, entryVal.byteLength);
      markdown = utf8Decoder.decode(entryVal);
    } else {
      throw badFile(entryPath, "missing_entry");
    }
  }

  // Assemble sibling bundle image sources (not yet written to R2).
  const bundleFiles = new Map<string, BundleFileSource>();
  for (const path of normalizedMap.keys()) {
    if (path === entryPath) continue;
    const up = uploadEntries.find((e) => e.path === path);
    if (up) {
      const row = uploads.get(up.uploadId) as UploadRow;
      if (row.size > DOC_IMAGE_MAX_BYTES) {
        throw new ApiError("too_large", "Image must be under 10 MB", {
          path,
          reason: "too_large",
        });
      }
      bundleFiles.set(path, { kind: "upload", row });
    } else {
      const val = inlineFiles.get(path);
      const bytes =
        val instanceof Uint8Array
          ? val
          : typeof val === "string"
            ? utf8Encoder.encode(val)
            : new Uint8Array(0);
      if (bytes.byteLength > DOC_IMAGE_MAX_BYTES) {
        throw new ApiError("too_large", "Image must be under 10 MB", {
          path,
          reason: "too_large",
        });
      }
      bundleFiles.set(path, { kind: "bytes", bytes });
    }
  }

  const uploadIds = uploadEntries.map((e) => e.uploadId);
  return await buildImportPlan(
    env,
    user,
    markdown,
    entryPath,
    bundleFiles,
    uploadIds,
    opts,
  );
}

async function buildImportPlan(
  env: Env,
  user: Member,
  markdown: string,
  entryPath: string,
  bundleFiles: Map<string, BundleFileSource>,
  uploadIds: string[],
  opts: { ctx?: Pick<ExecutionContext, "waitUntil"> },
): Promise<DocImportPlan> {
  const { frontmatter } = extractFrontmatter(markdown);
  const frontmatterMeta = frontmatter ? parseFrontmatterMeta(frontmatter) : {};

  const imageSources = extractMarkdownImageSources(markdown);
  const dataUriSources: string[] = [];
  const bundleImageRefs: Array<{ rawSrc: string; bundlePath: string }> = [];

  for (const src of imageSources) {
    if (src.startsWith(DOC_IMAGE_SCHEME)) continue;
    if (isAllowedExternalImageUrl(src)) continue;
    if (RASTER_DATA_IMAGE_URL_RE.test(src)) {
      dataUriSources.push(src);
      continue;
    }
    if (bundleFiles.size > 0) {
      const resolved = resolveBundleImagePath(entryPath, src);
      if (resolved && bundleFiles.has(resolved)) {
        bundleImageRefs.push({ rawSrc: src, bundlePath: resolved });
      }
    }
  }

  const needsR2Ingestion =
    bundleFiles.size > 0 ||
    bundleImageRefs.length > 0 ||
    dataUriSources.length > 0;
  let imagesOn = false;
  if (needsR2Ingestion) {
    const flags = await runtimeFlags(
      env,
      flagUserOf(callerOf(user)),
      opts.ctx,
      { allowStale: false },
    );
    imagesOn = flags[DOCS_IMAGES_FLAG];
    if (bundleFiles.size > 0 && !imagesOn) {
      throw bad(
        "files",
        "images_disabled",
        "Images in docs are not enabled on this instance, so image bundle files cannot be imported into a doc.",
      );
    }
  }

  const uniquePaths = new Set(bundleImageRefs.map((r) => r.bundlePath));
  const totalImagesToIngest = imagesOn
    ? uniquePaths.size + dataUriSources.length
    : 0;
  if (totalImagesToIngest > MAX_IMPORT_DOC_IMAGES) {
    throw bad(
      "content",
      "too_many_images",
      `A doc import supports at most ${MAX_IMPORT_DOC_IMAGES} embedded images.`,
    );
  }

  return {
    markdown,
    entryPath,
    frontmatter,
    frontmatterMeta,
    dataUriSources: imagesOn ? dataUriSources : [],
    bundleImageRefs: imagesOn ? bundleImageRefs : [],
    bundleFiles,
    uploadIds,
    imagesOn,
  };
}

/**
 * Phase 2 (materialization): ingests validated bundle images and raster
 * `data:image/*` URIs into R2 (`doc-images/<artifactId>/<imageId>`), rewrites
 * their Markdown destinations to `oa-doc-image://<imageId>`, writes `doc.md`,
 * and returns `{ manifest, written, uploadIds }`. Any failure deletes every
 * R2 object written during this call so zero orphans remain.
 */
export async function materializeDocImport(
  env: Env,
  artifactId: string,
  _userId: string,
  plan: DocImportPlan,
  opts: { digest?: boolean; now?: number } = {},
): Promise<{
  manifest: ManifestEntry[];
  written: string[];
  uploadIds: string[];
}> {
  const written: string[] = [];
  const cleanup = () =>
    written.length
      ? env.FILES.delete(written).catch(() => {})
      : Promise.resolve();

  try {
    const replacements = new Map<string, string>();
    const ingestedByPath = new Map<string, string>();
    let totalImageBytes = 0;

    // Ingest referenced relative bundle images into R2.
    for (const ref of plan.bundleImageRefs) {
      let imageId = ingestedByPath.get(ref.bundlePath);
      if (!imageId) {
        const src = plan.bundleFiles.get(ref.bundlePath);
        if (!src) continue;
        let bytes: Uint8Array;
        if (src.kind === "bytes") {
          bytes = src.bytes;
        } else {
          const obj = await env.FILES.get(src.row.r2_key);
          if (!obj) throw badFile(ref.bundlePath, "upload_incomplete");
          bytes = new Uint8Array(await obj.arrayBuffer());
        }
        totalImageBytes += bytes.byteLength;
        if (totalImageBytes > LIMITS.publishBytes) {
          throw fileTooLarge(ref.bundlePath, LIMITS.publishBytes);
        }
        const stored = await storeDocImageBytes(env, artifactId, bytes);
        written.push(stored.key);
        imageId = stored.imageId;
        ingestedByPath.set(ref.bundlePath, imageId);
      }
      replacements.set(ref.rawSrc, `${DOC_IMAGE_SCHEME}${imageId}`);
    }

    // Ingest raster data:image/(png|jpeg|gif|webp);base64,... URIs into R2.
    for (const dataUri of plan.dataUriSources) {
      const bytes = decodeRasterDataUri(dataUri);
      totalImageBytes += bytes.byteLength;
      if (totalImageBytes > LIMITS.publishBytes) {
        throw fileTooLarge(DOC_ENTRY, LIMITS.publishBytes);
      }
      const stored = await storeDocImageBytes(env, artifactId, bytes);
      written.push(stored.key);
      replacements.set(dataUri, `${DOC_IMAGE_SCHEME}${stored.imageId}`);
    }

    const finalMarkdown =
      replacements.size > 0
        ? rewriteMarkdownImageSources(plan.markdown, replacements)
        : plan.markdown;

    const mdSource: InlineSource = !isWellFormed(finalMarkdown)
      ? { bytes: utf8Encoder.encode(finalMarkdown) }
      : { text: finalMarkdown, size: utf8Length(finalMarkdown) };
    const mdSize =
      "text" in mdSource ? mdSource.size : mdSource.bytes.byteLength;

    const totalBytes = totalImageBytes + mdSize;
    if (totalBytes > LIMITS.publishBytes) {
      throw fileTooLarge(DOC_ENTRY, LIMITS.publishBytes);
    }
    await requireFreeStorage(env, Math.max(1, totalBytes));

    const key = `files/${artifactId}/${newId()}`;
    const contentType = "text/markdown; charset=utf-8";
    written.push(key);
    await putIdempotent(
      env.FILES,
      key,
      "text" in mdSource ? mdSource.text : mdSource.bytes,
      { httpMetadata: { contentType } },
    );

    const manifest: ManifestEntry[] = [
      {
        path: DOC_ENTRY,
        key,
        size: mdSize,
        contentType,
        ...(opts.digest ? { digest: await digestOf(mdSource) } : {}),
      },
    ];
    return { manifest, written, uploadIds: plan.uploadIds };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * Standalone Markdown -> Doc image ingestion helper for migration paths
 * (#6161): ingests relative bundle images and raster `data:image/*` URIs in
 * `markdown` into `doc-images/<artifactId>/<imageId>`, preserves safe external
 * `https://` URLs without fetching them, and cleans up all written R2 objects
 * if any image fails validation or storage.
 */
export async function ingestMarkdownImagesForDoc(
  env: Env,
  artifactId: string,
  markdown: string,
  opts: {
    bundleFiles?: ReadonlyMap<string, Uint8Array>;
    entryPath?: string;
    maxImages?: number;
  } = {},
): Promise<{
  markdown: string;
  writtenKeys: string[];
  imageIds: string[];
  totalImageBytes: number;
}> {
  const entryPath = opts.entryPath ?? DOC_ENTRY;
  const maxImages = opts.maxImages ?? MAX_IMPORT_DOC_IMAGES;
  const bundleFiles = opts.bundleFiles ?? new Map<string, Uint8Array>();
  const sources = extractMarkdownImageSources(markdown);

  const writtenKeys: string[] = [];
  const imageIds: string[] = [];
  const replacements = new Map<string, string>();
  const ingestedByPath = new Map<string, string>();
  let totalImageBytes = 0;

  try {
    for (const src of sources) {
      if (src.startsWith(DOC_IMAGE_SCHEME)) continue;
      if (isAllowedExternalImageUrl(src)) continue;

      if (RASTER_DATA_IMAGE_URL_RE.test(src)) {
        if (imageIds.length >= maxImages) {
          throw bad(
            "content",
            "too_many_images",
            `A doc import supports at most ${maxImages} embedded images.`,
          );
        }
        const bytes = decodeRasterDataUri(src);
        totalImageBytes += bytes.byteLength;
        if (totalImageBytes > LIMITS.publishBytes) {
          throw fileTooLarge(DOC_ENTRY, LIMITS.publishBytes);
        }
        const stored = await storeDocImageBytes(env, artifactId, bytes);
        writtenKeys.push(stored.key);
        imageIds.push(stored.imageId);
        replacements.set(src, `${DOC_IMAGE_SCHEME}${stored.imageId}`);
        continue;
      }

      if (bundleFiles.size > 0) {
        const resolved = resolveBundleImagePath(entryPath, src);
        if (resolved && bundleFiles.has(resolved)) {
          let imageId = ingestedByPath.get(resolved);
          if (!imageId) {
            if (imageIds.length >= maxImages) {
              throw bad(
                "files",
                "too_many_images",
                `A doc import supports at most ${maxImages} embedded images.`,
              );
            }
            const bytes = bundleFiles.get(resolved) as Uint8Array;
            totalImageBytes += bytes.byteLength;
            if (totalImageBytes > LIMITS.publishBytes) {
              throw fileTooLarge(resolved, LIMITS.publishBytes);
            }
            const stored = await storeDocImageBytes(env, artifactId, bytes);
            writtenKeys.push(stored.key);
            imageIds.push(stored.imageId);
            imageId = stored.imageId;
            ingestedByPath.set(resolved, imageId);
          }
          replacements.set(src, `${DOC_IMAGE_SCHEME}${imageId}`);
        }
      }
    }

    const rewritten =
      replacements.size > 0
        ? rewriteMarkdownImageSources(markdown, replacements)
        : markdown;
    return { markdown: rewritten, writtenKeys, imageIds, totalImageBytes };
  } catch (err) {
    if (writtenKeys.length > 0) {
      await env.FILES.delete(writtenKeys).catch(() => {});
    }
    throw err;
  }
}
