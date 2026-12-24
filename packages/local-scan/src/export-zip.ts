// Portable (Node + browser) Export ZIP parser and on-device masker (#5643).
// Zero Node filesystem imports: parses ChatGPT, Claude, and Gemini export ZIPs
// (or standalone JSON exports) into one balanced, redacted MemoryPacket (<= 64 KiB).
import {
  type MemoryPacket,
  type MineStats,
  mineTurnsToPacket,
  type RawTurn,
} from "./packet.ts";

export type ExportProvider = "chatgpt" | "claude" | "gemini";

export type ExportErrorCode =
  | "corrupt_archive"
  | "archive_too_large"
  | "too_many_entries"
  | "entry_too_large"
  | "expanded_too_large"
  | "compression_ratio"
  | "path_traversal"
  | "symlink_entry"
  | "encrypted_entry"
  | "nested_archive"
  | "unsupported_compression"
  | "crc_mismatch"
  | "invalid_json"
  | "json_too_deep"
  | "unsupported_format";

export class ExportArchiveError extends Error {
  readonly code: ExportErrorCode;
  constructor(code: ExportErrorCode, message: string) {
    super(message);
    this.name = "ExportArchiveError";
    this.code = code;
  }
}

export type ExportParseOptions = {
  sinceDays?: number;
  now?: Date;
  pii?: boolean;
  maxBytes?: number;
  maxSignals?: number;
  maxPerSession?: number;
  maxArchiveBytes?: number;
  maxEntries?: number;
  maxEntryBytes?: number;
  maxTotalExpandedBytes?: number;
  maxCompressionRatio?: number;
  maxJsonDepth?: number;
};

export type ExportParseResult = {
  provider: ExportProvider;
  packet: MemoryPacket;
  stats: MineStats & {
    entriesSeen: number;
    entriesRead: number;
    entriesSkipped: number;
    conversationsParsed: number;
    turnsParsed: number;
  };
};

const DEFAULTS = {
  sinceDays: 90,
  maxArchiveBytes: 64 * 1024 * 1024,
  maxEntries: 512,
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalExpandedBytes: 64 * 1024 * 1024,
  // Real JSON exports compress well (~80-120x when repetitive); 200x plus the
  // streaming 32 MiB entry / 64 MiB total caps stops ZIP bombs cleanly.
  maxCompressionRatio: 200,
  maxJsonDepth: 64,
} as const;

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const NESTED_ARCHIVE_RE = /\.(?:zip|tar|gz|tgz|bz2|xz|7z|rar)$/i;
const CONVERSATION_JSON_RE =
  /(?:^|\/)(?:conversations|myactivity|my activity)(?:[-_]\d+)?\.json$/i;

const utf8 = new TextDecoder("utf-8", { fatal: false });

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32Update(crc: number, chunk: Uint8Array): number {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < chunk.length; i++) {
    const byte = chunk[i] as number;
    c = (CRC_TABLE[(c ^ byte) & 0xff] as number) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function isUnsafePath(rawName: string): boolean {
  if (!rawName || rawName.includes("\0")) return true;
  if (rawName.startsWith("/") || rawName.startsWith("\\")) return true;
  if (/^[a-zA-Z]:/.test(rawName)) return true;
  const parts = rawName.split(/[\\/]+/);
  return parts.some((p) => p === "..");
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]+/);
  return (parts[parts.length - 1] ?? "").toLowerCase();
}

type ZipEntry = {
  name: string;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  isSymlink: boolean;
  isDir: boolean;
};

function findEocd(view: DataView, len: number): number {
  const minOffset = Math.max(0, len - 65535 - 22);
  for (let i = len - 22; i >= minOffset; i--) {
    if (
      view.getUint32(i, true) === EOCD_SIG &&
      i + 22 + view.getUint16(i + 20, true) === len
    ) {
      return i;
    }
  }
  throw new ExportArchiveError(
    "corrupt_archive",
    "Not a valid ZIP archive (missing end of central directory).",
  );
}

function readCentralDirectory(
  bytes: Uint8Array,
  limits: {
    maxEntries: number;
    maxEntryBytes: number;
    maxTotalExpandedBytes: number;
    maxCompressionRatio: number;
  },
): ZipEntry[] {
  const len = bytes.byteLength;
  if (len < 22)
    throw new ExportArchiveError(
      "corrupt_archive",
      "Archive is too short to be a ZIP file.",
    );
  const view = new DataView(bytes.buffer, bytes.byteOffset, len);
  const eocd = findEocd(view, len);
  const totalEntries = view.getUint16(eocd + 10, true);
  if (totalEntries > limits.maxEntries) {
    throw new ExportArchiveError(
      "too_many_entries",
      `Archive has ${totalEntries} entries; limit is ${limits.maxEntries}.`,
    );
  }
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (cdOffset + cdSize > eocd || cdOffset > len) {
    throw new ExportArchiveError(
      "corrupt_archive",
      "ZIP central directory bounds are invalid.",
    );
  }

  const entries: ZipEntry[] = [];
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdOffset + cdSize)
      throw new ExportArchiveError(
        "corrupt_archive",
        "Truncated ZIP central directory header.",
      );
    if (view.getUint32(pos, true) !== CD_SIG)
      throw new ExportArchiveError(
        "corrupt_archive",
        "Invalid ZIP central directory signature.",
      );
    const versionMadeBy = view.getUint16(pos + 4, true);
    const flags = view.getUint16(pos + 8, true);
    const method = view.getUint16(pos + 10, true);
    const crc = view.getUint32(pos + 16, true);
    const compressedSize = view.getUint32(pos + 20, true);
    const uncompressedSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const externalAttr = view.getUint32(pos + 38, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);
    const headerEnd = pos + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdOffset + cdSize)
      throw new ExportArchiveError(
        "corrupt_archive",
        "Truncated ZIP entry metadata.",
      );
    const name = utf8.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos = headerEnd;

    if (isUnsafePath(name)) {
      throw new ExportArchiveError(
        "path_traversal",
        `Refused unsafe archive path: ${name.slice(0, 120)}`,
      );
    }
    const hostOs = versionMadeBy >>> 8;
    const unixType =
      (hostOs === 3 || hostOs === 19 ? externalAttr >>> 16 : 0) & S_IFMT;
    const isSymlink = unixType === S_IFLNK;
    if (isSymlink) {
      throw new ExportArchiveError(
        "symlink_entry",
        `Refused symbolic link in archive: ${baseName(name)}`,
      );
    }
    if ((flags & 0x0001) !== 0) {
      throw new ExportArchiveError(
        "encrypted_entry",
        `Encrypted archive entry is not supported: ${baseName(name)}`,
      );
    }
    const isDir = name.endsWith("/");
    if (!isDir && NESTED_ARCHIVE_RE.test(name)) {
      throw new ExportArchiveError(
        "nested_archive",
        `Nested archives are not supported: ${baseName(name)}`,
      );
    }
    // Enforce entry expansion/ratio limits only on conversation JSON entries
    // we will actually extract (real ChatGPT exports often include huge chat.html).
    if (!isDir && CONVERSATION_JSON_RE.test(name)) {
      if (uncompressedSize > limits.maxEntryBytes) {
        throw new ExportArchiveError(
          "entry_too_large",
          `Entry ${baseName(name)} exceeds ${limits.maxEntryBytes} bytes.`,
        );
      }
      if (
        uncompressedSize >
        Math.max(compressedSize, 1024) * limits.maxCompressionRatio
      ) {
        throw new ExportArchiveError(
          "compression_ratio",
          `Entry ${baseName(name)} exceeds compression ratio guard.`,
        );
      }
    }
    entries.push({
      name,
      method,
      flags,
      crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      isSymlink,
      isDir,
    });
  }
  return entries;
}

async function extractEntryBytes(
  archive: Uint8Array,
  entry: ZipEntry,
  totalSoFar: number,
  limits: {
    maxEntryBytes: number;
    maxTotalExpandedBytes: number;
    maxCompressionRatio: number;
  },
): Promise<Uint8Array> {
  const view = new DataView(
    archive.buffer,
    archive.byteOffset,
    archive.byteLength,
  );
  const offset = entry.localHeaderOffset;
  if (offset + 30 > archive.byteLength)
    throw new ExportArchiveError(
      "corrupt_archive",
      "Local file header out of bounds.",
    );
  if (view.getUint32(offset, true) !== LFH_SIG)
    throw new ExportArchiveError(
      "corrupt_archive",
      "Invalid local file header signature.",
    );
  const nameLen = view.getUint16(offset + 26, true);
  const extraLen = view.getUint16(offset + 28, true);
  const dataStart = offset + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > archive.byteLength)
    throw new ExportArchiveError(
      "corrupt_archive",
      "Compressed entry data extends beyond archive.",
    );
  const compressed = archive.subarray(dataStart, dataEnd);
  const maxAllowed = Math.min(
    limits.maxEntryBytes,
    limits.maxTotalExpandedBytes - totalSoFar,
    Math.max(compressed.byteLength, 1024) * limits.maxCompressionRatio,
  );

  let output: Uint8Array;
  if (entry.method === 0) {
    if (compressed.byteLength > limits.maxEntryBytes)
      throw new ExportArchiveError(
        "entry_too_large",
        "Entry exceeds size limit.",
      );
    if (totalSoFar + compressed.byteLength > limits.maxTotalExpandedBytes)
      throw new ExportArchiveError(
        "expanded_too_large",
        "Expanded archive exceeds total size limit.",
      );
    output = compressed;
  } else if (entry.method === 8) {
    output = await inflateBounded(compressed, maxAllowed, totalSoFar, limits);
  } else {
    throw new ExportArchiveError(
      "unsupported_compression",
      `Unsupported ZIP compression method ${entry.method}.`,
    );
  }

  const crc = crc32Update(0, output);
  if (crc !== entry.crc) {
    throw new ExportArchiveError(
      "crc_mismatch",
      `Checksum mismatch for ${baseName(entry.name)}.`,
    );
  }
  return output;
}

async function inflateBounded(
  compressed: Uint8Array,
  maxAllowed: number,
  totalSoFar: number,
  limits: {
    maxEntryBytes: number;
    maxTotalExpandedBytes: number;
    maxCompressionRatio: number;
  },
): Promise<Uint8Array> {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;

  // Pump input without holding up reader abort on bomb inputs.
  const writePromise = (async () => {
    try {
      const copy = new Uint8Array(compressed.byteLength);
      copy.set(compressed);
      await writer.write(copy);
      await writer.close();
    } catch {
      // Aborted by bomb guard or corrupt deflate stream; reader surfaces error.
    }
  })();

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      length += value.byteLength;
      if (length > limits.maxEntryBytes) {
        await reader.cancel().catch(() => {});
        throw new ExportArchiveError(
          "entry_too_large",
          "Decompressed entry exceeded size limit.",
        );
      }
      if (totalSoFar + length > limits.maxTotalExpandedBytes) {
        await reader.cancel().catch(() => {});
        throw new ExportArchiveError(
          "expanded_too_large",
          "Expanded archive exceeded total size limit.",
        );
      }
      if (length > maxAllowed) {
        await reader.cancel().catch(() => {});
        throw new ExportArchiveError(
          "compression_ratio",
          "Decompressed entry exceeded compression ratio guard.",
        );
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof ExportArchiveError) throw err;
    throw new ExportArchiveError(
      "corrupt_archive",
      "Failed to decompress archive entry.",
    );
  } finally {
    await writePromise;
  }

  const out = new Uint8Array(length);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

// ------------------------------------------------------------------ JSON guard

type JsonObj = Record<string, unknown>;
const asObj = (v: unknown): JsonObj | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as JsonObj) : undefined;
const asStr = (v: unknown): string | undefined =>
  typeof v === "string" ? v : undefined;

function checkJsonDepthPreScan(text: string, maxDepth: number): void {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === 92 /* \ */) {
        escaped = true;
      } else if (ch === 34 /* " */) {
        inString = false;
      }
      continue;
    }
    if (ch === 34 /* " */) {
      inString = true;
    } else if (ch === 123 /* { */ || ch === 91 /* [ */) {
      depth++;
      if (depth > maxDepth) {
        throw new ExportArchiveError(
          "json_too_deep",
          `Export JSON nesting exceeds limit (${maxDepth}).`,
        );
      }
    } else if (ch === 125 /* } */ || ch === 93 /* ] */) {
      if (depth > 0) depth--;
    }
  }
}

function parseBoundedJson(text: string, maxDepth: number): unknown {
  // Check nesting depth in a linear scan BEFORE JSON.parse so extreme nesting
  // cannot blow V8's parser stack.
  checkJsonDepthPreScan(text, maxDepth);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ExportArchiveError(
      "invalid_json",
      "Conversation export is not valid JSON.",
    );
  }
  return value;
}

function toMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    // ChatGPT exports Unix seconds; larger values are already milliseconds.
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string") {
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

// ------------------------------------------------------------------ adapters

function extractTextParts(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    const obj = asObj(part);
    if (obj && obj.type === "text" && typeof obj.text === "string") {
      parts.push(obj.text);
    }
  }
  return parts.length ? parts.join("\n") : undefined;
}

function parseChatGpt(
  data: unknown[],
  sinceMs: number,
): { turns: RawTurn[]; conversations: number } {
  const turns: RawTurn[] = [];
  let conversations = 0;
  for (let i = 0; i < data.length; i++) {
    const conv = asObj(data[i]);
    const mapping = asObj(conv?.mapping);
    if (!conv || !mapping) continue;
    conversations++;
    const session = `chatgpt:${asStr(conv.id) ?? asStr(conv.conversation_id) ?? String(i)}`;
    const currentNode = asStr(conv.current_node);

    // Follow current_node -> parent chain so abandoned/regenerated branches
    // are ignored rather than double-counted.
    let nodes: JsonObj[];
    if (currentNode && Object.hasOwn(mapping, currentNode)) {
      nodes = [];
      const visited = new Set<string>();
      let cursor: string | undefined = currentNode;
      while (cursor && !visited.has(cursor) && Object.hasOwn(mapping, cursor)) {
        visited.add(cursor);
        const node = asObj(mapping[cursor]);
        if (!node) break;
        nodes.push(node);
        cursor = asStr(node.parent);
      }
      nodes.reverse();
    } else {
      nodes = Object.values(mapping)
        .map(asObj)
        .filter((n): n is JsonObj => Boolean(n));
    }

    for (const node of nodes) {
      const msg = asObj(node.message);
      const author = asObj(msg?.author);
      if (!msg || author?.role !== "user") continue;
      const content = asObj(msg.content);
      // Skip attachments, images, code execution results, and tool outputs.
      if (content?.content_type && content.content_type !== "text") continue;
      const text = extractTextParts(content?.parts ?? msg.content);
      if (!text?.trim()) continue;
      const at = toMs(msg.create_time ?? conv.create_time);
      if (at !== undefined && at < sinceMs) continue;
      turns.push({
        harness: "chatgpt",
        text,
        ...(at === undefined ? {} : { at }),
        session,
      });
    }
  }
  return { turns, conversations };
}

function parseClaude(
  data: unknown[],
  sinceMs: number,
): { turns: RawTurn[]; conversations: number } {
  const turns: RawTurn[] = [];
  let conversations = 0;
  for (let i = 0; i < data.length; i++) {
    const conv = asObj(data[i]);
    const messages = Array.isArray(conv?.chat_messages)
      ? conv.chat_messages
      : undefined;
    if (!conv || !messages) continue;
    conversations++;
    const session = `claude:${asStr(conv.uuid) ?? asStr(conv.id) ?? String(i)}`;
    for (const raw of messages) {
      const msg = asObj(raw);
      if (msg?.sender !== "human") continue;
      // Prefer structured text blocks (skipping tool_use/tool_result/attachments).
      const text = Array.isArray(msg.content)
        ? extractTextParts(msg.content)
        : asStr(msg.text);
      if (!text?.trim()) continue;
      const at = toMs(msg.created_at ?? conv.created_at);
      if (at !== undefined && at < sinceMs) continue;
      turns.push({
        harness: "claude",
        text,
        ...(at === undefined ? {} : { at }),
        session,
      });
    }
  }
  return { turns, conversations };
}

function parseGemini(
  data: unknown,
  sinceMs: number,
): { turns: RawTurn[]; conversations: number } {
  const turns: RawTurn[] = [];
  let conversations = 0;

  if (Array.isArray(data)) {
    for (let i = 0; i < data.length; i++) {
      const item = asObj(data[i]);
      if (!item) continue;
      // Google Takeout MyActivity.json format.
      if (
        typeof item.title === "string" &&
        (/gemini/i.test(asStr(item.header) ?? "") ||
          (Array.isArray(item.products) &&
            item.products.some(
              (p) => typeof p === "string" && /gemini/i.test(p),
            )))
      ) {
        const cleaned = item.title.replace(/^Prompted\s+/i, "").trim();
        if (!cleaned) continue;
        const at = toMs(item.time);
        if (at !== undefined && at < sinceMs) continue;
        conversations++;
        turns.push({
          harness: "gemini",
          text: cleaned,
          ...(at === undefined ? {} : { at }),
          session: `gemini:activity:${i}`,
        });
        continue;
      }
      // Structured conversation array with messages/turns.
      const list = Array.isArray(item.messages)
        ? item.messages
        : Array.isArray(item.turns)
          ? item.turns
          : undefined;
      if (list) {
        conversations++;
        const session = `gemini:${asStr(item.id) ?? String(i)}`;
        for (const raw of list) {
          const msg = asObj(raw);
          const role = asStr(msg?.role)?.toLowerCase();
          if (!msg || (role !== "user" && role !== "human")) continue;
          const text = extractTextParts(msg.content ?? msg.text ?? msg.parts);
          if (!text?.trim()) continue;
          const at = toMs(msg.timestamp ?? msg.create_time ?? item.create_time);
          if (at !== undefined && at < sinceMs) continue;
          turns.push({
            harness: "gemini",
            text,
            ...(at === undefined ? {} : { at }),
            session,
          });
        }
      }
    }
    return { turns, conversations };
  }

  const root = asObj(data);
  const convs = Array.isArray(root?.conversations)
    ? root.conversations
    : undefined;
  if (convs) return parseGemini(convs, sinceMs);
  return { turns, conversations };
}

function detectAndExtract(
  parsed: unknown,
  sinceMs: number,
): { provider: ExportProvider; turns: RawTurn[]; conversations: number } {
  if (Array.isArray(parsed)) {
    const sample = parsed.slice(0, 20).map(asObj).filter(Boolean) as JsonObj[];
    if (sample.some((o) => asObj(o.mapping))) {
      return { provider: "chatgpt", ...parseChatGpt(parsed, sinceMs) };
    }
    if (sample.some((o) => Array.isArray(o.chat_messages))) {
      return { provider: "claude", ...parseClaude(parsed, sinceMs) };
    }
    if (
      sample.some(
        (o) =>
          (typeof o.title === "string" &&
            (/gemini/i.test(asStr(o.header) ?? "") ||
              (Array.isArray(o.products) &&
                o.products.some(
                  (p) => typeof p === "string" && /gemini/i.test(p),
                )))) ||
          Array.isArray(o.messages) ||
          Array.isArray(o.turns),
      )
    ) {
      return { provider: "gemini", ...parseGemini(parsed, sinceMs) };
    }
  } else {
    const obj = asObj(parsed);
    if (Array.isArray(obj?.conversations)) {
      return { provider: "gemini", ...parseGemini(obj, sinceMs) };
    }
  }
  throw new ExportArchiveError(
    "unsupported_format",
    "Unrecognized conversation export format. Supported: ChatGPT, Claude, and Gemini.",
  );
}

/**
 * Parses a standalone ChatGPT, Claude, or Gemini JSON export into a balanced,
 * redacted MemoryPacket (<= 64 KiB, <= 200 signals).
 */
export function parseConversationExportJson(
  jsonText: string,
  options: ExportParseOptions = {},
): ExportParseResult {
  const {
    sinceDays = DEFAULTS.sinceDays,
    now = new Date(),
    pii = true,
    maxBytes = 64 * 1024,
    maxSignals = 200,
    maxPerSession = 20,
    maxEntryBytes = DEFAULTS.maxEntryBytes,
    maxJsonDepth = DEFAULTS.maxJsonDepth,
  } = options;
  if (new TextEncoder().encode(jsonText).byteLength > maxEntryBytes) {
    throw new ExportArchiveError(
      "entry_too_large",
      `Conversation JSON exceeds ${maxEntryBytes} bytes.`,
    );
  }
  const sinceMs = now.getTime() - sinceDays * 86_400_000;
  const parsed = parseBoundedJson(jsonText, maxJsonDepth);
  const { provider, turns, conversations } = detectAndExtract(parsed, sinceMs);
  const sessions = new Set(turns.map((t) => t.session)).size;
  const { packet, stats } = mineTurnsToPacket({
    turns,
    harnesses: turns.length ? [{ harness: provider, sessions, files: 1 }] : [],
    sinceMs,
    now,
    pii,
    maxBytes,
    maxSignals,
    maxPerSession,
  });
  return {
    provider,
    packet,
    stats: {
      ...stats,
      entriesSeen: 1,
      entriesRead: 1,
      entriesSkipped: 0,
      conversationsParsed: conversations,
      turnsParsed: turns.length,
    },
  };
}

/**
 * Parses a ChatGPT, Claude, or Gemini export ZIP archive entirely in memory
 * (portable in Node and browsers) with ZIP-bomb, traversal, symlink, encryption,
 * and nested-archive guards, returning one balanced redacted MemoryPacket.
 */
export async function parseExportZip(
  archiveBytes: Uint8Array,
  options: ExportParseOptions = {},
): Promise<ExportParseResult> {
  const {
    sinceDays = DEFAULTS.sinceDays,
    now = new Date(),
    pii = true,
    maxBytes = 64 * 1024,
    maxSignals = 200,
    maxPerSession = 20,
    maxArchiveBytes = DEFAULTS.maxArchiveBytes,
    maxEntries = DEFAULTS.maxEntries,
    maxEntryBytes = DEFAULTS.maxEntryBytes,
    maxTotalExpandedBytes = DEFAULTS.maxTotalExpandedBytes,
    maxCompressionRatio = DEFAULTS.maxCompressionRatio,
    maxJsonDepth = DEFAULTS.maxJsonDepth,
  } = options;

  if (archiveBytes.byteLength > maxArchiveBytes) {
    throw new ExportArchiveError(
      "archive_too_large",
      `Archive exceeds ${maxArchiveBytes} bytes.`,
    );
  }

  const entries = readCentralDirectory(archiveBytes, {
    maxEntries,
    maxEntryBytes,
    maxTotalExpandedBytes,
    maxCompressionRatio,
  });

  const sinceMs = now.getTime() - sinceDays * 86_400_000;
  let totalExpanded = 0;
  let entriesRead = 0;
  let entriesSkipped = 0;
  let conversationsParsed = 0;
  let provider: ExportProvider | undefined;
  const turns: RawTurn[] = [];

  for (const entry of entries) {
    if (entry.isDir) {
      entriesSkipped++;
      continue;
    }
    // Read only recognized conversation JSON files; ignore HTML, media, attachments.
    if (!CONVERSATION_JSON_RE.test(entry.name)) {
      entriesSkipped++;
      continue;
    }
    const raw = await extractEntryBytes(archiveBytes, entry, totalExpanded, {
      maxEntryBytes,
      maxTotalExpandedBytes,
      maxCompressionRatio,
    });
    totalExpanded += raw.byteLength;
    entriesRead++;
    const parsed = parseBoundedJson(utf8.decode(raw), maxJsonDepth);
    let extracted: ReturnType<typeof detectAndExtract>;
    try {
      extracted = detectAndExtract(parsed, sinceMs);
    } catch (err) {
      // Multi-service Google Takeout ZIPs contain non-Gemini MyActivity.json
      // files (YouTube, Search, Maps). Skip those instead of failing the import.
      if (
        err instanceof ExportArchiveError &&
        err.code === "unsupported_format" &&
        /my\s?activity/i.test(baseName(entry.name))
      ) {
        entriesRead--;
        entriesSkipped++;
        continue;
      }
      throw err;
    }
    provider ??= extracted.provider;
    conversationsParsed += extracted.conversations;
    for (const t of extracted.turns) turns.push(t);
  }

  if (!provider || entriesRead === 0) {
    throw new ExportArchiveError(
      "unsupported_format",
      "No supported conversation JSON (conversations.json or Gemini MyActivity.json) found in archive.",
    );
  }

  const sessions = new Set(turns.map((t) => t.session)).size;
  const { packet, stats } = mineTurnsToPacket({
    turns,
    harnesses: turns.length
      ? [{ harness: provider, sessions, files: entriesRead }]
      : [],
    sinceMs,
    now,
    pii,
    maxBytes,
    maxSignals,
    maxPerSession,
  });

  return {
    provider,
    packet,
    stats: {
      ...stats,
      entriesSeen: entries.length,
      entriesRead,
      entriesSkipped,
      conversationsParsed,
      turnsParsed: turns.length,
    },
  };
}
