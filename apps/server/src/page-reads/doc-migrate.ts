// #6162: Unified Markdown -> Collaborative Doc classification, lossless
// auto-migration with lazy DocRoom.seedOnce hydration, read-only backup
// fallback (oversized > 1.5 MB or non-image multi-file bundles), and exact-byte
// ZIP archive download for multi-file legacy Markdown backups.
//
// Safety invariants:
// - NEVER touches sealed Private Memory notes (checked via notSealedRaw/sealedRaw).
// - NEVER deletes or mutates prior version snapshots or existing R2 objects.
// - NEVER calls DocRoom during migration (zero Durable Object thundering herd;
//   DocRoom.seedOnce hydrates each room lazily on first open).
// - 100% no-op when `docs.unify_markdown` is off.
import {
  extractFrontmatter,
  extractMarkdownImageSources,
  isAllowedFrontmatter,
  RASTER_DATA_IMAGE_URL_RE,
} from "@oa/doc-schema";
import {
  type ArtifactSummary,
  bytesHead,
  checkEntry,
  DOC_ENTRY,
  DOC_UNIFY_MAX_MD_BYTES,
  DOCS_IMAGES_FLAG,
  DOCS_UNIFY_MARKDOWN_FLAG,
  HEIC_MESSAGE,
  INLINE_TOO_LARGE_MESSAGE,
  isHeic,
  LIMITS,
  type Member,
  type PublishInput,
  type PublishResult,
  type RuntimeFlags,
  textHead,
  viewerPath,
} from "@oa/shared";
import type { Caller } from "../auth/authz.js";
import { putIdempotent } from "../db/retry.js";
import type { Env } from "../env.js";
import { flagUserOf, runtimeFlags } from "../flags/index.js";
import { ApiError, appOrigin } from "../http/errors.js";
import { logWarn } from "../log.js";
import type { AgentAttr } from "../services/agent-usage.js";
import { contributorFor } from "../services/doc-edit.js";
import { docsUnavailable, refuseDocSettings } from "../services/doc-format.js";
import {
  docsAvailable,
  docsCreationEnabled,
} from "../services/docs-available.js";
import type { ManifestEntry } from "../services/manifest.js";
import type { InlineSource } from "../services/publish-file.js";
import {
  isWellFormed,
  utf8Decoder,
  utf8Encoder,
  utf8Length,
} from "../util/text.js";
import { DOC_IMAGE_MAX_BYTES } from "./doc-images.js";
import {
  type BundleImageLoader,
  type DocImportPlan,
  ingestMarkdownImagesForDoc,
  MAX_IMPORT_DOC_IMAGES,
  planDocImport,
} from "./doc-import.js";
import { notSealedRaw, sealedRaw } from "./sealed.js";

export type MarkdownReadOnlyReason = "oversized" | "companion_files";

const MARKDOWN_EXT_RE = /\.(?:md|markdown)$/i;
const RASTER_IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/i;
const SVG_EXT_RE = /\.svg$/i;

/** Whether Markdown unification is active for this deployment + evaluated flags. */
export const isUnifyMarkdownOn = (
  env: Parameters<typeof docsAvailable>[0],
  flags: Partial<RuntimeFlags> = {},
): boolean =>
  docsAvailable(env, flags) && flags[DOCS_UNIFY_MARKDOWN_FLAG] === true;

/** Reads the live current_version for an active Doc row (used by DocRoom). */
export async function readLiveDocCurrentVersion(
  env: Env,
  artifactId: string,
): Promise<number> {
  const row = await env.DB.prepare(
    "select current_version as v from artifacts where id = ? and doc = 1 and deleted_at is null",
  )
    .bind(artifactId)
    .first<{ v: number }>();
  return row?.v ?? 0;
}

/** Async check: `docs.unify_markdown` AND Docs creation are both enabled for `who`. */
export async function isUnifyMarkdownEnabled(
  env: Env,
  who: Caller | Pick<Member, "id" | "email" | "role">,
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<{ unify: boolean; imagesOn: boolean }> {
  const flagUser =
    "kind" in who
      ? flagUserOf(who)
      : { id: who.id, role: who.role, email: who.email };
  const flags = await runtimeFlags(env, flagUser, ctx, {
    allowStale: false,
    only: [DOCS_UNIFY_MARKDOWN_FLAG, DOCS_IMAGES_FLAG, "docs.enabled"],
  });
  if (!flags[DOCS_UNIFY_MARKDOWN_FLAG]) {
    return { unify: false, imagesOn: flags[DOCS_IMAGES_FLAG] };
  }
  const canCreate =
    "kind" in who
      ? docsAvailable(env, flags)
      : await docsCreationEnabled(env, who, ctx);
  return {
    unify: canCreate,
    imagesOn: flags[DOCS_IMAGES_FLAG],
  };
}

export type MarkdownManifestClassification =
  | {
      kind: "eligible";
      entryFile: ManifestEntry;
      bundleImages: ManifestEntry[];
    }
  | {
      kind: "read_only";
      reason: MarkdownReadOnlyReason;
      fileCount: number;
    };

/**
 * Pure classification of a Markdown version manifest under `docs.unify_markdown`:
 * - Any non-raster companion file (e.g. .csv, .json, .js, .svg, extra .md) or
 *   too many / oversized images -> `read_only` (`"companion_files"`).
 * - Entry Markdown file > 1.5 MiB (`DOC_UNIFY_MAX_MD_BYTES`) -> `read_only` (`"oversized"`).
 * - Otherwise eligible for Collaborative Doc (`"eligible"`).
 */
export function classifyMarkdownVersionManifest(
  entry: string,
  manifest: readonly ManifestEntry[],
  opts: { imagesOn?: boolean } = {},
): MarkdownManifestClassification {
  const entryFile = manifest.find((f) => f.path === entry);
  if (!entryFile) {
    return {
      kind: "read_only",
      reason: "companion_files",
      fileCount: manifest.length,
    };
  }
  const bundleImages: ManifestEntry[] = [];
  for (const file of manifest) {
    if (file.path === entry) continue;
    if (
      SVG_EXT_RE.test(file.path) ||
      !RASTER_IMAGE_EXT_RE.test(file.path) ||
      file.size > DOC_IMAGE_MAX_BYTES
    ) {
      return {
        kind: "read_only",
        reason: "companion_files",
        fileCount: manifest.length,
      };
    }
    bundleImages.push(file);
  }
  if (bundleImages.length > 0 && opts.imagesOn === false) {
    return {
      kind: "read_only",
      reason: "companion_files",
      fileCount: manifest.length,
    };
  }
  if (bundleImages.length > MAX_IMPORT_DOC_IMAGES) {
    return {
      kind: "read_only",
      reason: "companion_files",
      fileCount: manifest.length,
    };
  }
  if (entryFile.size > DOC_UNIFY_MAX_MD_BYTES) {
    return {
      kind: "read_only",
      reason: "oversized",
      fileCount: manifest.length,
    };
  }
  return { kind: "eligible", entryFile, bundleImages };
}

/** Explicit refusal thrown when any caller tries to edit a read-only Markdown backup. */
export const markdownReadOnlyRefusal = (reason?: MarkdownReadOnlyReason) =>
  new ApiError(
    "forbidden",
    reason === "companion_files"
      ? "This document is in read-only backup mode because it includes companion files and cannot be edited. Download the original archive instead."
      : "This document is in read-only backup mode because it exceeds the 1.5 MB collaborative Doc limit and cannot be edited. Download the original .md file instead.",
    {
      path: "id",
      reason: "markdown_read_only",
      ...(reason ? { backupReason: reason } : {}),
    },
  );

/** Check whether a non-sealed legacy Markdown artifact version is in read-only backup mode. */
export async function markdownReadOnlyReason(
  env: Env,
  artifactId: string,
  version: number,
  opts: { imagesOn?: boolean } = {},
): Promise<MarkdownReadOnlyReason | null> {
  const row = await env.DB.prepare(
    `select a.doc, a.format, a.native_design as nativeDesign, a.slides,
            ${sealedRaw("a")} as sealed,
            v.entry, v.manifest
       from artifacts a
       join versions v on v.artifact_id = a.id and v.version = ?
      where a.id = ? and a.deleted_at is null`,
  )
    .bind(version, artifactId)
    .first<{
      doc: number;
      format: string;
      nativeDesign: number;
      slides: number;
      sealed: number;
      entry: string;
      manifest: string;
    }>();
  if (
    row?.doc !== 0 ||
    row.format !== "markdown" ||
    row.nativeDesign !== 0 ||
    row.slides !== 0 ||
    row.sealed === 1
  ) {
    return null;
  }
  const manifest = JSON.parse(row.manifest) as ManifestEntry[];
  const cls = classifyMarkdownVersionManifest(row.entry, manifest, opts);
  return cls.kind === "read_only" ? cls.reason : null;
}

/**
 * Deterministic internal R2 key under `files/<artifactId>/__oa_internal/`
 * storing the Doc-normalized Markdown seed (with `oa-doc-image://` rewrites)
 * for a pre-migration Markdown version.
 * - Cannot collide with user uploads (`files/<artifactId>/<newId()>` has no
 *   sub-path after `<artifactId>/`).
 * - Lives outside `versions.manifest` so every original version's manifest and
 *   archive stay 100% untouched and `GET /versions/:v/files/*` can never serve it.
 * - Starts with `files/<artifactId>/` so artifact purge removes it automatically (#6162).
 */
export function migratedDocSeedKey(
  artifactId: string,
  version: number,
): string {
  return `files/${artifactId}/__oa_internal/doc-seed-v${version}.md`;
}

/**
 * Loads the Markdown (and optional `doc.json`) for any version of a Doc
 * artifact, including pre-migration Markdown versions regardless of whether
 * their entry filename is `README.md` or `doc.md`, and whose bundle may contain
 * relative images (`./assets/chart.png`) or inline `data:image/*` URIs (#6162).
 *
 * Never mutates `versions.manifest`. For versions without `doc.json`, always
 * checks the cached internal seed first; otherwise ingests bundle/inline images
 * on demand into `doc-images/<artifactId>/<imageId>` and caches the rewritten
 * Markdown so repeated opens/restores never duplicate image blobs.
 */
export async function loadVersionMarkdownForDoc(
  env: Env,
  artifactId: string,
  version: number,
  row: { entry: string; manifest: string; docSave?: string | null },
  onBadJson?: (err: unknown) => void,
): Promise<{ md: string; json: unknown | null } | null> {
  let files: ManifestEntry[];
  try {
    files = JSON.parse(row.manifest) as ManifestEntry[];
  } catch {
    return null;
  }
  const read = async (path: string) => {
    const f = files.find((e) => e.path === path);
    const o = f ? await env.FILES.get(f.key) : null;
    return o ? await o.text() : null;
  };
  const paths = new Set(files.map((e) => e.path));
  const hasNativeFullManifest =
    paths.size === 4 &&
    paths.has("index.html") &&
    paths.has(DOC_ENTRY) &&
    paths.has("doc.json") &&
    paths.has("doc.yjs");
  // Only treat a version as a native Doc JSON snapshot when its declared entry
  // IS `doc.md` and `doc.json` comes from a real DocRoom save (`docSave != null`),
  // a complete 4-file Doc snapshot manifest (`index.html`, `doc.md`, `doc.json`,
  // `doc.yjs`), or a `doc.json`-only snapshot without `doc.md`. A legacy
  // `[doc.md, doc.json]` bundle with `docSave == null` must NEVER prefer its
  // companion `doc.json` over the declared `doc.md` (#6162).
  const isNativeDocSnapshot =
    row.entry === DOC_ENTRY &&
    paths.has("doc.json") &&
    (row.docSave != null || hasNativeFullManifest || !paths.has(DOC_ENTRY));
  if (isNativeDocSnapshot) {
    const raw = await read("doc.json");
    let json: unknown | null = null;
    if (raw !== null) {
      try {
        json = JSON.parse(raw);
      } catch (e) {
        onBadJson?.(e);
      }
    }
    if (json !== null) {
      const md = (await read(DOC_ENTRY)) ?? "";
      return { md, json };
    }
  }

  // Always check cached normalized seed first (covers legacy Markdown whose
  // entry happens to be named `doc.md` as well as `README.md`, etc.).
  const seedKey = migratedDocSeedKey(artifactId, version);
  const cachedSeed = await env.FILES.get(seedKey);
  if (cachedSeed) {
    return { md: await cachedSeed.text(), json: null };
  }

  // Always load the version's declared entry file — never substitute a
  // companion `doc.md` when `row.entry` is something else (e.g. `README.md`).
  const mdPath = row.entry;
  const originalMd = await read(mdPath);
  if (originalMd === null) return null;

  const bundleImages = files.filter(
    (f) =>
      f.path !== mdPath &&
      !SVG_EXT_RE.test(f.path) &&
      RASTER_IMAGE_EXT_RE.test(f.path),
  );
  const needsImageIngest =
    bundleImages.length > 0 || originalMd.includes("data:image/");
  if (!needsImageIngest) {
    return { md: originalMd, json: null };
  }

  const loaders = new Map<string, BundleImageLoader>();
  for (const img of bundleImages) {
    loaders.set(img.path, async () => {
      const obj = await env.FILES.get(img.key);
      if (!obj) {
        throw new ApiError("not_found", `Missing bundle image ${img.path}`);
      }
      return new Uint8Array(await obj.arrayBuffer());
    });
  }
  try {
    const ingested = await ingestMarkdownImagesForDoc(
      env,
      artifactId,
      originalMd,
      {
        bundleFiles: loaders,
        entryPath: mdPath,
        maxImages: MAX_IMPORT_DOC_IMAGES,
      },
    );
    if (ingested.markdown !== originalMd) {
      await putIdempotent(env.FILES, seedKey, ingested.markdown, {
        httpMetadata: { contentType: "text/markdown; charset=utf-8" },
      }).catch(() => {});
    }
    return { md: ingested.markdown, json: null };
  } catch (err) {
    logWarn("doc_version_restore_image_ingest_failed", err, {
      artifactId,
      version,
    });
    return { md: originalMd, json: null };
  }
}

export interface MigrateMarkdownResult {
  status: "migrated" | "already_doc" | "read_only" | "skipped";
  reason?: MarkdownReadOnlyReason;
  imageCount?: number;
}

/**
 * Idempotently converts ONE eligible legacy non-sealed Markdown artifact
 * (`doc = 0 -> doc = 1`) into a Collaborative Doc without touching any prior
 * version snapshots in R2 or waking DocRoom (DocRoom.seedOnce hydrates lazily
 * on first open).
 */
export async function migrateMarkdownArtifactToDoc(
  env: Env,
  artifactId: string,
  opts: { imagesOn?: boolean } = {},
): Promise<MigrateMarkdownResult> {
  const row = await env.DB.prepare(
    `select a.id, a.doc, a.format, a.native_design as nativeDesign, a.slides,
            a.current_version as currentVersion, a.deleted_at as deletedAt,
            ${sealedRaw("a")} as sealed,
            v.entry, v.manifest
       from artifacts a
       join versions v on v.artifact_id = a.id and v.version = a.current_version
      where a.id = ?`,
  )
    .bind(artifactId)
    .first<{
      id: string;
      doc: number;
      format: string;
      nativeDesign: number;
      slides: number;
      currentVersion: number;
      deletedAt: number | null;
      sealed: number;
      entry: string;
      manifest: string;
    }>();

  if (!row || row.deletedAt !== null) return { status: "skipped" };
  if (row.doc === 1) return { status: "already_doc" };
  if (
    row.format !== "markdown" ||
    row.nativeDesign !== 0 ||
    row.slides !== 0 ||
    row.sealed === 1
  ) {
    return { status: "skipped" };
  }

  const manifest = JSON.parse(row.manifest) as ManifestEntry[];
  const cls = classifyMarkdownVersionManifest(row.entry, manifest, {
    imagesOn: opts.imagesOn,
  });
  if (cls.kind === "read_only") {
    return { status: "read_only", reason: cls.reason };
  }

  const { entryFile, bundleImages } = cls;
  if (!MARKDOWN_EXT_RE.test(entryFile.path) && row.format !== "markdown") {
    return { status: "skipped" };
  }
  const entryObj = await env.FILES.get(entryFile.key);
  if (!entryObj) return { status: "skipped" };
  const rawBytes = new Uint8Array(await entryObj.arrayBuffer());
  if (rawBytes.byteLength > DOC_UNIFY_MAX_MD_BYTES) {
    return { status: "read_only", reason: "oversized" };
  }

  const { head, truncated } = bytesHead(rawBytes);
  if (isHeic(entryFile.path, head)) return { status: "skipped" };
  const refusal = checkEntry(
    entryFile.path,
    "markdown",
    head,
    truncated,
    entryFile.contentType,
  );
  if (refusal) return { status: "skipped" };

  const originalMarkdown = utf8Decoder.decode(rawBytes);
  const { frontmatter } = extractFrontmatter(originalMarkdown);
  if (frontmatter !== null && !isAllowedFrontmatter(frontmatter)) {
    return { status: "read_only", reason: "oversized" };
  }

  const imageSources = extractMarkdownImageSources(originalMarkdown);
  const hasDataUri = imageSources.some((src) =>
    RASTER_DATA_IMAGE_URL_RE.test(src),
  );
  const needsImageIngest =
    (bundleImages.length > 0 || hasDataUri) && opts.imagesOn !== false;

  let finalMarkdown = originalMarkdown;
  const newlyWrittenKeys: string[] = [];
  let imageCount = 0;

  if (needsImageIngest) {
    const loaders = new Map<string, BundleImageLoader>();
    for (const img of bundleImages) {
      loaders.set(img.path, async () => {
        const obj = await env.FILES.get(img.key);
        if (!obj) {
          throw new ApiError("not_found", `Missing bundle image ${img.path}`);
        }
        return new Uint8Array(await obj.arrayBuffer());
      });
    }
    try {
      const ingested = await ingestMarkdownImagesForDoc(
        env,
        artifactId,
        originalMarkdown,
        {
          bundleFiles: loaders,
          entryPath: row.entry,
          maxImages: MAX_IMPORT_DOC_IMAGES,
        },
      );
      finalMarkdown = ingested.markdown;
      newlyWrittenKeys.push(...ingested.writtenKeys);
      imageCount = ingested.imageIds.length;
    } catch (err) {
      // Any invalid/oversized image fails safely into read-only backup mode
      // with zero R2 orphans left behind.
      logWarn("markdown_migrate_image_fallback", err, { artifactId });
      if (newlyWrittenKeys.length > 0) {
        await env.FILES.delete(newlyWrittenKeys).catch(() => {});
      }
      return { status: "read_only", reason: "companion_files" };
    }
  }

  // When images were rewritten to `oa-doc-image://`, store the Doc-normalized
  // Markdown separately under `files/<id>/_doc-seed-v<currentVersion>.md`
  // WITHOUT modifying `versions.manifest` or `versions.entry`, so the original
  // version row, its files, and its downloadable archive remain 100% intact.
  if (finalMarkdown !== originalMarkdown) {
    const mdSource: InlineSource = !isWellFormed(finalMarkdown)
      ? { bytes: utf8Encoder.encode(finalMarkdown) }
      : { text: finalMarkdown, size: utf8Length(finalMarkdown) };
    const docMdSize =
      "text" in mdSource ? mdSource.size : mdSource.bytes.byteLength;
    if (docMdSize > DOC_UNIFY_MAX_MD_BYTES || docMdSize > LIMITS.publishBytes) {
      if (newlyWrittenKeys.length > 0) {
        await env.FILES.delete(newlyWrittenKeys).catch(() => {});
      }
      return { status: "read_only", reason: "oversized" };
    }
    const seedKey = migratedDocSeedKey(artifactId, row.currentVersion);
    newlyWrittenKeys.push(seedKey);
    try {
      await putIdempotent(
        env.FILES,
        seedKey,
        "text" in mdSource ? mdSource.text : mdSource.bytes,
        { httpMetadata: { contentType: "text/markdown; charset=utf-8" } },
      );
    } catch (err) {
      await env.FILES.delete(newlyWrittenKeys).catch(() => {});
      throw err;
    }
  }

  // Atomic CAS upgrade: only flips `doc = 1` if still live, non-sealed,
  // doc = 0, and current_version matches. Every version row (including v1) and
  // all original R2 objects stay 100% untouched.
  const upgraded = await env.DB.prepare(
    `update artifacts
        set doc = 1
      where id = ?
        and doc = 0
        and format = 'markdown'
        and native_design = 0
        and slides = 0
        and current_version = ?
        and deleted_at is null
        and ${notSealedRaw("artifacts")}
      returning current_version`,
  )
    .bind(artifactId, row.currentVersion)
    .first<{ current_version: number }>();

  const migrated = upgraded !== null;
  if (!migrated) {
    if (newlyWrittenKeys.length > 0) {
      await env.FILES.delete(newlyWrittenKeys).catch(() => {});
    }
    const check = await env.DB.prepare(
      "select doc from artifacts where id = ? and deleted_at is null",
    )
      .bind(artifactId)
      .first<{ doc: number }>();
    return check?.doc === 1 ? { status: "already_doc" } : { status: "skipped" };
  }

  return { status: "migrated", imageCount };
}

/**
 * Bounded batch auto-migration for eligible legacy non-sealed Markdown rows
 * (zero DocRoom calls; DocRoom.seedOnce hydrates each room lazily on open).
 */
export async function migrateEligibleMarkdownBatch(
  env: Env,
  opts: { limit?: number; imagesOn?: boolean } = {},
): Promise<{
  scanned: number;
  migrated: number;
  readOnly: number;
  skipped: number;
}> {
  const limit = Math.max(1, Math.min(opts.limit ?? 50, 200));
  const { results } = await env.DB.prepare(
    `select a.id
       from artifacts a
      where a.doc = 0
        and a.format = 'markdown'
        and a.native_design = 0
        and a.slides = 0
        and a.deleted_at is null
        and ${notSealedRaw("a")}
      order by a.updated_at desc
      limit ?`,
  )
    .bind(limit)
    .all<{ id: string }>();

  let migrated = 0;
  let readOnly = 0;
  let skipped = 0;
  for (const row of results) {
    const r = await migrateMarkdownArtifactToDoc(env, row.id, {
      imagesOn: opts.imagesOn,
    });
    if (r.status === "migrated") migrated++;
    else if (r.status === "read_only") readOnly++;
    else skipped++;
  }
  return { scanned: results.length, migrated, readOnly, skipped };
}

/**
 * Decorates artifact summaries when `docs.unify_markdown` is ON:
 * - Eligible non-sealed legacy Markdown rows auto-migrate idempotently to Doc
 *   (zero DocRoom calls) and immediately report `format: "doc"`.
 * - Oversized (>1.5 MB) or non-image multi-file legacy Markdown rows keep
 *   `format: "markdown"` and carry `markdownReadOnly: "oversized" | "companion_files"`.
 * - Sealed Private Memory notes are NEVER touched.
 * - Complete no-op (zero D1/R2 work, zero extra fields) when `docs.unify_markdown` is OFF.
 */
export async function withMarkdownUnification(
  env: Env,
  caller: Caller,
  items: ArtifactSummary[],
  ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<void> {
  const candidates = items.filter(
    (a) => a.format === "markdown" && a.folderSealed !== true,
  );
  if (candidates.length === 0) return;

  const { unify, imagesOn } = await isUnifyMarkdownEnabled(env, caller, ctx);
  if (!unify) return;

  for (const item of candidates) {
    const r = await migrateMarkdownArtifactToDoc(env, item.id, { imagesOn });
    if (r.status === "migrated" || r.status === "already_doc") {
      item.format = "doc";
      delete item.markdownReadOnly;
    } else if (r.status === "read_only" && r.reason) {
      item.markdownReadOnly = r.reason;
    }
  }
}

// ------------------------------------------------------------ ZIP archive (store mode)

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    c = (CRC32_TABLE[(c ^ (bytes[i] as number)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Builds a standards-compliant uncompressed (STORE) ZIP archive preserving the
 * exact original bytes of every file in a version manifest.
 */
export function buildStoreZip(
  entries: ReadonlyArray<{ path: string; bytes: Uint8Array }>,
): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = utf8Encoder.encode(entry.path);
    const crc = crc32(entry.bytes);
    const size = entry.bytes.byteLength;

    const localHeader = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // local file header signature
    lv.setUint16(4, 20, true); // version needed to extract
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // compression method: STORE
    lv.setUint16(10, 0, true); // mod time
    lv.setUint16(12, 0, true); // mod date
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    lv.setUint16(28, 0, true); // extra field length
    localHeader.set(nameBytes, 30);

    const centralHeader = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // central file header signature
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 flag
    cv.setUint16(10, 0, true); // STORE
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, entry.bytes);
    centralParts.push(centralHeader);
    offset += localHeader.byteLength + size;
  }

  let centralSize = 0;
  for (const part of centralParts) centralSize += part.byteLength;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // end of central dir signature
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const out = new Uint8Array(offset + centralSize + eocd.byteLength);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  out.set(eocd, pos);
  return out;
}

/**
 * Reads every file in an authorized version and packages it into an exact-byte
 * STORE ZIP archive (for read-only multi-file Markdown backup downloads).
 */
export async function buildVersionArchive(
  env: Env,
  artifactId: string,
  version: number,
): Promise<{ bytes: Uint8Array; filename: string }> {
  const row = await env.DB.prepare(
    `select a.title, v.manifest
       from artifacts a
       join versions v on v.artifact_id = a.id and v.version = ?
      where a.id = ? and a.deleted_at is null`,
  )
    .bind(version, artifactId)
    .first<{ title: string; manifest: string }>();
  if (!row) throw new ApiError("not_found", "Not found");
  const manifest = JSON.parse(row.manifest) as ManifestEntry[];
  let totalBytes = 0;
  for (const f of manifest) totalBytes += f.size;
  if (totalBytes > LIMITS.publishBytes) {
    throw new ApiError("too_large", "Archive exceeds download size limit");
  }
  const files: Array<{ path: string; bytes: Uint8Array }> = [];
  for (const f of manifest) {
    const obj = await env.FILES.get(f.key);
    if (!obj) throw new ApiError("not_found", "Not found");
    files.push({
      path: f.path,
      bytes: new Uint8Array(await obj.arrayBuffer()),
    });
  }
  const safeBase =
    row.title
      .trim()
      .replace(/[^\w.-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || `${artifactId}-v${version}`;
  return {
    bytes: buildStoreZip(files),
    filename: `${safeBase}.zip`,
  };
}

// ------------------------------------------------------------ Transparent alias & Doc revisions

const FALLBACK_TO_BACKUP_REASONS = new Set([
  "doc_one_file",
  "svg_blocked",
  "images_disabled",
  "too_many_images",
  "frontmatter_too_large",
  "too_large",
]);

function isMarkdownCandidateInput(input: PublishInput): boolean {
  if (input.format === "markdown") return true;
  if (input.format !== undefined) return false;
  if (input.entry && MARKDOWN_EXT_RE.test(input.entry)) return true;
  if (input.files && typeof input.files === "object") {
    const keys = Object.keys(input.files);
    if (keys.length === 1 && keys[0] && MARKDOWN_EXT_RE.test(keys[0]))
      return true;
    if (keys.includes("README.md") || keys.includes(DOC_ENTRY)) return true;
  }
  if (Array.isArray(input.fileEntries)) {
    const keys = input.fileEntries.map((e) => e.path);
    if (keys.length === 1 && keys[0] && MARKDOWN_EXT_RE.test(keys[0]))
      return true;
    if (keys.includes("README.md") || keys.includes(DOC_ENTRY)) return true;
  }
  return false;
}

/**
 * Decides whether a new publish/upload with `format: "markdown"` or a `.md`
 * entry should transparently alias to a Collaborative Doc under
 * `docs.unify_markdown`.
 *
 * Returns `{ alias: true, plan }` when eligible (`<= 1.5 MiB`, valid Markdown,
 * no non-image companion files); returns `{ alias: false }` so oversized
 * (`> 1.5 MiB`) or non-image multi-file bundles safely fall back to read-only
 * Markdown backup mode without failing or truncating.
 */
export async function planTransparentMarkdownAlias(
  env: Env,
  user: Member,
  artifactId: string,
  input: PublishInput,
  opts: {
    now: number;
    uploadCutoff: number;
    ctx?: Pick<ExecutionContext, "waitUntil">;
  },
): Promise<{ alias: false } | { alias: true; plan: DocImportPlan }> {
  if (input.format === "doc") return { alias: false };
  if (
    input.capabilities !== undefined ||
    input.dataWriters !== undefined ||
    input.allowAnonymousWrites !== undefined ||
    input.language !== undefined
  ) {
    return { alias: false };
  }
  if (!isMarkdownCandidateInput(input)) return { alias: false };

  // Quick check for non-image companion files in multi-file bundles before
  // touching R2 so we fall back cleanly to read-only backup mode.
  const bundlePaths: string[] | null = input.fileEntries
    ? input.fileEntries.map((e) => e.path)
    : input.files && typeof input.files === "object"
      ? Object.keys(input.files)
      : null;
  if (bundlePaths && bundlePaths.length > 1) {
    const entryCandidate =
      input.entry ??
      (bundlePaths.includes(DOC_ENTRY)
        ? DOC_ENTRY
        : bundlePaths.includes("README.md")
          ? "README.md"
          : bundlePaths.find((p) => MARKDOWN_EXT_RE.test(p)));
    if (!entryCandidate || !MARKDOWN_EXT_RE.test(entryCandidate)) {
      return { alias: false };
    }
    for (const p of bundlePaths) {
      if (p === entryCandidate) continue;
      if (SVG_EXT_RE.test(p) || !RASTER_IMAGE_EXT_RE.test(p)) {
        return { alias: false };
      }
    }
  }

  try {
    const plan = await planDocImport(
      env,
      user,
      artifactId,
      { ...input, format: "doc" },
      opts,
    );
    if (utf8Length(plan.markdown) > DOC_UNIFY_MAX_MD_BYTES) {
      return { alias: false };
    }
    return { alias: true, plan };
  } catch (err) {
    if (err instanceof ApiError) {
      const reason =
        err.details && typeof err.details === "object"
          ? (err.details as { reason?: string }).reason
          : undefined;
      // Only fall back to read-only backup mode for size / companion-file /
      // frontmatter-size / images-disabled reasons; rethrow genuine invalid
      // uploads or binary/HEIC refusals so validation stays strict.
      if (
        (err.code === "too_large" && reason !== "inline_too_large") ||
        (reason !== undefined && FALLBACK_TO_BACKUP_REASONS.has(reason))
      ) {
        // Inline content > 128 KB is still an inline limit error (cannot be
        // stored as inline markdown either); only > 1.5 MB uploads or image
        // limits should fall back.
        if (
          err.code === "too_large" &&
          err.message === INLINE_TOO_LARGE_MESSAGE
        ) {
          throw err;
        }
        return { alias: false };
      }
    }
    throw err;
  }
}

/**
 * Routes backward-compatible `publish_artifact({ id, edits | content | ... })`
 * against an existing Collaborative Doc seamlessly through `DocRoom` (#6162),
 * preserving concurrent unsaved human edits and returning readable conflicts.
 */
export async function applyPublishRevisionToDoc(
  env: Env,
  user: Member,
  agent: AgentAttr | null,
  artifactId: string,
  input: PublishInput,
  opts: {
    now: number;
    uploadCutoff: number;
    imagesOn: boolean;
    prevTitle: string;
    ctx?: Pick<ExecutionContext, "waitUntil">;
  },
): Promise<PublishResult> {
  refuseDocSettings(input);
  if (input.language !== undefined) {
    throw new ApiError(
      "bad_request",
      "A doc has no language: it is one Markdown file.",
      { path: "language", reason: "doc_language" },
    );
  }
  if (!(await docsCreationEnabled(env, user, opts.ctx))) {
    throw docsUnavailable();
  }
  const rooms = env.DOC_ROOM;
  if (!rooms) {
    throw new ApiError("storage_unavailable", "Doc rooms are unavailable");
  }
  const room = rooms.get(rooms.idFromName(artifactId));
  const by = contributorFor(user, agent);
  const flagUser = { id: user.id, role: user.role, email: user.email };

  let mode: "edits" | "content";
  let edits: ReadonlyArray<{ old: string; new: string }> | undefined;
  let markdown: string | undefined;
  const writtenImageKeys: string[] = [];
  let uploadIdsToConsume: string[] = [];

  try {
    if (input.edits !== undefined) {
      let payload = 0;
      for (const e of input.edits) {
        payload += utf8Length(e.old) + utf8Length(e.new);
      }
      if (payload > LIMITS.inlineBytes) {
        throw new ApiError("too_large", INLINE_TOO_LARGE_MESSAGE, {
          path: "edits",
          reason: "too_large",
        });
      }
      mode = "edits";
      edits = input.edits;
    } else if (
      input.files !== undefined ||
      input.fileEntries !== undefined ||
      input.uploadId !== undefined
    ) {
      const plan = await planDocImport(
        env,
        user,
        artifactId,
        { ...input, format: "doc" },
        { now: opts.now, uploadCutoff: opts.uploadCutoff, ctx: opts.ctx },
      );
      if (utf8Length(plan.markdown) > DOC_UNIFY_MAX_MD_BYTES) {
        throw new ApiError(
          "too_large",
          `Markdown exceeds the 1.5 MB collaborative Doc limit (${DOC_UNIFY_MAX_MD_BYTES} bytes).`,
          { path: "content", reason: "doc_too_large" },
        );
      }
      let nextMd = plan.markdown;
      if (
        plan.imagesOn &&
        (plan.bundleImageRefs.length > 0 || plan.dataUriSources.length > 0)
      ) {
        const loaders = new Map<string, BundleImageLoader>();
        for (const [bundlePath, src] of plan.bundleFiles.entries()) {
          if (src.kind === "bytes") {
            loaders.set(bundlePath, src.bytes);
          } else {
            const row = src.row;
            loaders.set(bundlePath, async () => {
              const obj = await env.FILES.get(row.r2_key);
              if (!obj) {
                throw new ApiError("bad_request", "Upload incomplete", {
                  path: bundlePath,
                  reason: "upload_incomplete",
                });
              }
              return new Uint8Array(await obj.arrayBuffer());
            });
          }
        }
        const ingested = await ingestMarkdownImagesForDoc(
          env,
          artifactId,
          plan.markdown,
          {
            bundleFiles: loaders,
            entryPath: plan.entryPath,
            maxImages: MAX_IMPORT_DOC_IMAGES,
          },
        );
        writtenImageKeys.push(...ingested.writtenKeys);
        nextMd = ingested.markdown;
      }
      mode = "content";
      markdown = nextMd;
      uploadIdsToConsume = plan.uploadIds;
    } else {
      const raw = input.content ?? "";
      const byteLen = utf8Length(raw);
      if (byteLen > LIMITS.inlineBytes) {
        throw new ApiError("too_large", INLINE_TOO_LARGE_MESSAGE, {
          path: DOC_ENTRY,
          reason: "too_large",
        });
      }
      const { head, truncated } = textHead(raw);
      if (isHeic(DOC_ENTRY, head)) {
        throw new ApiError("unsupported_format", HEIC_MESSAGE, {
          path: DOC_ENTRY,
          reason: "heic",
        });
      }
      const refusal = checkEntry(DOC_ENTRY, "markdown", head, truncated);
      if (refusal) {
        throw new ApiError("binary_entry", refusal.message, {
          path: DOC_ENTRY,
          reason: refusal.reason,
        });
      }
      const { frontmatter } = extractFrontmatter(raw);
      if (frontmatter !== null && !isAllowedFrontmatter(frontmatter)) {
        throw new ApiError(
          "bad_request",
          "YAML frontmatter exceeds limit or contains invalid characters.",
          { path: "content", reason: "frontmatter_too_large" },
        );
      }
      let nextMd = raw;
      if (opts.imagesOn) {
        const hasDataUri = extractMarkdownImageSources(raw).some((src) =>
          RASTER_DATA_IMAGE_URL_RE.test(src),
        );
        if (hasDataUri) {
          const ingested = await ingestMarkdownImagesForDoc(
            env,
            artifactId,
            raw,
            { entryPath: DOC_ENTRY, maxImages: MAX_IMPORT_DOC_IMAGES },
          );
          writtenImageKeys.push(...ingested.writtenKeys);
          nextMd = ingested.markdown;
        }
      }
      mode = "content";
      markdown = nextMd;
    }

    const r = await room.applyPublishRevision({
      mode,
      ...(edits !== undefined ? { edits } : {}),
      ...(markdown !== undefined ? { markdown } : {}),
      ...(input.expectedVersion !== undefined
        ? { expectedVersion: input.expectedVersion }
        : {}),
      message: input.message ?? null,
      by,
      flagUser,
    });

    if (!r.ok) {
      if (writtenImageKeys.length > 0) {
        await env.FILES.delete(writtenImageKeys).catch(() => {});
      }
      const err = r.error;
      if (err.code === "version_conflict") {
        throw new ApiError("version_conflict", err.message, {
          currentVersion: err.currentVersion,
        });
      }
      if (err.code === "edit_failed") {
        throw new ApiError("edit_failed", err.message, {
          index: err.index,
          reason: err.reason,
          count: err.count,
        });
      }
      if (err.code === "doc_too_large") {
        throw new ApiError("too_large", err.message, {
          path: "content",
          reason: "doc_too_large",
          limitBytes: err.limitBytes,
          sizeBytes: err.sizeBytes,
        });
      }
      if (err.code === "rate_limited") {
        throw new ApiError("rate_limited", err.message);
      }
      if (err.code === "feature_disabled") {
        throw new ApiError("forbidden", err.message);
      }
      if (err.code === "doc_unreadable") {
        throw new ApiError("conflict", err.message, {
          path: "doc",
          reason: "doc_unreadable",
          ...(err.diagnostic ? { diagnostic: err.diagnostic } : {}),
        });
      }
      throw new ApiError("conflict", err.message, { reason: err.code });
    }

    if (uploadIdsToConsume.length > 0) {
      await env.DB.prepare(
        "update uploads set consumed = 1 where id in (select value from json_each(?)) and consumed = 0",
      )
        .bind(JSON.stringify(uploadIdsToConsume))
        .run()
        .catch(() => {});
    }

    // Apply optional metadata updates (title, description, visibility, comments)
    // when supplied alongside content/edits, keeping owner-only checks via patch().
    const hasMeta =
      input.title !== undefined ||
      input.description !== undefined ||
      input.visibility !== undefined ||
      input.comments !== undefined;
    if (hasMeta) {
      const { patch } = await import("../services/artifacts.js");
      await patch(
        env,
        user,
        artifactId,
        {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.description !== undefined
            ? { description: input.description }
            : {}),
          ...(input.visibility !== undefined
            ? { visibility: input.visibility }
            : {}),
          ...(input.comments !== undefined ? { comments: input.comments } : {}),
        },
        opts.ctx,
      );
    }

    const title = input.title ?? opts.prevTitle;
    return {
      id: artifactId,
      version: r.version,
      url: appOrigin(env) + viewerPath(artifactId),
      ...(title ? { title } : {}),
    };
  } catch (err) {
    if (writtenImageKeys.length > 0) {
      await env.FILES.delete(writtenImageKeys).catch(() => {});
    }
    throw err;
  }
}
