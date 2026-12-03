import {
  bytesHead,
  checkEntry,
  contentTypeFor,
  DesignImagePathSchema,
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
  type PublishInput,
  SNIFF_BYTES,
  textHead,
  UNSUPPORTED_FORMAT_MESSAGE,
} from "@oa/shared";
import { putIdempotent } from "../db/retry.js";
import type { Env } from "../env.js";
import { ApiError } from "../http/errors.js";
import { logWarn } from "../log.js";
import { decodeBase64 } from "../util/base64.js";
import { isWellFormed, utf8Encoder, utf8Length } from "../util/text.js";
import { checkDesignImageSize, validateDesignImage } from "./design-image.js";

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

/** SHA-256 hex of an inline file's bytes. */
async function digestOf(s: InlineSource): Promise<string> {
  const bytes = "text" in s ? utf8Encoder.encode(s.text) : s.bytes;
  const h = new Uint8Array(
    await crypto.subtle.digest("SHA-256", bytes as BufferSource),
  );
  return Array.from(h, (b) => b.toString(16).padStart(2, "0")).join("");
}
/**
 * Inline files are sized once, here, so their size is exact before any write.
 * Well-formed text stays a string (R2 encodes it natively; `size` is its UTF-8
 * length): no 2× copy of the content in an encoded buffer per publish.
 */
type InlineSource = { bytes: Uint8Array } | { text: string; size: number };
export type PlannedSource =
  | { bytes: Uint8Array }
  | { text: string; size: number }
  | { uploadId: string }
  /** A file of the current version, reused as is (edits, #1540): same R2 object, nothing written. */
  | { keep: ManifestEntry };
export type Plan = {
  files: Array<{ path: string; source: PlannedSource }>;
  entry: string;
  format: Format;
  language: string | null;
  /**
   * No `format` and the entry's name implies none: the bytes decide. Text is
   * `code` (language "text"); anything else is unsupported_format. An
   * uploaded entry is checked in materialize.
   */
  byBytes?: true;
};

/** What each bad_request reason says to do next (#1540); others fall back to a generic fix. */
const REASON_TEXT: Record<string, string> = {
  invalid_upload:
    "This upload was already used or has expired. Create a new one with create_upload.",
  upload_incomplete:
    "The bytes for this upload have not arrived. PUT the file to the upload url, then publish again.",
  reserved_name:
    "That file name is reserved. Rename the file and publish again.",
  duplicate: "Two files have the same path. Give each file its own path.",
  case_collision:
    "Two paths differ only by letter case. Rename one so they differ by more than case.",
  empty: "No files were given. Pass at least one file in files.",
  invalid_base64:
    "The base64 is not valid. Re-encode the file as standard base64 and publish again.",
  not_reserved:
    "No artifact you can publish to has this id, and it was not reserved for you. Leave id out to create a new artifact, or call create_upload without artifactId to reserve one.",
};
const bad = (path: string, reason: string, message?: string) =>
  new ApiError(
    "bad_request",
    message ??
      REASON_TEXT[reason] ??
      `Invalid file "${path}" (${reason}). Fix that file and publish again.`,
    {
      path,
      reason,
    },
  );
const tooLarge = (path: string, limit: number) =>
  new ApiError(
    "too_large",
    `"${path}" exceeds the ${limit}-byte limit. Split it, or publish a smaller file.`,
    {
      path,
      reason: "too_large",
    },
  );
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
  if (r.path === "__view") throw bad(p, "reserved_name");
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
): Plan {
  return planInlineFiles(
    { entry, files, format: "design" },
    DESIGN_RENDER_BYTES - retainedRenderBytes,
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
  const { content, files } = input as { content?: unknown; files?: unknown };

  if (content !== undefined) {
    if (typeof content !== "string") throw bad("content", "invalid");
    if (files !== undefined)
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

const inlineSize = (
  s: { bytes: Uint8Array } | { text: string; size: number },
) => ("text" in s ? s.size : s.bytes.length);

type UploadRow = {
  id: string;
  artifact_id: string;
  user_id: string;
  r2_key: string;
  size: number;
  content_type: string;
  path: string;
  consumed: number;
  received_at: number | null;
  digest: string | null;
  expected_sha256: string | null;
};

/**
 * An uploaded entry's first SNIFF_BYTES (one R2 range read, the entry only)
 * against the plan's format: 400 binary_entry (unsupported_format when the
 * format came from the bytes). Runs before anything is written or consumed.
 */
async function checkUploadedEntry(
  env: Env,
  plan: Plan,
  rows: Map<string, UploadRow>,
): Promise<void> {
  const f = plan.files.find((x) => x.path === plan.entry);
  if (!f || !("uploadId" in f.source)) return;
  const row = rows.get(f.source.uploadId) as UploadRow;
  const obj = await env.FILES.get(row.r2_key, {
    range: { offset: 0, length: SNIFF_BYTES },
  });
  if (!obj) throw bad(f.path, "upload_incomplete");
  const head = new Uint8Array(await obj.arrayBuffer());
  if (isHeic(f.path, head)) throw heic(f.path);
  const r = checkEntry(
    f.path,
    plan.format,
    head,
    row.size > head.length,
    row.content_type,
  );
  if (r) throw plan.byBytes ? noViewer(f.path) : refuse(f.path, r);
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
  o: { digest?: boolean } = {},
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
      row.path !== f.path
    )
      throw bad(f.path, "invalid_upload");
    // null = never PUT; -1 = PUT in flight
    if (row.received_at === null || row.received_at <= 0)
      throw bad(f.path, "upload_incomplete");
    total += row.size;
  }
  if (total > LIMITS.publishBytes) throw tooLarge("files", LIMITS.publishBytes);
  if (plan.format !== "design") await checkUploadedEntry(env, plan, rows);

  if (plan.format === "design") {
    // This is a logical publish bound, not a physical storage reservation.
    if (!Number.isSafeInteger(total) || total < 0)
      throw bad("files", "invalid_upload");
    for (const { path, source } of plan.files) {
      if (!("uploadId" in source)) continue;
      const row = rows.get(source.uploadId) as UploadRow;
      const hash = path.slice("design/assets/".length, path.lastIndexOf("."));
      if (
        !DesignImagePathSchema.safeParse(path).success ||
        row.digest !== hash ||
        row.expected_sha256 !== hash ||
        row.content_type !== contentTypeFor(path) ||
        !Number.isSafeInteger(row.size) ||
        row.size <= 0
      )
        throw new ApiError(
          "bad_request",
          "The Design image upload must match its path, MIME type and SHA-256.",
          { path },
        );
      checkDesignImageSize(row.size, path);
    }

    const written: string[] = [];
    const manifest: ManifestEntry[] = [];
    try {
      // One image capture at a time, held only through verification and PUT.
      // The signed raw-upload target is never retained in a native manifest.
      for (const { path, source } of plan.files) {
        if ("keep" in source) {
          manifest.push(source.keep);
          continue;
        }
        if ("uploadId" in source) {
          const row = rows.get(source.uploadId) as UploadRow;
          const object = await env.FILES.get(row.r2_key);
          if (!object) throw bad(path, "upload_incomplete");
          if (
            !Number.isSafeInteger(object.size) ||
            object.size <= 0 ||
            object.size > LIMITS.fileBytes ||
            object.size !== row.size ||
            object.httpMetadata?.contentType !== row.content_type
          ) {
            await object.body.cancel().catch(() => {});
            throw bad(path, "upload_incomplete");
          }
          let reader: ReadableStreamDefaultReader<Uint8Array>;
          try {
            reader = object.body.getReader();
          } catch (error) {
            await object.body.cancel().catch(() => {});
            throw error;
          }
          let capture: Uint8Array<ArrayBuffer> | null = null;
          try {
            // Both row and advertised size were bounded before allocation.
            capture = new Uint8Array(row.size);
            let read = 0;
            for (;;) {
              const item = await reader.read();
              if (item.done) break;
              const next = read + item.value.byteLength;
              if (
                next > row.size ||
                next > object.size ||
                next > LIMITS.fileBytes
              )
                throw bad(path, "upload_incomplete");
              capture.set(item.value, read);
              read = next;
            }
            if (read !== row.size || read !== object.size)
              throw bad(path, "upload_incomplete");
            const digest = await digestOf({ bytes: capture });
            if (digest !== row.digest || digest !== row.expected_sha256)
              throw bad(path, "invalid_upload");
            await validateDesignImage(capture, read, row.content_type, path);
            const key = `files/${artifactId}/${newId()}`;
            written.push(key);
            // Exclusive fresh-key ownership is required by putIdempotent's
            // same-bytes retry/size-only recovery contract. No signed URL names it.
            await putIdempotent(env.FILES, key, capture, {
              httpMetadata: { contentType: row.content_type },
            });
            manifest.push({
              path,
              key,
              size: read,
              contentType: row.content_type,
              digest,
            });
          } catch (error) {
            await reader.cancel().catch(() => {});
            throw error;
          } finally {
            capture = null;
            reader.releaseLock();
          }
          continue;
        }
        const key = `files/${artifactId}/${newId()}`;
        const contentType = contentTypeFor(path);
        written.push(key);
        await putIdempotent(
          env.FILES,
          key,
          "text" in source ? source.text : source.bytes,
          { httpMetadata: { contentType } },
        );
        manifest.push({
          path,
          key,
          size: inlineSize(source),
          contentType,
          ...(o.digest ? { digest: await digestOf(source) } : {}),
        });
      }
    } catch (error) {
      // No D1 allocation has been submitted by materialize: only our fresh
      // attempt keys can be cleaned. Unknown post-submit outcomes are the
      // native publisher/copy owner's responsibility; no orphan GC is implied.
      if (written.length)
        await env.FILES.delete(written).catch((cleanupError) =>
          logWarn("design_materialize_cleanup_failed", cleanupError),
        );
      throw error;
    }
    return { manifest, written, uploadIds: ids };
  }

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
        contentType: row.content_type,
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
