import { existsSync, readFileSync, rmSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  type Doc,
  parseJsonc,
  removeIfEmpty,
  removeJsoncValue,
  setJsoncValue,
} from "@oa/bus-adapter-mcp-json";
import { parseDocument } from "yaml";
import { persistentFreehandEntry } from "./freehand.ts";
import { proxyCommand } from "./machine-proxy.ts";

type Format =
  | "flat"
  | "nested"
  | "openclaw"
  | "hermes"
  | "pi"
  | "omp"
  | "freehand";
type Path = string[];
type RecordEntry = {
  file: string;
  path: Path;
  original: unknown;
  installed: Doc;
  parents: Path[];
  nullParent?: boolean;
};
type Write = (file: string, text: string, mode?: number) => void;
const object = (v: unknown): v is Doc =>
  !!v && typeof v === "object" && !Array.isArray(v);
const get = (doc: Doc, path: Path) =>
  path.reduce<unknown>(
    (v, k) => (object(v) && Object.hasOwn(v, k) ? v[k] : undefined),
    doc,
  );
const read = (file: string) =>
  existsSync(file) ? readFileSync(file, "utf8") : "";

function config(file: string, format: Format) {
  let text = read(file);
  const yaml = format === "hermes" ? parseDocument(text) : undefined;
  if (yaml?.errors.length) throw new Error(`Invalid YAML in ${file}`);
  const doc = yaml ? (yaml.toJS() ?? {}) : parseJsonc(text, file);
  if (!object(doc)) throw new Error(`Expected an object in ${file}`);
  return {
    doc,
    set(path: Path, value: unknown) {
      if (yaml) {
        if (value === undefined) yaml.deleteIn(path);
        else {
          const parent = path.slice(0, -1);
          if (path.length > 1 && get(yaml.toJS(), parent) === null)
            yaml.setIn(parent, yaml.createNode({}));
          yaml.setIn(path, value);
        }
      } else
        text =
          value === undefined
            ? removeJsoncValue(text, path)
            : setJsoncValue(text, path, value);
    },
    prune(path: Path) {
      if (!yaml) text = removeIfEmpty(text, path);
      else {
        const current = get(yaml.toJS(), path);
        if (object(current) && !Object.keys(current).length)
          yaml.deleteIn(path);
      }
    },
    text: () => (yaml ? yaml.toString() : text),
  };
}

function journal(file: string): RecordEntry[] {
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
}

export function installPluginProxy(opts: {
  defaultName?: string | false;
  files: string[];
  format: Format;
  record: string;
  write: Write;
  busBin: string[];
  busHome?: string;
  origin: string;
}) {
  const { files, format, record, write, origin, busBin, busHome } = opts;
  const records = journal(record);
  const command = proxyCommand(busBin, origin, busHome);
  if (["hermes", "openclaw", "pi", "omp"].includes(format))
    Object.assign(command, {
      env: { ...command.env, OA_BUS_ARTIFACTS_PLUGIN: format },
    });
  const array = format === "flat" || format === "nested";
  const want: Doc = array
    ? {
        type: "local",
        command: [command.command, ...command.args],
        ...(command.env ? { environment: command.env } : {}),
      }
    : format === "freehand"
      ? persistentFreehandEntry(
          busBin,
          ["mcp-artifacts", "--instance", origin],
          busHome,
        )
      : command;
  const base =
    format === "pi" || format === "omp"
      ? ["mcpServers"]
      : format === "hermes" || format === "freehand"
        ? ["mcp_servers"]
        : format === "flat"
          ? ["mcp"]
          : ["mcp", "servers"];
  const configs = files.map((file) => ({ file, c: config(file, format) }));
  const edits: {
    file: string;
    path: Path;
    original: unknown;
    installed: Doc;
  }[] = [];
  const names = new Set<string>();
  let matched = false;
  for (const { file, c } of configs) {
    const bases = format === "nested" ? [base, ["mcp"]] : [base];
    for (const parent of bases) {
      const entries = get(c.doc, parent);
      if (entries === undefined || (format === "hermes" && entries === null))
        continue;
      if (!object(entries))
        throw new Error(`Invalid MCP server map in ${file}`);
      for (const [name, e] of Object.entries(entries)) {
        names.add(name);
        if (!object(e)) continue;
        const argv =
          array && Array.isArray(e.command)
            ? e.command
            : typeof e.command === "string" && Array.isArray(e.args)
              ? e.args
              : [];
        const proxy =
          argv.at(-3) === "mcp-artifacts" &&
          argv.at(-2) === "--instance" &&
          argv.at(-1) === origin;
        const legacy =
          array &&
          argv.length >= 6 &&
          argv.at(-5) === "mcp-proxy" &&
          argv.at(-4) === "--instance" &&
          argv.at(-3) === origin &&
          argv.at(-2) === "--token-file";
        let remote = false;
        if (typeof e.url === "string") {
          try {
            const u = new URL(e.url);
            remote =
              !u.username &&
              !u.password &&
              !u.search &&
              !u.hash &&
              u.origin === origin &&
              u.pathname.replace(/\/+$/, "") === "/mcp";
          } catch {}
        }
        if (!remote && !legacy && !proxy) continue;
        const envKey = array ? "environment" : "env";
        const existingEnv = e[envKey];
        // A different bus owns this name. Leave it intact and find a free one.
        if (
          (legacy || proxy) &&
          (object(existingEnv) ? existingEnv.OA_BUS_HOME : undefined) !==
            busHome
        )
          continue;
        matched = true;
        if (
          e.enabled === false ||
          e.disabled === true ||
          (remote && e.command !== undefined)
        )
          continue;
        const installed = { ...e };
        if (!proxy) {
          for (const key of [
            "type",
            "transport",
            "url",
            "headers",
            "oauth",
            "auth",
            "command",
            "environment",
            "env",
            "args",
            "cwd",
          ])
            delete installed[key];
        }
        Object.assign(installed, want);
        if (proxy && object(e[envKey])) {
          const env = { ...e[envKey] };
          delete env.OA_BUS_HOME;
          Object.assign(env, want[envKey]);
          if (Object.keys(env).length) installed[envKey] = env;
          else delete installed[envKey];
        }
        const path = [...parent, name];
        const receipt = records.find(
          (r) => r.file === file && isDeepStrictEqual(r.path, path),
        );
        if (receipt) {
          if (!isDeepStrictEqual(e, receipt.installed)) continue;
          if (
            isDeepStrictEqual(e, installed) &&
            isDeepStrictEqual(receipt.installed, installed)
          )
            continue;
        }
        edits.push({
          file,
          path,
          original: e,
          installed,
        });
      }
    }
  }
  if (!matched && files[0] && opts.defaultName !== false) {
    const baseName = opts.defaultName ?? "open-artifacts";
    let name = baseName;
    for (let i = 2; names.has(name); i++) name = `${baseName}-${i}`;
    edits.push({
      file: files[0],
      path: [...base, name],
      original: null,
      installed: want,
    });
  }
  for (const { file, c } of configs) {
    const changes = edits.filter((e) => e.file === file);
    if (!changes.length) continue;
    for (const edit of changes) {
      const parents = edit.path
        .slice(0, -1)
        .map((_, i) => edit.path.slice(0, i + 1))
        .filter((p) => get(c.doc, p) === undefined)
        .reverse();
      const prior = records.find(
        (r) => r.file === file && isDeepStrictEqual(r.path, edit.path),
      );
      if (prior) prior.installed = edit.installed;
      else
        records.push({
          ...edit,
          parents,
          ...(format === "hermes" && get(c.doc, base) === null
            ? { nullParent: true }
            : {}),
        });
      if (!isDeepStrictEqual(edit.original, edit.installed))
        c.set(edit.path, edit.installed);
    }
    write(record, JSON.stringify(records), 0o600);
    if (changes.some((e) => !isDeepStrictEqual(e.original, e.installed)))
      write(file, c.text());
  }
  return edits.length > 0;
}

export function restorePluginProxy(
  record: string,
  format: Format,
  write: Write,
) {
  const records = journal(record);
  let changed = false;
  for (const r of records.reverse()) {
    const c = config(r.file, format);
    if (!isDeepStrictEqual(get(c.doc, r.path), r.installed)) continue;
    c.set(r.path, r.original ?? undefined);
    if (r.nullParent) {
      const parent = r.path.slice(0, -1);
      const entries = get(c.doc, parent);
      if (object(entries) && Object.keys(entries).length === 1)
        c.set(parent, null);
    }
    for (const path of r.parents) c.prune(path);
    write(r.file, c.text());
    changed = true;
  }
  if (records.length) rmSync(record);
  return changed;
}

/** Doctor inspects the active profile, including manually configured proxies. */
export function pluginProxyConfigured(
  files: string[],
  format: Format,
  origin: string,
  busHome?: string,
): boolean {
  return files.some((file) => {
    const { doc } = config(file, format);
    const maps =
      format === "hermes" || format === "freehand"
        ? [doc.mcp_servers]
        : format === "pi" || format === "omp"
          ? [doc.mcpServers]
          : [get(doc, ["mcp", "servers"]), doc.mcp];
    return maps.some(
      (map) =>
        object(map) &&
        Object.values(map).some((entry) => {
          if (
            !object(entry) ||
            entry.enabled === false ||
            entry.disabled === true
          )
            return false;
          const args = Array.isArray(entry.command)
            ? entry.command
            : entry.args;
          const env = entry.environment ?? entry.env;
          return (
            Array.isArray(args) &&
            args.at(-3) === "mcp-artifacts" &&
            args.at(-2) === "--instance" &&
            args.at(-1) === origin &&
            (object(env) ? env.OA_BUS_HOME : undefined) === busHome
          );
        }),
    );
  });
}
