import {
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  unlinkSync,
} from "node:fs";
import {
  assertNoPlaintextSecrets,
  CONNECTOR_REGISTRY,
  type ConnectorCategory,
  type ConnectorDefinition,
  type ConnectorId,
  type ConnectorPathEnv,
  CorruptConfigError,
  mergeJsonMcpConfig,
  resolveConnectorConfigPath,
  SymlinkRefusedError,
  writeConnectorConfigAtomic,
} from "@oa/desktop-core";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

const SAFE_SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_CONFIG_READ_BYTES = 1024 * 1024;
const RESTART_REQUIRED_CONNECTORS = new Set<ConnectorId>(["claude-desktop"]);

const STATIC_MAC_APP_PATHS: Readonly<Partial<Record<ConnectorId, string>>> = {
  "claude-desktop": "/Applications/Claude.app",
  vscode: "/Applications/Visual Studio Code.app",
  cursor: "/Applications/Cursor.app",
  antigravity: "/Applications/Antigravity.app",
};

/**
 * How one AI app spells a remote (URL) MCP server in its own config file.
 * `write` is null when the file cannot hold a URL server at all.
 */
interface RemoteEntryRule {
  readonly write: ((url: string) => Record<string, unknown>) | null;
  /** An entry already in the file is one the app loads as a URL server. */
  readonly loads: (entry: Record<string, unknown>) => boolean;
}

const hasUrl = (entry: Record<string, unknown>): boolean =>
  typeof entry.url === "string";

/**
 * Checked against the apps themselves (their CLIs and shipped code):
 * - Claude Desktop skips a URL entry ("need a command, not a URL").
 * - Claude Code skips a url that has no type; `claude mcp add --transport http`
 *   writes `{ type: "http", url }`.
 * - VS Code's schema is `{ type: "http", url }`; it also loads a bare url.
 * - Codex: `codex mcp add --url` writes `url = "..."`.
 * - Antigravity: `agy mcp add` writes `{ serverUrl }`; it also loads `url`.
 * Not checked against the app: Cursor, which gets the `{ url }` this project
 * already hands out for it (packages/shared/src/agent-clients.ts).
 */
const REMOTE_ENTRY_RULES: Readonly<
  Partial<Record<ConnectorId, RemoteEntryRule>>
> = {
  "claude-desktop": { write: null, loads: () => false },
  "claude-code": {
    write: (url) => ({ type: "http", url }),
    loads: (entry) => hasUrl(entry) && typeof entry.type === "string",
  },
  vscode: { write: (url) => ({ type: "http", url }), loads: hasUrl },
  cursor: { write: (url) => ({ url }), loads: hasUrl },
  codex: { write: (url) => ({ url }), loads: hasUrl },
  antigravity: {
    write: (url) => ({ serverUrl: url }),
    loads: (entry) => typeof entry.serverUrl === "string" || hasUrl(entry),
  },
};

/**
 * Turns the host's entry into the one this app's config file accepts. A
 * `{ url }` entry is the remote form and is respelled per app; an entry that
 * starts a command is the same in every app and passes through. Returns null
 * when the app's file cannot hold the entry.
 */
function entryForConnector(
  id: ConnectorId,
  entry: Record<string, unknown>,
): Record<string, unknown> | null {
  const rule = REMOTE_ENTRY_RULES[id];
  if (!rule || typeof entry.url !== "string" || entry.command !== undefined) {
    return entry;
  }
  if (!rule.write) return null;
  const { url, type: _type, serverUrl: _serverUrl, ...rest } = entry;
  return { ...rule.write(url), ...rest };
}

/** The app would load this entry of its config file, not skip it. */
function connectorLoadsEntry(id: ConnectorId, value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry.command === "string") return true;
  const rule = REMOTE_ENTRY_RULES[id];
  return rule ? rule.loads(entry) : hasUrl(entry);
}

export interface DetectedConnector {
  readonly id: ConnectorId;
  readonly displayName: string;
  readonly category: ConnectorCategory;
  readonly detected: boolean;
  readonly status:
    | "connected"
    | "not_installed"
    | "update_available"
    | "remote_only";
  readonly configPath: string | null;
}

export interface DetectConnectorsOptions {
  platform?: NodeJS.Platform;
  env: ConnectorPathEnv;
  installedAppPaths?: ReadonlySet<string>;
}

export interface MergeTomlMcpOptions {
  serverName: string;
  entry: Record<string, unknown>;
}

export interface ConnectConnectorOptions {
  platform?: NodeJS.Platform;
  env: ConnectorPathEnv;
  serverName?: string;
  /**
   * The server to add. Pass `{ url }` for the workspace's remote `/mcp`
   * endpoint: each app gets it in its own spelling, and an app whose file
   * takes no URL server fails without a write.
   */
  entry: Record<string, unknown>;
  verifyHandshake: (
    id: ConnectorId,
    configPath: string | null,
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
}

export type ConnectConnectorResult =
  | {
      ok: true;
      id: ConnectorId;
      status: "connected" | "restart_needed";
      configPath: string | null;
      changed: boolean;
    }
  | {
      ok: false;
      id: ConnectorId;
      status: "failed" | "remote_only";
      configPath: string | null;
      error: string;
      manualSnippet: string;
    };

function deepEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    a === null ||
    b === null ||
    typeof a !== "object" ||
    typeof b !== "object"
  ) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i++) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(objB, key)) return false;
    if (!deepEqualJson(objA[key], objB[key])) return false;
  }
  return true;
}

function parseTomlHeaderSegments(rawHeader: string): string[] | null {
  const segments: string[] = [];
  let i = 0;
  const len = rawHeader.length;
  while (i < len) {
    while (i < len && (rawHeader[i] === " " || rawHeader[i] === "\t")) i++;
    if (i >= len) break;
    const ch = rawHeader[i];
    if (ch === '"') {
      let out = "";
      i++;
      while (i < len && rawHeader[i] !== '"') {
        if (rawHeader[i] === "\\" && i + 1 < len) {
          i++;
          out += rawHeader[i];
        } else {
          out += rawHeader[i];
        }
        i++;
      }
      if (i >= len) return null;
      i++;
      segments.push(out);
    } else if (ch === "'") {
      const end = rawHeader.indexOf("'", i + 1);
      if (end === -1) return null;
      segments.push(rawHeader.slice(i + 1, end));
      i = end + 1;
    } else {
      const start = i;
      while (
        i < len &&
        rawHeader[i] !== "." &&
        rawHeader[i] !== " " &&
        rawHeader[i] !== "\t"
      ) {
        i++;
      }
      if (i === start) return null;
      segments.push(rawHeader.slice(start, i));
    }
    while (i < len && (rawHeader[i] === " " || rawHeader[i] === "\t")) i++;
    if (i < len) {
      if (rawHeader[i] !== ".") return null;
      i++;
    }
  }
  return segments.length > 0 ? segments : null;
}

function updateTomlMultilineState(
  line: string,
  state: '"""' | "'''" | null,
): '"""' | "'''" | null {
  let cur = state;
  let i = 0;
  while (i < line.length) {
    if (cur === '"""') {
      if (line[i] === "\\" && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (line.startsWith('"""', i)) {
        cur = null;
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    if (cur === "'''") {
      if (line.startsWith("'''", i)) {
        cur = null;
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    const ch = line[i];
    if (ch === "#") break;
    if (line.startsWith('"""', i)) {
      cur = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      cur = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < line.length && line[i] !== '"') {
        if (line[i] === "\\" && i + 1 < line.length) i += 2;
        else i++;
      }
      i++;
      continue;
    }
    if (ch === "'") {
      const end = line.indexOf("'", i + 1);
      if (end === -1) break;
      i = end + 1;
      continue;
    }
    i++;
  }
  return cur;
}

function parseTomlHeaderLine(
  line: string,
): { isArrayTable: boolean; segments: string[] } | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) return null;
  const isArrayTable = trimmed.startsWith("[[");
  const openLen = isArrayTable ? 2 : 1;
  const closeToken = isArrayTable ? "]]" : "]";
  let inDouble = false;
  let inSingle = false;
  let closeIdx = -1;
  for (let i = openLen; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inDouble) {
      if (ch === "\\" && i + 1 < trimmed.length) {
        i++;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (trimmed.startsWith(closeToken, i)) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return null;
  const trailing = trimmed.slice(closeIdx + closeToken.length).trim();
  if (trailing.length > 0 && !trailing.startsWith("#")) return null;
  const inner = trimmed.slice(openLen, closeIdx);
  const segments = parseTomlHeaderSegments(inner);
  if (!segments) return null;
  return { isArrayTable, segments };
}

/**
 * Merges a single `[mcp_servers.<serverName>]` table into an existing Codex `config.toml`
 * in place, preserving all `#` comments, whitespace, inline tables, unrelated tables, and
 * sibling MCP servers. Rejects corrupt TOML, prototype-polluting names, and plaintext secrets.
 */
export function mergeTomlMcpConfig(
  existingRaw: string | null,
  opts: MergeTomlMcpOptions,
): { nextRaw: string; changed: boolean } {
  assertNoPlaintextSecrets(opts.entry);
  if (
    !SAFE_SERVER_NAME_RE.test(opts.serverName) ||
    RESERVED_KEYS.has(opts.serverName)
  ) {
    throw new Error(`Invalid serverName: ${opts.serverName}`);
  }

  let root: Record<string, unknown>;
  if (existingRaw === null || existingRaw.trim() === "") {
    root = {};
  } else {
    let parsed: unknown;
    try {
      parsed = parseToml(existingRaw);
    } catch {
      throw new CorruptConfigError(
        "Existing Codex connector config is not valid TOML",
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CorruptConfigError(
        "Existing Codex connector config root must be a TOML table",
      );
    }
    root = { ...(parsed as Record<string, unknown>) };
  }

  const existingSection = root.mcp_servers;
  if (
    existingSection !== undefined &&
    (existingSection === null ||
      typeof existingSection !== "object" ||
      Array.isArray(existingSection))
  ) {
    throw new CorruptConfigError(
      'Existing "mcp_servers" section must be a TOML table',
    );
  }

  const section: Record<string, unknown> = existingSection
    ? { ...(existingSection as Record<string, unknown>) }
    : {};
  const previousEntry = Object.hasOwn(section, opts.serverName)
    ? section[opts.serverName]
    : undefined;

  if (
    existingRaw !== null &&
    previousEntry !== undefined &&
    deepEqualJson(previousEntry, opts.entry)
  ) {
    return { nextRaw: existingRaw, changed: false };
  }

  const entryBlock = stringifyToml({
    mcp_servers: { [opts.serverName]: opts.entry },
  }).trim();

  if (existingRaw === null || existingRaw.trim() === "") {
    return { nextRaw: `${entryBlock}\n`, changed: true };
  }

  const eol = existingRaw.includes("\r\n") ? "\r\n" : "\n";
  const normalizedBlock =
    eol === "\r\n" ? entryBlock.replaceAll("\n", "\r\n") : entryBlock;
  const lines = existingRaw.split(/\r?\n/);

  interface HeaderInfo {
    lineIdx: number;
    isTarget: boolean;
  }
  const headers: HeaderInfo[] = [];
  let mlState: '"""' | "'''" | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (mlState === null) {
      const hdr = parseTomlHeaderLine(line);
      if (hdr) {
        const isTarget =
          !hdr.isArrayTable &&
          hdr.segments.length >= 2 &&
          hdr.segments[0] === "mcp_servers" &&
          hdr.segments[1] === opts.serverName;
        headers.push({ lineIdx: i, isTarget });
        continue;
      }
    }
    mlState = updateTomlMultilineState(line, mlState);
  }

  const removeRanges: Array<{ start: number; end: number }> = [];
  for (let h = 0; h < headers.length; h++) {
    const cur = headers[h] as HeaderInfo;
    if (!cur.isTarget) continue;
    const nextHeaderLine =
      h + 1 < headers.length
        ? (headers[h + 1] as HeaderInfo).lineIdx
        : lines.length;
    // Preserve comment lines/blank lines immediately preceding the next unrelated table header.
    let end = nextHeaderLine;
    if (h + 1 < headers.length && !(headers[h + 1] as HeaderInfo).isTarget) {
      while (end > cur.lineIdx + 1) {
        const prev = (lines[end - 1] ?? "").trim();
        if (prev === "" || prev.startsWith("#")) {
          end--;
        } else {
          break;
        }
      }
    }
    removeRanges.push({ start: cur.lineIdx, end });
  }

  let nextRaw: string;
  if (removeRanges.length > 0) {
    const outLines: string[] = [];
    const blockLines = normalizedBlock.split(eol);
    let inserted = false;
    let rangeIdx = 0;
    for (let i = 0; i < lines.length; ) {
      const r = removeRanges[rangeIdx];
      if (r && i === r.start) {
        if (!inserted) {
          outLines.push(...blockLines);
          inserted = true;
        }
        i = r.end;
        rangeIdx++;
      } else {
        outLines.push(lines[i] ?? "");
        i++;
      }
    }
    nextRaw = `${outLines.join(eol).trimEnd()}${eol}`;
  } else {
    const trimmed = existingRaw.trimEnd();
    nextRaw = `${trimmed}${eol}${eol}${normalizedBlock}${eol}`;
  }

  // Re-parse patched TOML to guarantee comment-safe patching produced valid TOML with our exact entry.
  let reparsed: Record<string, unknown>;
  try {
    reparsed = parseToml(nextRaw) as Record<string, unknown>;
  } catch {
    throw new CorruptConfigError(
      "Could not safely patch Codex config.toml in place without losing structure",
    );
  }
  const reparsedSection = reparsed.mcp_servers as
    | Record<string, unknown>
    | undefined;
  if (
    !reparsedSection ||
    !Object.hasOwn(reparsedSection, opts.serverName) ||
    !deepEqualJson(reparsedSection[opts.serverName], opts.entry)
  ) {
    throw new CorruptConfigError(
      "Patched Codex config.toml did not match expected MCP server entry",
    );
  }

  return { nextRaw, changed: existingRaw !== nextRaw };
}

function stripJsonc(raw: string): string {
  let noComments = "";
  let inString = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      noComments += ch;
      if (ch === "\\" && i + 1 < raw.length) {
        noComments += raw[i + 1];
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i++;
      if (i < raw.length) noComments += "\n";
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      const end = raw.indexOf("*/", i + 2);
      if (end === -1) {
        throw new CorruptConfigError(
          "Existing connector config has an unterminated block comment",
        );
      }
      i = end + 1;
      continue;
    }
    noComments += ch;
  }

  let cleaned = "";
  inString = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];
    if (inString) {
      cleaned += ch;
      if (ch === "\\" && i + 1 < noComments.length) {
        cleaned += noComments[i + 1];
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j] ?? "")) j++;
      if (noComments[j] === "}" || noComments[j] === "]") {
        continue;
      }
    }
    cleaned += ch;
  }
  return cleaned;
}

interface JsoncPropSpan {
  key: string;
  keyStart: number;
  keyEnd: number;
  valueStart: number;
  valueEnd: number;
  valueNode: JsoncNode;
  commaPos: number | null;
}

interface JsoncNode {
  type: "object" | "array" | "other";
  start: number;
  end: number;
  props?: JsoncPropSpan[];
}

function skipJsoncTrivia(src: string, start: number): number {
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end === -1) return -1;
      i = end + 2;
      continue;
    }
    break;
  }
  return i;
}

function scanJsoncString(
  src: string,
  start: number,
): { value: string; end: number } | null {
  if (src[start] !== '"') return null;
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') {
      try {
        const value = JSON.parse(src.slice(start, i + 1)) as string;
        return { value, end: i + 1 };
      } catch {
        return null;
      }
    }
    i++;
  }
  return null;
}

function scanJsoncValue(src: string, start: number): JsoncNode | null {
  const pos = skipJsoncTrivia(src, start);
  if (pos < 0 || pos >= src.length) return null;
  const ch = src[pos];
  if (ch === "{") {
    return scanJsoncObject(src, pos);
  }
  if (ch === "[") {
    let i = skipJsoncTrivia(src, pos + 1);
    if (i < 0) return null;
    if (src[i] === "]") {
      return { type: "array", start: pos, end: i + 1 };
    }
    while (i < src.length) {
      const el = scanJsoncValue(src, i);
      if (!el) return null;
      i = skipJsoncTrivia(src, el.end);
      if (i < 0) return null;
      if (src[i] === ",") {
        i = skipJsoncTrivia(src, i + 1);
        if (i < 0) return null;
        if (src[i] === "]") {
          return { type: "array", start: pos, end: i + 1 };
        }
        continue;
      }
      if (src[i] === "]") {
        return { type: "array", start: pos, end: i + 1 };
      }
      return null;
    }
    return null;
  }
  if (ch === '"') {
    const str = scanJsoncString(src, pos);
    if (!str) return null;
    return { type: "other", start: pos, end: str.end };
  }
  let i = pos;
  while (i < src.length && !/[\s,}\]/]/.test(src[i] ?? "")) {
    i++;
  }
  if (i === pos) return null;
  return { type: "other", start: pos, end: i };
}

function scanJsoncObject(src: string, start: number): JsoncNode | null {
  if (src[start] !== "{") return null;
  const props: JsoncPropSpan[] = [];
  let i = skipJsoncTrivia(src, start + 1);
  if (i < 0) return null;
  if (src[i] === "}") {
    return { type: "object", start, end: i + 1, props };
  }
  while (i < src.length) {
    const keyStart = i;
    const keyStr = scanJsoncString(src, i);
    if (!keyStr) return null;
    const keyEnd = keyStr.end;
    i = skipJsoncTrivia(src, keyEnd);
    if (i < 0 || src[i] !== ":") return null;
    const valNode = scanJsoncValue(src, i + 1);
    if (!valNode) return null;
    i = skipJsoncTrivia(src, valNode.end);
    if (i < 0) return null;
    let commaPos: number | null = null;
    if (src[i] === ",") {
      commaPos = i;
      i = skipJsoncTrivia(src, i + 1);
      if (i < 0) return null;
      props.push({
        key: keyStr.value,
        keyStart,
        keyEnd,
        valueStart: valNode.start,
        valueEnd: valNode.end,
        valueNode: valNode,
        commaPos,
      });
      if (src[i] === "}") {
        return { type: "object", start, end: i + 1, props };
      }
      continue;
    }
    props.push({
      key: keyStr.value,
      keyStart,
      keyEnd,
      valueStart: valNode.start,
      valueEnd: valNode.end,
      valueNode: valNode,
      commaPos: null,
    });
    if (src[i] === "}") {
      return { type: "object", start, end: i + 1, props };
    }
    return null;
  }
  return null;
}

function lineIndentAt(src: string, pos: number): string {
  const lineStart = src.lastIndexOf("\n", Math.max(0, pos - 1)) + 1;
  let i = lineStart;
  while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
  return src.slice(lineStart, i);
}

function formatIndentedJson(
  value: unknown,
  baseIndent: string,
  eol: string,
): string {
  const raw = JSON.stringify(value, null, 2);
  const lines = raw.split("\n");
  return lines
    .map((line, idx) => (idx === 0 ? line : `${baseIndent}${line}`))
    .join(eol);
}

function mergeJsoncMcpConfigInPlace(
  existingRaw: string | null,
  opts: {
    rootKey: "mcpServers" | "servers";
    serverName: string;
    entry: Record<string, unknown>;
  },
): { nextRaw: string; changed: boolean } {
  assertNoPlaintextSecrets(opts.entry);
  if (
    !SAFE_SERVER_NAME_RE.test(opts.serverName) ||
    RESERVED_KEYS.has(opts.serverName)
  ) {
    throw new Error(`Invalid serverName: ${opts.serverName}`);
  }
  if (existingRaw === null || existingRaw.trim() === "") {
    return mergeJsonMcpConfig(null, opts);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonc(existingRaw));
  } catch (err) {
    if (err instanceof CorruptConfigError) throw err;
    throw new CorruptConfigError("Existing connector config is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CorruptConfigError(
      "Existing connector config root must be a JSON object",
    );
  }
  const parsedRoot = parsed as Record<string, unknown>;
  const existingSection = parsedRoot[opts.rootKey];
  if (
    existingSection !== undefined &&
    (existingSection === null ||
      typeof existingSection !== "object" ||
      Array.isArray(existingSection))
  ) {
    throw new CorruptConfigError(
      `Existing "${opts.rootKey}" field must be a JSON object`,
    );
  }
  if (
    existingSection &&
    Object.hasOwn(existingSection, opts.serverName) &&
    deepEqualJson(
      (existingSection as Record<string, unknown>)[opts.serverName],
      opts.entry,
    )
  ) {
    return { nextRaw: existingRaw, changed: false };
  }

  const rootNode = scanJsoncValue(existingRaw, 0);
  if (rootNode?.type !== "object" || !rootNode.props) {
    throw new CorruptConfigError(
      "Could not patch JSONC connector config in place without losing comments",
    );
  }

  const eol = existingRaw.includes("\r\n") ? "\r\n" : "\n";
  const rootProps = rootNode.props;
  const sectionProp = rootProps.find((p) => p.key === opts.rootKey);
  let nextRaw: string;

  if (sectionProp) {
    const secNode = sectionProp.valueNode;
    if (secNode.type !== "object" || !secNode.props) {
      throw new CorruptConfigError(
        `Existing "${opts.rootKey}" field must be a JSON object`,
      );
    }
    const secProps = secNode.props;
    const existingServerProp = secProps.find((p) => p.key === opts.serverName);
    if (existingServerProp) {
      const propIndent = lineIndentAt(existingRaw, existingServerProp.keyStart);
      const formatted = formatIndentedJson(opts.entry, propIndent, eol);
      nextRaw =
        existingRaw.slice(0, existingServerProp.valueStart) +
        formatted +
        existingRaw.slice(existingServerProp.valueEnd);
    } else if (secProps.length > 0) {
      const lastProp = secProps[secProps.length - 1] as JsoncPropSpan;
      const isSingleLine = !existingRaw
        .slice(secNode.start, secNode.end)
        .includes("\n");
      const entryIndent = isSingleLine
        ? `${lineIndentAt(existingRaw, sectionProp.keyStart)}  `
        : lineIndentAt(existingRaw, lastProp.keyStart);
      const formatted = formatIndentedJson(opts.entry, entryIndent, eol);
      if (lastProp.commaPos !== null) {
        const insertAt = lastProp.commaPos + 1;
        const insertion = isSingleLine
          ? ` ${JSON.stringify(opts.serverName)}: ${formatted}`
          : `${eol}${entryIndent}${JSON.stringify(opts.serverName)}: ${formatted},`;
        nextRaw =
          existingRaw.slice(0, insertAt) +
          insertion +
          existingRaw.slice(insertAt);
      } else {
        const insertAt = lastProp.valueEnd;
        const insertion = isSingleLine
          ? `, ${JSON.stringify(opts.serverName)}: ${formatted}`
          : `,${eol}${entryIndent}${JSON.stringify(opts.serverName)}: ${formatted}`;
        nextRaw =
          existingRaw.slice(0, insertAt) +
          insertion +
          existingRaw.slice(insertAt);
      }
    } else {
      const sectionIndent = lineIndentAt(existingRaw, sectionProp.keyStart);
      const entryIndent = `${sectionIndent}  `;
      const formatted = formatIndentedJson(opts.entry, entryIndent, eol);
      const closePos = secNode.end - 1;
      const insertion = `${eol}${entryIndent}${JSON.stringify(opts.serverName)}: ${formatted}${eol}${sectionIndent}`;
      nextRaw =
        existingRaw.slice(0, closePos) +
        insertion +
        existingRaw.slice(closePos);
    }
  } else {
    const closePos = rootNode.end - 1;
    const rootIndent = lineIndentAt(existingRaw, closePos);
    const propIndent =
      rootProps.length > 0
        ? lineIndentAt(existingRaw, (rootProps[0] as JsoncPropSpan).keyStart)
        : `${rootIndent}  `;
    const formattedSection = formatIndentedJson(
      { [opts.serverName]: opts.entry },
      propIndent,
      eol,
    );
    if (rootProps.length > 0) {
      const lastRootProp = rootProps[rootProps.length - 1] as JsoncPropSpan;
      if (lastRootProp.commaPos !== null) {
        const insertAt = lastRootProp.commaPos + 1;
        const insertion = `${eol}${propIndent}${JSON.stringify(opts.rootKey)}: ${formattedSection},`;
        nextRaw =
          existingRaw.slice(0, insertAt) +
          insertion +
          existingRaw.slice(insertAt);
      } else {
        const insertAt = lastRootProp.valueEnd;
        const insertion = `,${eol}${propIndent}${JSON.stringify(opts.rootKey)}: ${formattedSection}`;
        nextRaw =
          existingRaw.slice(0, insertAt) +
          insertion +
          existingRaw.slice(insertAt);
      }
    } else {
      const insertion = `${eol}${propIndent}${JSON.stringify(opts.rootKey)}: ${formattedSection}${eol}${rootIndent}`;
      nextRaw =
        existingRaw.slice(0, closePos) +
        insertion +
        existingRaw.slice(closePos);
    }
  }

  let verifyParsed: Record<string, unknown>;
  try {
    verifyParsed = JSON.parse(stripJsonc(nextRaw)) as Record<string, unknown>;
  } catch {
    throw new CorruptConfigError(
      "Could not safely patch JSONC connector config in place",
    );
  }
  const verifySection = verifyParsed[opts.rootKey] as
    | Record<string, unknown>
    | undefined;
  if (
    !verifySection ||
    !Object.hasOwn(verifySection, opts.serverName) ||
    !deepEqualJson(verifySection[opts.serverName], opts.entry)
  ) {
    throw new CorruptConfigError(
      "Patched JSONC connector config did not match expected MCP server entry",
    );
  }

  return { nextRaw, changed: existingRaw !== nextRaw };
}

function hasConfiguredServerEntry(
  def: ConnectorDefinition,
  raw: string,
  serverName = "open-artifacts",
): boolean {
  if (def.configFormat === "toml") {
    const parsed = parseToml(raw) as Record<string, unknown>;
    const section = parsed.mcp_servers;
    return (
      section !== null &&
      typeof section === "object" &&
      !Array.isArray(section) &&
      Object.hasOwn(section, serverName) &&
      connectorLoadsEntry(
        def.id,
        (section as Record<string, unknown>)[serverName],
      )
    );
  }
  if (
    def.configFormat === "json-servers" ||
    def.configFormat === "json-mcpServers"
  ) {
    const parsed = JSON.parse(stripJsonc(raw)) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return false;
    }
    const rootKey =
      def.configFormat === "json-servers" ? "servers" : "mcpServers";
    const section = parsed[rootKey];
    return (
      section !== null &&
      typeof section === "object" &&
      !Array.isArray(section) &&
      Object.hasOwn(section, serverName) &&
      connectorLoadsEntry(
        def.id,
        (section as Record<string, unknown>)[serverName],
      )
    );
  }
  return false;
}

function readRegularConfigNoFollow(configPath: string): string | null {
  let lstatRes: ReturnType<typeof lstatSync>;
  try {
    lstatRes = lstatSync(configPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  if (lstatRes.isSymbolicLink()) {
    throw new SymlinkRefusedError(
      `Refusing to read connector config through symlink: ${configPath}`,
    );
  }
  if (!lstatRes.isFile()) {
    throw new Error(
      `Connector config path is not a regular file: ${configPath}`,
    );
  }

  const flags =
    fsConstants.O_RDONLY |
    (fsConstants.O_NOFOLLOW ?? 0) |
    (fsConstants.O_NONBLOCK ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(configPath, flags);
    const st = fstatSync(fd);
    const afterLstat = lstatSync(configPath);
    if (
      !st.isFile() ||
      st.dev !== lstatRes.dev ||
      st.ino !== lstatRes.ino ||
      afterLstat.isSymbolicLink() ||
      !afterLstat.isFile() ||
      afterLstat.birthtimeMs !== st.birthtimeMs ||
      afterLstat.size !== st.size
    ) {
      throw new SymlinkRefusedError(
        `Connector config identity changed during open: ${configPath}`,
      );
    }
    if (st.size > MAX_CONFIG_READ_BYTES) {
      throw new CorruptConfigError(
        `Connector config exceeds ${MAX_CONFIG_READ_BYTES} bytes: ${configPath}`,
      );
    }
    return readFileSync(fd, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ELOOP") {
      throw new SymlinkRefusedError(
        `Refusing to read connector config through symlink: ${configPath}`,
      );
    }
    throw err;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function findConnectorDef(id: ConnectorId): ConnectorDefinition {
  const def = CONNECTOR_REGISTRY.find((c) => c.id === id);
  if (!def) throw new Error(`Unknown connectorId: ${id}`);
  return def;
}

function buildManualSnippet(
  def: ConnectorDefinition,
  serverName: string,
  entry: Record<string, unknown>,
): string {
  assertNoPlaintextSecrets(entry);
  if (def.configFormat === "toml") {
    return mergeTomlMcpConfig(null, { serverName, entry }).nextRaw;
  }
  const rootKey =
    def.configFormat === "json-servers" ? "servers" : "mcpServers";
  return mergeJsonMcpConfig(null, { rootKey, serverName, entry }).nextRaw;
}

/**
 * Detects installed AI apps and editors using static per-OS config paths and known app locations.
 */
export function detectConnectors(
  opts: DetectConnectorsOptions,
): DetectedConnector[] {
  const platform = opts.platform ?? process.platform;
  const appSet = opts.installedAppPaths;

  return CONNECTOR_REGISTRY.map((def) => {
    const configPath = resolveConnectorConfigPath(def.id, platform, opts.env);
    if (def.configFormat === "remote-mcp") {
      return {
        id: def.id,
        displayName: def.displayName,
        category: def.category,
        detected: false,
        status: "remote_only",
        configPath: null,
      };
    }

    const configExists = configPath !== null && existsSync(configPath);
    const macAppPath =
      platform === "darwin" ? STATIC_MAC_APP_PATHS[def.id] : undefined;
    const appInstalled =
      macAppPath !== undefined &&
      (appSet ? appSet.has(macAppPath) : existsSync(macAppPath));
    const detected = configExists || appInstalled;

    let status: DetectedConnector["status"] = "not_installed";
    if (configExists && configPath) {
      try {
        const raw = readRegularConfigNoFollow(configPath);
        if (raw !== null && hasConfiguredServerEntry(def, raw)) {
          status = "connected";
        }
      } catch {
        // Leave not_installed / retryable if corrupt or unreadable.
      }
    }

    return {
      id: def.id,
      displayName: def.displayName,
      category: def.category,
      detected,
      status,
      configPath,
    };
  });
}

/**
 * Performs 1-click backup-first atomic config merge for a known AI app connector and
 * verifies live connectivity via `verifyHandshake` before reporting connected status.
 */
export async function connectConnector(
  id: ConnectorId,
  opts: ConnectConnectorOptions,
): Promise<ConnectConnectorResult> {
  const platform = opts.platform ?? process.platform;
  const serverName = opts.serverName ?? "open-artifacts";
  const def = findConnectorDef(id);
  const configPath = resolveConnectorConfigPath(id, platform, opts.env);
  const entry = entryForConnector(id, opts.entry);
  if (entry === null) {
    // Nothing is written, so there is no file to name and no config to copy.
    assertNoPlaintextSecrets(opts.entry);
    return {
      ok: false,
      id,
      status: "failed",
      configPath: null,
      error: `${def.displayName} only loads servers that start a command from its config file, not a URL`,
      manualSnippet: "",
    };
  }
  const manualSnippet = buildManualSnippet(def, serverName, entry);

  if (def.configFormat === "remote-mcp") {
    return {
      ok: false,
      id,
      status: "remote_only",
      configPath: null,
      error: `${def.displayName} connects via your remote /mcp URL`,
      manualSnippet,
    };
  }

  let changed = false;
  let wroteConfig = false;
  let existingRaw: string | null = null;
  if (configPath !== null) {
    try {
      existingRaw = readRegularConfigNoFollow(configPath);
      const merged =
        def.configFormat === "toml"
          ? mergeTomlMcpConfig(existingRaw, { serverName, entry })
          : mergeJsoncMcpConfigInPlace(existingRaw, {
              rootKey:
                def.configFormat === "json-servers" ? "servers" : "mcpServers",
              serverName,
              entry,
            });
      changed = merged.changed;
      if (changed || existingRaw === null) {
        writeConnectorConfigAtomic(configPath, merged.nextRaw, { platform });
        wroteConfig = true;
      }
    } catch (err) {
      return {
        ok: false,
        id,
        status: "failed",
        configPath,
        error: err instanceof Error ? err.message : "Failed to update config",
        manualSnippet,
      };
    }
  }

  const probe = await opts.verifyHandshake(id, configPath);
  if (!probe.ok) {
    if (wroteConfig && configPath !== null) {
      try {
        if (existingRaw !== null) {
          writeConnectorConfigAtomic(configPath, existingRaw, { platform });
        } else {
          const st = lstatSync(configPath);
          if (!st.isSymbolicLink() && st.isFile()) {
            unlinkSync(configPath);
          }
        }
      } catch {
        // Best-effort rollback; preserve original handshake error.
      }
    }
    return {
      ok: false,
      id,
      status: "failed",
      configPath,
      error: probe.error,
      manualSnippet,
    };
  }

  return {
    ok: true,
    id,
    status: RESTART_REQUIRED_CONNECTORS.has(id)
      ? "restart_needed"
      : "connected",
    configPath,
    changed,
  };
}
