import {
  bytesHead,
  checkEntry,
  contentTypeFor,
  type EntryRefusal,
  type Format,
  findCaseCollision,
  HEIC_MESSAGE,
  INLINE_TOO_LARGE_MESSAGE,
  inferFormat,
  inferLanguage,
  isHeic,
  LIMITS,
  newId,
  normalizePath,
  type PresenterNotes,
  type PublishInput,
  SLIDES_MANIFEST_PATH,
  type SlidesManifest,
  SNIFF_BYTES,
  textHead,
  UNSUPPORTED_FORMAT_MESSAGE,
} from "@oa/shared";
import { putIdempotent } from "../db/retry.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { decodeBase64 } from "../util/base64.js";
import { isWellFormed, utf8Encoder, utf8Length } from "../util/text.js";
import {
  badFile as bad,
  digestOf,
  type InlineSource,
  fileTooLarge as tooLarge,
} from "./publish-file.js";
import {
  checkSlidesManifestSize,
  consumeSlidesManifest,
  parseSlidesManifest,
} from "./slides.js";

/** One file of a version, as stored in versions.manifest (JSON). */
export type ManifestEntry = {
  path: string;
  key: string;
  size: number;
  contentType: string;
  /**
   * The SHA-256 (hex) of an inline file's bytes. The free storage cap counts
   * distinct content by it (billing/caps.ts); entries without one (uploads,
   * rows before it) count by key. VersionInfo.contentHash reads it (#1490).
   */
  digest?: string;
};

export type PlannedSource =
  | InlineSource
  | { uploadId: string }
  /** A file of the current version, reused as is (edits, #1540): same R2 object, nothing written. */
  | { keep: ManifestEntry };
export type Plan = {
  files: Array<{ path: string; source: PlannedSource }>;
  entry: string;
  format: Format;
  language: string | null;
  /**
   * Neither the caller nor the entry name specifies a format. Text defaults
   * to code until an existing artifact can supply its text format. Other
   * bytes are unsupported_format, including uploads checked in materialize.
   */
  byBytes?: true;
};

/** Inline bytes over LIMITS.inlineBytes: 413 with the create_upload hint (C3). */
const inlineTooLarge = (path: string) =>
  new ApiError("too_large", INLINE_TOO_LARGE_MESSAGE, {
    path,
    reason: "too_large",
  });
/** No `format`, the entry's name implies none and its bytes aren't text: 400 unsupported_format. */
const noViewer = (path: string) =>
  new ApiError("unsupported_format", UNSUPPORTED_FORMAT_MESSAGE, {
    path,
    reason: "no_viewer",
  });

/** A HEIC/HEIF entry, by name or bytes, whatever the format: 400 unsupported_format. */
const heic = (path: string) =>
  new ApiError("unsupported_format", HEIC_MESSAGE, { path, reason: "heic" });

/** The entry's content doesn't fit its format: 400 binary_entry. */
const refuse = (path: string, r: EntryRefusal) =>
  new ApiError("binary_entry", r.message, { path, reason: r.reason });

/**
 * Checks an inline entry's first SNIFF_BYTES against its format. With
 * `byBytes` (format inferred from the bytes as code), a refusal is
 * unsupported_format rather than binary_entry.
 */
function checkInline(
  path: string,
  format: Format,
  s: InlineSource,
  byBytes: boolean,
): void {
  const { head, truncated } =
    "text" in s ? textHead(s.text) : bytesHead(s.bytes);
  if (isHeic(path, head)) throw heic(path);
  const r = checkEntry(path, format, head, truncated);
  if (r) throw byBytes ? noViewer(path) : refuse(path, r);
}

function norm(p: unknown): string {
  if (typeof p !== "string") throw bad(String(p), "invalid");
  const r = normalizePath(p);
  if (!r.ok) throw bad(p, r.error);
  // The content host answers `{prefix}__view` itself; a root file there is unreachable.
  // Reserved JS prototype keys are also refused after normalization (e.g. ./constructor).
  if (r.path === "__view" || RESERVED_KEYS.has(r.path))
    throw bad(p, "reserved_name");
  return r.path;
}

/** Max inline files per publish (keeps R2 puts + D1 calls under 1000 subrequests). */
export const MAX_INLINE_FILES = 900;
/** File keys that would collide with Object.prototype members. */
export const RESERVED_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

// language (as given, or as inferLanguage returns it) → file extension
const EXT_GROUPS: Record<string, string[]> = {
  py: ["python", "py", "python3"],
  ts: ["typescript", "ts"],
  tsx: ["tsx"],
  js: ["javascript", "js", "node"],
  jsx: ["jsx"],
  rs: ["rust", "rs"],
  go: ["go", "golang"],
  rb: ["ruby", "rb"],
  sh: ["shell", "bash", "sh", "zsh"],
  yml: ["yaml", "yml"],
  md: ["markdown", "md"],
  mdx: ["mdx"],
  json: ["json", "jsonc"],
  html: ["html"],
  css: ["css"],
  scss: ["scss"],
  sql: ["sql"],
  c: ["c"],
  cpp: ["cpp", "c++"],
  cs: ["csharp", "c#", "cs"],
  java: ["java"],
  kt: ["kotlin", "kt"],
  swift: ["swift"],
  php: ["php"],
  lua: ["lua"],
  r: ["r"],
  dart: ["dart"],
  scala: ["scala"],
  hs: ["haskell", "hs"],
  pl: ["perl", "pl"],
  ex: ["elixir", "ex"],
  zig: ["zig"],
  toml: ["toml"],
  xml: ["xml"],
  vue: ["vue"],
  svelte: ["svelte"],
  graphql: ["graphql"],
  tf: ["hcl", "terraform", "tf"],
  diff: ["diff", "patch"],
};
const EXT = new Map(
  Object.entries(EXT_GROUPS).flatMap(([ext, names]) =>
    names.map((n) => [n, ext] as const),
  ),
);
function defaultEntry(format: Format, language: string | null): string {
  if (format === "html") return "index.html";
  if (format === "markdown") return "README.md";
  if (format === "pdf") return "document.pdf";
  // Inline `content` is text: of the image types, only SVG.
  if (format === "image") return "image.svg";
  return `main.${EXT.get((language ?? "").toLowerCase()) ?? "txt"}`;
}

/**
 * Validates and plans a publish. Defensive (the input may not have passed
 * PublishInputSchema): every error is an ApiError with details {path, reason};
 * inline bytes (UTF-8 text, decoded base64) total ≤ LIMITS.inlineBytes (413).
 */
export type PublishPlanInput = Omit<PublishInput, "format"> & {
  format?: Format;
};

export function planFiles(input: PublishPlanInput): Plan {
  return planInlineFiles(input, LIMITS.inlineBytes, inlineTooLarge);
}

// Server-rendered Design files can repeat escaped text in the canvas and
// individual artboards. This budget never applies to caller-supplied files.
const DESIGN_RENDER_BYTES = 256 * 1024;
export function planDesignFiles(
  entry: string,
  files: Record<string, string>,
  retainedRenderBytes = 0,
  /** HTML Artboard bytes in the source: stored in the source and again as served files (#4246). */
  htmlBytes = 0,
  /** Content-addressed HTML files written with this plan, bounded by the HTML caps instead of the render budget. */
  blobBytes = 0,
): Plan {
  return planInlineFiles(
    { entry, files, format: "design" },
    DESIGN_RENDER_BYTES - retainedRenderBytes + 3 * htmlBytes + blobBytes,
    (path) =>
      new ApiError("too_large", "Rendered Design exceeds 256 KiB.", {
        path,
        reason: "design_render_too_large",
      }),
  );
}

function planInlineFiles(
  input: PublishPlanInput,
  budget: number,
  tooLarge: (path: string) => ApiError,
): Plan {
  const take = (path: string, size: number) => {
    if (size > budget) throw tooLarge(path);
    budget -= size;
  };
  /** Text as TextEncoder would store it: lone surrogates become U+FFFD bytes. */
  const textSource = (path: string, v: string): InlineSource => {
    if (!isWellFormed(v)) {
      const bytes = utf8Encoder.encode(v);
      take(path, bytes.length);
      return { bytes };
    }
    const size = utf8Length(v);
    take(path, size);
    return { text: v, size };
  };
  const {
    content,
    files: rawFiles,
    fileEntries,
    uploadId,
  } = input as {
    content?: unknown;
    files?: unknown;
    fileEntries?: unknown;
    uploadId?: unknown;
  };
  let files = rawFiles;
  if (fileEntries !== undefined) {
    if (content !== undefined || files !== undefined || uploadId !== undefined)
      throw bad(
        "fileEntries",
        "content_and_files",
        "Pass only one of content, files, fileEntries, or uploadId.",
      );
    if (!Array.isArray(fileEntries))
      throw bad("fileEntries", "invalid", "fileEntries must be an array.");
    if (fileEntries.length === 0) throw bad("fileEntries", "empty");
    if (fileEntries.length > LIMITS.filesPerVersion)
      throw bad(
        "fileEntries",
        "too_many_files",
        `fileEntries exceeds ${LIMITS.filesPerVersion} entries. Publish fewer files, or bundle some into one.`,
      );
    const converted = Object.create(null) as Record<string, unknown>;
    const seenRaw = new Set<string>();
    for (const item of fileEntries) {
      if (!item || typeof item !== "object" || Array.isArray(item))
        throw bad("fileEntries", "invalid");
      const entry = item as Record<string, unknown>;
      const path = entry.path;
      if (typeof path !== "string" || path.length === 0)
        throw bad("fileEntries", "invalid");
      if (RESERVED_KEYS.has(path)) throw bad(path, "reserved_name");
      const hasText = entry.content !== undefined;
      const hasB64 = entry.base64 !== undefined;
      const hasUp = entry.uploadId !== undefined;
      const count = (hasText ? 1 : 0) + (hasB64 ? 1 : 0) + (hasUp ? 1 : 0);
      if (count !== 1) throw bad(path, "invalid");
      if (seenRaw.has(path)) throw bad(path, "duplicate");
      seenRaw.add(path);
      if (hasText) converted[path] = entry.content;
      else if (hasB64) converted[path] = { base64: entry.base64 };
      else converted[path] = { uploadId: entry.uploadId };
    }
    files = converted;
  }

  if (input.format === "slides") {
    if (content !== undefined || input.entry === undefined)
      throw bad(
        "entry",
        "slides_entry_required",
        "Slides require files and an explicit .html entry. Include slides.json and all deck assets in files.",
      );
    if (
      !files ||
      typeof files !== "object" ||
      !Object.hasOwn(files, SLIDES_MANIFEST_PATH)
    )
      throw bad(
        SLIDES_MANIFEST_PATH,
        "missing_slides_manifest",
        "Include slides.json at the bundle root with the deck’s slide text and relative assets.",
      );
  }

  if (content !== undefined) {
    if (typeof content !== "string") throw bad("content", "invalid");
    if (files !== undefined || uploadId !== undefined)
      throw bad(
        "files",
        "content_and_files",
        "Pass either content or files, not both.",
      );
    const entryIn = input.entry === undefined ? undefined : norm(input.entry);
    if (!input.format && entryIn === undefined)
      throw bad(
        "format",
        "missing",
        "content requires format or entry. Add format (html, markdown, code), or use files with entry.",
      );
    const inferred = input.format ?? inferFormat(entryIn as string);
    const byBytes = !inferred;
    const format = inferred ?? "code";
    // inferLanguage is "text" for a name that implies no format.
    const language =
      input.language ??
      (format === "code" ? (entryIn ? inferLanguage(entryIn) : "text") : null);
    const entry = entryIn ?? defaultEntry(format, language);
    // UTF-8 is ≥ 1 byte per UTF-16 unit: reject before encoding when obviously too big.
    if (content.length > budget) throw tooLarge(entry);
    const source = textSource(entry, content);
    checkInline(entry, format, source, byBytes);
    return {
      files: [{ path: entry, source }],
      entry,
      format,
      language,
      ...(byBytes ? { byBytes: true as const } : {}),
    };
  }

  if (files === null || typeof files !== "object" || Array.isArray(files))
    throw bad(
      "files",
      "invalid",
      "Provide content or files. Pass content with format, or files with entry.",
    );
  const record = files as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length === 0) throw bad("files", "empty");
  if (keys.length > LIMITS.filesPerVersion)
    throw bad(
      "files",
      "too_many_files",
      `files exceeds ${LIMITS.filesPerVersion} entries. Publish fewer files, or bundle some into one.`,
    );
  const byPath = new Map<string, string>(); // normalized → original key
  for (const key of keys) {
    if (RESERVED_KEYS.has(key)) throw bad(key, "reserved_name");
    if (input.format === "slides" && /^[a-z][a-z\d+.-]*:/i.test(key))
      throw bad(
        key,
        "absolute",
        "Use a relative bundle path for each Slides file.",
      );
    const p = norm(key);
    if (byPath.has(p)) throw bad(key, "duplicate");
    byPath.set(p, key);
  }
  const pair = findCaseCollision([...byPath.keys()]);
  if (pair) throw bad(byPath.get(pair[1]) ?? pair[1], "case_collision");

  let entry: string;
  if (input.entry !== undefined) {
    entry = norm(input.entry);
    if (!byPath.has(entry))
      throw bad(
        input.entry,
        "missing_entry",
        `entry "${input.entry}" is not in files. Set entry to one of the paths in files.`,
      );
  } else {
    entry = byPath.has("index.html")
      ? "index.html"
      : byPath.has("README.md")
        ? "README.md"
        : (byPath.keys().next().value as string);
  }

  let inline = 0;
  for (const key of keys) {
    const v = record[key];
    if (typeof v === "string" || (v && typeof v === "object" && "base64" in v))
      if (++inline > MAX_INLINE_FILES)
        throw new ApiError(
          "too_large",
          `Too many inline files (over ${MAX_INLINE_FILES}). Send the extra files through create_upload and pass their uploadId.`,
          { path: "files", reason: "too_many_inline_files" },
        );
  }
  const out: Plan["files"] = [];
  for (const [path, key] of byPath) {
    const v = record[key];
    if (typeof v === "string") {
      if (v.length > budget) throw tooLarge(key);
      out.push({ path, source: textSource(key, v) });
    } else if (v && typeof v === "object" && "base64" in v) {
      const b64 = (v as { base64: unknown }).base64;
      if (typeof b64 !== "string") throw bad(key, "invalid_base64");
      if (b64.length > Math.ceil((budget * 4) / 3) + 3) throw tooLarge(key);
      const bytes = decodeBase64(b64);
      if (!bytes) throw bad(key, "invalid_base64");
      take(key, bytes.length);
      out.push({ path, source: { bytes } });
    } else if (
      v &&
      typeof v === "object" &&
      typeof (v as { uploadId?: unknown }).uploadId === "string"
    ) {
      out.push({
        path,
        source: { uploadId: (v as { uploadId: string }).uploadId },
      });
    } else throw bad(key, "invalid");
  }
  // By name now; by bytes in checkInline or, for an upload, materialize.
  if (isHeic(entry)) throw heic(entry);
  const inferred = input.format ?? inferFormat(entry);
  const byBytes = !inferred;
  const format = inferred ?? "code";
  if (format === "image" && out.length > 1)
    throw bad(
      "files",
      "image_single_file",
      "An image artifact has one file, the image. Publish it alone, or publish an HTML page that shows it.",
    );
  const head = out.find((f) => f.path === entry)?.source;
  // An uploaded entry is checked in materialize (one R2 range read).
  if (head && !("uploadId" in head) && !("keep" in head))
    checkInline(entry, format, head, byBytes);
  const language =
    input.language ?? (format === "code" ? inferLanguage(entry) : null);
  return {
    files: out,
    entry,
    format,
    language,
    ...(byBytes ? { byBytes: true as const } : {}),
  };
}

/** The largest entry file an edits publish reads (as get_artifact's inline text). */
export const EDIT_MAX_BYTES = 1024 * 1024;

const editsRefused = (reason: string, message: string) =>
  new ApiError("bad_request", message, { path: "edits", reason });

/** How many times `needle` occurs in `text`, overlapping matches included. */
function occurrences(text: string, needle: string): number {
  let n = 0;
  for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1))
    n++;
  return n;
}

/**
 * Plans a publish with `edits` (#1540) from the version they apply to: the
 * entry file, read and edited, and every other file kept as is. Text formats
 * only. Each `old` must occur exactly once in the text as it stands at that
 * step, else 400 edit_failed (details { index, reason, count }); nothing has
 * been written by then.
 */
export async function planEdits(
  env: Env,
  edits: ReadonlyArray<{ old: string; new: string }>,
  cur: {
    entry: string;
    manifest: string;
    language: string | null;
    format: Format;
  },
): Promise<Plan> {
  const format = cur.format;
  if (format !== "html" && format !== "markdown" && format !== "code")
    throw editsRefused(
      "unsupported_format",
      `Edits work on html, markdown and code artifacts; this one is ${format}. Publish the whole file instead.`,
    );
  let payload = 0;
  for (const e of edits) payload += utf8Length(e.old) + utf8Length(e.new);
  if (payload > LIMITS.inlineBytes)
    throw new ApiError("too_large", INLINE_TOO_LARGE_MESSAGE, {
      path: "edits",
      reason: "too_large",
    });
  const entries = JSON.parse(cur.manifest) as ManifestEntry[];
  const entryFile = entries.find((m) => m.path === cur.entry);
  if (!entryFile)
    throw new ApiError(
      "internal",
      "The entry file is missing. Publish the whole artifact again with content or files.",
    );
  if (entryFile.size > EDIT_MAX_BYTES)
    throw editsRefused(
      "too_large",
      `The entry file is over ${EDIT_MAX_BYTES} bytes, too large for edits. Publish the whole file instead.`,
    );
  const obj = await env.FILES.get(entryFile.key);
  if (!obj)
    throw new ApiError(
      "internal",
      "The entry file is missing. Publish the whole artifact again with content or files.",
    );
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      await obj.arrayBuffer(),
    );
  } catch {
    throw editsRefused(
      "not_text",
      "The entry file is not valid UTF-8 text. Publish the whole file instead.",
    );
  }
  for (const [index, e] of edits.entries()) {
    const count = occurrences(text, e.old);
    if (count !== 1)
      throw new ApiError(
        "edit_failed",
        `edits[${index}] was not applied and nothing was published: its old text was ${
          count === 0 ? "not found" : `found ${count} times`
        }. Read the current text with get_artifact and copy old exactly${
          count === 0 ? "" : ", with enough around it to match once"
        }.`,
        { index, reason: count === 0 ? "not_found" : "ambiguous", count },
      );
    // A replacer function: `new` is literal ($& and $1 mean nothing here).
    text = text.replace(e.old, () => e.new);
  }
  const wellFormed = isWellFormed(text);
  const bytes = wellFormed ? null : utf8Encoder.encode(text);
  const size = bytes ? bytes.length : utf8Length(text);
  if (size > LIMITS.fileBytes) throw tooLarge(cur.entry, LIMITS.fileBytes);
  const source: InlineSource = bytes ? { bytes } : { text, size };
  checkInline(cur.entry, format, source, false);
  return {
    files: entries.map((m) =>
      m.path === cur.entry
        ? { path: m.path, source }
        : { path: m.path, source: { keep: m } },
    ),
    entry: cur.entry,
    format,
    language: cur.language,
  };
}

const inlineSize = (s: InlineSource) => ("text" in s ? s.size : s.bytes.length);

type UploadRow = {
  id: string;
  artifact_id: string;
  user_id: string;
  r2_key: string;
  size: number;
  content_type: string;
  path: string;
  consumed: number;
  created_at: number;
  received_at: number | null;
  digest: string | null;
  expected_sha256: string | null;
};

/**
 * Validate stored publish inputs after materialize checked every upload's
 * artifact, owner, path and completion. Entry sniffing reads only SNIFF_BYTES;
 * a Slides manifest is read in full within its separate 64 KiB bound. Kept
 * files originate in the current version's authorized edit plan, never raw
 * client keys. Runs before anything is written or consumed.
 */
async function checkUploadedEntry(
  env: Env,
  plan: Plan,
  rows: Map<string, UploadRow>,
): Promise<SlidesManifest | undefined> {
  const f = plan.files.find((x) => x.path === plan.entry);
  const row = f && "uploadId" in f.source ? rows.get(f.source.uploadId) : null;
  const source =
    plan.format === "slides"
      ? plan.files.find((file) => file.path === SLIDES_MANIFEST_PATH)?.source
      : undefined;
  let manifest: SlidesManifest | undefined;
  if (source && !("uploadId" in source) && !("keep" in source)) {
    checkSlidesManifestSize(inlineSize(source));
    manifest = parseSlidesManifest(
      "text" in source ? source.text : source.bytes,
    );
  }
  const stored =
    source && "uploadId" in source
      ? rows.get(source.uploadId)
      : source && "keep" in source
        ? source.keep
        : null;
  const inputs = [
    ...(row && f
      ? [
          {
            path: f.path,
            key: row.r2_key,
            size: row.size,
            contentType: row.content_type,
            entry: true,
          },
        ]
      : []),
    ...(stored
      ? [
          {
            path: SLIDES_MANIFEST_PATH,
            key: "r2_key" in stored ? stored.r2_key : stored.key,
            size: stored.size,
            contentType: "application/json",
            entry: false,
          },
        ]
      : []),
  ];
  for (const input of inputs) {
    if (!input.entry) checkSlidesManifestSize(input.size);
    const obj = await env.FILES.get(
      input.key,
      input.entry ? { range: { offset: 0, length: SNIFF_BYTES } } : undefined,
    );
    if (!obj) throw bad(input.path, "upload_incomplete");
    if (!input.entry) {
      manifest = await consumeSlidesManifest(obj);
      continue;
    }
    const head = new Uint8Array(await obj.arrayBuffer());
    if (isHeic(input.path, head)) throw heic(input.path);
    const r = checkEntry(
      input.path,
      plan.format,
      head,
      input.size > head.length,
      input.contentType,
    );
    if (r) throw plan.byBytes ? noViewer(input.path) : refuse(input.path, r);
  }
  return manifest;
}

/**
 * Resolves uploads (must belong to (artifactId, userId), be unconsumed, match the
 * path and be fully PUT, i.e. received_at set; no R2 head), checks the publish total ≤ LIMITS.publishBytes, then
 * writes inline files to R2. Nothing is written unless all checks pass.
 * `written` lists the new keys (for cleanup); `uploadIds` must be marked consumed.
 */
export async function materialize(
  env: Env,
  artifactId: string,
  userId: string,
  plan: Plan,
  /** Record each inline file's digest (hosted: the free storage cap). */
  o: { digest?: boolean; presenterNotes?: PresenterNotes; now?: number } = {},
): Promise<{
  manifest: ManifestEntry[];
  written: string[];
  uploadIds: string[];
}> {
  const ids = plan.files.flatMap((f) =>
    "uploadId" in f.source ? [f.source.uploadId] : [],
  );
  const rows = new Map<string, UploadRow>();
  if (ids.length) {
    const r = await env.DB.prepare(
      "select * from uploads where id in (select value from json_each(?))",
    )
      .bind(JSON.stringify(ids))
      .all<UploadRow>();
    for (const row of r.results) rows.set(row.id, row);
  }
  const cutoff = (o.now ?? Date.now()) - LIMITS.uploadTtlHours * 3600 * 1000;
  let total = 0;
  for (const f of plan.files) {
    if ("keep" in f.source) {
      total += f.source.keep.size;
      continue;
    }
    if (!("uploadId" in f.source)) {
      total += inlineSize(f.source);
      continue;
    }
    const row = rows.get(f.source.uploadId);
    if (
      !row ||
      row.artifact_id !== artifactId ||
      row.user_id !== userId ||
      row.consumed !== 0 ||
      row.created_at < cutoff ||
      row.path !== f.path
    )
      throw bad(f.path, "invalid_upload");
    // null = never PUT; -1 = PUT in flight
    if (row.received_at === null || row.received_at <= 0)
      throw bad(f.path, "upload_incomplete");
    total += row.size;
  }
  if (total > LIMITS.publishBytes) throw tooLarge("files", LIMITS.publishBytes);
  if (plan.format === "design")
    throw new Error("native capture is module-private");
  const slidesManifest = await checkUploadedEntry(env, plan, rows);
  if (plan.format === "slides")
    checkSlidesBundle(plan, slidesManifest, o.presenterNotes);

  const written: string[] = [];
  const manifest: ManifestEntry[] = [];
  const puts: Promise<unknown>[] = [];
  for (const f of plan.files) {
    if ("keep" in f.source) {
      manifest.push(f.source.keep);
      continue;
    }
    if ("uploadId" in f.source) {
      const row = rows.get(f.source.uploadId) as UploadRow;
      manifest.push({
        path: f.path,
        key: row.r2_key,
        size: row.size,
        contentType:
          plan.format === "slides" &&
          (f.path === plan.entry || f.path === SLIDES_MANIFEST_PATH)
            ? contentTypeFor(f.path)
            : row.content_type,
        ...(row.digest ? { digest: row.digest } : {}),
      });
      continue;
    }
    const key = `files/${artifactId}/${newId()}`;
    const contentType = contentTypeFor(f.path);
    written.push(key);
    manifest.push({
      path: f.path,
      key,
      size: inlineSize(f.source),
      contentType,
      ...(o.digest ? { digest: await digestOf(f.source) } : {}),
    });
    puts.push(
      putIdempotent(
        env.FILES,
        key,
        "text" in f.source ? f.source.text : f.source.bytes,
        { httpMetadata: { contentType } },
      ),
    );
  }
  const res = await Promise.allSettled(puts);
  const failed = res.find((r) => r.status === "rejected");
  if (failed) {
    await env.FILES.delete(written).catch(() => {});
    throw (failed as PromiseRejectedResult).reason;
  }
  return { manifest, written, uploadIds: ids };
}

function checkSlidesBundle(
  plan: Plan,
  manifest: SlidesManifest | undefined,
  presenterNotes?: PresenterNotes,
): void {
  const files = new Map(plan.files.map((file) => [file.path, file.source]));
  if (!manifest)
    throw bad(
      SLIDES_MANIFEST_PATH,
      "missing_slides_manifest",
      "Include slides.json at the bundle root.",
    );
  for (const path of manifest.assets) {
    if (!files.has(path))
      throw bad(
        path,
        "missing_slides_asset",
        `slides.json lists "${path}", but files does not include it. Upload that asset or fix slides.json.`,
      );
  }
  if (presenterNotes) {
    const ids = new Set(manifest.slides.map((slide) => slide.id));
    for (const id of Object.keys(presenterNotes))
      if (!ids.has(id))
        throw bad(
          "presenterNotes",
          "unknown_slide",
          `Speaker note "${id}" has no matching slide ID in slides.json.`,
        );
  }
}
