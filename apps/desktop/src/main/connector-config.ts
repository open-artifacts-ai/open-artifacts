import { isDeepStrictEqual as same } from "node:util";
import {
  jsoncServers,
  removeIfEmpty,
  removeJsoncValue,
  setJsoncValue,
} from "@oa/bus-adapter-mcp-json";
import {
  assertNoPlaintextSecrets,
  type ConnectorDefinition,
  CorruptConfigError,
} from "@oa/desktop-core";
import type { OpenCodePlugin } from "@open-artifacts/bus/src/steps/opencode.ts";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { type AST, parseTOML } from "toml-eslint-parser";

type Entry = Record<string, unknown>;

export interface MergeTomlMcpOptions {
  remove?: boolean;
  serverName: string;
  entry: Entry;
}

function checkName(name: string, servers: Entry) {
  // A new name always comes from Desktop. A user may already have the
  // workspace under an arbitrary quoted name, including spaces or dots.
  if (
    !name ||
    ["__proto__", "constructor", "prototype"].includes(name) ||
    (!/^[A-Za-z0-9_-]{1,64}$/.test(name) && !Object.hasOwn(servers, name))
  )
    throw new CorruptConfigError("Invalid server name");
}

function tomlDoc(raw: string) {
  // Normalize smol-toml’s null-prototype tables before comparing with the generated entry.
  const root = structuredClone(parseToml(raw));
  const section = root.mcp_servers;
  if (
    section !== undefined &&
    (!section ||
      typeof section !== "object" ||
      Array.isArray(section) ||
      section instanceof Date)
  )
    throw new CorruptConfigError("Invalid mcp_servers table");
  return { ...root, mcp_servers: { ...section } as Entry };
}

// Generated MCP entries contain only scalars, arrays and string maps.
function inline(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(inline).join(", ")}]`;
  if (value && typeof value === "object")
    return `{ ${Object.entries(value)
      .map(([k, v]) => `${JSON.stringify(k)} = ${inline(v)}`)
      .join(", ")} }`;
  return JSON.stringify(value);
}

const keys = (key: AST.TOMLKey) =>
  key.keys.map((part) => (part.type === "TOMLBare" ? part.name : part.value));

// Use source ranges, not line matching: a table-looking line can be inside
// a multi-line string. Never reserialize another server or its comments.
function patchToml(
  raw: string,
  { serverName: name, entry, remove }: MergeTomlMcpOptions,
) {
  const doc = parseTOML(raw, { tomlVersion: "1.1" });
  const edits: { start: number; end: number; text: string }[] = [];
  const cut = (start: number, end: number, text = "") => {
    if (
      !text &&
      /^[ \t]*(\r?\n|$)/.test(raw.slice(end)) &&
      !raw.slice(raw.lastIndexOf("\n", start - 1) + 1, start).trim()
    )
      end += /^[ \t]*\r?\n/.exec(raw.slice(end))?.[0].length ?? 0;
    edits.push({ start, end, text });
  };
  let inlineRoot = false;
  for (const item of doc.body[0].body) {
    const path = keys(item.key);
    if (path[0] !== "mcp_servers") continue;
    if (item.type === "TOMLTable") {
      if (path[1] === name) {
        const close = raw.indexOf("]", item.key.range[1]);
        cut(item.range[0], close + 1);
        for (const member of item.body) cut(...member.range);
      } else if (path.length === 1) {
        for (const member of item.body)
          if (keys(member.key)[0] === name) cut(...member.range);
      }
    } else if (path[1] === name) cut(...item.range);
    else if (path.length === 1 && item.value.type === "TOMLInlineTable") {
      inlineRoot = true;
      const table = item.value;
      // Keep exactly one comma between adjacent surviving members.
      const survivors = table.body.filter((m) => keys(m.key)[0] !== name);
      let last = table.range[0] + 1;
      for (const member of table.body) {
        if (keys(member.key)[0] === name) cut(...member.range);
        else last = member.range[1];
      }
      let seen = 0;
      let index = 0;
      for (const comma of doc.tokens) {
        const start = comma.range[0];
        if (start >= table.range[1]) break;
        if (
          comma.type !== "Punctuator" ||
          comma.value !== "," ||
          start <= table.range[0]
        )
          continue;
        // Skip commas inside a member's array or nested inline table.
        while (table.body[index] && table.body[index].range[1] <= start)
          index++;
        if (table.body[index] && table.body[index].range[0] <= start) continue;
        const next = survivors[seen];
        if (
          next &&
          seen < survivors.length - 1 &&
          next.range[1] <= comma.range[0]
        )
          seen++;
        else cut(...comma.range);
      }
      if (!remove)
        cut(
          last,
          last,
          `${survivors.length ? ", " : ""}${JSON.stringify(name)} = ${inline(entry)}`,
        );
    }
  }
  let out = edits
    .sort((a, b) => b.start - a.start || b.end - a.end)
    .reduce(
      (text, { start, end, text: replacement }) =>
        text.slice(0, start) + replacement + text.slice(end),
      raw,
    );
  if (!remove && !inlineRoot) {
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const block = stringifyToml({ mcp_servers: { [name]: entry } })
      .trim()
      .replaceAll("\n", eol);
    out = `${out.trimEnd() ? out.trimEnd() + eol + eol : ""}${block}${eol}`;
  }
  return out;
}

export function mergeTomlMcpConfig(
  existingRaw: string | null,
  opts: MergeTomlMcpOptions,
) {
  assertNoPlaintextSecrets(opts.entry);
  const raw = existingRaw ?? "";
  try {
    const expected = tomlDoc(raw);
    const servers = expected.mcp_servers;
    const name = opts.serverName;
    checkName(name, servers);
    if (
      opts.remove
        ? !Object.hasOwn(servers, name)
        : same(servers[name], opts.entry)
    )
      return { nextRaw: raw, changed: false };
    if (opts.remove) delete servers[name];
    else servers[name] = opts.entry;
    const nextRaw = patchToml(raw, opts);
    if (!same(tomlDoc(nextRaw), expected)) throw new Error("Unsafe TOML edit");
    return { nextRaw, changed: true };
  } catch {
    throw new CorruptConfigError("Could not safely edit the Codex TOML file.");
  }
}

function section(def: ConnectorDefinition, plugin?: OpenCodePlugin) {
  switch (def.configFormat) {
    case "json-servers":
      return ["servers"];
    case "json-opencode":
      return plugin === "v1" ? ["mcp"] : ["mcp", "servers"];
    default:
      return ["mcpServers"];
  }
}

export function parseServers(def: ConnectorDefinition, raw: string) {
  if (def.configFormat === "toml") return tomlDoc(raw).mcp_servers;
  const body = raw.replace(/^\uFEFF/, "");
  const servers = jsoncServers(body, section(def));
  if (def.configFormat !== "json-opencode") return servers;
  // OpenCode also reads flat v1 entries. Scan both so a version change
  // cannot hide another workspace, a name collision, or an old oa_bus.
  const { servers: _nested, ...flat } = jsoncServers(body, ["mcp"]);
  if (Object.keys(flat).some((key) => Object.hasOwn(servers, key)))
    throw new CorruptConfigError("Ambiguous OpenCode server name");
  return { ...flat, ...servers };
}

export function editServer(
  def: ConnectorDefinition,
  raw: string | null,
  serverName: string,
  entry?: Entry,
  plugin?: OpenCodePlugin,
) {
  if (def.configFormat === "toml")
    return mergeTomlMcpConfig(raw, {
      serverName,
      entry: entry ?? {},
      remove: !entry,
    }).nextRaw;
  const before = raw ?? "";
  if (entry) assertNoPlaintextSecrets(entry);
  const servers = parseServers(def, before);
  checkName(serverName, servers);
  const path = [...section(def, plugin), serverName];
  const body = before.replace(/^\uFEFF/, "");
  // Only move the named server. Other workspace and user entries stay put.
  let previous = path;
  if (
    def.configFormat === "json-opencode" &&
    Object.hasOwn(servers, serverName)
  ) {
    const nested = jsoncServers(body, ["mcp", "servers"]);
    previous = [
      ...section(def, Object.hasOwn(nested, serverName) ? "v2" : "v1"),
      serverName,
    ];
  }
  const moving = !same(previous, path);
  if (!moving && same(servers[serverName], entry)) return before;
  let edited = body;
  if (!entry || moving) {
    edited = removeJsoncValue(body, previous);
    if (previous.length === 3)
      edited = removeIfEmpty(edited, ["mcp", "servers"]);
  }
  if (entry) edited = setJsoncValue(edited, path, entry);
  const next = before.slice(0, before.length - body.length) + edited;
  if (entry) servers[serverName] = entry;
  else delete servers[serverName];
  if (!same(parseServers(def, next), servers))
    throw new CorruptConfigError("Unsafe MCP edit");
  return next;
}
