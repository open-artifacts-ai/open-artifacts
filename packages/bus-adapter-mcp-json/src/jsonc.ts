/**
 * OpenCode's configs are JSONC. These edits go through jsonc-parser so the
 * user's comments, formatting and other keys stay byte-for-byte; each takes
 * and returns the file's text, and returns it unchanged when there is nothing
 * to do.
 */
import {
  createScanner,
  findNodeAtLocation,
  type JSONPath,
  type Node,
  type ParseError,
  parse,
  parseTree,
} from "jsonc-parser";
import type { Doc, McpServer } from "./index.ts";

export { stripComments as stripJsonComments } from "jsonc-parser";

const isRecord = (v: unknown): v is Doc =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Empty text is an empty object; anything jsonc-parser rejects throws. */
export function parseJsonc(text: string, where: string): Doc {
  if (text.trim() === "") return {};
  const errors: ParseError[] = [];
  const doc: unknown = parse(text, errors, { allowTrailingComma: true });
  if (errors.length > 0 || !isRecord(doc))
    throw new Error(`${where} is not a JSON object; left it untouched`);
  return doc;
}

const eol = (text: string) => (text.includes("\r\n") ? "\r\n" : "\n");

const nest = (path: JSONPath, value: unknown) =>
  path.reduceRight<unknown>(
    (v, k) => (typeof k === "number" ? [v] : { [k]: v }),
    value,
  );

const splice = (text: string, from: number, to: number, content = "") =>
  text.slice(0, from) + content + text.slice(to);

/** The node itself, or for an object member the whole `"key": value`. */
const member = (node: Node) =>
  node.parent?.type === "property" ? node.parent : node;

/** Leading whitespace of the line `offset` is on, and whether it starts it. */
function lineAt(text: string, offset: number) {
  const start = text.lastIndexOf("\n", offset - 1) + 1;
  const lead = text.slice(start, offset);
  const indent = /^[ \t]*/.exec(lead)?.[0] ?? "";
  return { indent, starts: indent === lead };
}

/**
 * Sets `path` to `value`. New text goes only after the last sibling (or into
 * an empty parent), so `removeAt` of the same path restores the input
 * exactly; neighbouring members, comments and spacing are never reformatted.
 */
function insert(
  text: string,
  path: JSONPath,
  value: unknown,
  allowTrailingComma = true,
): string {
  const nl = eol(text);
  const root = parseTree(text);
  if (root === undefined)
    return `${JSON.stringify(nest(path, value), null, 2)}${nl}`;
  const found = findNodeAtLocation(root, path);
  if (found !== undefined)
    return splice(
      text,
      found.offset,
      found.offset + found.length,
      JSON.stringify(value),
    );
  // Attach under the deepest ancestor that exists; build the rest here.
  let depth = path.length - 1;
  while (
    depth > 0 &&
    findNodeAtLocation(root, path.slice(0, depth)) === undefined
  )
    depth--;
  const parent =
    depth === 0
      ? root
      : (findNodeAtLocation(root, path.slice(0, depth)) as Node);
  const key = path[depth];
  const head = parent.type === "object" ? `${JSON.stringify(key)}: ` : "";
  const v = nest(path.slice(depth + 1), value);
  const render = (indent: string) =>
    head +
    JSON.stringify(v, null, 2)
      .split("\n")
      .join(nl + indent);
  const last = parent.children?.at(-1);
  if (last === undefined) {
    const outer = lineAt(text, parent.offset).indent;
    const indent = `${outer}  `;
    const inner = text.slice(
      parent.offset + 1,
      parent.offset + parent.length - 1,
    );
    // Keep comments in an otherwise empty parent. OpenCode lets the user
    // append after the comma. Clients using JSON.parse need it omitted.
    if (inner.trim() !== "")
      return splice(
        text,
        parent.offset + 1,
        parent.offset + 1,
        `${nl}${indent}${render(indent)}${allowTrailingComma ? "," : ""}`,
      );
    return splice(
      text,
      parent.offset + 1,
      parent.offset + parent.length - 1,
      `${nl}${indent}${render(indent)}${nl}${outer}`,
    );
  }
  const end = last.offset + last.length;
  const at = lineAt(text, last.offset);
  return splice(
    text,
    end,
    end,
    at.starts
      ? `,${nl}${at.indent}${render(at.indent)}`
      : `, ${head}${JSON.stringify(v)}`,
  );
}

// jsonc-parser's SyntaxKind is a const enum, which isolated modules cannot read.
export const JSONC_TOKENS = {
  CommaToken: 5,
  LineCommentTrivia: 12,
  BlockCommentTrivia: 13,
  LineBreakTrivia: 14,
  Trivia: 15,
  EOF: 17,
} as const;
const SyntaxKind = JSONC_TOKENS;
type Kind = number;

type Token = { kind: Kind; offset: number; end: number };

function tokens(text: string): Token[] {
  const scanner = createScanner(text, false);
  const out: Token[] = [];
  for (let k: Kind = scanner.scan(); k !== SyntaxKind.EOF; k = scanner.scan()) {
    const offset = scanner.getTokenOffset();
    out.push({ kind: k, offset, end: offset + scanner.getTokenLength() });
  }
  return out;
}

const isSpace = (k: Kind) =>
  k === SyntaxKind.Trivia || k === SyntaxKind.LineBreakTrivia;
const isComment = (k: Kind) =>
  k === SyntaxKind.LineCommentTrivia || k === SyntaxKind.BlockCommentTrivia;

/**
 * Deletes the member at `path`: its own tokens and one separating comma,
 * never a comment, plus its line when it had one to itself. The inverse of
 * `insert` byte for byte.
 */
function removeAt(text: string, path: JSONPath): string {
  const root = parseTree(text);
  const found = root && findNodeAtLocation(root, path);
  if (found === undefined) return text;
  const node = member(found);
  const parent = node.parent as Node;
  const toks = tokens(text);
  const s = node.offset;
  const e = node.offset + node.length;
  const comments = (from: number, to: number) =>
    toks.some((t) => isComment(t.kind) && t.offset >= from && t.end <= to);
  const solid = (t: Token) => !isSpace(t.kind) && !isComment(t.kind);
  const p = toks.filter((t) => t.end <= s && solid(t)).at(-1);
  const f = toks.find((t) => t.offset >= e && solid(t));
  const open = parent.offset + 1;
  const close = parent.offset + parent.length - 1;
  // The only member of a parent without comments: leave it `{}` / `[]`.
  if (
    p?.offset === parent.offset &&
    f?.offset === close &&
    !comments(open, close)
  )
    return splice(text, open, close);
  const comma = (t: Token | undefined) => t?.kind === SyntaxKind.CommaToken;
  if (p && comma(p) && !comments(p.end, s)) return splice(text, p.offset, e);
  let to = e;
  const cuts: [number, number][] = [];
  if (f && comma(f)) {
    if (comments(e, f.offset)) cuts.push([f.offset, f.end]);
    else to = f.end;
  } else if (p && comma(p)) cuts.push([p.offset, p.end]);
  let from = s;
  const lineStart = text.lastIndexOf("\n", s - 1) + 1;
  if (/^[ \t]*$/.test(text.slice(lineStart, s)) && lineStart > 0) {
    // Joining onto a line that ends in `//` would comment out what follows.
    const afterLineComment = toks.some(
      (t) =>
        t.kind === SyntaxKind.LineCommentTrivia &&
        /^\r?\n$/.test(text.slice(t.end, lineStart)),
    );
    const rest = /^[ \t]*(\r?\n|$)/.exec(text.slice(to));
    if (!afterLineComment)
      from = lineStart - (text[lineStart - 2] === "\r" ? 2 : 1);
    else if (rest) {
      from = lineStart;
      to += rest[0].length;
    }
  }
  cuts.push([from, to]);
  return cuts
    .sort((x, y) => y[0] - x[0])
    .reduce((out, [a, b]) => splice(out, a, b), text);
}

/** Sets the value at `path` (members created as needed), keeping the rest of the text byte for byte. */
export function setJsoncValue(
  text: string,
  path: JSONPath,
  value: unknown,
  options?: { allowTrailingComma?: boolean },
): string {
  return verified(
    insert(text, path, value, options?.allowTrailingComma),
    path,
    value,
  );
}

/** Removes the member at `path`: the inverse of `setJsoncValue` for a member it added. */
export function removeJsoncValue(text: string, path: JSONPath): string {
  const index = path.at(-1);
  const parent = path.slice(0, -1);
  const before =
    typeof index === "number" ? jsoncValue(text, parent) : undefined;
  const out = removeAt(text, path);
  // Removing an array element shifts its successors into the same index.
  if (Array.isArray(before))
    return verified(
      out,
      parent,
      before.filter((_, i) => i !== index),
    );
  return verified(out, path, undefined);
}

/** The value at `path`, or undefined; the text must parse. */
export function jsoncValue(text: string, path: JSONPath): unknown {
  let v: unknown = parseJsonc(text, "config");
  for (const k of path) {
    if (typeof v !== "object" || v === null) return undefined;
    v = (v as Record<string | number, unknown>)[k];
  }
  return v;
}

/** Removes the container at `path` if it is an empty object or array. */
export function removeIfEmpty(text: string, path: JSONPath): string {
  const v = jsoncValue(text, path);
  const root = parseTree(text);
  const node = root && findNodeAtLocation(root, path);
  // A comment inside is the user's: the container is not empty.
  const commented =
    node !== undefined &&
    tokens(text.slice(node.offset, node.offset + node.length)).some((t) =>
      isComment(t.kind),
    );
  const empty =
    !commented &&
    ((Array.isArray(v) && v.length === 0) ||
      (isRecord(v) && Object.keys(v).length === 0));
  return empty ? verified(removeAt(text, path), path, undefined) : text;
}

/** Refuses an edit whose result does not parse or holds the wrong value. */
function verified(text: string, path: JSONPath, want: unknown): string {
  let ok = false;
  try {
    ok = same(jsoncValue(text, path), want);
  } catch {}
  if (!ok)
    throw new Error(`editing ${path.join(".")} failed; left it untouched`);
  return text;
}

function record(v: unknown, where: string): Doc | undefined {
  if (v === undefined) return undefined;
  // null included: there is no object to add our entry to.
  if (!isRecord(v)) throw new Error(`${where} is not an object`);
  return v;
}

const same = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * OpenCode v2: `mcp.servers.<name>`. A top-level `mcp.<name>` is the
 * deprecated v1 shape; ours is dropped so the server is never listed twice.
 */
export function upsertOpencodeMcp(
  text: string,
  name: string,
  server: McpServer,
): string {
  const mcp = record(parseJsonc(text, "config").mcp, "mcp");
  const servers = record(mcp?.servers, "mcp.servers");
  let out = text;
  if (mcp?.[name] !== undefined) out = removeAt(out, ["mcp", name]);
  if (!same(servers?.[name], server))
    out = insert(out, ["mcp", "servers", name], server);
  verified(out, ["mcp", name], undefined);
  return verified(out, ["mcp", "servers", name], server);
}

export function removeOpencodeMcp(text: string, name: string): string {
  const mcp = record(parseJsonc(text, "config").mcp, "mcp");
  const servers = record(mcp?.servers, "mcp.servers");
  let out = text;
  if (servers?.[name] !== undefined)
    out = removeAt(out, ["mcp", "servers", name]);
  if (mcp?.[name] !== undefined) out = removeAt(out, ["mcp", name]);
  verified(out, ["mcp", name], undefined);
  return verified(out, ["mcp", "servers", name], undefined);
}

function plugins(text: string): unknown[] | undefined {
  const v = parseJsonc(text, "config").plugins;
  if (v === undefined) return undefined;
  if (!Array.isArray(v)) throw new Error("plugins is not an array");
  return v;
}

const names = (entry: unknown, path: string) =>
  entry === path || (isRecord(entry) && entry.package === path);

/** OpenCode v2 `cli.json` plugins: strings or `{ package }` entries. */
export function upsertPlugin(text: string, pluginPath: string): string {
  const list = plugins(text);
  if (list?.some((e) => names(e, pluginPath))) return text;
  return verified(
    insert(text, ["plugins", list?.length ?? 0], pluginPath),
    ["plugins"],
    [...(list ?? []), pluginPath],
  );
}

export function removePlugin(text: string, pluginPath: string): string {
  const list = plugins(text);
  if (!list?.some((e) => names(e, pluginPath))) return text;
  let out = text;
  for (let i = list.length - 1; i >= 0; i--)
    if (names(list[i], pluginPath)) out = removeAt(out, ["plugins", i]);
  return verified(
    out,
    ["plugins"],
    list.filter((e) => !names(e, pluginPath)),
  );
}

/** agy loads an mcp_config.json saved with a UTF-8 byte-order mark; the edit keeps it. */
const BOM = "﻿";
function withoutBom(text: string, edit: (body: string) => string): string {
  if (!text.startsWith(BOM)) return edit(text);
  return BOM + edit(text.slice(BOM.length));
}

/** The text of an Antigravity mcp_config.json, parsed (a byte-order mark allowed). */
export function parseAgyMcp(text: string, where: string): Doc {
  return parseJsonc(text.startsWith(BOM) ? text.slice(1) : text, where);
}

export type AgyServer = { command: string; args: string[] };

/**
 * Antigravity (agy): `mcpServers.<name>`, a stdio entry of command, args and
 * env. Ours sets `command`, `args`, and `env.OA_BUS_HOME` only when `home` is
 * given. Any other key of the entry (`disabled`, `enabledTools`, other env) is
 * the user's and stays, so a server they turned off stays off.
 */
export function upsertAgyMcp(
  text: string,
  name: string,
  server: AgyServer,
  home?: string,
): string {
  return withoutBom(text, (body) => {
    const doc = parseJsonc(body, "mcp_config.json");
    const servers = record(doc.mcpServers, "mcpServers");
    const at = ["mcpServers", name];
    const entry = record(servers?.[name], `mcpServers.${name}`);
    if (entry === undefined) {
      const want = {
        ...server,
        ...(home === undefined ? {} : { env: { OA_BUS_HOME: home } }),
      };
      return verified(insert(body, at, want), at, want);
    }
    let out = body;
    // An http entry under our name is not one agy would run as ours.
    for (const k of ["url", "serverUrl"])
      if (entry[k] !== undefined) out = removeAt(out, [...at, k]);
    if (!same(entry.command, server.command))
      out = insert(out, [...at, "command"], server.command);
    if (!same(entry.args, server.args))
      out = insert(out, [...at, "args"], server.args);
    const env = record(entry.env, `mcpServers.${name}.env`);
    if (home !== undefined && env?.OA_BUS_HOME !== home)
      out = insert(out, [...at, "env", "OA_BUS_HOME"], home);
    if (home === undefined && env?.OA_BUS_HOME !== undefined) {
      out = removeAt(out, [...at, "env", "OA_BUS_HOME"]);
      out = removeIfEmpty(out, [...at, "env"]);
    }
    verified(out, [...at, "command"], server.command);
    verified(out, [...at, "env", "OA_BUS_HOME"], home);
    return verified(out, [...at, "args"], server.args);
  });
}

/** Adds a fresh named server, retaining agy's BOM and the surrounding JSONC. */
export function insertAgyEntry(text: string, name: string, entry: Doc): string {
  return withoutBom(text, (body) => {
    const servers = record(
      parseJsonc(body, "mcp_config.json").mcpServers,
      "mcpServers",
    );
    if (servers && Object.hasOwn(servers, name))
      throw new Error(`mcp_config.json already has a ${name} entry`);
    return setJsoncValue(body, ["mcpServers", name], entry);
  });
}

/** Removes `mcpServers.<name>` and nothing else; unchanged when it is not there. */
export function removeAgyMcp(text: string, name: string): string {
  return withoutBom(text, (body) => {
    const servers = record(
      parseJsonc(body, "mcp_config.json").mcpServers,
      "mcpServers",
    );
    if (servers?.[name] === undefined) return body;
    return verified(
      removeAt(body, ["mcpServers", name]),
      ["mcpServers", name],
      undefined,
    );
  });
}

/** removeIfEmpty for an Antigravity config: a byte-order mark allowed. */
export function removeAgyIfEmpty(text: string, path: JSONPath): string {
  return withoutBom(text, (body) => removeIfEmpty(body, path));
}

/**
 * agy S5: the source text of `mcpServers.<name>`'s value, as it is in the
 * file (a byte-order mark allowed); undefined when there is no such entry.
 */
export function agyEntryText(text: string, name: string): string | undefined {
  return agyEntryAt(text, name)?.raw;
}

/** agyEntryText, and the leading whitespace of the line the value starts on. */
export function agyEntryAt(
  text: string,
  name: string,
): { raw: string; indent: string; eol: string } | undefined {
  const body = text.startsWith(BOM) ? text.slice(BOM.length) : text;
  const root = parseTree(body);
  const node = root && findNodeAtLocation(root, ["mcpServers", name]);
  if (node === undefined) return undefined;
  return {
    raw: body.slice(node.offset, node.offset + node.length),
    indent: lineAt(body, member(node).offset).indent,
    eol: eol(body),
  };
}

/**
 * agy S5: replaces the value of `mcpServers.<name>` with `raw`, source text
 * that must parse to `want`. Nothing else in the file moves, so writing the
 * old text back gives the file as it was, byte for byte.
 */
export function setAgyEntryText(
  text: string,
  name: string,
  raw: string,
  want: unknown,
): string {
  return withoutBom(text, (body) => {
    const root = parseTree(body);
    const node = root && findNodeAtLocation(root, ["mcpServers", name]);
    if (node === undefined)
      throw new Error(`mcp_config.json has no ${name} entry`);
    const out = splice(body, node.offset, node.offset + node.length, raw);
    return verified(out, ["mcpServers", name], want);
  });
}

/** A scanner selecting a server by origin must see exactly the same members
 * the editor will update. Fail closed on ambiguous sections or duplicate keys. */
export function jsoncServers(text: string, path: string[]): Doc {
  const root = parseJsonc(text, "MCP config");
  let tree = parseTree(text, [], { allowTrailingComma: true });
  let value: Doc = root;
  for (const key of path) {
    const matches =
      tree?.children?.filter((prop) => prop.children?.[0]?.value === key) ?? [];
    if (matches.length === 0) return {};
    if (matches.length !== 1 || !isRecord(value[key]))
      throw new Error("Invalid MCP section");
    value = value[key];
    tree = matches[0]?.children?.[1];
  }
  if ((tree?.children?.length ?? 0) !== Object.keys(value).length)
    throw new Error("Ambiguous MCP server name");
  return value;
}
