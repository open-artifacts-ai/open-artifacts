import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { memoryMcpUrl } from "@oa/bus-adapter-claude-code";
import { type Doc, parseJsonc } from "@oa/bus-adapter-mcp-json";
import { folderHomeLookup, listInstances, MAIN_INSTANCE } from "@oa/bus-daemon";
import {
  BRIEF_RULES,
  BRIEF_RULES_MAX_BYTES,
  MEMORY_REMINDER,
  MEMORY_RULES,
} from "@oa/bus-protocol";
import type { Ctx } from "../context.ts";
import { paths } from "./adapters.ts";
import { readToml } from "./codex.ts";
import { isMemoryProxy, isProxy, proxyOwner } from "./machine-proxy.ts";

type Local = Pick<Ctx, "home" | "userHome" | "env" | "cwd">;
const add = {
  claude: (name: string, url: string) =>
    `claude mcp add --transport http -s user ${name} ${url}`,
  codex: (name: string, url: string) => `codex mcp add ${name} --url ${url}`,
  antigravity: (name: string, url: string) =>
    `agy mcp add --type http ${name} ${url}`,
  opencode: (name: string, url: string) =>
    `opencode mcp add --global ${name} --url ${url}`,
  pi: (name: string, url: string) => `pi mcp add ${name} --url ${url}`,
};
export type MemoryHarness = keyof typeof add;
export const memoryHarnesses = Object.keys(add) as MemoryHarness[];

// Never infer an instance from an MCP server's name or a repo suggestion.
export function activeHub(ctx: Local, cwd = ctx.cwd) {
  const match = folderHomeLookup(ctx.home)(cwd);
  if (!("instance" in match)) return;
  return (
    listInstances(ctx.home).find((i) => i.name === match.instance)?.hub ||
    (match.instance === MAIN_INSTANCE ? ctx.env.OA_BUS_INSTANCE : undefined)
  );
}

const record = (v: unknown): Doc =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Doc) : {};

function servers(doc: Doc, h: MemoryHarness, cwd: string) {
  if (h === "codex") return record(doc.mcp_servers);
  if (h === "opencode") {
    const mcp = record(doc.mcp);
    return record(mcp.servers ?? mcp);
  }
  const global = record(doc.mcpServers);
  if (h !== "claude") return global;
  const local = record(record(doc.projects)[cwd]);
  return { ...global, ...record(local.mcpServers) };
}

// Keep config values, parser diagnostics and server names out of the report.
export function memoryCoverage(
  ctx: Local,
  h: MemoryHarness,
  hub: string,
  cwd = ctx.cwd,
) {
  const origin = memoryMcpUrl(hub.replace(/^ws(s?):/, "http$1:")).origin;
  if (!/^[a-z0-9.:[\]_-]+$/i.test(new URL(origin).host)) return;
  const p = paths({ home: ctx.userHome, busHome: ctx.home, env: ctx.env });
  const files = {
    claude: [p.claude],
    codex: [p.codex],
    antigravity: [p.agyMcp],
    opencode: p.opencodeConfigs,
    pi: [p.piMcp],
  }[h];
  let found = false,
    invalid = false,
    pages = false,
    memory = false;
  for (const file of files) {
    try {
      const st = lstatSync(file);
      found = true;
      if (!st.isFile() || st.size > 8 * 1024 * 1024) {
        invalid = true;
        continue;
      }
      const doc =
        h === "codex"
          ? readToml(file).doc
          : parseJsonc(readFileSync(file, "utf8"), file);
      for (const value of Object.values(servers(doc, h, cwd))) {
        const e = record(value);
        if (e.enabled === false || e.disabled === true) continue;
        const proxy = Array.isArray(e.command)
          ? { command: e.command[0], args: e.command.slice(1) }
          : e;
        if (e.command !== undefined) {
          const owner = proxyOwner(e);
          if (
            owner === null ||
            (owner !== undefined && resolve(owner) !== resolve(ctx.home))
          )
            continue;
          pages ||= isProxy(proxy, origin);
          memory ||= isMemoryProxy(proxy, origin);
          continue;
        }
        const address = h === "antigravity" ? (e.serverUrl ?? e.url) : e.url;
        if (typeof address !== "string") continue;
        const u = URL.parse(address);
        if (
          !u ||
          !["http:", "https:"].includes(u.protocol) ||
          u.username ||
          u.password ||
          u.search ||
          u.hash ||
          u.origin !== origin
        )
          continue;
        const path = u.pathname.replace(/\/$/, "");
        pages ||= path === "/mcp";
        memory ||= path === "/memory/mcp";
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") invalid = true;
    }
  }
  // #6135: Private Memory is unified into /mcp; /memory/mcp remains supported
  // for existing configs, so either wired endpoint provides Memory coverage.
  const hasMemory = memory || pages;
  const fixes = [];
  if (!pages) fixes.push(add[h]("open-artifacts", `${origin}/mcp`));
  const state = invalid
    ? "unreadable config. "
    : !found
      ? "missing config. "
      : "";
  const line = `${h}: ${state}/mcp ${pages ? "wired" : "missing"}, memory ${hasMemory ? "wired" : "missing"}.`;
  return {
    found: found || invalid,
    pages,
    memory: hasMemory,
    line,
    fixes,
    invalid,
  };
}

// No network or credential lookup on the startup path. An enabled local
// endpoint for this harness and instance is the opt-in.
export function sessionRules(
  ctx: Local,
  h: MemoryHarness,
  rules: string,
  cwd = ctx.cwd,
  hub?: string,
) {
  try {
    const active = hub ?? activeHub(ctx, cwd);
    if (!active || !memoryCoverage(ctx, h, active, cwd)?.memory) return rules;
    if (rules === BRIEF_RULES) return MEMORY_RULES;
    const next = `${rules.trimEnd()}\n${MEMORY_REMINDER}\n`;
    return Buffer.byteLength(next) <= BRIEF_RULES_MAX_BYTES ? next : rules;
  } catch {
    return rules;
  }
}
