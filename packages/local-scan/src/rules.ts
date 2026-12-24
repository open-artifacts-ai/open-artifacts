// The rule files a user writes for their agents, in the workspace and at home.
import { realpathSync } from "node:fs";
import { basename, join, sep } from "node:path";
import { entries, readText, statOf } from "./files.ts";

const NAMES = new Set([
  "CLAUDE.md",
  "AGENTS.md",
  "GEMINI.md",
  "MEMORY.md",
  ".cursorrules",
]);
const SKIP = new Set(["node_modules", "dist", "build", "vendor", "coverage"]);
const MAX_BYTES = 64 * 1024;

export type RuleFile = { path: string; text: string; inWorkspace: boolean };

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
};

function inWorkspace(workspace: string): string[] {
  const found: string[] = [];
  let seen = 0;
  const walk = (dir: string, depth: number) => {
    for (const entry of entries(dir)) {
      if (++seen > 20_000) return;
      const path = join(dir, entry.name);
      if (NAMES.has(entry.name) && !entry.isDirectory()) found.push(path);
      else if (
        entry.isDirectory() &&
        depth < 3 &&
        !SKIP.has(entry.name) &&
        (!entry.name.startsWith(".") || entry.name === ".claude")
      )
        walk(path, depth + 1);
    }
  };
  walk(workspace, 0);
  return found;
}

function atHome(home: string, selectedHarnesses?: readonly string[]): string[] {
  const allow = selectedHarnesses ? new Set(selectedHarnesses) : undefined;
  const want = (harness: string) => !allow || allow.has(harness);
  const paths: string[] = [];
  if (want("claude-code")) {
    paths.push(join(home, ".claude", "CLAUDE.md"));
    const projects = join(home, ".claude", "projects");
    for (const e of entries(projects)
      .filter((x) => x.isDirectory())
      .slice(0, 200)) {
      paths.push(join(projects, e.name, "memory", "MEMORY.md"));
    }
  }
  if (want("codex")) paths.push(join(home, ".codex", "AGENTS.md"));
  if (want("gemini-cli")) paths.push(join(home, ".gemini", "GEMINI.md"));
  if (want("pi")) paths.push(join(home, ".pi", "agent", "AGENTS.md"));
  if (want("kimi-code")) paths.push(join(home, ".kimi-code", "AGENTS.md"));
  if (want("opencode"))
    paths.push(join(home, ".config", "opencode", "AGENTS.md"));
  return paths;
}

/** Whether `path` is inside `root` (both resolved). */
const within = (root: string, path: string) =>
  path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

export function ruleFiles(
  home: string,
  workspace?: string,
  selectedHarnesses?: readonly string[],
): RuleFile[] {
  const seen = new Set<string>();
  const out: RuleFile[] = [];
  const add = (path: string, root: string, fromWorkspace: boolean) => {
    // A linked rule file is read only when it leads to a rule or Markdown file
    // inside the same folder: a repo cannot point into the home folder.
    const target = real(path);
    if (!target || !statOf(target)?.isFile() || !within(root, target)) return;
    if (!target.endsWith(".md") && basename(target) !== ".cursorrules") return;
    let text = readText(target, MAX_BYTES);
    if (text && (statOf(target)?.size ?? 0) > MAX_BYTES)
      text = text.slice(0, text.lastIndexOf("\n") + 1);
    if (!text?.trim() || seen.has(text)) return;
    seen.add(text);
    out.push({ path, text, inWorkspace: fromWorkspace });
  };
  const repo = workspace ? real(workspace) : undefined;
  if (workspace && repo)
    for (const path of inWorkspace(workspace)) add(path, repo, true);
  const own = real(home);
  if (own)
    for (const path of atHome(home, selectedHarnesses)) add(path, own, false);
  return out;
}
