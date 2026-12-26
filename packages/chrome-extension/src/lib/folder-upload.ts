import {
  MAX_FILE_BYTES,
  MAX_FOLDER_DEPTH,
  MAX_FOLDER_FILES,
  MAX_PUBLISH_BYTES,
} from "./constants.ts";
import { contentTypeForPath } from "./file-capture.ts";

export interface LocalFolderFile {
  path: string;
  bytes: Uint8Array;
  contentType: string;
}

export interface ValidatedFolderBundle {
  entry: string;
  format: "html" | "markdown" | "code";
  files: LocalFolderFile[];
  totalBytes: number;
  skippedEmptyFiles?: string[];
}

const IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db", ".git"]);
const RESERVED_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Validates a relative file path inside a local folder upload.
 * Strictly rejects:
 * - Empty paths or paths with null bytes / control characters
 * - Absolute paths (leading `/` or Windows drive letters like `C:`)
 * - Literal backslashes (`\`) — never silently normalized
 * - Path traversal or reserved segments (`.`, `..`, `__proto__`, `constructor`, `prototype`)
 * - Paths exceeding 512 characters
 */
export function validateRelativePath(raw: string): string {
  if (!raw || typeof raw !== "string") {
    throw new Error("File path must be a non-empty string.");
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control chars in paths
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new Error(`Invalid control character in path: ${raw}`);
  }
  if (/^[a-zA-Z]:/.test(raw)) {
    throw new Error(`Drive-prefixed paths are not allowed: ${raw}`);
  }
  if (raw.includes("\\")) {
    throw new Error(`Backslashes are not allowed in relative paths: ${raw}`);
  }
  if (raw.startsWith("/")) {
    throw new Error(`Absolute paths are not allowed: ${raw}`);
  }

  const segments = raw.split("/");

  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new Error(`Path traversal or empty segment not allowed: ${raw}`);
    }
    if (RESERVED_SEGMENTS.has(seg.toLowerCase())) {
      throw new Error(`Reserved path segment not allowed: ${raw}`);
    }
  }

  const joined = segments.join("/");
  if (joined.length > 512) {
    throw new Error(`Path exceeds 512 characters: ${joined.slice(0, 64)}...`);
  }

  return joined;
}

/**
 * Validates a collection of local folder files:
 * - Validates every path (no traversal, no backslashes, no case-insensitive collisions)
 * - Rejects 0-byte files BEFORE upload
 * - Enforces file-count cap (`MAX_FOLDER_FILES`)
 * - Enforces per-file size cap (`MAX_FILE_BYTES`, 25 MB)
 * - Enforces total publish size cap (`MAX_PUBLISH_BYTES`, 100 MB)
 * - Selects `index.html` as entry when present (multi-file HTML artifact)
 */
export function validateFolderFiles(
  rawFiles: LocalFolderFile[],
  limits: {
    maxFiles?: number;
    maxFileBytes?: number;
    maxTotalBytes?: number;
  } = {},
): ValidatedFolderBundle {
  const maxFiles = limits.maxFiles ?? MAX_FOLDER_FILES;
  const maxFileBytes = limits.maxFileBytes ?? MAX_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_PUBLISH_BYTES;

  if (rawFiles.length === 0) {
    throw new Error("Selected folder contains no publishable files.");
  }
  if (rawFiles.length > maxFiles) {
    throw new Error(
      `Folder contains ${rawFiles.length} files, exceeding the ${maxFiles}-file limit.`,
    );
  }

  const seenLower = new Set<string>();
  const validated: LocalFolderFile[] = [];
  let totalBytes = 0;

  for (const file of rawFiles) {
    const safePath = validateRelativePath(file.path);
    const lower = safePath.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`Duplicate or case-colliding file path: ${safePath}`);
    }
    seenLower.add(lower);

    if (file.bytes.byteLength === 0) {
      throw new Error(
        `File "${safePath}" is empty (0 bytes) and cannot be uploaded.`,
      );
    }

    if (file.bytes.byteLength > maxFileBytes) {
      const mb = (maxFileBytes / (1024 * 1024)).toFixed(0);
      throw new Error(
        `File "${safePath}" exceeds the ${mb} MB per-file limit (${file.bytes.byteLength} bytes).`,
      );
    }
    totalBytes += file.bytes.byteLength;
    if (totalBytes > maxTotalBytes) {
      const mb = (maxTotalBytes / (1024 * 1024)).toFixed(0);
      throw new Error(`Folder total size exceeds the ${mb} MB publish limit.`);
    }

    validated.push({
      path: safePath,
      bytes: file.bytes,
      contentType: file.contentType || contentTypeForPath(safePath),
    });
  }

  const hasIndexHtml = validated.some((f) => f.path === "index.html");
  if (!hasIndexHtml) {
    throw new Error(
      'Local folder must contain an "index.html" at its root to publish as a multi-file HTML artifact.',
    );
  }

  return {
    entry: "index.html",
    format: "html",
    files: validated,
    totalBytes,
  };
}

export interface FileHandleLike {
  readonly kind: "file";
  readonly name: string;
  getFile(): Promise<File>;
}

export interface DirectoryHandleLike {
  readonly kind: "directory";
  readonly name: string;
  entries(): AsyncIterableIterator<
    [string, FileHandleLike | DirectoryHandleLike]
  >;
}

/**
 * Recursively collects files from a `FileSystemDirectoryHandle` returned by
 * `window.showDirectoryPicker()`, enforcing max recursion depth, cycle detection,
 * 0-byte skipping, file-count, and size caps as it walks.
 */
export async function readDirectoryHandle(
  rootHandle: DirectoryHandleLike,
  limits: {
    maxFiles?: number;
    maxFileBytes?: number;
    maxTotalBytes?: number;
    maxDepth?: number;
  } = {},
): Promise<ValidatedFolderBundle> {
  const maxFiles = limits.maxFiles ?? MAX_FOLDER_FILES;
  const maxFileBytes = limits.maxFileBytes ?? MAX_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_PUBLISH_BYTES;
  const maxDepth = limits.maxDepth ?? MAX_FOLDER_DEPTH;

  const collected: LocalFolderFile[] = [];
  const skippedEmptyFiles: string[] = [];
  const visitedDirs: DirectoryHandleLike[] = [];
  let runningBytes = 0;

  async function isAlreadyVisited(dir: DirectoryHandleLike): Promise<boolean> {
    const maybeSameEntry = (
      dir as { isSameEntry?: (other: DirectoryHandleLike) => Promise<boolean> }
    ).isSameEntry;
    for (const prev of visitedDirs) {
      if (prev === dir) return true;
      if (typeof maybeSameEntry === "function") {
        try {
          if (await maybeSameEntry.call(dir, prev)) return true;
        } catch {
          // Ignore isSameEntry failures on synthetic handles
        }
      }
    }
    return false;
  }

  async function walk(
    dir: DirectoryHandleLike,
    prefix: string,
    depth: number,
  ): Promise<void> {
    if (depth > maxDepth) {
      throw new Error(
        `Folder nesting exceeds maximum depth of ${maxDepth} levels.`,
      );
    }
    if (await isAlreadyVisited(dir)) {
      throw new Error(
        `Detected directory cycle while reading folder at "${prefix || "/"}".`,
      );
    }
    visitedDirs.push(dir);

    for await (const [name, handle] of dir.entries()) {
      if (IGNORED_NAMES.has(name)) continue;
      const relPath = prefix ? `${prefix}/${name}` : name;
      // Validate path segments immediately before reading file bytes
      validateRelativePath(relPath);

      if (handle.kind === "directory") {
        await walk(handle, relPath, depth + 1);
      } else {
        if (collected.length >= maxFiles) {
          throw new Error(`Folder exceeds the ${maxFiles}-file limit.`);
        }
        const file = await handle.getFile();
        if (file.size === 0) {
          skippedEmptyFiles.push(relPath);
          continue;
        }
        if (file.size > maxFileBytes) {
          const mb = (maxFileBytes / (1024 * 1024)).toFixed(0);
          throw new Error(
            `File "${relPath}" exceeds the ${mb} MB per-file limit.`,
          );
        }
        runningBytes += file.size;
        if (runningBytes > maxTotalBytes) {
          const mb = (maxTotalBytes / (1024 * 1024)).toFixed(0);
          throw new Error(
            `Folder total size exceeds the ${mb} MB publish limit.`,
          );
        }
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (bytes.byteLength === 0) {
          skippedEmptyFiles.push(relPath);
          continue;
        }
        collected.push({
          path: relPath,
          bytes,
          contentType: file.type || contentTypeForPath(relPath),
        });
      }
    }
  }

  await walk(rootHandle, "", 0);
  const bundle = validateFolderFiles(collected, limits);
  if (skippedEmptyFiles.length > 0) {
    bundle.skippedEmptyFiles = skippedEmptyFiles;
  }
  return bundle;
}

export interface WebkitDirectoryResult {
  folderName: string;
  bundle: ValidatedFolderBundle;
}

/**
 * Collects and validates files from a `<input type="file" webkitdirectory multiple>`
 * file list (used on Firefox and other browsers without `window.showDirectoryPicker`).
 * Enforces the same path validation, `.DS_Store`/`Thumbs.db`/`.git` exclusions,
 * max depth, 0-byte skipping, file-count, and size limits as `readDirectoryHandle`.
 */
export async function readWebkitDirectoryFiles(
  fileList: Iterable<File> | ArrayLike<File>,
  limits: {
    maxFiles?: number;
    maxFileBytes?: number;
    maxTotalBytes?: number;
    maxDepth?: number;
  } = {},
): Promise<WebkitDirectoryResult> {
  const maxFiles = limits.maxFiles ?? MAX_FOLDER_FILES;
  const maxFileBytes = limits.maxFileBytes ?? MAX_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_PUBLISH_BYTES;
  const maxDepth = limits.maxDepth ?? MAX_FOLDER_DEPTH;

  const files = Array.from(fileList);
  if (files.length === 0) {
    throw new Error("Selected folder contains no publishable files.");
  }

  const collected: LocalFolderFile[] = [];
  const skippedEmptyFiles: string[] = [];
  let runningBytes = 0;
  let folderName = "";

  for (const file of files) {
    const rawPath = file.webkitRelativePath || file.name;
    // Validate the full raw path (including the root folder segment) before
    // stripping the top-level directory prefix so traversal (`..`), null bytes,
    // control chars, backslashes, or reserved names can never slip past.
    const validatedFull = validateRelativePath(rawPath);
    const segments = validatedFull.split("/");

    let relSegments: string[];
    if (segments.length >= 2) {
      const rootSegment = segments[0];
      if (!folderName) {
        folderName = rootSegment;
      } else if (folderName !== rootSegment) {
        throw new Error(
          `Inconsistent root folder in selection ("${rootSegment}" vs "${folderName}").`,
        );
      }
      relSegments = segments.slice(1);
    } else {
      relSegments = segments;
    }

    if (relSegments.some((seg) => IGNORED_NAMES.has(seg))) {
      continue;
    }

    const dirDepth = relSegments.length - 1;
    if (dirDepth > maxDepth) {
      throw new Error(
        `Folder nesting exceeds maximum depth of ${maxDepth} levels.`,
      );
    }

    const relPath = validateRelativePath(relSegments.join("/"));

    if (collected.length >= maxFiles) {
      throw new Error(`Folder exceeds the ${maxFiles}-file limit.`);
    }
    if (file.size === 0) {
      skippedEmptyFiles.push(relPath);
      continue;
    }
    if (file.size > maxFileBytes) {
      const mb = (maxFileBytes / (1024 * 1024)).toFixed(0);
      throw new Error(`File "${relPath}" exceeds the ${mb} MB per-file limit.`);
    }
    runningBytes += file.size;
    if (runningBytes > maxTotalBytes) {
      const mb = (maxTotalBytes / (1024 * 1024)).toFixed(0);
      throw new Error(`Folder total size exceeds the ${mb} MB publish limit.`);
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.byteLength === 0) {
      skippedEmptyFiles.push(relPath);
      continue;
    }
    collected.push({
      path: relPath,
      bytes,
      contentType: file.type || contentTypeForPath(relPath),
    });
  }

  const bundle = validateFolderFiles(collected, limits);
  if (skippedEmptyFiles.length > 0) {
    bundle.skippedEmptyFiles = skippedEmptyFiles;
  }
  return { folderName, bundle };
}
