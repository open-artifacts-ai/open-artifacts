// Guards the anti-flake rule Leo set (#3115): tests control time with fake
// timers or wait on a signal, never sleep. Zero sleeps in tests, no allowlist,
// no exemptions.
//
// Scans test files (.ts, .tsx, .mts, .js, .mjs) for bare-wait idioms:
// - `await sleep(...)` or `sleep` helper definitions
// - Playwright's `.waitForTimeout(...)`
// - `node:timers/promises` / `timers/promises` imports
// - `new Promise((r) => setTimeout(...))` (including generics, brace bodies,
//   function expressions, and multi-line executors)
//
// Usage: node --experimental-strip-types scripts/ci/no-test-sleeps.ts

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

const TEST_EXT = /\.(ts|tsx|mts|js|mjs)$/;

/** Test files: a folder named test or e2e, or a *.test / *.spec file. */
export const isTest = (path: string) =>
  /\/(test|e2e)\//.test(path) ||
  /\.(test|spec)\.(ts|tsx|mts|js|mjs)$/.test(path) ||
  /\/tests\/[^/]+\.(ts|tsx|mts|js|mjs)$/.test(path);

/** Single-line idioms that wait without a signal; the first match names the line. */
export const LINE_RULES: [name: string, re: RegExp][] = [
  ["sleep", /\bawait\s+sleep\w*\(|\b(?:const|function)\s+sleep\w*\s*[=(]/],
  ["waitForTimeout", /\.waitForTimeout\(/],
  [
    "timers/promises",
    /\bfrom\s+["'](?:node:)?timers\/promises["']|\b(?:import|require)\s*\(\s*["'](?:node:)?timers\/promises["']\s*\)/,
  ],
];

/**
 * Multi-line `new Promise(...)` executor calling `setTimeout(...)` directly
 * (single-line, generic type arg, brace body, function expression, or spanning
 * lines; #3091).
 */
export const PROMISE_SETTIMEOUT_RE =
  /\bnew\s+Promise\s*(?:<[^>]*>)?\s*\(\s*(?:(?:\(\s*[^)]*\)|\w+)\s*=>|function\s*(?:\w+\s*)?\([^)]*\))\s*\{?\s*(?:return\s+)?setTimeout\s*\(/g;

const SKIP = /\/(node_modules|dist|dist-assets|\.wrangler)\//;

/**
 * This checker's own test: it holds the idioms as data to prove they are
 * caught, so it is the one file where they are not a wait.
 */
const SELF_TEST = "scripts/ci/no-test-sleeps.test.ts";

export type Hit = { file: string; line: number; why: string; text: string };

/** Strips JS/TS comments while preserving newlines so line numbers stay exact. */
function stripComments(text: string): string {
  const noBlock = text.replace(/\/\*[\s\S]*?\*\//g, (m) =>
    m.replace(/[^\n]/g, " "),
  );
  return noBlock
    .split("\n")
    .map((line) => line.replace(/(^|\s)\/\/.*$/, "$1"))
    .join("\n");
}

/** Every bare wait in `text`, in line order. No exemptions (#3115). */
export function scanText(text: string, file = ""): Hit[] {
  const rawLines = text.split("\n");
  const stripped = stripComments(text);
  const strippedLines = stripped.split("\n");
  const byLine = new Map<number, Hit>();

  strippedLines.forEach((line, i) => {
    const why = LINE_RULES.find(([, re]) => re.test(line))?.[0];
    if (!why) return;
    byLine.set(i + 1, {
      file,
      line: i + 1,
      why,
      text: (rawLines[i] ?? "").trim(),
    });
  });

  PROMISE_SETTIMEOUT_RE.lastIndex = 0;
  for (const m of stripped.matchAll(PROMISE_SETTIMEOUT_RE)) {
    const lineNum = stripped.slice(0, m.index).split("\n").length;
    if (!byLine.has(lineNum)) {
      byLine.set(lineNum, {
        file,
        line: lineNum,
        why: "setTimeout promise",
        text: (rawLines[lineNum - 1] ?? "").trim(),
      });
    }
  }

  return [...byLine.entries()].sort(([a], [b]) => a - b).map(([, hit]) => hit);
}

const walk = (dir: string): string[] => {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (SKIP.test(p)) continue;
    if (e.isDirectory()) out.push(...walk(p));
    else if (TEST_EXT.test(e.name)) out.push(p);
  }
  return out;
};

/** Every bare wait in the tree. */
export function scan(baseDir: string): Hit[] {
  const hits: Hit[] = [];
  for (const dir of ["apps", "packages", "scripts", "tests"]) {
    let files: string[];
    try {
      files = walk(join(baseDir, dir));
    } catch {
      continue; // a checkout without that folder
    }
    for (const file of files) {
      const rel = relative(baseDir, file);
      if (!isTest(rel) || rel === SELF_TEST) continue;
      hits.push(...scanText(readFileSync(file, "utf8"), rel));
    }
  }
  return hits;
}

const main = () => {
  const hits = scan(root);
  if (hits.length > 0) {
    for (const h of hits)
      console.log(`no-test-sleeps: ${h.file}:${h.line}: ${h.why}: ${h.text}`);
    console.log(
      "no-test-sleeps: tests control time with fake timers or wait on a signal, never sleep (zero sleeps, no exemptions).",
    );
    process.exitCode = 1;
    return;
  }
  console.log("no-test-sleeps: ok, 0 sleeps");
};

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
